/**
 * A headless Chrome-family browser the smoke starts for itself, to drive a page the app SERVES
 * (the control surface's, #138) as the iPad's Safari would load it: the app's own window can't
 * (Electron serves no /json/new and denies window.open). One child, one throwaway profile dir;
 * `close()` ends it through CDP `Browser.close`, then `kill('SIGTERM')` on that one child object
 * if it is still there (never by name or pattern), and removes the profile.
 *
 * `launchHeadlessChrome(dir)` resolves null when no such browser is installed: the caller
 * reports its clauses NOT EXERCISED, never as failures.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { connectApp } from '../app-driver.mjs'

const BROWSERS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
]

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** The first installed Chrome-family executable, or null. */
export function findChrome(paths = BROWSERS) {
  return paths.find((path) => existsSync(path)) ?? null
}

/** Wait for `child` to exit, up to `ms`: whether it did. */
function exited(child, ms) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve(true)
    })
  })
}

/**
 * @param {string} dir an existing temp dir that is the run's own: the profile is made under it
 * @returns {Promise<null | { driver: object, close: () => Promise<void> }>}
 */
export async function launchHeadlessChrome(dir, { timeoutMs = 20_000, executable } = {}) {
  const binary = executable ?? findChrome()
  if (!binary) return null
  const profile = join(dir, 'chrome-profile')
  await mkdir(profile, { recursive: true })
  const child = spawn(
    binary,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      'about:blank',
    ],
    { stdio: 'ignore' },
  )
  let driver = null
  let browserSocket = null
  const close = async () => {
    try {
      driver?.close()
      if (browserSocket && child.exitCode === null) {
        // The browser-level socket: the file's second line is its path.
        await new Promise((resolve) => {
          const ws = new WebSocket(browserSocket)
          const timer = setTimeout(resolve, 3_000)
          ws.addEventListener('open', () =>
            ws.send(JSON.stringify({ id: 1, method: 'Browser.close' })),
          )
          ws.addEventListener('close', () => {
            clearTimeout(timer)
            resolve()
          })
          ws.addEventListener('error', () => {
            clearTimeout(timer)
            resolve()
          })
        })
      }
      if (!(await exited(child, 5_000))) {
        child.kill('SIGTERM')
        await exited(child, 5_000)
      }
    } finally {
      await rm(profile, { recursive: true, force: true })
    }
  }
  try {
    // The browser's own reply: DevToolsActivePort, port on the first line, socket path on the second.
    const file = join(profile, 'DevToolsActivePort')
    const deadline = Date.now() + timeoutMs
    let lines = null
    while (!lines) {
      if (child.exitCode !== null) throw new Error(`the browser exited with code ${child.exitCode}`)
      const text = await readFile(file, 'utf8').catch(() => '')
      const parts = text.split('\n')
      if (Number.isInteger(Number(parts[0])) && Number(parts[0]) > 0 && parts[1]) lines = parts
      else if (Date.now() >= deadline) throw new Error('no DevToolsActivePort from the browser')
      else await sleep(50)
    }
    const port = Number(lines[0])
    browserSocket = `ws://127.0.0.1:${port}${lines[1]}`
    driver = await connectApp({ port, rendererUrl: 'about:blank', timeoutMs })
    return { driver, close }
  } catch (err) {
    await close()
    throw err
  }
}
