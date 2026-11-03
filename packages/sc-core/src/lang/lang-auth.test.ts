import { describe, expect, it } from 'vitest'
import type { DecodedMessage, TaggedOscArg } from '../osc/types.js'
import { acceptLangMessage, type LangPeer } from './lang-auth.js'

const TOKEN = '6f1c2e9a-token'
const LOOPBACK = '127.0.0.1'

function msg(address: string, ...args: TaggedOscArg[]): DecodedMessage {
  return { address, args }
}
const s = (value: string): TaggedOscArg => ({ type: 's', value })
const i = (value: number): TaggedOscArg => ({ type: 'i', value })

/** sclang was told -u 57200 and proved (via /usyn/ready) that it bound 57203. */
const LEARNED: LangPeer = { token: TOKEN, requestedPort: 57200, langPort: 57203 }
/** Booting: sclang was told -u 57200 and has not sent a token-verified /usyn/ready yet. */
const BOOTING: LangPeer = { token: TOKEN, requestedPort: 57200, langPort: null }

const from = (port: number, address = LOOPBACK) => ({ address, port })

describe('acceptLangMessage once the lang port is learned', () => {
  it('accepts every sclang reply that carries the token from the learned port', () => {
    for (const address of [
      '/usyn/eval',
      '/usyn/master',
      '/usyn/recdone',
      '/usyn/serverdied',
      '/usyn/ready',
    ]) {
      expect(acceptLangMessage(msg(address, s(TOKEN), i(1)), from(57203), LEARNED)).toBe(true)
    }
  })

  it('rejects the right token from any other port — even the requested one', () => {
    const master = msg('/usyn/master', s(TOKEN), i(1001))
    expect(acceptLangMessage(master, from(57200), LEARNED)).toBe(false)
    expect(acceptLangMessage(master, from(57204), LEARNED)).toBe(false)
    expect(acceptLangMessage(master, from(54321), LEARNED)).toBe(false)
  })

  it('rejects the right port from a non-loopback host', () => {
    const master = msg('/usyn/master', s(TOKEN), i(1001))
    expect(acceptLangMessage(master, from(57203, '192.168.1.20'), LEARNED)).toBe(false)
    expect(acceptLangMessage(master, from(57203, '127.0.0.2'), LEARNED)).toBe(false)
  })

  it('rejects a missing, wrong, or non-string token', () => {
    const port = from(57203)
    expect(acceptLangMessage(msg('/usyn/master'), port, LEARNED)).toBe(false)
    expect(acceptLangMessage(msg('/usyn/master', i(1001)), port, LEARNED)).toBe(false)
    expect(acceptLangMessage(msg('/usyn/master', s('guess'), i(1001)), port, LEARNED)).toBe(false)
    expect(acceptLangMessage(msg('/usyn/master', s(`${TOKEN}x`)), port, LEARNED)).toBe(false)
    expect(acceptLangMessage(msg('/usyn/master', s(TOKEN.slice(1))), port, LEARNED)).toBe(false)
    expect(
      acceptLangMessage(
        msg('/usyn/master', { type: 'b', value: new TextEncoder().encode(TOKEN) }),
        port,
        LEARNED,
      ),
    ).toBe(false)
  })

  it('rejects the token anywhere but first', () => {
    expect(acceptLangMessage(msg('/usyn/master', i(1001), s(TOKEN)), from(57203), LEARNED)).toBe(
      false,
    )
  })

  it('rejects addresses outside /usyn/ (scsynth replies are not sclang’s to vouch for)', () => {
    for (const address of ['/status.reply', '/done', '/n_end', '/usyn', '/usynx/master']) {
      expect(acceptLangMessage(msg(address, s(TOKEN)), from(57203), LEARNED)).toBe(false)
    }
  })
})

