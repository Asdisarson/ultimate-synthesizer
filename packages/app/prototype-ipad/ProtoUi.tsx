/**
 * PROTOTYPE (#101, throwaway): what sits around the real window on the iPad —
 * the options switcher (bottom right, plainly not part of the design), the
 * connection screens, and the Learn button of the "learn mode" option.
 */
import { useEffect, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { link } from './bridge.js'
import { OPTIONS, type OptionKey, type Options, proto } from './touch.js'

const useOptions = (): Options => useSyncExternalStore(proto.subscribe, proto.get)

const GROUPS: readonly { title: string; rows: readonly { key: OptionKey; label: string }[] }[] = [
  { title: '1. Layout', rows: [{ key: 'layout', label: 'Layout' }] },
  {
    title: '2. Knobs and faders',
    rows: [
      { key: 'travel', label: 'Drag for full range' },
      { key: 'fine', label: 'Fine adjustment' },
      { key: 'doubleTap', label: 'Double-tap resets' },
    ],
  },
  { title: '3. MIDI learn', rows: [{ key: 'learn', label: 'Opened by' }] },
  {
    title: '4. Connection',
    rows: [
      { key: 'conn', label: 'State' },
      { key: 'connStyle', label: 'Shown as' },
    ],
  },
]

const NAMES: Partial<Record<string, string>> = {
  mac: 'As on the Mac',
  reflow: 'Reflow',
  large: 'Reflow, large',
  '200': 'Short',
  '320': 'Medium',
  '480': 'Long',
  off: 'Off',
  on: 'On',
  sideways: 'Slide sideways',
  second: 'Second finger',
  slow: 'Slow drag',
  hold: 'Touch and hold',
  mode: 'Learn button',
  hidden: 'Hidden',
  dimmed: 'Dimmed',
  keys: 'Hidden, keys shown',
  live: 'Real',
  waiting: 'Looking for the Mac',
  approval: 'Asking on the Mac',
  connected: 'Connected',
  closed: 'Mac app closed',
  cover: 'Full screen',
  banner: 'Bar on top',
  card: 'Card',
}
// "mac" means two things: the layout as on the Mac, and MIDI learn left to the Mac.
const nameOf = (key: OptionKey, value: string): string =>
  key === 'learn' && value === 'mac' ? 'Only on the Mac' : (NAMES[value] ?? value)

export function ProtoSwitcher() {
  const options = useOptions()
  const [open, setOpen] = useState(false)
  return (
    <div className="proto-sheet" data-open={open} data-typing-zone>
      {open && (
        <div className="proto-panel">
          {GROUPS.map((group) => (
            <section key={group.title} className="proto-group">
              <h2>{group.title}</h2>
              {group.rows.map(({ key, label }) => (
                <div key={key} className="proto-row">
                  <span>{label}</span>
                  <div className="proto-choices">
                    {OPTIONS[key].map((value) => (
                      <button
                        key={value}
                        type="button"
                        data-on={options[key] === value}
                        onClick={() => proto.set(key, value as never)}
                      >
                        {nameOf(key, value)}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </section>
          ))}
          <p className="proto-note">
            {window.innerWidth} × {window.innerHeight} · a prototype: nothing here reaches the real
            instrument
          </p>
        </div>
      )}
      <button type="button" className="proto-toggle" onClick={() => setOpen(!open)}>
        {open ? 'Close' : 'Prototype options'}
      </button>
    </div>
  )
}

/** learn=mode: a Learn button in the header; the next knob or fader touched opens its menu. */
export function LearnButton() {
  const options = useOptions()
  const armed = useSyncExternalStore(proto.subscribe, proto.learnArmed)
  const [slot, setSlot] = useState<Element | null>(null)
  useEffect(() => setSlot(document.querySelector('.header-group')), [])
  if (options.learn !== 'mode' || !slot) return null
  return createPortal(
    <button
      type="button"
      className="button proto-learn"
      aria-pressed={armed}
      onClick={() => proto.armLearn(!armed)}
    >
      {armed ? 'Touch a knob…' : 'Learn MIDI'}
    </button>,
    slot,
  )
}

type Conn = 'waiting' | 'approval' | 'connected' | 'closed'

const COPY: Record<Exclude<Conn, 'connected'>, { title: string; body: string }> = {
  waiting: {
    title: 'Looking for the Mac',
    body: 'Plug the cable into the Mac and open ultimate-synthesizer there. After plugging in, the link takes about 20 seconds to come up. This page connects by itself.',
  },
  approval: {
    title: 'Answer on the Mac',
    body: 'The Mac is asking whether to use this iPad. Choose Yes there, and the instrument appears here.',
  },
  closed: {
    title: 'The Mac app is closed',
    body: 'Open ultimate-synthesizer on the Mac. This page connects again by itself; nothing you set is lost.',
  },
}

/** The cable between the two machines: the one drawing these screens carry. */
function CableMark({ state }: { state: Conn }) {
  return (
    <svg className="conn-mark" data-state={state} viewBox="0 0 260 72" aria-hidden="true">
      <rect className="conn-device" x="2" y="12" width="62" height="48" rx="7" />
      <rect className="conn-screen" x="8" y="18" width="50" height="36" rx="3" />
      <path className="conn-cable" d="M64 36 C 100 36, 100 52, 130 52 S 160 36, 190 36" />
      <rect className="conn-device" x="190" y="8" width="68" height="44" rx="5" />
      <rect className="conn-screen" x="195" y="13" width="58" height="34" rx="2" />
      <path className="conn-device" d="M180 58 h88 l-5 6 h-78 z" />
      <circle className="conn-dot" cx="224" cy="30" r="5" />
    </svg>
  )
}

export function ConnectionLayer() {
  const options = useOptions()
  const up = useSyncExternalStore(
    (callback) => {
      link.onChange(callback)
      return () => {}
    },
    () => link.up(),
  )
  // Real: the event stream is the link. It came back after a drop: mirror afresh.
  const [wasUp, setWasUp] = useState(false)
  const [dropped, setDropped] = useState(false)
  useEffect(() => {
    if (up && dropped) location.reload()
    else if (up) setWasUp(true)
    else if (wasUp) setDropped(true)
  }, [up, wasUp, dropped])
  const state: Conn = options.conn === 'live' ? (up ? 'connected' : 'waiting') : options.conn

  const [toast, setToast] = useState(false)
  useEffect(() => {
    if (state !== 'connected') return
    setToast(true)
    const timer = setTimeout(() => setToast(false), 2600)
    return () => clearTimeout(timer)
  }, [state])

  useEffect(() => {
    document.documentElement.dataset.link = state
  }, [state])

  if (state === 'connected') {
    return toast ? (
      <div className="conn-toast" role="status">
        <span className="conn-toast-dot" />
        Connected to borg
      </div>
    ) : null
  }
  const copy = COPY[state]
  return (
    <div className="conn" data-style={options.connStyle} data-state={state} role="status">
      <div className="conn-body">
        <CableMark state={state} />
        <div className="conn-text">
          <h1>{copy.title}</h1>
          <p>{copy.body}</p>
        </div>
      </div>
    </div>
  )
}
