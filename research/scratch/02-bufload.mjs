// Fact 2: /b_allocReadChannel reply shapes for missing / corrupt / edge-case files,
// and whether a /done ever arrives with 0 frames (checked with /b_query → /b_info).
import { randomBytes } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { run, sleep } from './harness.mjs'

const A11 = '/Applications/SuperCollider.app/Contents/Resources/sounds/a11wlk01.wav'

function wavHeader({
  channels = 1,
  sampleRate = 44100,
  bits = 16,
  dataBytes,
  riffDataBytes = dataBytes,
}) {
  const b = Buffer.alloc(44)
  b.write('RIFF', 0)
  b.writeUInt32LE(36 + riffDataBytes, 4)
  b.write('WAVE', 8)
  b.write('fmt ', 12)
  b.writeUInt32LE(16, 16)
  b.writeUInt16LE(1, 20)
  b.writeUInt16LE(channels, 22)
  b.writeUInt32LE(sampleRate, 24)
  b.writeUInt32LE((sampleRate * channels * bits) / 8, 28)
  b.writeUInt16LE((channels * bits) / 8, 32)
  b.writeUInt16LE(bits, 34)
  b.write('data', 36)
  b.writeUInt32LE(riffDataBytes, 40)
  return b
}
function pcm16Sine(frames, freq = 440, sr = 44100) {
  const d = Buffer.alloc(frames * 2)
  for (let i = 0; i < frames; i++)
    d.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / sr) * 3000), i * 2)
  return d
}

await run('bufload', async (h, markNeedsSigkill) => {
  const f = join(h.dir, 'files')
  await mkdir(f)
  const files = {
    missing: join(f, 'does-not-exist.wav'),
    text: join(f, 'notes.wav'),
    random: join(f, 'random.wav'),
    empty: join(f, 'empty.wav'),
    zeroFrames: join(f, 'zero-frames.wav'),
    truncated: join(f, 'truncated.wav'),
    good: join(f, 'good.wav'),
    directory: f,
    a11: A11,
  }
  await writeFile(files.text, 'this is a text file, not audio\n')
  await writeFile(files.random, randomBytes(4096))
  await writeFile(files.empty, Buffer.alloc(0))
  await writeFile(files.zeroFrames, wavHeader({ dataBytes: 0 }))
  // header claims 48000 frames, only 1000 are present
  await writeFile(
    files.truncated,
    Buffer.concat([wavHeader({ dataBytes: 2000, riffDataBytes: 96000 }), pcm16Sine(1000)]),
  )
  await writeFile(files.good, Buffer.concat([wavHeader({ dataBytes: 9600 }), pcm16Sine(4800)]))

  const cases = [
    { name: 'missing file, ch [0]', path: files.missing, start: 0, frames: 0, chans: [0] },
    { name: 'text file named .wav, ch [0]', path: files.text, start: 0, frames: 0, chans: [0] },
    {
      name: 'random bytes named .wav, ch [0]',
      path: files.random,
      start: 0,
      frames: 0,
      chans: [0],
    },
    { name: 'zero-byte file, ch [0]', path: files.empty, start: 0, frames: 0, chans: [0] },
    { name: 'directory path, ch [0]', path: files.directory, start: 0, frames: 0, chans: [0] },
    {
      name: 'valid WAV with 0 data frames, ch [0]',
      path: files.zeroFrames,
      start: 0,
      frames: 0,
      chans: [0],
    },
    {
      name: 'valid WAV with 0 data frames, no channel list',
      path: files.zeroFrames,
      start: 0,
      frames: 0,
      chans: [],
    },
    {
      name: 'truncated WAV (header says 48000, has 1000), ch [0]',
      path: files.truncated,
      start: 0,
      frames: 0,
      chans: [0],
    },
    { name: 'good 4800-frame WAV, ch [0]', path: files.good, start: 0, frames: 0, chans: [0] },
    { name: 'a11wlk01.wav, ch [0]', path: files.a11, start: 0, frames: 0, chans: [0] },
    {
      name: 'a11wlk01.wav, startFrame past end (10,000,000), ch [0]',
      path: files.a11,
      start: 10_000_000,
      frames: 0,
      chans: [0],
    },
    {
      name: 'a11wlk01.wav (mono), ch [1] out of range',
      path: files.a11,
      start: 0,
      frames: 0,
      chans: [1],
    },
  ]

  let bufnum = 300
  const results = []
  for (const c of cases) {
    const b = bufnum++
    results.push(await loadAndQuery(h, b, c))
  }

  // Reuse hazard (LAST — leaves bufnum in a stale state, so scsynth is SIGKILLed, never /quit):
  // load a11wlk01 into X, then load the 0-frame WAV into the SAME X, then /b_query X.
  const X = 400
  const first = await loadAndQuery(h, X, {
    name: 'reuse step 1: a11wlk01 into X',
    path: files.a11,
    start: 0,
    frames: 0,
    chans: [0],
  })
  markNeedsSigkill()
  const second = await loadAndQuery(h, X, {
    name: 'reuse step 2: 0-frame WAV into the SAME X',
    path: files.zeroFrames,
    start: 0,
    frames: 0,
    chans: [0],
  })
  results.push(first, second)

  await sleep(300)
  const postLines = h.session
    .postLog(400)
    .filter((l) => /could not be opened|Channel index|FAILURE|b_allocReadChannel|ERROR/i.test(l))
  const out = { scsynthPort: h.scsynthPort, results, relevantPostLines: postLines }
  await h.writeLog('02-bufload.json', out)
  for (const r of results) {
    console.log(
      `\n# ${r.case}\n  reply: ${JSON.stringify(r.reply)}\n  b_info: ${JSON.stringify(r.bInfo)}`,
    )
  }
  console.log('\npost:', postLines)
})

async function loadAndQuery(h, b, c) {
  const reply = h.waitFor(
    (e) =>
      (e.address === '/done' || e.address === '/fail') &&
      e.args[0] === '/b_allocReadChannel' &&
      e.args.at(-1) === b,
    8000,
    `reply for bufnum ${b}`,
  )
  // Catch-all: any /fail that arrives in the window (in case the shape lacks a bufnum).
  const anyFail = h.maybe((e) => e.address === '/fail', 1500, 'any /fail')
  h.toServer('/b_allocReadChannel', [b, c.path, c.start, c.frames, ...c.chans])
  let r
  try {
    r = await reply
  } catch (err) {
    r = { error: String(err) }
  }
  const fail = await anyFail
  const infoP = h.waitFor((e) => e.address === '/b_info' && e.args[0] === b, 3000, `/b_info ${b}`)
  h.toServer('/b_query', [b])
  const info = await infoP.catch((e) => ({ error: String(e) }))
  return {
    case: c.name,
    bufnum: b,
    sent: ['/b_allocReadChannel', b, c.path, c.start, c.frames, ...c.chans],
    reply: r.address
      ? { address: r.address, args: r.args, types: r.types, fromPort: r.fromPort }
      : r,
    anyFailInWindow: fail ? { args: fail.args, types: fail.types } : null,
    bInfo: info.address
      ? { args: info.args, fields: '[bufnum, frames, channels, sampleRate]' }
      : info,
  }
}
