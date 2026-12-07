import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { BENCH_MODULES, type BenchResult, benchCommandSchema } from '@usyn/sc-core'
import { z } from 'zod'
import type { BackendManager } from './backend-manager.js'
import { fail, ok } from './tool-result.js'

/** The most commands one `bench_edit` runs. */
const MAX_COMMANDS = 64

const CATALOG = Object.values(BENCH_MODULES)
  .map((module) => {
    const params = module.params.map((p) => `${p.id} ${p.min}..${p.max}`).join(', ')
    return `${module.type} (${module.kind}): ${module.about}${params ? ` Params: ${params}.` : ''}`
  })
  .join(' ')

const COMMANDS =
  'add { type, at?, params? } (answers the new id) · remove { id } · move { id, index } · ' +
  'set { id, params } · bypass { id, on } · level { level 0..2 } · ' +
  'connect { from: modulator id, to: { module, param }, depth? -2..2 of the param’s range } (answers the connection id; module is a processor, or another modulator whose own connections are then each moved on their own; a loop is refused) · ' +
  'disconnect { id } · depth { id, depth } · trigger { id } (a peak, or a player with loop at 0: it plays once) · ' +
  'store { id, slot 0..7 } · recall { id, slot, morph? seconds } · randomize { id, amount? 0..1, morph? } · lock { id, param, on } · ' +
  'sample { id, path | null } (a player’s file, absolute; null = SuperCollider’s bundled sample) · ' +
  'record { id, seconds 0.1..30, source? "bench" | an engine id } (a player records what reaches it on the Bench’s bus, or that engine, then plays the recording; answers when it is done; needs SC running; the recording lasts until SC restarts) · load { patch } · ' +
  'save { name } (the patch as a file of that name, replacing one) · open { name } (replace the patch with that file) · deletePatch { name }'

/**
 * The `bench_*` tools (#233): the Bench, a chain of processors beside the
 * engines, with modulators that move any processor param. App mode relays to
 * the app's Bench; headless keeps one of its own. The working patch and the
 * named ones are files in the support dir (#234).
 */
export function registerBenchTools(server: McpServer, manager: BackendManager): void {
  server.registerTool(
    'bench_state',
    {
      title: 'The Bench',
      description: `The Bench's patch: the processors in chain order (id, type, params, bypass, snapshots, locks), the modulators, the connections (from a modulator to a processor's param, with a depth) and the level into the mix; with it, the name the patch was last opened or saved under and the saved patches' names. The patch is kept as it stands between sessions. The Bench is a second instrument beside the engines: sound runs left to right through the chain and joins the mix before the returns and the master. Modules: ${CATALOG} Works with SC off; never boots it.`,
      inputSchema: {},
    },
    async () => {
      try {
        const backend = await manager.engineBackend({ ensure: false })
        return ok({ mode: backend.mode, ...(await backend.bench({ op: 'get' })) })
      } catch (err) {
        return fail(err)
      }
    },
  )

  server.registerTool(
    'bench_edit',
    {
      title: 'Edit the Bench',
      description: `Run Bench commands in order (1–${MAX_COMMANDS}), so a whole patch can be built in one call. Each is { op, … }: ${COMMANDS}. Every command's shape is checked before any runs; a command that then fails (an unknown id, a param the module lacks) stops the run there, with the ones before it standing, and the answer says which. Answers with the ids made (in order, null for commands that make none) and the patch after. Every connection moves on its own, and several on one param add up. A modulated param's value is its centre. Works with SC off (the patch sounds once SC is up); never boots it. Hear it with bench_capture.`,
      inputSchema: {
        commands: z.array(z.unknown()).min(1).max(MAX_COMMANDS),
      },
    },
    async ({ commands }) => {
      try {
        // Checked whole, strictly, before anything changes (the backend checks each again).
        const checked = commands.map((command, index) => {
          const parsed = benchCommandSchema.safeParse(command)
          if (!parsed.success) {
            throw new Error(`command ${index}: ${parsed.error.issues[0]?.message ?? 'invalid'}`)
          }
          if (parsed.data.op === 'get' || parsed.data.op === 'levels') {
            throw new Error(
              `command ${index}: '${parsed.data.op}' reads; use bench_state or bench_levels`,
            )
          }
          return parsed.data
        })
        const backend = await manager.engineBackend({ ensure: false })
        const ids: (string | null)[] = []
        let last: BenchResult | null = null
        for (const [index, command] of checked.entries()) {
          try {
            last = await backend.bench(command)
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err)
            throw new Error(
              `command ${index} (${command.op}) failed: ${reason}; the ${index} before it stand`,
            )
          }
          ids.push(last.id ?? null)
        }
        return ok({
          mode: backend.mode,
          ids,
          patch: last?.patch,
          ...(last?.name !== undefined ? { name: last.name } : {}),
          ...(last?.patches ? { patches: last.patches } : {}),
        })
      } catch (err) {
        return fail(err)
      }
    },
  )

  server.registerTool(
    'bench_levels',
    {
      title: 'What a visualizer hears',
      description:
        'The peak and RMS (linear, left and right) a viz processor hears at its place in the chain. Needs SC running and the viz in the patch; never boots SC.',
      inputSchema: { id: z.string().min(1).max(32).describe('the viz processor’s id') },
    },
    async ({ id }) => {
      try {
        const backend = await manager.engineBackend({ ensure: false })
        const result = await backend.bench({ op: 'levels', id })
        return ok({ mode: backend.mode, levels: result.levels })
      } catch (err) {
        return fail(err)
      }
    },
  )

  server.registerTool(
    'bench_capture',
    {
      title: 'Hear the Bench',
      description:
        'Record the master output for N seconds (0.1–60) while the Bench plays and return the file path plus analysis (peak/RMS dB, silence, rough pitch, spectral summary), with the patch that was playing. Boots SC if it is off. The recording is the whole mix: silence the engines (or play nothing) to hear the Bench alone.',
      inputSchema: {
        seconds: z.number().min(0.1).max(60),
        name: z.string().max(120).optional().describe('file name (default rec-<timestamp>.wav)'),
      },
    },
    async ({ seconds, name }) => {
      try {
        const backend = await manager.resolve({ ensure: true })
        if (!backend) return fail(new Error('could not resolve a backend'))
        const { patch } = await backend.bench({ op: 'get' })
        const recording = await backend.record(seconds, name)
        return ok({ mode: backend.mode, ...recording, patch })
      } catch (err) {
        return fail(err)
      }
    },
  )
}
