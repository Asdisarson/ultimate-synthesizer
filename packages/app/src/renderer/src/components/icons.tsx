/**
 * The UI's small line icons — inline SVG on a 20 px grid, 1.5 px strokes in
 * currentColor, so they take the text colour of whatever holds them.
 */
import type { EngineId } from '@usyn/sc-core/engines'
import type { ReactNode } from 'react'

function Icon({ children, size = 20 }: { children: ReactNode; size?: number }) {
  return (
    <svg
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  )
}

const ENGINE_GLYPHS: Record<EngineId, ReactNode> = {
  // A sawtooth.
  subtractive: <path d="M2.5 14.5 L8.5 5.5 V14.5 L14.5 5.5 V14.5 L17.5 10" />,
  // A sine whose cycles tighten — the modulator at work.
  fm: (
    <path d="M2 10 Q3.75 3.5 5.5 10 T9 10 Q10 4 11 10 T13 10 Q13.6 5 14.2 10 T15.4 10 Q15.8 6 16.2 10 T17 10 L18 10" />
  ),
  // Three waves stepping back in depth.
  wavetable: (
    <>
      <path d="M2 15.5 Q4.5 10 7 15.5 T12 15.5" />
      <path d="M5 11.5 Q7.5 6 10 11.5 T15 11.5" opacity={0.7} />
      <path d="M8 7.5 Q10.5 2 13 7.5 T18 7.5" opacity={0.45} />
    </>
  ),
  // A harmonic spectrum.
  additive: <path d="M4 16.5 V4.5 M7.5 16.5 V8 M11 16.5 V10.5 M14.5 16.5 V12.5 M18 16.5 V14" />,
  // A recorded waveform.
  sampler: (
    <path d="M2.5 10 V10 M5 8 V12 M7.5 5 V15 M10 7 V13 M12.5 3.5 V16.5 M15 8.5 V11.5 M17.5 9.5 V10.5" />
  ),
  // Scattered grains.
  granular: (
    <>
      <circle cx="4" cy="12" r="1.2" />
      <circle cx="7.5" cy="6.5" r="1.2" />
      <circle cx="9.5" cy="13.5" r="1.2" />
      <circle cx="12.5" cy="9" r="1.2" />
      <circle cx="15.5" cy="5" r="1.2" />
      <circle cx="16.5" cy="14" r="1.2" />
    </>
  ),
  // A plucked string between two bridges.
  physical: (
    <>
      <path d="M3 13 Q10 4 17 13" />
      <path d="M2 13 H4 M16 13 H18" />
    </>
  ),
  // Four operators: a stack of three feeding one.
  fm4: (
    <>
      <rect x="3" y="3" width="5" height="5" rx="1" />
      <rect x="12" y="3" width="5" height="5" rx="1" />
      <rect x="3" y="12" width="5" height="5" rx="1" />
      <rect x="12" y="12" width="5" height="5" rx="1" />
      <path d="M8 5.5 H12 M14.5 8 V12 M12 14.5 H8" />
    </>
  ),
  // Drawbars pulled out to different lengths.
  organ: <path d="M4 4 V13 M7 4 V9 M10 4 V15 M13 4 V7 M16 4 V11 M2.5 4 H17.5" />,
  // A drum from the side, two sticks over it.
  drum: (
    <>
      <path d="M4 9.5 H16 V15 Q10 17.5 4 15 Z" />
      <path d="M6 3 L9.5 7 M14 3 L10.5 7" />
    </>
  ),
  // An open mouth: three formant peaks over one line.
  vowel: (
    <>
      <path d="M2 15.5 Q4 15.5 5 9 Q6 15.5 8.5 15.5 Q10 15.5 11 5 Q12 15.5 13.5 15.5 Q14.5 15.5 15.5 11 Q16.5 15.5 18 15.5" />
    </>
  ),
}

export function EngineGlyph({ engine }: { engine: EngineId }) {
  return <Icon>{ENGINE_GLYPHS[engine]}</Icon>
}

export function PowerIcon() {
  return (
    <Icon size={16}>
      <path d="M10 3 V9.5" />
      <path d="M6 5.5 A6 6 0 1 0 14 5.5" />
    </Icon>
  )
}

