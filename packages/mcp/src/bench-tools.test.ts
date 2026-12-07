import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Bench, benchCommandSchema, runBenchCommand } from '@usyn/sc-core'
import type { BenchCommandInput } from '@usyn/sc-core/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BackendManager } from './backend-manager.js'
import { registerBenchTools } from './bench-tools.js'

/** The bench_* tools over a real MCP client, against a fake manager whose Bench is real (SC off). */
let bench: Bench
let record: ReturnType<typeof vi.fn>
let client: Client

beforeEach(async () => {
  bench = new Bench()
  record = vi.fn(async (seconds: number) => ({ path: '/tmp/x.wav', seconds }))
  const backend = {
    mode: 'headless',
    bench: (cmd: BenchCommandInput) => runBenchCommand(bench, benchCommandSchema.parse(cmd)),
    record,
  }
  const manager = { engineBackend: async () => backend, resolve: async () => backend }
  const server = new McpServer({ name: 'usyn-test', version: '0.0.0' })
  registerBenchTools(server, manager as unknown as BackendManager)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  client = new Client({ name: 'usyn-bench-test', version: '0.0.0' })
  await client.connect(clientTransport)
})

afterEach(async () => {
  await client.close()
})

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args })
  const text = (result.content as { type: string; text: string }[])[0]?.text ?? ''
  const payload = text.startsWith('{') ? JSON.parse(text) : undefined
  return { isError: result.isError === true, payload, text }
}

describe('bench tools', () => {
  it('bench_edit builds a patch in one call and answers the ids in order', async () => {
    const { payload, isError } = await call('bench_edit', {
      commands: [
        { op: 'add', type: 'gen', params: { freq: 220 } },
        { op: 'add', type: 'comb' },
        { op: 'add', type: 'agitate' },
        { op: 'connect', from: 'm3', to: { module: 'p2', param: 'pitch' }, depth: 0.2 },
        { op: 'set', id: 'p1', params: { level: 0.3 } },
      ],
    })
    expect(isError).toBe(false)
    expect(payload.ids).toEqual(['p1', 'p2', 'm3', 'c4', null])
    expect(payload.patch.connections).toHaveLength(1)
    const state = await call('bench_state')
    expect(state.payload.patch).toEqual(payload.patch)
    expect(state.payload.mode).toBe('headless')
  })

  it('a malformed command runs none of them', async () => {
    const { isError, text } = await call('bench_edit', {
      commands: [
        { op: 'add', type: 'gen' },
        { op: 'add', type: 'gen', nope: true },
      ],
    })
    expect(isError).toBe(true)
    expect(text).toContain('command 1')
    expect(bench.patch().processors).toEqual([])
  })

  it('a command the Bench refuses stops the run and says which, the ones before it standing', async () => {
    const { isError, text } = await call('bench_edit', {
      commands: [
        { op: 'add', type: 'gen' },
        { op: 'set', id: 'p9', params: { freq: 100 } },
        { op: 'add', type: 'comb' },
      ],
    })
    expect(isError).toBe(true)
    expect(text).toContain('command 1 (set) failed')
    expect(bench.patch().processors.map((p) => p.type)).toEqual(['gen'])
  })

  it('bench_edit refuses the reading ops, and bench_levels answers a refusal as an error', async () => {
    const read = await call('bench_edit', { commands: [{ op: 'get' }] })
    expect(read.isError).toBe(true)
    bench.add('gen')
    expect((await call('bench_levels', { id: 'p1' })).isError).toBe(true)
  })

  it('bench_capture records and answers with the patch that played', async () => {
    bench.add('gen')
    const { payload, isError } = await call('bench_capture', { seconds: 1 })
    expect(isError).toBe(false)
    expect(record).toHaveBeenCalledWith(1, undefined)
    expect(payload.path).toBe('/tmp/x.wav')
    expect(payload.patch.processors).toHaveLength(1)
  })
})
