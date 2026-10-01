import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { BackendManager } from './backend-manager.js'
import { registerTools } from './tools.js'

/** Mono 16-bit PCM WAV. */
function encodeWav(samples: Float32Array, sampleRate: number): Uint8Array {
  const buf = new Uint8Array(44 + samples.length * 2)
  const view = new DataView(buf.buffer)
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) buf[offset + i] = text.charCodeAt(i)
  }
  ascii(0, 'RIFF')
  view.setUint32(4, 36 + samples.length * 2, true)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  ascii(36, 'data')
  view.setUint32(40, samples.length * 2, true)
  samples.forEach((value, i) => {
    view.setInt16(44 + i * 2, Math.round(value * 32767), true)
  })
  return buf
}

let dir: string
let wavPath: string
let client: Client

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-tools-'))
  wavPath = join(dir, 'sine-1k.wav')
  const sampleRate = 48_000
  const tone = Float32Array.from(
    { length: sampleRate },
    (_, i) => 0.3 * Math.sin((2 * Math.PI * 1000 * i) / sampleRate),
  )
  await writeFile(wavPath, encodeWav(tone, sampleRate))

  // sc_analyze_wav never touches SC, so it needs no backend.
  const server = new McpServer({ name: 'usyn-test', version: '0.0.0' })
  registerTools(server, {} as BackendManager)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  client = new Client({ name: 'usyn-tools-test', version: '0.0.0' })
  await client.connect(clientTransport)
})

afterAll(async () => {
  await client?.close()
  await rm(dir, { recursive: true, force: true })
})

async function analyze(args: Record<string, unknown>) {
  const result = await client.callTool({ name: 'sc_analyze_wav', arguments: args })
  const text = (result.content as { type: string; text: string }[])[0]?.text ?? ''
  // Schema rejections come back from the SDK as plain "MCP error …" text, not JSON.
  if (result.isError === true) return { isError: true, payload: undefined, text }
  return { isError: false, payload: JSON.parse(text), text }
}

describe('sc_analyze_wav', () => {
  it('returns the spectral summary, with harmonicity from the given note f0', async () => {
    const { isError, payload } = await analyze({ path: wavPath, f0Hz: 1000 })
    expect(isError).toBe(false)
    expect(payload.spectrum.centroidHz).toBeGreaterThan(990)
    expect(payload.spectrum.centroidHz).toBeLessThan(1010)
    expect(payload.spectrum.harmonicity).toBeGreaterThan(0.95)
  })

  it('leaves harmonicity null when no f0 is given', async () => {
    const { payload } = await analyze({ path: wavPath })
    expect(payload.spectrum.harmonicity).toBeNull()
    expect(payload.spectrum.flatness).toBeLessThan(0.01)
  })

  it('rejects a non-positive f0', async () => {
    const { isError, text } = await analyze({ path: wavPath, f0Hz: 0 })
    expect(isError).toBe(true)
    expect(text).toMatch(/f0Hz/)
  })
})
