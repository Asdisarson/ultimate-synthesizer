import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const css = readFileSync(new URL('./shell.css', import.meta.url), 'utf8')
const sequencer = readFileSync(new URL('./sequencer.css', import.meta.url), 'utf8')

describe('the performance strip gives way (#137 review)', () => {
  it('the wheels’ names still go under 1200 px, as before the pill', () => {
    expect(css).toMatch(/@media \(max-width: 1199px\) \{\s*\.ps-wheel \.ps-label/)
  })
  it('the pill drops its pattern label before the strip is full', () => {
    expect(sequencer).toMatch(/@media \(max-width: \d+px\) \{[^}]*\.ps-transport-label/s)
  })
})
