#!/usr/bin/env node
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
/**
 * End-to-end smoke test: spawns the MCP server over stdio exactly the way
 * Claude Code does, then drives the headless loop: status → boot → eval →
 * play-and-capture → analyze → quit. Exits non-zero on any failed expectation.
 *
 * Run: npm run build && npm run smoke
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
let failures = 0

function check(label, condition, detail) {
  const mark = condition ? 'ok ' : 'FAIL'
  console.log(`[smoke] ${mark} ${label}${detail ? ` — ${detail}` : ''}`)
  if (!condition) failures += 1
}

function payload(result) {
  const text = result.content?.[0]?.text
  try {
    return JSON.parse(text ?? '{}')
  } catch {
    return { raw: text }
  }
}

const transport = new StdioClientTransport({
  command: 'node',
  args: [join(repoRoot, 'packages/mcp/dist/index.js')],
  stderr: 'inherit',
})
const client = new Client({ name: 'usyn-smoke', version: '0.0.0' })
await client.connect(transport)

const tools = await client.listTools()
check('tool list has the Phase 1 surface', tools.tools.length >= 11, `${tools.tools.length} tools`)

const status = payload(await client.callTool({ name: 'sc_status', arguments: {} }))
check(
  'sc_status without SC reports off and does not boot',
  status.sessionState === 'off',
  JSON.stringify(status),
)

const boot = payload(await client.callTool({ name: 'sc_boot', arguments: {} }))
check(
  'sc_boot reaches ready (headless)',
  boot.mode === 'headless' && boot.sessionState === 'ready',
  JSON.stringify(boot).slice(0, 120),
)

const evalResult = payload(await client.callTool({ name: 'sc_eval', arguments: { code: '1 + 1' } }))
check(
  'sc_eval 1+1 → 2',
  evalResult.ok === true && evalResult.result === '2',
  JSON.stringify(evalResult),
)

const bad = payload(await client.callTool({ name: 'sc_eval', arguments: { code: '1 +' } }))
check('sc_eval surfaces syntax errors', bad.ok === false, JSON.stringify(bad).slice(0, 120))

const capture = payload(
  await client.callTool({
    name: 'sc_play_and_capture',
    arguments: { code: '{ SinOsc.ar(440, 0, 0.3) ! 2 }.play', seconds: 2 },
  }),
)
const rmsDb = capture.recording?.analysis?.rmsDb
const f0 = capture.recording?.analysis?.f0Hz
check(
  'sc_play_and_capture hears the tone',
  typeof rmsDb === 'number' && rmsDb > -40,
  `rms ${rmsDb} dB`,
)
check('analysis pitch ≈ 440 Hz', typeof f0 === 'number' && Math.abs(f0 - 440) < 5, `f0 ${f0}`)

const log = payload(await client.callTool({ name: 'sc_post_log', arguments: { lines: 50 } }))
check(
  'sc_post_log returns lines',
  Array.isArray(log.lines) && log.lines.length > 0,
  `${log.lines?.length} lines`,
)

const appState = payload(await client.callTool({ name: 'app_get_state', arguments: {} }))
check(
  'app_get_state fails cleanly without the app',
  typeof appState.error === 'string' && appState.error.includes('APP_NOT_RUNNING'),
)

const quit = payload(await client.callTool({ name: 'sc_quit', arguments: {} }))
check('sc_quit shuts headless down', quit.sessionState === 'off', JSON.stringify(quit))

await client.close()
console.log(failures === 0 ? '[smoke] ALL GREEN' : `[smoke] ${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
