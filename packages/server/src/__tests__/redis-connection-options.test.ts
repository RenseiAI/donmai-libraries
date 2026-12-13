import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, Socket, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSecureContext, TLSSocket } from 'node:tls'
import Redis from 'ioredis'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_REDIS_CONNECT_TIMEOUT_MS,
  DEFAULT_REDIS_KEEPALIVE_MS,
  parseRedisUrl,
  redisConnectionOptions,
} from '../redis.js'

describe('redisConnectionOptions', () => {
  it('defaults to a 3 s connect timeout and a 10 s keep-alive delay', () => {
    expect(redisConnectionOptions({})).toEqual({ connectTimeout: 3_000, keepAlive: 10_000 })
    expect(DEFAULT_REDIS_CONNECT_TIMEOUT_MS).toBeLessThanOrEqual(3_000)
    expect(DEFAULT_REDIS_KEEPALIVE_MS).toBeGreaterThan(0)
    expect(DEFAULT_REDIS_KEEPALIVE_MS).toBeLessThanOrEqual(30_000)
  })

  it('takes overrides from the environment', () => {
    expect(redisConnectionOptions({ REDIS_CONNECT_TIMEOUT_MS: '1500', REDIS_KEEPALIVE_MS: ' 20000 ' })).toEqual({
      connectTimeout: 1_500,
      keepAlive: 20_000,
    })
  })

  it.each(['0', '-5', 'abc', '2.5', '1e400'])('ignores an invalid override %j and keeps the default', (raw) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(redisConnectionOptions({ REDIS_CONNECT_TIMEOUT_MS: raw, REDIS_KEEPALIVE_MS: raw })).toEqual({
      connectTimeout: DEFAULT_REDIS_CONNECT_TIMEOUT_MS,
      keepAlive: DEFAULT_REDIS_KEEPALIVE_MS,
    })
    expect(warn).toHaveBeenCalledTimes(2)
    warn.mockRestore()
  })
})

describe('getRedisClient', () => {
  const saved = { ...process.env }
  afterEach(() => {
    process.env = { ...saved }
    vi.resetModules()
  })

  it('builds the shared client with the connection options', async () => {
    process.env.REDIS_URL = 'redis://127.0.0.1:6390/0'
    process.env.REDIS_CONNECT_TIMEOUT_MS = '2500'
    delete process.env.REDIS_KEEPALIVE_MS
    const { getRedisClient } = await import('../redis.js')
    const client = getRedisClient()
    try {
      expect(client.options.connectTimeout).toBe(2_500)
      expect(client.options.keepAlive).toBe(DEFAULT_REDIS_KEEPALIVE_MS)
      expect(client.options.lazyConnect).toBe(true)
      expect(client.status).toBe('wait')
    } finally {
      client.disconnect()
    }
  })
})

// A stalled connect, for real: a local server whose first connection accepts
// TCP and then says nothing, so the client's TLS handshake (the connect event
// ioredis waits for on rediss://) never completes. Every later connection
// completes TLS and answers a minimal Redis.
describe('a stalled connect', () => {
  let dir: string
  let key: Buffer
  let cert: Buffer
  let server: Server
  let port: number
  let connections = 0
  const held: Socket[] = []
  const savedReject = process.env.NODE_TLS_REJECT_UNAUTHORIZED

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'redis-stall-'))
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
        '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')],
      { stdio: 'ignore' },
    )
    key = readFileSync(join(dir, 'key.pem'))
    cert = readFileSync(join(dir, 'cert.pem'))
    const context = createSecureContext({ key, cert })
    server = createServer((socket) => {
      connections += 1
      if (connections === 1) {
        held.push(socket)
        return
      }
      serveResp(new TLSSocket(socket, { isServer: true, secureContext: context }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as { port: number }).port
    // The throwaway certificate is self-signed.
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
  })

  afterAll(async () => {
    for (const socket of held) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(dir, { recursive: true, force: true })
    if (savedReject === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = savedReject
  })

  it('gives up within the connect timeout, and the next attempt succeeds with keep-alive on', async () => {
    const keepAlive = vi.spyOn(Socket.prototype, 'setKeepAlive')
    const client = new Redis({
      ...parseRedisUrl(`rediss://127.0.0.1:${port}`),
      ...redisConnectionOptions({ REDIS_CONNECT_TIMEOUT_MS: '300', REDIS_KEEPALIVE_MS: '7000' }),
      maxRetriesPerRequest: 3,
      lazyConnect: true,
      retryStrategy: () => 10,
    })
    const errors: Array<{ code?: string; at: number }> = []
    client.on('error', (err: NodeJS.ErrnoException) => errors.push({ code: err.code, at: Date.now() }))
    const started = Date.now()
    try {
      // Queued behind the stalled connect; answered by the retry.
      await expect(client.ping()).resolves.toBe('PONG')
      const elapsed = Date.now() - started
      expect(connections).toBeGreaterThanOrEqual(2)
      expect(errors[0]?.code).toBe('ETIMEDOUT')
      // The stall ended near the 300 ms timeout, far below ioredis' 10 s default.
      expect(errors[0].at - started).toBeGreaterThanOrEqual(250)
      expect(errors[0].at - started).toBeLessThan(2_000)
      expect(elapsed).toBeLessThan(3_000)
      expect(keepAlive).toHaveBeenCalledWith(true, 7_000)
    } finally {
      keepAlive.mockRestore()
      client.disconnect()
    }
  }, 10_000)
})

/** Answers command arrays: HELLO, PING, INFO (ready check), and +OK for the rest. */
function serveResp(socket: TLSSocket): void {
  let buffer = ''
  socket.on('error', () => {})
  socket.on('data', (chunk) => {
    buffer += chunk.toString('utf8')
    for (;;) {
      const parsed = parseCommand(buffer)
      if (!parsed) return
      buffer = buffer.slice(parsed.consumed)
      const name = parsed.args[0]?.toUpperCase()
      if (name === 'PING') socket.write('+PONG\r\n')
      else if (name === 'INFO') {
        const info = '# Server\r\nredis_version:7.2.0\r\nloading:0\r\n'
        socket.write(`$${Buffer.byteLength(info)}\r\n${info}\r\n`)
      } else if (name === 'HELLO') {
        // ioredis 6 opens with HELLO 3; its replies below are valid RESP3 too.
        socket.write('%3\r\n+server\r\n+redis\r\n+version\r\n+7.2.0\r\n+proto\r\n:3\r\n')
      }
      else socket.write('+OK\r\n')
    }
  })
}

function parseCommand(input: string): { args: string[]; consumed: number } | null {
  if (!input.startsWith('*')) return null
  let pos = input.indexOf('\r\n')
  if (pos < 0) return null
  const count = Number(input.slice(1, pos))
  pos += 2
  const args: string[] = []
  for (let i = 0; i < count; i++) {
    const end = input.indexOf('\r\n', pos)
    if (end < 0) return null
    const length = Number(input.slice(pos + 1, end))
    const start = end + 2
    if (input.length < start + length + 2) return null
    args.push(input.slice(start, start + length))
    pos = start + length + 2
  }
  return { args, consumed: pos }
}
