import { describe, expect, it, vi } from 'vitest'
import { SAMPLE_FILE_EXTENSIONS, samplePicker } from './sample-picker.js'

/** The open dialog, as Electron's `dialog` answers it (tests script the answer). */
function fakeDialog(answer: { canceled: boolean; filePaths: string[] }) {
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  return {
    release,
    showOpenDialog: vi.fn(async (_window: unknown, _options: unknown) => {
      await gate
      return answer
    }),
  }
}

describe('samplePicker', () => {
  it('opens one file, filtered to the sound files the sampler takes, over the window', async () => {
    const dialog = fakeDialog({ canceled: false, filePaths: ['/Users/someone/kick.wav'] })
    const window = { id: 1 }
    const pick = samplePicker(dialog, () => window as never)
    dialog.release()
    await expect(pick()).resolves.toBe('/Users/someone/kick.wav')
    expect(SAMPLE_FILE_EXTENSIONS).toEqual(['wav', 'aif', 'aiff', 'flac'])
    expect(dialog.showOpenDialog).toHaveBeenCalledExactlyOnceWith(window, {
      title: 'Load a sample',
      properties: ['openFile'],
      filters: [{ name: 'Sound files', extensions: ['wav', 'aif', 'aiff', 'flac'] }],
    })
  })

  it('resolves null on cancel, and for a second pick while the dialog is still open', async () => {
    const dialog = fakeDialog({ canceled: true, filePaths: [] })
    const pick = samplePicker(dialog, () => null)
    const first = pick()
    await expect(pick()).resolves.toBeNull()
    expect(dialog.showOpenDialog).toHaveBeenCalledOnce()
    dialog.release()
    await expect(first).resolves.toBeNull()
    // Closed again: the next pick opens a dialog.
    void pick()
    expect(dialog.showOpenDialog).toHaveBeenCalledTimes(2)
  })
})
