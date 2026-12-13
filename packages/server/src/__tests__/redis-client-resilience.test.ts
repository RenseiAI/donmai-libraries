import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import tls from 'node:tls'

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import {
  buildRedisClientOptions,
  DEFAULT_REDIS_CONNECT_TIMEOUT_MS,
  DEFAULT_REDIS_KEEP_ALIVE_MS,
  disconnectRedis,
  getRedisClient,
} from '../redis.js'

/**
 * Generate a short-lived self-signed TLS certificate for 127.0.0.1 so the
 * stalled-connect tests exercise ioredis's real TLS connect path (`rediss://`)
 * without disabling certificate verification.
 */
function createLoopbackTlsIdentity(): { key: string; cert: string } {
  const dir = mkdtempSync(join(tmpdir(), 'donmai-redis-tls-'))
  try {
    const keyPath = join(dir, 'key.pem')
    const certPath = join(dir, 'cert.pem')
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '1',
        '-subj',
        '/CN=127.0.0.1',
        '-addext',
        'subjectAltName=IP:127.0.0.1,DNS:localhost',
      ],
      { stdio: 'pipe' },
    )
    return {
      key: readFileSync(keyPath, 'utf8'),
      cert: readFileSync(certPath, 'utf8'),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * Minimal RESP command responder supporting ioredis's startup handshake
 * (`CLIENT SETINFO`, `INFO`, `PING`, `QUIT`).
 */
function attachMinimalRespResponder(socket: net.Socket): void {
  let buffer = ''
  socket.on('data', (chunk) => {
    buffer += chunk.toString('utf8')
    // Parse RESP array frames (*<count>\r\n$<len>\r\n<arg>\r\n...)
    while (buffer.length > 0) {
      if (!buffer.startsWith('*')) {
        const lineEnd = buffer.indexOf('\r\n')
        if (lineEnd === -1) return
        const inline = buffer.slice(0, lineEnd).trim().toUpperCase()
        buffer = buffer.slice(lineEnd + 2)
        if (inline === 'PING') socket.write('+PONG\r\n')
        else if (inline === 'QUIT') {
          socket.write('+OK\r\n')
          socket.end()
        } else socket.write('+OK\r\n')
        continue
      }
      const headerEnd = buffer.indexOf('\r\n')
      if (headerEnd === -1) return
      const count = Number.parseInt(buffer.slice(1, headerEnd), 10)
      let cursor = headerEnd + 2
      const args: string[] = []
      let incomplete = false
      for (let i = 0; i < count; i++) {
        if (cursor >= buffer.length || buffer[cursor] !== '$') {
          incomplete = true
          break
        }
        const lenEnd = buffer.indexOf('\r\n', cursor)
        if (lenEnd === -1) {
          incomplete = true
          break
        }
        const len = Number.parseInt(buffer.slice(cursor + 1, lenEnd), 10)
        const argStart = lenEnd + 2
        const argEnd = argStart + len
        if (buffer.length < argEnd + 2) {
          incomplete = true
          break
        }
        args.push(buffer.slice(argStart, argEnd))
        cursor = argEnd + 2
      }
      if (incomplete) return
      buffer = buffer.slice(cursor)
      const cmd = (args[0] ?? '').toUpperCase()
      if (cmd === 'PING') {
        socket.write('+PONG\r\n')
      } else if (cmd === 'INFO') {
        const body = '# Server\r\nloading:0\r\n'
        socket.write(`$${Buffer.byteLength(body)}\r\n${body}\r\n`)
      } else if (cmd === 'QUIT') {
        socket.write('+OK\r\n')
        socket.end()
      } else {
        socket.write('+OK\r\n')
      }
    }
  })
}

/**
 * Start a loopback TCP server that stalls the first `stalledAttempts` TLS
 * handshakes (accepts TCP and stays silent so ioredis's `connectTimeout`
 * expires with `connect ETIMEDOUT`) and upgrades subsequent connections to TLS
 * with a working minimal RESP responder.
 */
async function startStallingTlsRedisServer(
  identity: { key: string; cert: string },
  stalledAttempts = 1,
): Promise<{
  port: number
  getAttempts: () => number
  close: () => Promise<void>
}> {
  let attempts = 0
  const openSockets = new Set<net.Socket>()

  const server = net.createServer((rawSocket) => {
    attempts += 1
    openSockets.add(rawSocket)
    rawSocket.on('close', () => openSockets.delete(rawSocket))
    rawSocket.on('error', () => {})

    if (attempts <= stalledAttempts) {
      // Stall: accept TCP but never answer the TLS ClientHello so ioredis's
      // `connectTimeout` timer must fire and destroy this socket.
      rawSocket.resume()
      return
    }

    const tlsSocket = new tls.TLSSocket(rawSocket, {
      isServer: true,
      key: identity.key,
      cert: identity.cert,
    })
    openSockets.add(tlsSocket)
    tlsSocket.on('close', () => openSockets.delete(tlsSocket))
    tlsSocket.on('error', () => {})
    attachMinimalRespResponder(tlsSocket)
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })

  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind loopback server')
  }

  return {
    port: address.port,
    getAttempts: () => attempts,
    close: async () => {
      for (const sock of openSockets) sock.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

describe('getRedisClient connectTimeout and keepAlive resilience', () => {
  const savedEnv = {
    REDIS_URL: process.env.REDIS_URL,
    REDIS_CONNECT_TIMEOUT_MS: process.env.REDIS_CONNECT_TIMEOUT_MS,
    REDIS_KEEP_ALIVE_MS: process.env.REDIS_KEEP_ALIVE_MS,
  }
  const defaultCAs = tls.getCACertificates('default')
  let identity: { key: string; cert: string }

  beforeAll(() => {
    identity = createLoopbackTlsIdentity()
    tls.setDefaultCACertificates([...defaultCAs, identity.cert])
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    try {
      await disconnectRedis()
    } catch {
      // Best-effort cleanup between test cases.
    }
    if (savedEnv.REDIS_URL === undefined) delete process.env.REDIS_URL
    else process.env.REDIS_URL = savedEnv.REDIS_URL
    if (savedEnv.REDIS_CONNECT_TIMEOUT_MS === undefined) delete process.env.REDIS_CONNECT_TIMEOUT_MS
    else process.env.REDIS_CONNECT_TIMEOUT_MS = savedEnv.REDIS_CONNECT_TIMEOUT_MS
    if (savedEnv.REDIS_KEEP_ALIVE_MS === undefined) delete process.env.REDIS_KEEP_ALIVE_MS
    else process.env.REDIS_KEEP_ALIVE_MS = savedEnv.REDIS_KEEP_ALIVE_MS
  })

  afterAll(() => {
    tls.setDefaultCACertificates(defaultCAs)
  })

  it('builds options with <= 3000 ms connectTimeout and <= 30000 ms keepAlive defaults, overridable by env and URL', () => {
    expect(DEFAULT_REDIS_CONNECT_TIMEOUT_MS).toBeGreaterThan(0)
    expect(DEFAULT_REDIS_CONNECT_TIMEOUT_MS).toBeLessThanOrEqual(3_000)
    expect(DEFAULT_REDIS_KEEP_ALIVE_MS).toBeGreaterThan(0)
    expect(DEFAULT_REDIS_KEEP_ALIVE_MS).toBeLessThanOrEqual(30_000)

    const defaults = buildRedisClientOptions('redis://cache.internal:6379', {})
    expect(defaults.connectTimeout).toBe(DEFAULT_REDIS_CONNECT_TIMEOUT_MS)
    expect(defaults.keepAlive).toBe(DEFAULT_REDIS_KEEP_ALIVE_MS)
    expect(defaults.lazyConnect).toBe(true)
    expect(defaults.maxRetriesPerRequest).toBe(3)

    const fromUrl = buildRedisClientOptions(
      'redis://cache.internal:6379?connectTimeout=1800&keepAlive=20000',
      {},
    )
    expect(fromUrl.connectTimeout).toBe(1800)
    expect(fromUrl.keepAlive).toBe(20000)

    const fromEnv = buildRedisClientOptions(
      'redis://cache.internal:6379?connectTimeout=1800&keepAlive=20000',
      {
        REDIS_CONNECT_TIMEOUT_MS: '1200',
        REDIS_KEEP_ALIVE_MS: '10000',
      },
    )
    expect(fromEnv.connectTimeout).toBe(1200)
    expect(fromEnv.keepAlive).toBe(10000)

    // Invalid env values fall back safely rather than reverting to ioredis's 10 s default.
    const invalidEnv = buildRedisClientOptions('redis://cache.internal:6379', {
      REDIS_CONNECT_TIMEOUT_MS: '0',
      REDIS_KEEP_ALIVE_MS: 'not-a-number',
    })
    expect(invalidEnv.connectTimeout).toBe(DEFAULT_REDIS_CONNECT_TIMEOUT_MS)
    expect(invalidEnv.keepAlive).toBe(DEFAULT_REDIS_KEEP_ALIVE_MS)
  })

  it('aborts a stalled connect within the default timeout (<= 3000 ms), succeeds on the next attempt, and enables TCP keep-alive on the socket', async () => {
    const server = await startStallingTlsRedisServer(identity, 1)
    try {
      delete process.env.REDIS_CONNECT_TIMEOUT_MS
      delete process.env.REDIS_KEEP_ALIVE_MS
      process.env.REDIS_URL = `rediss://127.0.0.1:${server.port}`

      const setKeepAliveSpy = vi.spyOn(net.Socket.prototype, 'setKeepAlive')
      const redis = getRedisClient()

      const errors: Error[] = []
      redis.on('error', (err: Error) => errors.push(err))

      const startedAt = Date.now()
      const pong = await redis.ping()
      const elapsedMs = Date.now() - startedAt

      expect(pong).toBe('PONG')
      expect(server.getAttempts()).toBe(2)
      expect(errors.some((e) => e.message.includes('ETIMEDOUT'))).toBe(true)
      // Must finish well under ioredis's 10 000 ms default connectTimeout;
      // goes RED on the real stalled socket if connectTimeout is removed.
      expect(elapsedMs).toBeGreaterThanOrEqual(DEFAULT_REDIS_CONNECT_TIMEOUT_MS - 150)
      expect(elapsedMs).toBeLessThan(5_000)

      // Prove TCP keep-alive was actually enabled on the live socket with our
      // configured initial delay (<= 30 s).
      expect(setKeepAliveSpy).toHaveBeenCalledWith(true, DEFAULT_REDIS_KEEP_ALIVE_MS)
      expect(redis.options.connectTimeout).toBe(DEFAULT_REDIS_CONNECT_TIMEOUT_MS)
      expect(redis.options.keepAlive).toBe(DEFAULT_REDIS_KEEP_ALIVE_MS)
    } finally {
      await server.close()
    }
  }, 8_000)

  it('honors REDIS_CONNECT_TIMEOUT_MS override when recovering from a stalled connect', async () => {
    const server = await startStallingTlsRedisServer(identity, 1)
    try {
      process.env.REDIS_CONNECT_TIMEOUT_MS = '250'
      process.env.REDIS_KEEP_ALIVE_MS = '10000'
      process.env.REDIS_URL = `rediss://127.0.0.1:${server.port}`

      const setKeepAliveSpy = vi.spyOn(net.Socket.prototype, 'setKeepAlive')
      const redis = getRedisClient()

      const errors: Error[] = []
      redis.on('error', (err: Error) => errors.push(err))

      const startedAt = Date.now()
      const pong = await redis.ping()
      const elapsedMs = Date.now() - startedAt

      expect(pong).toBe('PONG')
      expect(server.getAttempts()).toBe(2)
      expect(errors.some((e) => e.message.includes('ETIMEDOUT'))).toBe(true)
      // Fails on real stalled-socket latency if REDIS_CONNECT_TIMEOUT_MS is ignored.
      expect(elapsedMs).toBeLessThan(1_500)
      expect(setKeepAliveSpy).toHaveBeenCalledWith(true, 10_000)
      expect(redis.options.connectTimeout).toBe(250)
      expect(redis.options.keepAlive).toBe(10_000)
    } finally {
      await server.close()
    }
  }, 5_000)
})