export function StopIcon() {
  return (
    <Icon size={16}>
      <rect x="5" y="5" width="10" height="10" rx="1.5" />
    </Icon>
  )
}

export function CodeIcon() {
  return (
    <Icon size={16}>
      <path d="M7 6 L3 10 L7 14 M13 6 L17 10 L13 14" />
    </Icon>
  )
}

/** Settings: three sliders. */
export function SlidersIcon() {
  return (
    <Icon size={18}>
      <path d="M3 5.5 H9 M13 5.5 H17 M3 10 H5 M9 10 H17 M3 14.5 H11 M15 14.5 H17" />
      <circle cx="11" cy="5.5" r="2" />
      <circle cx="7" cy="10" r="2" />
      <circle cx="13" cy="14.5" r="2" />
    </Icon>
  )
}

/** Three faders at different heights: the mixer. */
export function MixerIcon() {
  return (
    <Icon size={18}>
      <path d="M5 3 V17 M10 3 V17 M15 3 V17" />
      <rect x="3" y="10.5" width="4" height="3" rx="0.8" fill="currentColor" stroke="none" />
      <rect x="8" y="5.5" width="4" height="3" rx="0.8" fill="currentColor" stroke="none" />
      <rect x="13" y="12.5" width="4" height="3" rx="0.8" fill="currentColor" stroke="none" />
    </Icon>
  )
}

/** A wave on a baseline: the Scope view. */
export function ScopeIcon() {
  return (
    <Icon size={18}>
      <path d="M2.5 10 H4 C5.4 10 5.6 4 7 4 S8.6 16 10 16 S11.6 6.5 13 6.5 S14.6 10 16 10 H17.5" />
    </Icon>
  )
}

/** Three boxes in a row, joined: the Bench's chain. */
export function BenchIcon() {
  return (
    <Icon size={18}>
      <rect x="2" y="7" width="4" height="6" rx="1" />
      <rect x="8" y="7" width="4" height="6" rx="1" />
      <rect x="14" y="7" width="4" height="6" rx="1" />
      <path d="M6 10 H8 M12 10 H14" />
    </Icon>
  )
}

/** Four steps of a pattern, two lit: the Sequencer view. */
export function SequencerIcon() {
  return (
    <Icon size={18}>
      <rect x="2.5" y="7" width="3" height="6" rx="0.8" fill="currentColor" stroke="none" />
      <rect x="6.8" y="7" width="3" height="6" rx="0.8" />
      <rect x="11.1" y="7" width="3" height="6" rx="0.8" fill="currentColor" stroke="none" />
      <rect x="15.4" y="7" width="3" height="6" rx="0.8" />
    </Icon>
  )
}

/** A triangle: the transport's play. */
export function PlayIcon() {
  return (
    <Icon size={12}>
      <path d="M6 4 L16 10 L6 16 Z" fill="currentColor" />
    </Icon>
  )
}

/** A square: the transport's stop. */
export function TransportStopIcon() {
  return (
    <Icon size={12}>
      <rect x="5" y="5" width="10" height="10" rx="1.5" fill="currentColor" />
    </Icon>
  )
}

/** A dot in a rounded step: the sequencer's record (the header's is a solid dot: that records audio). */
export function StepRecordIcon() {
  return (
    <Icon size={12}>
      <rect x="2.5" y="4.5" width="15" height="11" rx="3" />
      <circle cx="10" cy="10" r="2.6" fill="currentColor" stroke="none" />
    </Icon>
  )
}

/** An arrow into a tray: Keep. */
export function KeepIcon() {
  return (
    <Icon size={12}>
      <path d="M10 3 V12 M6.5 8.5 L10 12 L13.5 8.5 M3.5 13.5 V16 H16.5 V13.5" />
    </Icon>
  )
}

/** A metronome's arm in its case. */
export function MetronomeIcon() {
  return (
    <Icon size={12}>
      <path d="M7 17 H13 L11.6 4 H8.4 Z" />
      <path d="M10 14 L13.5 6.5" />
    </Icon>
  )
}

/** A step with a bar through it: a track's mute (steps only). */
export function StepMuteIcon() {
  return (
    <Icon size={12}>
      <rect x="2.5" y="5.5" width="15" height="9" rx="2.5" />
      <path d="M4 16 L16 4" />
    </Icon>
  )
}

