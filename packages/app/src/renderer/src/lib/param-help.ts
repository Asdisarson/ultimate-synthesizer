/**
 * One line on what each control does to the sound (#223): the knob's tooltip
 * and the panel's status line. Keyed by param id, with an engine's own words
 * where the same id means something else there. Every param of every engine
 * has one (`param-help.test.ts`); a new param needs a line here.
 */
import type { EngineId, ParamDef } from '@usyn/sc-core/engines'

const HELP: Readonly<Record<string, string>> = {
  // Subtractive and the shared oscillator and filter words
  shape: 'Morphs the oscillator from a saw toward a pulse',
  pw: 'How wide the pulse is: 50% is a square, the ends are thin and nasal',
  detune: 'Spreads the stacked oscillators apart in pitch, for thickness',
  unison: 'How many copies of the oscillator sound at once',
  spread: 'Places the copies across the stereo field',
  sub: 'Adds a tone an octave below',
  noise: 'Mixes in noise',
  sync: 'Hard sync: the oscillator restarts with every cycle of the note',
  syncRatio:
    'How much faster the synced oscillator runs than the note: higher is brighter and more vocal',
  syncEnv: 'How far the envelope sweeps the sync ratio up',
  cutoff: 'Where the filter starts cutting the highs',
  res: 'Emphasis at the cutoff: a peak that whistles when turned up',
  envAmt: 'How far the envelope opens (or, below zero, closes) the filter',
  keyTrack: 'How much higher notes open the filter',
  // The envelope and the output
  attack: 'How long a note takes to reach full level',
  decay: 'How long it takes to fall from the peak to the sustain level',
  sustain: 'The level a held note settles at',
  release: 'How long a note takes to fade once the key is let go',
  level: "The engine's output level",
  slew: 'How long a knob move takes to reach the sound: short hides the steps of a controller, long turns a move into a glide',
  // FM
  ratio:
    "The modulator's pitch as a multiple of the note: whole numbers are harmonic, between them bell-like",
  feedback: 'Feeds the operator back into itself: from a sine toward a saw, then noise',
  index: 'How hard the modulator bends the carrier: more is brighter',
  indexEnv: 'How much of the index dies away after the strike, so the tone darkens as it sounds',
  modDecay: "How fast the modulator's brightness dies away",
  // Wavetable
  position: 'Where in the wavetable the oscillator reads: sweeping it changes the timbre',
  lfoRate: 'How fast the LFO sweeps the position',
  lfoDepth: 'How far the LFO sweeps the position',
  // Additive
  partials: 'How many harmonics are summed',
  stretch: 'Pulls the harmonics apart from whole multiples, toward a bell',
  tilt: 'How steeply the higher harmonics fall away: more is darker',
  evenLevel: 'The level of the even harmonics: down for a hollow, clarinet-like tone',
  shimmer: 'Makes the harmonics waver against each other',
  // Sampler
  root: 'The note at which the sample plays at its own pitch',
  tune: 'Fine tuning',
  start: 'Where in the sample playback begins',
  end: 'Where in the sample playback ends',
  loop: 'Loops between Start and End while the key is held',
  // Granular
  density: 'How many grains start each second',
  lock: 'Pitch lock: the grain rate follows the note, so the cloud has a pitch of its own',
  lockRatio: 'The locked grain rate as a multiple of the note',
  size: 'How long each grain lasts',
  scan: 'How fast the read position travels through the sample',
  spray: "Scatters each grain's position at random around the read point",
  pitchJitter: "Scatters each grain's pitch at random",
  // Physical
  model: 'Which instrument is modelled',
  material: "Moves the bar's overtones from harmonic toward a struck metal bar's",
  breath: 'How hard the tube is blown',
  brightness: 'How bright the pluck, strike or breath is',
  decayTime: 'How long the body rings',
  damping: 'How quickly the highs die away as it rings',
  // Vowel
  vowel: 'Which vowel the formants shape',
  width: 'How wide the formant peaks are: narrow is more vocal, wide more open',
  bright: 'The level of the upper formants',
  vibrato: 'How deep the vibrato is',
  vibRate: 'How fast the vibrato is',
  // Drum
  map: 'Kit plays a different piece on each key; Pitched plays one piece across the keys',
  piece: 'The piece the keys play in Pitched',
  punch: 'How hard the pitch drop and the click at the start of a hit are',
  // Organ
  click: 'The level of the key click at the start of a note',
  // FM 4
  algorithm: 'How the four operators are wired: which modulate which, and which are heard',
}

const ENGINE_HELP: Readonly<Partial<Record<EngineId, Readonly<Record<string, string>>>>> = {
  granular: {
    spread: 'Scatters the grains across the stereo field',
    position: 'Where in the sample the grains are read from',
    root: "The note at which the grains play at the sample's own pitch",
  },
  vowel: { size: 'The size of the vocal tract: larger is deeper and more adult' },
  physical: { noise: 'Adds the click of the pick or the hiss of the breath' },
  organ: {
    vibrato: 'How deep the vibrato is',
    attack: 'How long a note takes to speak',
  },
  fm4: {
    feedback: 'Feeds operator 4 back into itself: from a sine toward a saw',
    attack: 'How long the whole voice takes to reach full level',
    decay: 'How long the whole voice takes to fall to its sustain level',
  },
}

const DRUM_PIECES: Readonly<Record<string, string>> = {
  kick: 'kick',
  snare: 'snare',
  hat: 'closed hat',
  open: 'open hat',
  tom: 'tom',
  clap: 'clap',
}

/** The families whose line is made from the id: the Drum's pieces, the Organ's drawbars, FM 4's operators. */
function familyHelp(param: ParamDef): string | null {
  const piece = /^(kick|snare|hat|open|tom|clap)(Tune|Decay)$/.exec(param.id)
  if (piece) {
    const name = DRUM_PIECES[piece[1] as string]
    return piece[2] === 'Tune' ? `Tunes the ${name} up or down` : `How long the ${name} rings`
  }
  if (/^draw\d$/.test(param.id)) {
    return `The level of the ${param.label} drawbar: one pipe length of the organ's tone`
  }
  const op = /^(ratio|level|attack|decay)([1-4])$/.exec(param.id)
  if (op) {
    const n = op[2]
    switch (op[1]) {
      case 'ratio':
        return `Operator ${n}'s pitch as a multiple of the note`
      case 'level':
        return `Operator ${n}'s level: loudness if it is heard, brightness if it modulates`
      case 'attack':
        return `How long operator ${n} takes to reach its level`
      default:
        return `How long operator ${n} takes to fall away; at the top it holds`
    }
  }
  return null
}

/** What the control does, in one line. Empty only for a param this file does not know. */
export function paramHelp(engine: EngineId, param: ParamDef): string {
  return ENGINE_HELP[engine]?.[param.id] ?? HELP[param.id] ?? familyHelp(param) ?? ''
}
