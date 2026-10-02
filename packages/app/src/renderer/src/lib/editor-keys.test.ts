import { describe, expect, it } from 'vitest'
import { editorKeyAction } from './editor-keys.js'

const key = (init: Partial<Parameters<typeof editorKeyAction>[0]> & { key: string }) => ({
  metaKey: false,
  ctrlKey: false,
  isComposing: false,
  ...init,
})

describe('editorKeyAction (the Code drawer editor)', () => {
  it('⌘↩ and Ctrl+↩ run the code', () => {
    expect(editorKeyAction(key({ key: 'Enter', metaKey: true }))).toBe('run')
    expect(editorKeyAction(key({ key: 'Enter', ctrlKey: true }))).toBe('run')
  })

  it('Esc leaves the editor, so the keys play notes again', () => {
    expect(editorKeyAction(key({ key: 'Escape' }))).toBe('leave')
  })

  it('Esc that ends an IME composition stays in the editor', () => {
    expect(editorKeyAction(key({ key: 'Escape', isComposing: true }))).toBeNull()
  })

  it('every other key types: a plain Enter, a letter, a ⌘ shortcut', () => {
    expect(editorKeyAction(key({ key: 'Enter' }))).toBeNull()
    expect(editorKeyAction(key({ key: 'a' }))).toBeNull()
    expect(editorKeyAction(key({ key: 'z', metaKey: true }))).toBeNull()
  })
})
