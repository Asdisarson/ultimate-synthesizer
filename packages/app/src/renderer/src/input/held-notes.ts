/**
 * The keys one input source (musical typing) is holding down, and the note
 * each went down with. A keyup releases the note recorded at its keydown —
 * never one recomputed from the current octave — so changing the octave while
 * a key is held can't strand a note.
 *
 * Notes are counted, not just stored: the rack keys a voice by (source, note),
 * so two keys can hold the same note (K at octave 4 and A after an octave up
 * are both 72). The note is released only when the last key holding it goes up.
 */
export class HeldNotes {
  readonly #noteByKey = new Map<string, number>()
  readonly #holders = new Map<number, number>()

  get size(): number {
    return this.#noteByKey.size
  }

  /** Whether `code` is down holding a note. */
  has(code: string): boolean {
    return this.#noteByKey.has(code)
  }

  /** The notes held now, each once, in pitch order (what the keyboard strip lights). */
  notes(): number[] {
    return [...this.#holders.keys()].sort((a, b) => a - b)
  }

  /**
   * `code` went down playing `note`. Returns the notes to release before
   * playing it: the one this key still held if its keyup was lost (and no
   * other key holds that note).
   */
  press(code: string, note: number): number[] {
    const stale = this.release(code)
    this.#noteByKey.set(code, note)
    this.#holders.set(note, (this.#holders.get(note) ?? 0) + 1)
    return stale === null ? [] : [stale]
  }

  /** `code` came up: the note to release, or null (not held, or another key still holds it). */
  release(code: string): number | null {
    const note = this.#noteByKey.get(code)
    if (note === undefined) return null
    this.#noteByKey.delete(code)
    const holders = (this.#holders.get(note) ?? 1) - 1
    if (holders > 0) {
      this.#holders.set(note, holders)
      return null
    }
    this.#holders.delete(note)
    return note
  }

  /** Forget every key — their notes were released some other way (releaseSource). */
  clear(): void {
    this.#noteByKey.clear()
    this.#holders.clear()
  }
}
