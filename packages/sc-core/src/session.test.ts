import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ScSession, type SessionState } from './session.js'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-session-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** An executable that is not sclang: it posts a little, then dies mid-boot. CI-safe — no SC. */
async function fakeSclang(): Promise<string> {
  const path = join(dir, 'fake-sclang')
  await writeFile(
    path,
    '#!/bin/sh\necho "compiling class library..."\necho "ERROR: not really sclang" >&2\nexit 3\n',
    'utf8',
  )
  await chmod(path, 0o755)
  return path
}

describe('ScSession.create', () => {
  it('attaches listeners before booting, so a failed boot still delivers its output', async () => {
    const posts: string[] = []
    const states: SessionState[] = []
    const created = ScSession.create(
      {
        sclangPath: await fakeSclang(),
        runDir: join(dir, 'run'),
        recordingsDir: join(dir, 'recordings'),
        bootTimeoutMs: 10_000,
      },
      (session) => {
        session.on('post', (line) => posts.push(line))
        session.on('state', (state) => states.push(state))
      },
    )

    await expect(created).rejects.toThrow(/sclang exited \(code 3\) during boot/)
    expect(posts).toEqual(
      expect.arrayContaining(['compiling class library...', 'ERROR: not really sclang']),
    )
    expect(states[0]).toBe('booting')
  })
})
