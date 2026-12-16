import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createTransportFromConfig, resolveRequestOptions } from '../src/mcp.js'

describe('createTransportFromConfig', () => {
  it('creates SSEClientTransport when type is "sse"', () => {
    const transport = createTransportFromConfig({
      url: 'http://localhost:8000/events',
      type: 'sse',
      headers: { Authorization: 'Bearer token123' },
    })
    assert.ok(transport instanceof SSEClientTransport)
  })

  it('infers SSEClientTransport when URL path ends with /sse and type is omitted', () => {
    const transport = createTransportFromConfig({
      url: 'http://localhost:8000/sse',
    })
    assert.ok(transport instanceof SSEClientTransport)
  })

  it('creates StreamableHTTPClientTransport for explicit streamable-http or generic URL', () => {
    const t1 = createTransportFromConfig({
      url: 'http://localhost:8000/mcp',
      type: 'streamable-http',
    })
    assert.ok(t1 instanceof StreamableHTTPClientTransport)

    const t2 = createTransportFromConfig({
      url: 'http://localhost:8000/mcp',
    })
    assert.ok(t2 instanceof StreamableHTTPClientTransport)
  })

  it('creates StdioClientTransport for command-based configs without mutating caller env', () => {
    const originalEnv = { FOO: 'bar' }
    const config = { command: 'node', args: ['-v'], env: originalEnv }
    const transport = createTransportFromConfig(config)
    assert.ok(transport instanceof StdioClientTransport)
    assert.deepEqual(config.env, { FOO: 'bar' })
  })

  it('throws clear errors on invalid or unsupported server configs', () => {
    assert.throws(() => createTransportFromConfig({}), /expected either "command" or "url"/)
    assert.throws(
      () => createTransportFromConfig({ url: 'http://localhost:8000/mcp', type: 'grpc' }),
      /Unsupported transport type/,
    )
  })
})

describe('resolveRequestOptions', () => {
  it('prefers CLI timeout over server config timeout and ignores invalid values', () => {
    assert.deepEqual(resolveRequestOptions({ timeout: 45000 }, { timeout: 15000 }), { timeout: 45000 })
    assert.deepEqual(resolveRequestOptions({}, { timeout: 15000 }), { timeout: 15000 })
    assert.equal(resolveRequestOptions({}, {}), undefined)
    assert.equal(resolveRequestOptions({ timeout: 0 }, { timeout: -5 }), undefined)
  })
})
