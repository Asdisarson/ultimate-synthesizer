// THROWAWAY prototype of the Sequencer view (#125). Plain JS, no build, no network, no sound.
// Musical typing owns the keyboard: this page has no key handlers, its buttons are no tab
// stops (tabindex -1) and a press on them never moves focus (pointerdown is prevented).
'use strict'

/* ---------- Sample content: one bank, pattern A ---------- */

const NOTE_NAMES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B']
const noteName = (n) => `${NOTE_NAMES[n % 12]}${Math.floor(n / 12) - 1}`

// A division's step in sixteenths (the arp's 18 divisions: 1/1…1/32, straight, T, dotted).
function sixteenths(division) {
  const feel = division.at(-1)
  const base = { '1/1': 16, '1/2': 8, '1/4': 4, '1/8': 2, '1/16': 1, '1/32': 0.5 }[division.replace(/[Td.]$/, '')]
  return feel === 'T' ? (base * 2) / 3 : feel === '.' ? base * 1.5 : base
}

const st = (notes, p = 1, nu = 0, locks = []) => ({
  notes: notes.map(([n, v = 100, g = 1]) => ({ n, v, g })),
  p,
  nu,
  locks,
})

function steps(map) {
  const out = []
  for (const [i, s] of Object.entries(map)) out[Number(i)] = s
  return out
}

const SLICES = Array.from({ length: 16 }, (_, i) => ({
  n: 24 + i,
  label: `Slice ${i + 1}`,
}))
// The Drum's six pieces, each on the key that plays it in Kit (DRUM_KIT_MAP, octave 2).
const PIECES = [
  { n: 36, label: 'Kick' },
  { n: 38, label: 'Snare' },
  { n: 39, label: 'Clap' },
  { n: 41, label: 'Tom' },
  { n: 42, label: 'Hat' },
  { n: 46, label: 'Open' },
]

const TRACKS = [
  {
    id: 'subtractive', label: 'Subtractive', desc: 'Bass', length: 16, division: '1/16', kind: 'notes',
    steps: steps({
      0: st([[36, 112, 1.5]]),
      3: st([[36, 70, 0.5]]),
      6: st([[39, 96, 1]]),
      8: st([[36, 120, 2]], 1, 0, [['Cutoff', '1.2 kHz'], ['Resonance', '0.62']]),
      11: st([[31, 90, 1]], 1, 0.18),
      12: st([[34, 80, 0.5]]),
      14: st([[36, 100, 1]], 0.5),
    }),
  },
  {
    id: 'fm', label: 'FM', desc: 'Bells', length: 32, division: '1/8', kind: 'notes',
    steps: steps({
      0: st([[72, 90, 2]]),
      6: st([[79, 80, 1]]),
      12: st([[75, 70, 1]], 0.6),
      20: st([[84, 60, 3]], 1, 0, [['Index', '6.5']]),
      26: st([[70, 85, 1]], 0.5, -0.1),
    }),
  },
  {
    id: 'wavetable', label: 'Wavetable', desc: 'Pad', length: 64, division: '1/16', kind: 'notes',
    steps: steps({
      0: st([[48, 70, 16], [51, 70, 16], [55, 70, 16]]),
      16: st([[44, 70, 16], [48, 70, 16], [51, 70, 16]]),
      32: st([[41, 70, 16], [44, 70, 16], [48, 70, 16]]),
      48: st([[43, 70, 16], [47, 70, 16], [50, 70, 16]], 1, 0, [['Position', '0.70']]),
    }),
  },
  { id: 'additive', label: 'Additive', desc: '', length: 16, division: '1/16', kind: 'notes', steps: [] },
  {
    id: 'sampler', label: 'Sampler', desc: 'Break · 16 slices', length: 16, division: '1/16', kind: 'lanes',
    lanes: SLICES,
    steps: steps({
      0: st([[24, 120], [26, 90], [34, 70]]),
      1: st([[30, 60]], 0.6),
      2: st([[26, 80]]),
      3: st([[30, 55]], 0.6),
      4: st([[25, 110], [26, 80]]),
      5: st([[30, 60]], 0.6),
      6: st([[24, 100], [26, 80]]),
      7: st([[28, 40], [30, 50]], 1, -0.12),
      8: st([[24, 115], [26, 90]]),
      9: st([[30, 55]], 0.6),
      10: st([[24, 90], [26, 80], [31, 70]]),
      11: st([[29, 70]]),
      12: st([[25, 120], [33, 90], [26, 80]], 1, 0, [['Cutoff', '3.2 kHz'], ['Resonance', '0.40']]),
      13: st([[32, 80]]),
      14: st([[27, 90]]),
      15: st([[28, 35], [36, 60]], 0.75, 0.08),
    }),
  },
  {
    id: 'granular', label: 'Granular', desc: 'Texture', length: 8, division: '1/4', kind: 'notes', muted: true,
    steps: steps({ 0: st([[60, 80, 4]]), 4: st([[55, 80, 4]]) }),
  },
  {
    id: 'physical', label: 'Physical', desc: 'Pluck', length: 12, division: '1/16T', kind: 'notes', stripMuted: true,
    steps: steps(Object.fromEntries([60, 63, 67, 70, 72, 70, 67, 63, 60, 58, 55, 58].map((n, i) => [i, st([[n, 90 - (i % 3) * 15, 0.8]])]))),
  },
  { id: 'vowel', label: 'Vowel', desc: '', length: 16, division: '1/16', kind: 'notes', steps: [] },
  {
    id: 'drum', label: 'Drum', desc: 'Kit · six pieces', length: 16, division: '1/16', kind: 'lanes',
    lanes: PIECES,
    steps: steps({
      0: st([[36, 120], [42, 80]]),
      2: st([[42, 70]], 0.8),
      4: st([[38, 110], [39, 90], [42, 80]]),
      6: st([[46, 90]]),
      8: st([[36, 120], [42, 80]]),
      10: st([[42, 70]], 0.8),
      11: st([[36, 80]], 1, 0.12),
      12: st([[38, 110], [39, 100], [42, 80]], 1, 0, [['Punch', '0.80']]),
      14: st([[41, 90], [46, 70]]),
      15: st([[41, 80]], 0.5),
    }),
  },
  {
    id: 'organ', label: 'Organ', desc: 'Chords', length: 16, division: '1/8', kind: 'notes',
    steps: steps({
      0: st([[48, 96, 3], [51, 90, 3], [55, 90, 3], [58, 84, 3]]),
      4: st([[44, 96, 3], [48, 90, 3], [51, 90, 3], [55, 84, 3]], 1, 0, [
        ["16′", '0.8'], ["5⅓′", '0.2'], ["8′", '1.0'], ["4′", '0.6'], ["2⅔′", '0.3'], ["2′", '0.4'], ['Vibrato', '0.5'], ['Click', '0.7'],
      ]),
      8: st([[41, 96, 2.5], [44, 90, 2.5], [48, 90, 2.5], [51, 84, 2.5]], 1, -0.08),
      11: st([[43, 70, 1], [47, 70, 1], [50, 70, 1], [53, 70, 1]], 0.5),
      12: st([[36, 110, 4], [43, 100, 4], [48, 96, 4], [51, 96, 4], [55, 90, 4], [58, 90, 4], [62, 84, 4], [65, 80, 4]], 1, 0, [['Vibrato', '0.8'], ["4′", '0.9']]),
    }),
  },
  {
    id: 'fm4', label: 'FM 4', desc: 'Lead', length: 48, division: '1/16', kind: 'notes',
    steps: steps({
      0: st([[67, 100, 3]]),
      4: st([[70, 90, 2]]),
      8: st([[72, 110, 6]], 1, 0, [['Feedback', '0.40']]),
      20: st([[75, 100, 2]], 0.7),
      24: st([[74, 90, 4]], 1, -0.2),
      34: st([[70, 90, 2]]),
      40: st([[67, 110, 8]]),
    }),
  },
]

