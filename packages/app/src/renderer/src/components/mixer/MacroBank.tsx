/**
 * The eight macro knobs (#96, borrowed from the prototype's variant C): one
 * bank along the bottom of the mixer, on both tabs, each knob learnable by
 * right-click (#93) — the one place that says so (on the control surface, #110,
 * it says learn is done on the Mac).
 */
import { macroTarget } from '../../lib/midi-learn-view.js'
import { macroParam } from '../../lib/mixer-params.js'
import { isSurface } from '../../lib/surface-mode.js'
import { useInstrument } from '../../state/app-stores.js'
import { selectModulation } from '../../state/instrument.js'
import { MixerKnob } from './MixerKnob.js'

export function MacroBank() {
  const mod = useInstrument(selectModulation)
  return (
    <section className="macro-bank" aria-label="Macro knobs">
      <span className="mixer-caption">Macro knobs</span>
      <div className="macro-bank-knobs">
        {mod.macros.map((value, index) => (
          <MixerKnob
            // biome-ignore lint/suspicious/noArrayIndexKey: the knobs are fixed positions
            key={index}
            param={macroParam(index)}
            value={value}
            edit={{ kind: 'macro', index }}
            learnTarget={macroTarget(index)}
          />
        ))}
      </div>
      <span className="mixer-hint">
        {isSurface()
          ? 'MIDI learn is done on the Mac'
          : 'Right-click any knob or fader to learn a MIDI controller'}
      </span>
    </section>
  )
}
