/**
 * One ScSession in a process of its own, driven over IPC by
 * session.concurrent.integration.test.ts (#40): the other process beside the
 * test's own session, as headless MCP is beside the app. It imports the built
 * package (argv[2], dist/index.js — the test builds it first) and boots in the
 * root it is given (argv[3]), leasing its scsynth port in the dir it is given
 * (argv[4]: the parent's — the one every session there shares, never the
 * user's own). It is started with a TMPDIR and HOME of its own, and reports
 * the default lease dir it derives under them (#40 review).
 *
 *   ← { type: 'leaseDir', defaultDir }     first: defaultPortLeaseDir() here
 *   ← { type: 'ready', scsynthPort }       booted
 *   ← { type: 'nodeEnd', nodeId }          every /n_end the session takes
 *   → { type: 'eval', id, code }           ← { type: 'eval', id, ok, result }
 *   → { type: 'tone' }                     ← { type: 'tone', nodeId } once its /n_end came back
 *   → { type: 'dispose' }                  ← { type: 'disposed', postLog }, then exits
 *   ← { type: 'error', message }           the boot failed; exits 1
 *
 * The parent going away disposes the session too: no SC outlives the test.
 */
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [, , distIndex, root, portLeaseDir] = process.argv
const { ScSession } = await import(pathToFileURL(distIndex).href)
const { defaultPortLeaseDir } = await import(
  pathToFileURL(join(dirname(distIndex), 'server', 'port-lease.js')).href
)
process.send({ type: 'leaseDir', defaultDir: defaultPortLeaseDir() })

let session = null
let disposing = null
const endWaiters = new Map()

function dispose() {
  disposing ??= (session?.dispose() ?? Promise.resolve()).catch(() => {})
  return disposing
}

process.on('disconnect', () => {
  void dispose().then(() => process.exit(0))
})

process.on('message', async (msg) => {
  if (msg.type === 'eval') {
    const result = await session.eval(msg.code)
    process.send({ type: 'eval', id: msg.id, ok: result.ok, result: result.result })
  } else if (msg.type === 'tone') {
    const tone = session.playTestTone(440, 0.05)
    const ended = new Promise((resolve) => endWaiters.set(tone.nodeId, resolve))
    tone.free()
    await ended
    process.send({ type: 'tone', nodeId: tone.nodeId })
  } else if (msg.type === 'dispose') {
    const postLog = session?.postLog(500) ?? []
    await dispose()
    process.send({ type: 'disposed', postLog })
    process.disconnect()
  }
})

try {
  session = await ScSession.create(
    {
      runDir: join(root, 'run'),
      audioDir: join(root, 'audio'),
      portLeaseDir,
      bootTimeoutMs: 30_000,
    },
    (booting) => {
      session = booting // disposable from the start, should the parent go away mid-boot
      booting.on('nodeEnd', (nodeId) => {
        process.send({ type: 'nodeEnd', nodeId })
        const waiter = endWaiters.get(nodeId)
        if (waiter) {
          endWaiters.delete(nodeId)
          waiter()
        }
      })
    },
  )
  process.send({ type: 'ready', scsynthPort: session.scsynthPort })
} catch (err) {
  process.send({ type: 'error', message: err instanceof Error ? err.message : String(err) })
  process.disconnect()
  process.exitCode = 1
}