const BANK = 'ABCDEFGHIJKLMNOP'.split('')
const FILLED = new Set(['A', 'B', 'C', 'D'])
const CHAIN = [
  { p: 'A', r: 2 },
  { p: 'B', r: 1 },
  { p: 'A', r: 2 },
  { p: 'C', r: 4 },
]
const CHAIN_NOW = 2 // the second A × 2, its first time round

/* ---------- State ---------- */

const state = {
  variant: 'A',
  size: '1280',
  zoom: 'fit',
  sel: 'organ',
  page: 0,
  selStep: 12, // Organ's eight-note step: the inspector's worst case
  hoverStep: null,
  playing: true,
  record: false,
  metronome: true,
  tick: 22, // sixteenths since the pattern began
  beat: false,
}

const track = (id) => TRACKS.find((t) => t.id === id)
const stepOf = (t, i) => t.steps[i] ?? { notes: [], p: 1, nu: 0, locks: [] }
const headOf = (t) => Math.floor(state.tick / sixteenths(t.division)) % t.length
const pageSize = () => (state.size === '1600' && state.variant !== 'A' ? 32 : 16)

/* ---------- Small pieces ---------- */

const ICON = {
  mute: '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.3"><rect x="1" y="4" width="2.5" height="4" rx=".5"/><rect x="4.75" y="4" width="2.5" height="4" rx=".5"/><rect x="8.5" y="4" width="2.5" height="4" rx=".5"/><path d="M1 11 11 1"/></svg>',
  speakerOff: '<svg viewBox="0 0 10 10" fill="currentColor"><path d="M1 3.5h2l2.5-2v7L3 6.5H1z"/><path d="M6.8 3.6l2.6 2.8M9.4 3.6 6.8 6.4" stroke="currentColor" stroke-width="1.1"/></svg>',
  play: '<svg viewBox="0 0 12 12" fill="currentColor"><path d="M3 1.8v8.4L10 6z"/></svg>',
  stop: '<svg viewBox="0 0 12 12" fill="currentColor"><rect x="2.5" y="2.5" width="7" height="7" rx="1"/></svg>',
  // Not the header's Record (audio, a solid dot): notes onto a track, a dot inside a step.
  rec: '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.3"><rect x="1" y="1" width="10" height="10" rx="2.5"/><circle cx="6" cy="6" r="2.2" fill="currentColor" stroke="none"/></svg>',
  metro: '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M4 1.5h4l2 9H2z"/><path d="M6 8 9.5 2.5"/></svg>',
}

