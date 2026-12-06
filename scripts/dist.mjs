#!/usr/bin/env node
// Packages the built app (packages/app/out) into release/*.dmg (README, Standalone app).
// With a "Developer ID Application" certificate in the keychain electron-builder signs
// with it and notarizes when notarization credentials are set in the environment
// (APPLE_KEYCHAIN_PROFILE, or the API-key variables). Without one the app is ad-hoc
// signed: it runs on this Mac, and Gatekeeper blocks it elsewhere until the user
// allows it. This script reads no credential; it only asks whether an identity exists.
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const appDir = fileURLToPath(new URL('../packages/app', import.meta.url))

function hasDeveloperId() {
  const found = spawnSync('security', ['find-identity', '-v', '-p', 'codesigning'], {
    encoding: 'utf8',
  })
  if (found.error || found.status !== 0) {
    const reason = found.error?.message ?? found.stderr.trim()
    console.log(`[dist] could not list the keychain's signing identities (${reason})`)
    return false
  }
  return found.stdout.includes('Developer ID Application')
}

/** Whether one of electron-builder's three credential sets is named; no value is read. */
function hasNotaryCredentials(env = process.env) {
  const set = (...names) => names.every((name) => Boolean(env[name]))
  return (
    set('APPLE_KEYCHAIN_PROFILE') ||
    set('APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER') ||
    set('APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID')
  )
}

const args = ['electron-builder', '--mac', ...process.argv.slice(2)]
if (hasDeveloperId()) {
  console.log('[dist] signing with the Developer ID certificate in the keychain')
  if (!hasNotaryCredentials()) {
    console.log(
      '[dist] NO notarization credentials in the environment (APPLE_KEYCHAIN_PROFILE): this build ' +
        'is signed but NOT notarized, and Gatekeeper blocks it on another Mac. README, Standalone app.',
    )
  }
} else {
  console.log(
    '[dist] NO Developer ID certificate found: this build is AD-HOC signed and not notarized. ' +
      'It runs on this Mac; another Mac blocks it until it is allowed in Privacy & Security.',
  )
  args.push('-c.mac.identity=-', '-c.mac.notarize=false')
}

const run = spawnSync('npx', args, { cwd: appDir, stdio: 'inherit' })
if (run.error || run.signal) {
  console.log(`[dist] electron-builder did not finish: ${run.error?.message ?? run.signal}`)
}
process.exit(run.status ?? 1)
