import type { BrowserWindow, OpenDialogOptions } from 'electron'

/**
 * What the Load sample… dialog offers (#31): every extension the importer
 * accepts (sc-core samples.ts), so none is dimmed that a drop would take. The
 * rack still checks every file's header.
 */
export const SAMPLE_FILE_EXTENSIONS = [
  'wav',
  'wave',
  'rf64',
  'aif',
  'aiff',
  'aifc',
  'flac',
] as const

/**
 * Electron's `dialog.showOpenDialog`, modal over `window` when there is one
 * (tests pass a fake; main adapts Electron's two overloads).
 */
export interface SampleDialog {
  showOpenDialog(
    window: BrowserWindow | null,
    options: OpenDialogOptions,
  ): Promise<{ readonly canceled: boolean; readonly filePaths: readonly string[] }>
}

/**
 * Main's own open-file dialog for a sample: the path comes from the OS
 * dialog, never from the renderer. One file, filtered to the sound files the
 * sampler takes, modal over the window when there is one. A pick while the
 * dialog is already open resolves null (one dialog at a time), and so does a
 * cancel.
 */
export function samplePicker(
  dialog: SampleDialog,
  getWindow: () => BrowserWindow | null,
): () => Promise<string | null> {
  let open = false
  return async () => {
    if (open) return null
    open = true
    try {
      const options: OpenDialogOptions = {
        title: 'Load a sample',
        properties: ['openFile'],
        filters: [{ name: 'Sound files', extensions: [...SAMPLE_FILE_EXTENSIONS] }],
      }
      const answer = await dialog.showOpenDialog(getWindow(), options)
      return answer.canceled ? null : (answer.filePaths[0] ?? null)
    } finally {
      open = false
    }
  }
}