function wave(seed) {
  let d = 'M0 5'
  for (let x = 1; x <= 22; x++) {
    const a = Math.max(0.6, 4.6 * Math.exp(-x / (3 + (seed % 5))) * Math.abs(Math.sin(x * (1.3 + seed * 0.37))))
    d += ` L${x} ${5 - a} L${x} ${5 + a}`
  }
  return `<svg viewBox="0 0 22 10"><path d="${d}" stroke="var(--engine-color)" stroke-width=".8" fill="none" opacity=".75"/></svg>`
}

function mini(t) {
  return `<div class="mini" data-t="${t.id}">${cells(t)}</div>`
}

function cells(t) {
  const head = headOf(t)
  let out = ''
  for (let i = 0; i < t.length; i++) {
    const on = stepOf(t, i).notes.length > 0
    out += `<i data-s="${i}" data-on="${on}" data-head="${i === head}" data-bar="${i > 0 && i % 16 === 0}"></i>`
  }
  return out
}

function lenCtl(t) {
  return `<span class="len" title="Length: 1–64 steps"><button tabindex="-1" data-act="len" data-t="${t.id}" data-d="-1">−</button><span>${t.length}</span><button tabindex="-1" data-act="len" data-t="${t.id}" data-d="1">+</button></span>`
}

function muteCtl(t) {
  return `<button class="tmute" tabindex="-1" data-act="mute" data-t="${t.id}" aria-pressed="${!!t.muted}" title="Track mute: silences this track's steps only. Live keys on ${t.label} and its channel strip still sound.">${ICON.mute}</button>`
}

function stripOff(t, short) {
  return t.stripMuted
    ? `<span class="strip-off" title="${t.label}'s channel strip is muted in the mixer: its steps and live keys are both silent. Unmute it in the mixer.">${ICON.speakerOff}${short ? '' : 'Strip'}</span>`
    : ''
}

function nameBlock(t) {
  return `<span class="trk-name"><i class="dot"></i><span>${t.label}</span><em>${t.desc || 'empty'}</em></span>`
}

function trackRow(t, mode) {
  const sel = t.id === state.sel
  const attrs = `class="trk" data-engine="${t.id}" data-act="select" data-t="${t.id}" aria-selected="${sel}" data-muted="${!!t.muted}"`
  const ctl = `<span class="trk-ctl">${stripOff(t, mode === 'matrix')}${muteCtl(t)}${lenCtl(t)}<span class="div" title="Division">${t.division}</span></span>`
  return `<div ${attrs}>${nameBlock(t)}${ctl}${mini(t)}</div>`
}

/* ---------- The bank and the chain ---------- */

function top() {
  const pats = BANK.map((p) => {
    const state_ = p === 'A' ? 'playing' : p === 'C' ? 'queued' : ''
    return `<button class="pat" tabindex="-1" data-empty="${!FILLED.has(p)}" data-state="${state_}" data-editing="${p === 'A'}" title="Pattern ${p}${p === 'A' ? ': playing, shown in the editor' : p === 'C' ? ': next in the chain' : FILLED.has(p) ? '' : ': empty'}">${p}</button>`
  }).join('')
  const chain = CHAIN.map((c, i) =>
    `${i ? '<span class="arrow">→</span>' : ''}<button class="link" tabindex="-1" data-now="${i === CHAIN_NOW}">${c.p}<small>×${c.r}${i === CHAIN_NOW ? ' · 1' : ''}</small></button>`,
  ).join('')
  return `<div class="seq-top">
    <h2>Sequencer</h2>
    <div class="bank"><span class="cap">Bank</span>${pats}</div>
    <div class="chain"><span class="cap">Chain</span>${chain}<button class="add" tabindex="-1" title="Add a pattern to the chain">+</button></div>
    <span class="set-name">Pattern set <b>Night drive</b></span>
  </div>`
}

/* ---------- The editor ---------- */

function edHead(t) {
  const ps = pageSize()
  const pages = 64 / ps
  const used = Math.ceil(t.length / ps)
  const pageBtns = Array.from({ length: pages }, (_, i) =>
    `<button tabindex="-1" data-act="page" data-p="${i}" aria-pressed="${i === state.page}" ${i >= used ? 'disabled' : ''}>${i * ps + 1}–${i * ps + ps}</button>`,
  ).join('')
  const lanesSwitch = t.kind === 'lanes'
    ? `<span class="seg" title="${t.id === 'drum' ? 'Proposal: the same switch on the Drum (the glossary gives it to the Sampler only). ' : ''}Shows the steps as lanes or as notes; never changes how they sound."><button tabindex="-1" aria-pressed="true">Lanes</button><button tabindex="-1">Notes</button></span>`
    : ''
  return `<div class="ed-head" data-engine="${t.id}">
    ${nameBlock(t)}
    <span class="trk-ctl">${stripOff(t)}${muteCtl(t)}${lenCtl(t)}<span class="div">${t.division}</span></span>
    ${lanesSwitch}
    <span class="spacer"></span>
    <span class="cap">Page</span><span class="seg">${pageBtns}</span>
  </div>`
}

