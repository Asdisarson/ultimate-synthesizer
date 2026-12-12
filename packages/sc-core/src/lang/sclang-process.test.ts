import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const spawnMock = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', () => ({ spawn: spawnMock }))

import { SclangProcess } from './sclang-process.js'

/** A child whose pipes are plain emitters, so a test decides when each one ends. */
class FakeChild extends EventEmitter {
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  pid = 4242
  kill = vi.fn()
}

function start(): { child: FakeChild; lines: string[]; exits: unknown[]; atExit: string[][] } {
  const child = new FakeChild()
  spawnMock.mockReturnValue(child)
  const proc = SclangProcess.spawn({
    sclangPath: '/sclang',
    confPath: '/conf.yaml',
    bootstrapPath: '/boot.scd',
    langPort: 57_999,
    cwd: '/',
    home: '/home',
  })
  const lines: string[] = []
  const exits: unknown[] = []
  proc.on('line', (line, stream) => lines.push(`${stream}:${line}`))
  const atExit: string[][] = []
  proc.on('exit', (code) => {
    exits.push(code)
    atExit.push([...lines])
  })
  return { child, lines, exits, atExit }
}

describe('SclangProcess line buffers', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    spawnMock.mockReset()
  })

  it('splits stdout and stderr into lines and keeps the partial one back', () => {
    const { child, lines } = start()
    child.stdout.emit('data', Buffer.from('one\r\ntwo\nthr'))
    child.stderr.emit('data', Buffer.from('err\n'))
    expect(lines).toEqual(['stdout:one', 'stdout:two', 'stderr:err'])
  })

  it('flushes a stream partial line when that stream ends', () => {
    const { child, lines } = start()
    child.stdout.emit('data', Buffer.from('last'))
    child.stdout.emit('end')
    expect(lines).toEqual(['stdout:last'])
    child.stdout.emit('close')
    expect(lines).toEqual(['stdout:last'])
  })

  it('flushes both streams partial lines before it emits exit', () => {
    const { child, exits, atExit } = start()
    child.stdout.emit('data', Buffer.from('out'))
    child.stderr.emit('data', Buffer.from('err'))
    child.emit('exit', 1)
    expect(exits).toEqual([1])
    // A listener of 'exit' has seen all output so far
    expect(atExit).toEqual([['stdout:out', 'stderr:err']])
  })

  it('delivers data that arrives after exit, and flushes its last partial line on end', () => {
    const { child, lines } = start()
    child.stdout.emit('data', Buffer.from('a'))
    child.emit('exit', 0)
    expect(lines).toEqual(['stdout:a'])
    child.stdout.emit('data', Buffer.from('b\nc'))
    expect(lines).toEqual(['stdout:a', 'stdout:b'])
    child.stdout.emit('end')
    expect(lines).toEqual(['stdout:a', 'stdout:b', 'stdout:c'])
  })

  it('starts no timer at exit', () => {
    const { child } = start()
    child.stdout.emit('data', Buffer.from('x'))
    child.emit('exit', 0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('emits exit once for a failed spawn and starts no timer', () => {
    const { child, exits } = start()
    child.pid = undefined as unknown as number
    const error = new Error('EACCES')
    child.emit('error', error)
    expect(exits).toEqual([null])
    expect(vi.getTimerCount()).toBe(0)
  })
})
