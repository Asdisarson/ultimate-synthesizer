import { type ChildProcess, spawn } from 'node:child_process'
import { TypedEmitter } from '../util/typed-emitter.js'

export interface SclangSpawnOptions {
  readonly sclangPath: string
  readonly confPath: string
  /** The bootstrap .scd file sclang executes at startup (and then stays resident). */
  readonly bootstrapPath: string
  /** UDP port sclang listens on — all control reaches it as OSC, never stdin. */
  readonly langPort: number
  readonly cwd: string
  /**
   * sclang's (and so scsynth's) HOME. It decides where sclang finds the user's
   * startup.scd and archive.sctxar, which it runs at every boot, and the user
   * Extensions dir, once the XDG variables that win over it are removed
   * (SC_PATH_VARIABLES).
   */
  readonly home: string
}

/**
 * The variables SuperCollider reads to find files it loads at boot, other than
 * HOME: every `getenv` in its sources and class library (tag Version-3.14.1)
 * but the JACK port names, which only Linux reads. Set, XDG_CONFIG_HOME
 * (startup.scd) and XDG_DATA_HOME (archive.sctxar, the user Extensions dir —
 * sclang classes and scsynth UGen plugins — and scsynth's synthdefs dir) win
 * over HOME (`SC_Filesystem_macos.cpp`); SC_PLUGIN_PATH adds dirs of UGen
 * plugins, native code scsynth loads; SC_SYNTHDEF_PATH replaces the synthdefs
 * dir. sclang starts with none of them, and scsynth inherits sclang's
 * environment. Removed, not emptied: SuperCollider takes an empty XDG value as
 * a relative path.
 */
const SC_PATH_VARIABLES = [
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'SC_PLUGIN_PATH',
  'SC_SYNTHDEF_PATH',
] as const

/** `base` with HOME = `home` and none of SC_PATH_VARIABLES. */
function sclangEnv(base: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, HOME: home }
  for (const name of SC_PATH_VARIABLES) delete env[name]
  return env
}

interface SclangProcessEvents {
  line: (line: string, stream: 'stdout' | 'stderr') => void
  /** `startError` is set when the process never started (e.g. EACCES: not executable). */
  exit: (code: number | null, startError?: Error) => void
}

/**
 * Owns the sclang child process: spawn with explicit ports/config, line-split
 * stdout/stderr into the post stream. Spawned detached into its own process
 * group so a group-kill also reaps anything it started. -D is sclang's daemon
 * mode. It does NOT skip the user's startup.scd: sclang 3.14.1 still runs it on
 * every boot (verified with a marker file), so sclang gets a HOME of its own
 * (`home`) and none of the variables that would point it past that HOME
 * (SC_PATH_VARIABLES; README, Security notes).
 */
export class SclangProcess extends TypedEmitter<SclangProcessEvents> {
  #child: ChildProcess
  #buffers = { stdout: '', stderr: '' }
  #exited = false

  private constructor(child: ChildProcess) {
    super()
    this.#child = child
  }

  static spawn(opts: SclangSpawnOptions): SclangProcess {
    const child = spawn(
      opts.sclangPath,
      ['-D', '-u', String(opts.langPort), '-l', opts.confPath, opts.bootstrapPath],
      {
        cwd: opts.cwd,
        env: sclangEnv(process.env, opts.home),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      },
    )
    const proc = new SclangProcess(child)
    child.stdout?.on('data', (chunk: Buffer) => proc.#onData(chunk, 'stdout'))
    child.stderr?.on('data', (chunk: Buffer) => proc.#onData(chunk, 'stderr'))
    // Node can emit 'exit' while a pipe still holds unread data, which arrives
    // after it: each stream also flushes its own last partial line when it ends.
    for (const stream of ['stdout', 'stderr'] as const) {
      child[stream]?.on('end', () => proc.#onEnd(stream))
      child[stream]?.on('close', () => proc.#onEnd(stream))
    }
    child.on('exit', (code) => {
      // Both partial lines go out before 'exit', so a listener of 'exit' (the boot
      // failure's "Recent output") has seen all output so far.
      for (const stream of ['stdout', 'stderr'] as const) proc.#flush(stream)
      proc.#exited = true
      proc.emit('exit', code)
    })
    // A failed spawn emits only 'error', never 'exit' — and leaves no pid.
    child.on('error', (err) => {
      if (!proc.#exited) {
        proc.#exited = true
        proc.emit('exit', null, child.pid === undefined ? err : undefined)
      }
    })
    return proc
  }

  get pid(): number | undefined {
    return this.#child.pid
  }

  get exited(): boolean {
    return this.#exited
  }

  /**
   * SIGKILL sclang itself and nothing else — no group signal: for a sclang
   * whose boot failed before it started anything that lives on. Never signals
   * once it has exited (Node signals only a child it has not reaped yet).
   */
  killAlone(): void {
    if (this.#exited) return
    this.#child.kill('SIGKILL')
  }

  /** SIGTERM the whole process group, SIGKILL after grace. */
  kill(graceMs = 2000): void {
    const pid = this.#child.pid
    if (pid === undefined || this.#exited) return
    try {
      process.kill(-pid, 'SIGTERM')
    } catch {
      try {
        this.#child.kill('SIGTERM')
      } catch {
        /* already dead */
      }
    }
    const timer = setTimeout(() => {
      if (this.#exited) return
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        /* already dead */
      }
    }, graceMs)
    timer.unref()
  }

  #onData(chunk: Buffer, stream: 'stdout' | 'stderr'): void {
    this.#buffers[stream] += chunk.toString('utf8')
    let index = this.#buffers[stream].indexOf('\n')
    while (index >= 0) {
      const line = this.#buffers[stream].slice(0, index).replace(/\r$/, '')
      this.#buffers[stream] = this.#buffers[stream].slice(index + 1)
      this.emit('line', line, stream)
      index = this.#buffers[stream].indexOf('\n')
    }
  }

  /** The stream has ended: nothing more will arrive on it, so its last line is whole. */
  #onEnd(stream: 'stdout' | 'stderr'): void {
    this.#flush(stream)
  }

  #flush(stream: 'stdout' | 'stderr'): void {
    if (this.#buffers[stream].length > 0) {
      const line = this.#buffers[stream]
      this.#buffers[stream] = ''
      this.emit('line', line, stream)
    }
  }
}