function marks(t, first) {
  const ps = pageSize()
  const head = headOf(t)
  let out = `<div class="marks" style="grid-template-columns:${first}px repeat(${ps},minmax(0,1fr))"><div>${state.page * ps + 1}–${state.page * ps + ps}</div>`
  for (let k = 0; k < ps; k++) {
    const i = state.page * ps + k
    const s = stepOf(t, i)
    let m = ''
    if (s.p < 1) m += `<span class="mk-p" title="Probability">${Math.round(s.p * 100)}</span>`
    if (s.locks.length) m += `<span class="mk-l" title="Param locks">●${s.locks.length}</span>`
    if (s.nu) m += `<span class="mk-n" title="Nudge">${s.nu < 0 ? '‹' : '›'}</span>`
    if (!m) m = k % 4 === 0 ? `${i + 1}` : '·'
    out += `<div data-s="${i}" data-beat="${k % 4 === 0}" data-sel="${i === state.selStep}" data-head="${i === head}" data-act="pick" title="Step ${i + 1}: press to keep it in the inspector">${m}</div>`
  }
  return out + '</div>'
}

function noteGrid(t) {
  const ps = pageSize()
  const p0 = state.page * ps
  const head = headOf(t)
  const LO = 24
  const HI = 95
  let keys = ''
  let lines = ''
  for (let n = HI; n >= LO; n--) {
    const black = [1, 3, 6, 8, 10].includes(n % 12)
    keys += `<div data-black="${black}" data-c="${n % 12 === 0}">${n % 12 === 0 ? noteName(n) : ''}</div>`
    lines += `<div class="row-line" style="top:${(HI - n) * 100 / (HI - LO + 1)}%" data-black="${black}" data-c="${n % 12 === 0}"></div>`
  }
  let cols = ''
  for (let k = 0; k < ps; k++) {
    const i = p0 + k
    const s = stepOf(t, i)
    cols += `<div class="col" data-s="${i}" style="left:${k * 100 / ps}%;width:${100 / ps}%" data-beat="${k % 4 === 0}" data-sel="${i === state.selStep}" data-head="${i === head}" data-p="${s.p < 1}" data-beyond="${i >= t.length}"></div>`
  }
  let notes = ''
  t.steps.forEach((s, i) => {
    if (!s) return
    for (const nt of s.notes) {
      const start = i + s.nu
      const end = start + nt.g
      if (end <= p0 || start >= p0 + ps) continue
      const l = Math.max(start, p0)
      const r = Math.min(end, p0 + ps)
      const top = (HI - nt.n) * 100 / (HI - LO + 1)
      notes += `<div class="note" style="left:calc(${(l - p0) * 100 / ps}% + 1px);width:calc(${(r - l) * 100 / ps}% - 2px);top:${top}%;opacity:${(0.45 + 0.55 * nt.v / 127).toFixed(2)}" data-lock="${s.locks.length > 0}" title=""></div>`
    }
  })
  const rows = HI - LO + 1
  return `${marks(t, 34)}
  <div class="grid-scroll" data-center="${centerNote(t)}">
    <div class="grid" style="grid-template-columns:34px minmax(0,1fr)">
      <div class="keys-col">${keys}</div>
      <div class="notes-area" data-act="grid" data-lo="${LO}" data-hi="${HI}" style="height:calc(var(--row-h) * ${rows})">${lines}${cols}${notes}</div>
    </div>
  </div>`
}

function centerNote(t) {
  const ns = t.steps.flatMap((s) => (s ? s.notes.map((x) => x.n) : []))
  if (!ns.length) return 60
  return Math.round((Math.min(...ns) + Math.max(...ns)) / 2)
}

function laneGrid(t) {
  const ps = pageSize()
  const p0 = state.page * ps
  const head = headOf(t)
  const nameW = 96
  let out = `<div class="lanes" style="grid-template-columns:${nameW}px repeat(${ps},minmax(0,1fr));grid-template-rows:repeat(${t.lanes.length},minmax(0,1fr))">`
  t.lanes.forEach((lane, li) => {
    out += `<div class="lane-name">${t.id === 'sampler' ? wave(li + 2) : ''}<span>${lane.label}</span><b>${noteName(lane.n)}</b></div>`
    for (let k = 0; k < ps; k++) {
      const i = p0 + k
      const s = stepOf(t, i)
      const hit = s.notes.find((x) => x.n === lane.n)
      out += `<div class="cell" data-act="hit" data-s="${i}" data-n="${lane.n}" data-beat="${k % 4 === 0}" data-sel="${i === state.selStep}" data-head="${i === head}" data-p="${s.p < 1}" data-beyond="${i >= t.length}">${
        hit ? `<i class="hit" data-lock="${s.locks.length > 0}" style="height:calc((100% - 4px) * ${(hit.v / 127).toFixed(2)});left:calc(3px + ${(s.nu * 100).toFixed(0)}%);right:calc(3px - ${(s.nu * 100).toFixed(0)}%)"></i>` : ''
      }</div>`
    }
  })
  return marks(t, nameW) + out + '</div>'
}

function editorBody(t) {
  return `<div class="ed-body" data-engine="${t.id}">${t.kind === 'lanes' ? laneGrid(t) : noteGrid(t)}</div>`
}

