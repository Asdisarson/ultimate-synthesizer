/**
 * The control surface as the Mac window has it (#98, #111): main's status
 * (the notice about the iPad on the cable, and the remembered iPads), in a
 * store of its own — it changes on a plug-in and a click, never at the
 * instrument's rate, and the iPad's page must never ask for it (`sc:surface`
 * is the Mac window's alone, and main refuses the page). Read once at start,
 * then replaced whole by each `surface` event, the last one winning. Also the
 * pure view of it: the notice's copy and buttons, and the Settings list's rows.
 */
import type {
  RememberedIpad,
  SurfaceNotice,
  SurfaceRequest,
  SurfaceStatus,
} from '../../../shared/ipc-contract.js'
import { createStore, type Store } from './store.js'

/** Null until main answers (and if it never does): no notice, nothing remembered shown. */
export type SurfaceState = SurfaceStatus | null

export const selectSurfaceNotice = (state: SurfaceState): SurfaceNotice | null =>
  state?.notice ?? null

export const selectRemembered = (state: SurfaceState): readonly RememberedIpad[] =>
  state?.remembered ?? []

export interface SurfaceStore {
  readonly store: Store<SurfaceState>
  /** Read main's status; a failed read is logged and leaves the store as it was (null). */
  load(): Promise<void>
  /** An event: the whole status, replacing the last. */
  apply(status: SurfaceStatus): void
  /** Send a request; main answers with the status after it (the event carries it too). */
  send(request: SurfaceRequest): void
}

export function createSurfaceStore(
  client: { surface(request: SurfaceRequest): Promise<SurfaceStatus> },
  log: (line: string) => void = console.error,
): SurfaceStore {
  const store = createStore<SurfaceState>(null)
  // An event that arrived before the read's answer is newer than it.
  let live = false
  const fail = (what: string, err: unknown) =>
    log(`[usyn] could not ${what}: ${err instanceof Error ? err.message : String(err)}`)
  return {
    store,
    async load() {
      try {
        const status = await client.surface({ action: 'get' })
        if (!live) store.set(status)
      } catch (err) {
        fail("read the iPad link's status", err)
      }
    },
    apply(status) {
      live = true
      store.set(status)
    },
    send(request) {
      client.surface(request).then(
        (status) => {
          // The answer is the status after the request; a later event may already have replaced it.
          if (!live) store.set(status)
        },
        (err: unknown) => fail(`send "${request.action}" to the iPad link`, err),
      )
    },
  }
}

/** A piece of the notice's sentence: plain text, the pairing code (large) or the address (selectable). */
export type NoticeSegment = string | { readonly code: string } | { readonly url: string }

export interface SurfaceAction {
  readonly key: string
  readonly label: string
  /** The request this button sends; `always` is the checkbox's state. */
  readonly request: (always: boolean) => SurfaceRequest
  /** A quiet button (Stop, Not now, Dismiss) rather than the answer asked for. */
  readonly quiet: boolean
}

export interface SurfaceNoticeView {
  /** The sentence, in pieces; `text` is the same joined. */
  readonly segments: readonly NoticeSegment[]
  readonly text: string
  /** A second line under the sentence (the first-time address, the pairing warning). */
  readonly hint: readonly NoticeSegment[] | null
  readonly hintText: string | null
  /** Shows the "Always for this iPad" checkbox. */
  readonly checkbox: boolean
  readonly actions: readonly SurfaceAction[]
  readonly tone: 'info' | 'ok' | 'warn' | 'danger'
}

export const ALWAYS_LABEL = 'Always for this iPad'
export const PAIRING_WARNING = "Only click They match if the iPad's screen shows this code."

const textOf = (segments: readonly NoticeSegment[]): string =>
  segments
    .map((part) => (typeof part === 'string' ? part : 'code' in part ? part.code : part.url))
    .join('')

const act = (
  key: string,
  label: string,
  request: SurfaceRequest | ((always: boolean) => SurfaceRequest),
  quiet = false,
): SurfaceAction => ({
  key,
  label,
  request: typeof request === 'function' ? request : () => request,
  quiet,
})