describe('acceptLangMessage while booting (lang port not yet learned)', () => {
  it('accepts a token-verified /usyn/ready from the requested port', () => {
    const ready = msg('/usyn/ready', s(TOKEN), i(57117), i(4242), i(1000))
    expect(acceptLangMessage(ready, from(57200), BOOTING)).toBe(true)
  })

  it('accepts /usyn/ready from sclang’s silent fallback ports, requested + 1…9', () => {
    const ready = msg('/usyn/ready', s(TOKEN), i(57117), i(4242), i(1000))
    expect(acceptLangMessage(ready, from(57201), BOOTING)).toBe(true)
    expect(acceptLangMessage(ready, from(57209), BOOTING)).toBe(true)
  })

  it('rejects /usyn/ready from outside the fallback window', () => {
    const ready = msg('/usyn/ready', s(TOKEN), i(57117), i(4242), i(1000))
    expect(acceptLangMessage(ready, from(57199), BOOTING)).toBe(false)
    expect(acceptLangMessage(ready, from(57210), BOOTING)).toBe(false)
    expect(acceptLangMessage(ready, from(51000), BOOTING)).toBe(false)
  })

  it('rejects /usyn/ready without the token or from another host', () => {
    expect(
      acceptLangMessage(msg('/usyn/ready', i(57117), i(4242), i(1000)), from(57200), BOOTING),
    ).toBe(false)
    expect(acceptLangMessage(msg('/usyn/ready', s('nope'), i(57117)), from(57200), BOOTING)).toBe(
      false,
    )
    expect(acceptLangMessage(msg('/usyn/ready', s(TOKEN)), from(57200, '10.0.0.7'), BOOTING)).toBe(
      false,
    )
  })

  it('accepts a token-verified /usyn/scsynthpid before the port is learned, from the requested or a fallback port (#40)', () => {
    const started = msg('/usyn/scsynthpid', s(TOKEN), i(4242))
    expect(acceptLangMessage(started, from(57200), BOOTING)).toBe(true)
    expect(acceptLangMessage(started, from(57209), BOOTING)).toBe(true)
    expect(acceptLangMessage(started, from(57210), BOOTING)).toBe(false)
    expect(acceptLangMessage(started, from(57200, '10.0.0.7'), BOOTING)).toBe(false)
    expect(
      acceptLangMessage(msg('/usyn/scsynthpid', s('nope'), i(4242)), from(57200), BOOTING),
    ).toBe(false)
  })

  it('accepts a token-verified /usyn/nodevice from the requested or a fallback port, and only those (#65)', () => {
    const missing = msg('/usyn/nodevice', s(TOKEN), s('Owner’s AirPods'), s('missing'))
    expect(acceptLangMessage(missing, from(57200), BOOTING)).toBe(true)
    expect(acceptLangMessage(missing, from(57209), BOOTING)).toBe(true)
    expect(acceptLangMessage(missing, from(57210), BOOTING)).toBe(false)
    expect(acceptLangMessage(missing, from(57200, '10.0.0.7'), BOOTING)).toBe(false)
    expect(acceptLangMessage(msg('/usyn/nodevice', s('nope'), s('x')), from(57200), BOOTING)).toBe(
      false,
    )
  })

  it('accepts a token-verified /usyn/degraded from the requested or a fallback port, and only those (#65)', () => {
    const degraded = msg('/usyn/degraded', s(TOKEN), s('no donor'))
    expect(acceptLangMessage(degraded, from(57200), BOOTING)).toBe(true)
    expect(acceptLangMessage(degraded, from(57209), BOOTING)).toBe(true)
    expect(acceptLangMessage(degraded, from(57210), BOOTING)).toBe(false)
    expect(acceptLangMessage(degraded, from(57200, '10.0.0.7'), BOOTING)).toBe(false)
    expect(acceptLangMessage(msg('/usyn/degraded', s('nope'), s('x')), from(57200), BOOTING)).toBe(
      false,
    )
  })

  it('accepts nothing but /usyn/scsynthpid, /usyn/ready, /usyn/bootfailed, /usyn/nodevice and /usyn/degraded until the port is learned', () => {
    for (const address of ['/usyn/master', '/usyn/eval', '/usyn/recdone', '/usyn/serverdied']) {
      expect(acceptLangMessage(msg(address, s(TOKEN), i(1)), from(57200), BOOTING)).toBe(false)
    }
  })

  it('accepts a token-verified /usyn/bootfailed from the requested or a fallback port, and only those', () => {
    const failed = msg('/usyn/bootfailed', s(TOKEN))
    expect(acceptLangMessage(failed, from(57200), BOOTING)).toBe(true)
    expect(acceptLangMessage(failed, from(57209), BOOTING)).toBe(true)
    expect(acceptLangMessage(failed, from(57210), BOOTING)).toBe(false)
    expect(acceptLangMessage(failed, from(57200, '10.0.0.7'), BOOTING)).toBe(false)
    expect(acceptLangMessage(msg('/usyn/bootfailed', s('nope')), from(57200), BOOTING)).toBe(false)
    expect(acceptLangMessage(msg('/usyn/bootfailed'), from(57200), BOOTING)).toBe(false)
  })
})