/* ---------- The step inspector ---------- */

function inspParts(t) {
  const i = state.hoverStep ?? state.selStep
  const s = stepOf(t, i)
  const laneName = (n) => t.lanes?.find((l) => l.n === n)?.label ?? noteName(n)
  const title = `<span class="insp-title">Step ${i + 1} <small>· ${state.hoverStep !== null ? 'under the pointer' : 'kept'}${i >= t.length ? ' · past the length, kept, not played' : ''}</small></span>`
  const notes = s.notes.length
    ? s.notes.map((x) => `<span class="chip"><b>${laneName(x.n)}</b>${x.v}${t.kind === 'lanes' ? '' : `<i>·</i>${x.g}`}</span>`).join('')
    : '<span class="chip chip-add">rest</span>'
  const prob = `<span class="meter"><span class="cap">Probability</span><span class="bar"><i style="width:${s.p * 100}%"></i></span><b>${Math.round(s.p * 100)} %</b></span>`
  const nl = Math.min(50, 50 + s.nu * 100)
  const nudge = `<span class="meter"><span class="cap">Nudge</span><span class="bar center"><i style="left:${nl}%;width:${Math.abs(s.nu) * 100}%"></i></span><b>${s.nu > 0 ? '+' : s.nu < 0 ? '−' : ''}${Math.abs(s.nu).toFixed(2)}</b></span>`
  const locks = s.locks.map(([k, v]) => `<span class="chip chip-lock"><b>${k}</b>${v}</span>`).join('') +
    (s.locks.length < 8 ? `<span class="chip chip-add">+ Lock</span>` : '')
  return { title, notes, prob, nudge, locks, nNotes: s.notes.length, nLocks: s.locks.length }
}

function inspector(t, layout) {
  const p = inspParts(t)
  if (layout === 'rows') {
    return `<div class="insp" data-insp="rows">
      <div class="insp-line">${p.title}${p.prob}${p.nudge}</div>
      <div class="insp-line"><span class="cap">Notes ${p.nNotes}/8 · vel${t.kind === 'lanes' ? '' : '·gate'}</span><span class="chips">${p.notes}</span></div>
      <div class="insp-line"><span class="cap">Locks ${p.nLocks}/8</span><span class="chips">${p.locks}</span></div>
    </div>`
  }
  if (layout === 'line') {
    return `<div class="insp" data-insp="line">${p.title}${p.prob}${p.nudge}<span class="cap">Notes ${p.nNotes} · vel${t.kind === 'lanes' ? '' : '·gate'}</span><span class="chips">${p.notes}</span><span class="cap">Locks ${p.nLocks}/8</span><span class="chips">${p.locks}</span></div>`
  }
  return `<div class="insp" data-insp="column">
    <div>${p.title}</div>
    <div>${p.prob}${p.nudge}</div>
    <div><span class="cap">Notes ${p.nNotes}/8 · vel${t.kind === 'lanes' ? '' : '·gate'}</span><span class="chips notes">${p.notes}</span></div>
    <div><span class="cap">Param locks ${p.nLocks}/8</span><span class="chips">${p.locks}</span></div>
  </div>`
}

/* ---------- The three variants ---------- */

function variantA() {
  const t = track(state.sel)
  return `<div class="seq" data-variant="A">${top()}
    <div class="va-body">
      <div class="va-list">
        <div class="head"><span class="cap">Tracks · ${TRACKS.length}</span><span class="cap">Mute · Length · Division</span></div>
        ${TRACKS.map((x) => trackRow(x, 'list')).join('')}
      </div>
      <div class="ed va-ed" data-engine="${t.id}">${edHead(t)}${editorBody(t)}<div data-slot="insp">${inspector(t, 'rows')}</div></div>
    </div>
  </div>`
}

function variantB() {
  const rows = TRACKS.map((x) => {
    if (x.id !== state.sel) return trackRow(x, 'stack')
    return `<div class="vb-open" data-engine="${x.id}"><div class="ed">${edHead(x)}${editorBody(x)}</div><div data-slot="insp">${inspector(x, 'line')}</div></div>`
  }).join('')
  return `<div class="seq" data-variant="B">${top()}<div class="vb-stack">${rows}</div></div>`
}

function variantC() {
  const t = track(state.sel)
  return `<div class="seq" data-variant="C">${top()}
    <div class="vc-top">
      <div class="ed" data-engine="${t.id}">${edHead(t)}${editorBody(t)}</div>
      <div class="vc-insp" data-engine="${t.id}" data-slot="insp">${inspector(t, 'column')}</div>
    </div>
    <div class="vc-matrix">${TRACKS.map((x) => trackRow(x, 'matrix')).join('')}</div>
  </div>`
}

/* ---------- The window around it ---------- */