const OFF = act('off', 'Stop', { action: 'off' }, true)

/** What the notice says and offers for each state of the link. */
/**
 * Where a notice shows. One that waits for an answer (the question, the pairing
 * code, a failure) hangs under the header, beside the session pill. One that
 * only says how things stand (the link coming up, ready, the iPad in use) may
 * stay for the whole session, so it sits at the foot of the rail, where it
 * covers no control.
 */
export function surfaceNoticePlace(notice: SurfaceNotice): 'header' | 'rail' {
  return notice.kind === 'ask' || notice.kind === 'pairing' || notice.kind === 'failed'
    ? 'header'
    : 'rail'
}

export function surfaceNoticeView(notice: SurfaceNotice): SurfaceNoticeView {
  const make = (
    segments: readonly NoticeSegment[],
    tone: SurfaceNoticeView['tone'],
    actions: readonly SurfaceAction[],
    extra: { hint?: readonly NoticeSegment[]; checkbox?: boolean } = {},
  ): SurfaceNoticeView => ({
    segments,
    text: textOf(segments),
    hint: extra.hint ?? null,
    hintText: extra.hint ? textOf(extra.hint) : null,
    checkbox: extra.checkbox ?? false,
    actions,
    tone,
  })
  switch (notice.kind) {
    case 'ask':
      return make(
        ['iPad connected. Use it to control the instrument?'],
        'info',
        [
          act('yes', 'Yes', (always) => ({ action: 'yes', always })),
          act('no', 'Not now', { action: 'no' }, true),
        ],
        { checkbox: true },
      )
    case 'linking':
      return make(['Getting the link ready…'], 'info', [])
    case 'ready':
      return make(
        ['Ready. Open the bookmark on the iPad.'],
        'ok',
        [OFF],
        notice.url === null
          ? {}
          : {
              hint: [
                'First time: open ',
                { url: notice.url },
                ' in Safari on the iPad and bookmark it.',
              ],
            },
      )
    case 'pairing':
      return make(
        ['The iPad shows a code. Is it ', { code: notice.code }, '?'],
        'warn',
        [
          act('approve', 'They match', { action: 'approve', code: notice.code }),
          act('deny', "They don't", { action: 'deny', code: notice.code }, true),
        ],
        { hint: [PAIRING_WARNING] },
      )
    case 'connected':
      return make(['iPad in use'], 'ok', [OFF])
    case 'failed':
      return make([`The iPad link could not start: ${notice.reason}`], 'danger', [
        act('retry', 'Try again', { action: 'yes', always: false }),
        act('dismiss', 'Dismiss', { action: 'no' }, true),
      ])
  }
}

export interface RememberedRow {
  readonly id: string
  readonly name: string
  readonly always: boolean
  /** "today", "yesterday", "3 days ago", or the date for older ones. */
  readonly lastUsed: string
  readonly setAlways: SurfaceRequest
  readonly forget: SurfaceRequest
}

export const NO_IPADS =
  'No iPad is remembered. Plug one in with a USB cable to use it as a control surface.'

const DAY_MS = 86_400_000

/** When an iPad was last on the cable, short: relative for a week, then the date. */
export function lastUsedText(lastSeenAt: number, now: number): string {
  const days = Math.floor((startOfDay(now) - startOfDay(lastSeenAt)) / DAY_MS)
  if (days <= 0) return 'today'
  if (days === 1) return 'yesterday'
  if (days < 7) return `${days} days ago`
  return new Date(lastSeenAt).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  })
}

function startOfDay(ms: number): number {
  const date = new Date(ms)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

/** The Settings list: one row per remembered iPad, newest first. */
export function rememberedRows(list: readonly RememberedIpad[], now: number): RememberedRow[] {
  return [...list]
    .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
    .map((ipad) => ({
      id: ipad.id,
      name: ipad.name,
      always: ipad.always,
      lastUsed: lastUsedText(ipad.lastSeenAt, now),
      setAlways: { action: 'setAlways', id: ipad.id, always: !ipad.always },
      forget: { action: 'forget', id: ipad.id },
    }))
}
