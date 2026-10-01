// Fact 1b: if the -u port is already taken, does sclang fail, or silently bind another port?
// Spawns a bare sclang (no server boot) whose -u port we are holding, reads NetAddr.langPort,
// then sends one datagram back so we can see its source port. Kills only the pid it spawned.
import { spawn } from 'node:child_process'
import { createSocket } from 'node:dgram'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { alive, LOG_DIR, sleep } from './harness.mjs'

const SCLANG = '/Applications/SuperCollider.app/Contents/MacOS/sclang'
const dir = await mkdtemp(join(tmpdir(), 'usyn-research-fallback-'))
const holder = createSocket('udp4')
await new Promise((r) => holder.bind(0, '0.0.0.0', r)) // ephemeral, never 57120
const held = holder.address().port
const listener = createSocket('udp4')
await new Promise((r) => listener.bind(0, '127.0.0.1', r))
const replies = []
listener.on('message', (buf, rinfo) => replies.push({ text: buf.toString('latin1'), rinfo }))

await writeFile(
  join(dir, 'conf.yaml'),
  'includePaths: []\nexcludePaths: []\npostInlineWarnings: false\n',
)
await writeFile(
  join(dir, 'probe.scd'),
  `("LANGPORT_BOUND=" ++ NetAddr.langPort).postln;
NetAddr("127.0.0.1", ${listener.address().port}).sendMsg('/probe/langport', NetAddr.langPort);
AppClock.sched(0.5, { 0.exit; nil });
`,
)
const child = spawn(
  SCLANG,
  ['-D', '-u', String(held), '-l', join(dir, 'conf.yaml'), join(dir, 'probe.scd')],
  {
    stdio: ['ignore', 'pipe', 'pipe'],
  },
)
let stdout = ''
child.stdout.on('data', (d) => {
  stdout += d
})
child.stderr.on('data', (d) => {
  stdout += d
})
const exited = new Promise((r) => child.on('exit', r))
await Promise.race([exited, sleep(40_000)])
if (alive(child.pid)) child.kill('SIGKILL')
await sleep(300)
const lines = stdout.split('\n').filter((l) => /LANGPORT_BOUND|udp|port|bind/i.test(l))
const out = {
  heldPort: held,
  sclangDashU: held,
  sclangOutputLines: lines,
  datagramsFromSclang: replies.map((r) => ({
    text: r.text.replace(/\0/g, '·'),
    fromPort: r.rinfo.port,
  })),
  sclangStillAlive: alive(child.pid),
}
await writeFile(join(LOG_DIR, '01b-langport-fallback.json'), `${JSON.stringify(out, null, 2)}\n`)
console.log(JSON.stringify(out, null, 2))
holder.close()
listener.close()
await rm(dir, { recursive: true, force: true })