function header() {
  return `<header class="header">
    <div class="lights"><span></span><span></span><span></span></div>
    <div class="h-start"><i class="logo-mark"></i><span class="wordmark">ultimate-synthesizer</span><span class="session-pill">Running</span></div>
    <div class="h-end">
      <span class="readouts"><span>SR <b>48 kHz</b></span><span>CPU <b>14 %</b></span></span>
      <span class="mini-scope"><svg viewBox="0 0 100 28" preserveAspectRatio="none"><path d="M0 14 Q6 4 12 14 T24 14 T36 14 T48 14 T60 14 T72 14 T84 14 T96 14" stroke="#5b9dff" fill="none" stroke-width="1"/></svg></span>
      <span class="readouts"><span>Master <b>−6.0 dB</b></span></span>
      <span class="meters"><i></i><i></i></span>
      <span class="h-divider"></span>
      <button class="btn btn-danger" tabindex="-1">Panic</button>
      <button class="btn" tabindex="-1" title="The header's Record takes the output's audio to a file"><i class="rec-dot"></i>Record</button>
      <span class="h-divider"></span>
      <button class="btn" tabindex="-1">Code</button>
      <button class="btn btn-icon" tabindex="-1">⚙</button>
    </div>
  </header>`
}

function rail() {
  const voices = { subtractive: 1, organ: 4, drum: 2, sampler: 3, wavetable: 3, fm4: 1 }
  const items = TRACKS.map((t) => `<li><button class="rail-item" tabindex="-1" data-engine="${t.id}"><i class="glyph"></i><span>${t.label}</span>${voices[t.id] ? `<span class="rail-voices">${voices[t.id]}</span>` : ''}<span class="rail-meter"><i style="width:${voices[t.id] ? 30 + voices[t.id] * 12 : 0}%"></i></span></button></li>`).join('')
  return `<nav class="rail">
    <h2 class="rail-heading">Engines</h2>
    <ul class="rail-list">${items}</ul>
    <h2 class="rail-heading rail-heading-mix">Mix</h2>
    <button class="rail-item" tabindex="-1"><i class="glyph glyph-tool"></i><span>Mixer</span></button>
    <button class="rail-item" tabindex="-1"><i class="glyph glyph-tool"></i><span>Scope</span></button>
    <button class="rail-item" tabindex="-1" aria-current="true"><i class="glyph glyph-tool"></i><span>Sequencer</span>${state.playing ? '<span class="seq-dot" title="The transport is playing"></span>' : ''}</button>
  </nav>`
}

function performStrip() {
  return `<section class="perform-strip">
    <span class="ps-caption">Perform</span>
    <div class="ps-pills">
      <span class="ps-pill"><span class="ps-label">Voice</span><span class="ps-value">Poly</span></span>
      <span class="ps-pill"><span class="ps-label">Scale</span><span class="ps-value">C minor</span></span>
      <span class="ps-pill"><span class="ps-label">Chord</span><span class="ps-value" data-quiet="true">Off</span></span>
      <span class="ps-pill"><span class="ps-label">Arp</span><span class="ps-tag">Latch</span><span class="ps-value" data-quiet="true">Off</span></span>
      <div class="ps-play">
        <span class="ps-wheel"><span class="ps-label">Bend</span><i></i></span>
        <span class="ps-wheel"><span class="ps-label">Mod</span><i></i></span>
        <span class="ps-held">C3 E♭3 G3 B♭3</span>
      </div>
    </div>
    <div class="ps-pills">
      <span class="ps-transport" title="Transport (proposal)">
        <button tabindex="-1" data-k="play" data-act="play" aria-pressed="${state.playing}" title="Play">${ICON.play}</button>
        <button tabindex="-1" data-k="stop" data-act="stop" title="Stop">${ICON.stop}</button>
        <button tabindex="-1" data-k="rec" data-act="rec" aria-pressed="${state.record}" title="Record notes onto the selected track (not audio: that is the header's Record)">${ICON.rec}</button>
        <button tabindex="-1" data-k="keep" title="Keep: write the last eight bars of live notes onto the selected track">Keep</button>
        <button tabindex="-1" data-k="metro" data-act="metro" aria-pressed="${state.metronome}" title="Metronome">${ICON.metro}</button>
      </span>
      <span class="ps-pill"><span class="ps-label">Transpose</span><span class="ps-value">0</span></span>
      <span class="ps-pill"><span class="ps-label">Clock</span><span class="ps-value">120 BPM</span><span class="ps-tag">Int</span><span class="ps-beat" data-flash="${state.beat}"></span></span>
    </div>
  </section>`
}

function keyboardStrip() {
  const whites = state.size === '1600' ? 36 : 29
  let w = ''
  for (let i = 0; i < whites; i++) {
    const lit = [14, 16, 18].includes(i)
    w += `<div class="w" data-lit="${lit}">${i % 7 === 0 ? `<span>C${2 + i / 7}</span>` : ''}</div>`
  }
  let b = ''
  for (let i = 0; i < whites - 1; i++) {
    if ([0, 1, 3, 4, 5].includes(i % 7)) b += `<div class="b" style="left:calc(${((i + 1) * 100) / whites}% - ${50 / whites * 0.6}%);width:${(100 / whites) * 0.6}%"></div>`
  }
  return `<section class="keyboard-strip">
    <div class="kb-start">
      <div class="kb-side"><div class="kb-caption-row"><span class="kb-caption">Octave</span><span class="kb-hold">Hold</span></div><div class="stepper"><b>−</b><span>C3</span><b>+</b></div></div>
      <div class="kb-side"><span class="kb-caption">Velocity</span><span class="kb-readout">100</span></div>
    </div>
    <div class="kb-keys"><div class="kb-bed">${w}${b}</div></div>
    <div class="kb-end"><span class="kb-caption">MIDI</span><div class="row"><span class="midi-status">No input</span><span class="midi-status">Linear</span></div></div>
  </section>`
}