/** A speaker with a bar: the mixer's strip is muted. */
export function StripOffIcon() {
  return (
    <Icon size={10}>
      <path d="M3 8 H6 L10 4.5 V15.5 L6 12 H3 Z" />
      <path d="M13 7 L17 13 M17 7 L13 13" />
    </Icon>
  )
}

/** Two sheets: copy. A sheet on a board: paste. */
export function CopyIcon() {
  return (
    <Icon size={12}>
      <rect x="7" y="7" width="9" height="10" rx="1.5" />
      <path d="M5 13 H4.5 A1.5 1.5 0 0 1 3 11.5 V4.5 A1.5 1.5 0 0 1 4.5 3 H11 A1.5 1.5 0 0 1 12.5 4.5 V5" />
    </Icon>
  )
}

export function PasteIcon() {
  return (
    <Icon size={12}>
      <rect x="4" y="4.5" width="12" height="13" rx="1.5" />
      <path d="M7.5 4.5 V3.5 H12.5 V4.5" />
      <path d="M7 10 H13 M7 13 H11" />
    </Icon>
  )
}

/** A curved arrow back, and its mirror forward. */
export function UndoIcon() {
  return (
    <Icon size={14}>
      <path d="M7 5 L3.5 8.5 L7 12" />
      <path d="M4 8.5 H11.5 A4.5 4.5 0 0 1 11.5 17.5 H8" />
    </Icon>
  )
}

export function RedoIcon() {
  return (
    <Icon size={14}>
      <path d="M13 5 L16.5 8.5 L13 12" />
      <path d="M16 8.5 H8.5 A4.5 4.5 0 0 0 8.5 17.5 H12" />
    </Icon>
  )
}

/** Three lines with their bullets: a list to browse. */
export function ListIcon() {
  return (
    <Icon size={16}>
      <path d="M7 5.5 H16 M7 10 H16 M7 14.5 H16" />
      <path d="M3.5 5.5 H4 M3.5 10 H4 M3.5 14.5 H4" />
    </Icon>
  )
}

export function CloseIcon() {
  return (
    <Icon size={16}>
      <path d="M5 5 L15 15 M15 5 L5 15" />
    </Icon>
  )
}

/** A padlock, shut or open: a group locked against rolls, or not (#142). */
export function LockIcon({ open = false }: { open?: boolean }) {
  return (
    <Icon size={14}>
      <rect x="5" y="9" width="10" height="7" rx="1.5" />
      <path
        d={open ? 'M7.5 9 V6.5 a2.5 2.5 0 0 1 4.6 -1.3' : 'M7.5 9 V6.5 a2.5 2.5 0 0 1 5 0 V9'}
      />
    </Icon>
  )
}

export function ChevronIcon() {
  return (
    <Icon size={14}>
      <path d="M6 8 L10 12 L14 8" />
    </Icon>
  )
}

export function ModWheelIcon() {
  return (
    <Icon size={16}>
      <rect x="6" y="2.5" width="8" height="15" rx="3" />
      <path d="M8.5 7 H11.5 M8.5 10 H11.5 M8.5 13 H11.5" />
    </Icon>
  )
}

/** The mod-wheel ring as it appears on the target knob: a hairline reach and a dot. */
export function ModRingIcon() {
  return (
    <Icon size={16}>
      <circle cx="10" cy="10" r="3.5" />
      <path d="M4.7 15.3 A7.5 7.5 0 0 1 15.3 4.7" strokeWidth={1} opacity={0.6} />
      <circle cx="6.25" cy="3.5" r="1.6" fill="currentColor" stroke="none" />
    </Icon>
  )
}

/** The wordmark's mark: a knob at three o'clock. */
export function LogoMark() {
  return (
    <svg className="logo-mark" width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
      <path
        d="M4.7 15.3 A7.5 7.5 0 1 1 15.3 15.3"
        fill="none"
        stroke="var(--border-strong)"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <path
        d="M4.7 15.3 A7.5 7.5 0 1 1 17.5 10"
        fill="none"
        stroke="var(--accent)"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <path d="M10 10 L14 10" stroke="var(--text-primary)" strokeWidth="2" strokeLinecap="round" />
    </svg>
  )
}