function frame() {
  const view = { A: variantA, B: variantB, C: variantC }[state.variant]()
  return `<div class="frame" data-size="${state.size}">
    ${header()}
    <div class="workspace">${rail()}<main class="panel-area">${view}</main></div>
    ${performStrip()}
    ${keyboardStrip()}
  </div>`
}

/* ---------- Rendering, interaction, fit readout ---------- */

const NOTES = {
  A: 'A: track list left (eleven rows, each with its miniature), the selected track\'s editor right, the bank and chain on the top line. Inspector: three lines under the editor.',
  B: 'B: every track a full-width row on one stack; the selected one opens in place with its editor. Inspector: one line under it. The stack scrolls when the opened track would not fit.',
  C: 'C: the editor on top with the inspector as a column at its right; a compact matrix of all eleven tracks below, one width per step so lengths compare at a glance.',
}

function render() {
  const stage = document.querySelector('.stage')
  stage.innerHTML = frame()
  const w = state.size === '1600' ? 1600 : 1280
  const h = state.size === '1600' ? 1000 : 800
  const avail = Math.max(320, window.innerWidth - 32)
  const scale = state.zoom === 'fit' ? Math.min(1, avail / w) : 1
  stage.style.transform = `scale(${scale})`
  const box = document.querySelector('.stage-size')
  box.style.width = `${w * scale}px`
  box.style.height = `${h * scale}px`
  document.querySelector('.variant-note').textContent = NOTES[state.variant]
  for (const b of document.querySelectorAll('.proto-bar [data-set]')) {
    const [k, v] = b.dataset.set.split(':')
    b.setAttribute('aria-pressed', String(state[k] === v))
  }
  const g = stage.querySelector('.grid-scroll')
  if (g) {
    const center = Number(g.dataset.center)
    const rowH = state.size === '1600' ? 14 : 12
    g.scrollTop = (95 - center) * rowH - g.clientHeight / 2
  }
  requestAnimationFrame(measure)
}

function renderInspector() {
  const slot = document.querySelector('[data-slot="insp"]')
  if (!slot) return
  const layout = { A: 'rows', B: 'line', C: 'column' }[state.variant]
  slot.innerHTML = inspector(track(state.sel), layout)
  requestAnimationFrame(measure)
}

function over(el, axis = 'y') {
  if (!el) return null
  return axis === 'y' ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth
}

function tag(label, px, okText = 'fits', overText = 'scrolls') {
  if (px === null) return ''
  if (px <= 1) return `${label} <span class="ok">${okText}</span>`
  return `${label} <span class="over">+${px} px (${overText})</span>`
}

function measure() {
  const f = document.querySelector('.frame')
  const q = (s) => f.querySelector(s)
  const ws = q('.workspace')
  const panel = q('.panel-area')
  const parts = []
  parts.push(`frame ${f.offsetWidth}×${f.offsetHeight}: header ${q('.header').offsetHeight}, workspace ${ws.offsetHeight}, perform ${q('.perform-strip').offsetHeight}, keyboard ${q('.keyboard-strip').offsetHeight} · view ${panel.clientWidth}×${panel.clientHeight}`)
  parts.push(tag('view', over(panel), 'fits', 'OVERFLOWS the panel'))
  parts.push(tag('rail', over(q('.rail')), 'fits', 'rail scrolls'))
  const pills = [...f.querySelectorAll('.perform-strip .ps-pills')]
  const stripOver = Math.max(...pills.map((p) => over(p, 'x')))
  parts.push(tag('perform strip', stripOver, `fits (held readout ${q('.ps-held').clientWidth} px)`, 'OVERFLOWS'))
  parts.push(tag('header', over(q('.header'), 'x'), 'fits', 'OVERFLOWS'))
  parts.push(tag('top line', over(q('.seq-top'), 'x'), 'fits', 'clipped'))
  const list = q('.va-list, .vb-stack')
  if (list) parts.push(tag('track list', over(list), 'fits, no scroll', 'scrolls'))
  const matrix = q('.vc-matrix')
  if (matrix) parts.push(`matrix ${matrix.offsetHeight} px tall`)
  const col = q('.col, .cell')
  if (col) parts.push(`step ${Math.round(col.getBoundingClientRect().width / currentScale())} px wide (${pageSize()} a page)`)
  const cell = q('.cell')
  if (cell) parts.push(`lane ${Math.round(cell.getBoundingClientRect().height / currentScale())} px tall × ${track(state.sel).lanes.length}`)
  const gs = q('.grid-scroll')
  if (gs) parts.push(`note grid shows ${Math.floor(gs.clientHeight / (state.size === '1600' ? 14 : 12))} of 72 pitch rows (scrolls in pitch)`)
  const insp = q('.insp')
  if (insp) {
    const lines = [...insp.querySelectorAll('.insp-line, .chips')].concat([insp])
    const o = Math.max(...lines.map((l) => Math.max(over(l, 'x'), over(l, 'y'))))
    parts.push(tag('inspector', o, 'fits', 'clipped'))
  }
  document.querySelector('.fit-readout').innerHTML = parts.filter(Boolean).join(' · ')
}

function currentScale() {
  const m = /scale\(([\d.]+)\)/.exec(document.querySelector('.stage').style.transform)
  return m ? Number(m[1]) : 1
}

function updateHeads() {
  for (const m of document.querySelectorAll('.mini[data-t]')) {
    const h = headOf(track(m.dataset.t))
    for (const i of m.children) i.dataset.head = String(Number(i.dataset.s) === h)
  }
  const body = document.querySelector('.ed-body')
  if (body) {
    const h = headOf(track(state.sel))
    for (const el of body.querySelectorAll('[data-s]')) el.dataset.head = String(Number(el.dataset.s) === h)
  }
  const beat = document.querySelector('.ps-beat')
  if (beat) beat.dataset.flash = String(state.tick % 4 === 0)
}

// No focus moves: a press on any button in the frame or the bar keeps focus where it was.
for (const type of ['pointerdown', 'mousedown']) {
  document.addEventListener(type, (e) => {
    if (e.target.closest('button, [data-act]')) e.preventDefault()
  })
}

document.addEventListener('click', (e) => {
  const set = e.target.closest('[data-set]')
  if (set) {
    const [k, v] = set.dataset.set.split(':')
    state[k] = v
    if (k === 'sel' || k === 'variant' || k === 'size') {
      state.page = 0
      state.hoverStep = null
      state.selStep = { organ: 12, sampler: 12, drum: 12 }[state.sel] ?? 0
    }
    render()
    return
  }
  const el = e.target.closest('[data-act]')
  if (!el) return
  const act = el.dataset.act
  const t = el.dataset.t ? track(el.dataset.t) : track(state.sel)
  if (act === 'mute') {
    t.muted = !t.muted
    render()
  } else if (act === 'len') {
    t.length = Math.min(64, Math.max(1, t.length + Number(el.dataset.d)))
    render()
  } else if (act === 'select') {
    if (state.sel !== t.id) {
      state.sel = t.id
      state.page = 0
      state.selStep = 0
      state.hoverStep = null
      render()
    }
  } else if (act === 'page') {
    state.page = Number(el.dataset.p)
    render()
  } else if (act === 'pick') {
    state.selStep = Number(el.dataset.s)
    render()
  } else if (act === 'hit') {
    const i = Number(el.dataset.s)
    const n = Number(el.dataset.n)
    toggleNote(t, i, n, 1)
    state.selStep = i
    render()
  } else if (act === 'grid') {
    const r = el.getBoundingClientRect()
    const ps = pageSize()
    const k = Math.min(ps - 1, Math.floor(((e.clientX - r.left) / r.width) * ps))
    const lo = Number(el.dataset.lo)
    const hi = Number(el.dataset.hi)
    const n = hi - Math.floor(((e.clientY - r.top) / r.height) * (hi - lo + 1))
    const i = state.page * ps + k
    toggleNote(t, i, n, 1)
    state.selStep = i
    const g = document.querySelector('.grid-scroll')
    const keep = g ? g.scrollTop : 0
    render()
    const g2 = document.querySelector('.grid-scroll')
    if (g2) g2.scrollTop = keep
  } else if (act === 'play') {
    state.playing = true
    render()
  } else if (act === 'stop') {
    state.playing = false
    state.tick = 0
    render()
  } else if (act === 'rec') {
    state.record = !state.record
    render()
  } else if (act === 'metro') {
    state.metronome = !state.metronome
    render()
  }
})

function toggleNote(t, i, n, g) {
  const s = t.steps[i] ? { ...t.steps[i], notes: [...t.steps[i].notes] } : { notes: [], p: 1, nu: 0, locks: [] }
  const at = s.notes.findIndex((x) => x.n === n)
  if (at >= 0) s.notes.splice(at, 1)
  else if (s.notes.length < 8) s.notes.push({ n, v: 100, g })
  t.steps[i] = s
}

document.addEventListener('pointerover', (e) => {
  const el = e.target.closest('.ed-body [data-s]')
  const next = el ? Number(el.dataset.s) : null
  if (next !== state.hoverStep && (el || e.target.closest('.ed-body') === null)) {
    state.hoverStep = next
    renderInspector()
  }
})

// The grid's notes area is one element: hovering it reads the step from the pointer.
document.addEventListener('pointermove', (e) => {
  const area = e.target.closest?.('.notes-area')
  if (!area) return
  const r = area.getBoundingClientRect()
  const ps = pageSize()
  const k = Math.min(ps - 1, Math.max(0, Math.floor(((e.clientX - r.left) / r.width) * ps)))
  const i = state.page * ps + k
  if (i !== state.hoverStep) {
    state.hoverStep = i
    renderInspector()
  }
})

setInterval(() => {
  if (!state.playing) return
  state.tick = (state.tick + 1) % (64 * 12)
  updateHeads()
}, 125) // sixteenths at 120 BPM

window.addEventListener('resize', () => state.zoom === 'fit' && render())
render()
