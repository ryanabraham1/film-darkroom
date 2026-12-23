import './setup.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'

const audio = await import('../src/video/audio.ts')
const model = await import('../src/video/model.ts')
const time = await import('../src/video/timeline.ts')

const near = (a, b, e = 1e-6, what = '') => assert.ok(Math.abs(a - b) <= e, `${what} ${a} is not ${b}`)
const tone = (hz, rate, n, from = 0) => Float32Array.from({ length: n }, (_, i) => Math.sin((2 * Math.PI * hz * (i + from)) / rate))
/** Sound in pieces, as a decoder gives it. `stamp` is how the file writes down when each begins. */
const pieces = (sides, rate, size, { stamp = (t) => t, start = 0 } = {}) => async function* (from) {
  const n = sides[0].length
  for (let i = 0; i < n; i += size) {
    if (start + (i + size) / rate <= from) continue
    const cut = sides.map((s) => s.subarray(i, i + size))
    yield { buffer: { sampleRate: rate, length: cut[0].length, numberOfChannels: cut.length, getChannelData: (c) => cut[c] }, at: stamp(start + i / rate) }
  }
}

test('sound read at its own pace is not changed, forwards or backwards', () => {
  const s = tone(1000, 48000, 200)
  assert.deepEqual(audio.resample(s, 20, 1, 50), s.slice(20, 70))
  assert.deepEqual([...audio.resample(s, 69, -1, 50)], [...s.slice(20, 70)].reverse())
})

test('another rate or speed keeps a tone as it was, and leaves out what is too high', () => {
  for (const step of [44100 / 48000, 0.5, 2, -0.75]) {
    const x = step < 0 ? 3000 : 400
    const got = audio.resample(tone(1000, 44100, 4000), x, step, 600)
    for (let k = 0; k < 600; k++) near(got[k], Math.sin((2 * Math.PI * 1000 * (x + k * step)) / 44100), 1e-3, `step ${step}`)
  }
  // At double speed this would be over what 48 kHz can hold, and fold back as another tone.
  assert.ok(Math.max(...audio.resample(tone(17000, 48000, 4000), 400, 2, 600).map(Math.abs)) < 1e-3)
})

test('pieces join to the sample, though the file rounds when they begin', async () => {
  const s = tone(441, 44100, 44100)
  const reel = new audio.Reel(pieces([s], 44100, 1024, { stamp: (t) => Math.round(t * 1000) / 1000 }))
  await reel.begin(0)
  assert.deepEqual(await reel.take(0, 9000), [s.slice(0, 9000)])
  assert.deepEqual(await reel.take(8990, 20000), [s.slice(8990, 20000)])
  // From the middle, as after a cut, and back again, as when it plays in reverse.
  await reel.begin(0.6)
  assert.deepEqual(await reel.take(26460, 30000), [s.slice(26460, 30000)])
  assert.deepEqual(await reel.take(9000, 12000), [s.slice(9000, 12000)])
})

test('there is silence where a sound has not begun, or is over', async () => {
  const s = new Float32Array(4800).fill(0.5)
  const reel = new audio.Reel(pieces([s], 48000, 1000, { start: 0.1 }))
  await reel.begin(0)
  const [got] = await reel.take(0, 12000)
  assert.deepEqual([got[4799], got[4800], got[9599], got[9600]], [0, 0.5, 0.5, 0])
})

test('surround is folded down with its middle, where speech is', async () => {
  const sides = Array.from({ length: 6 }, (_, c) => new Float32Array(480).fill(c === 2 ? 0.5 : 0))
  const reel = new audio.Reel(pieces(sides, 48000, 480))
  await reel.begin(0)
  const got = await reel.take(0, 10)
  assert.equal(got.length, 2)
  for (const side of got) near(side[5], 0.5 * Math.SQRT1_2)
})

test('a cleaned voice is in time with the original, at any rate and to the end', async () => {
  for (const rate of [48000, 44100]) {
    // Gives back what it was given two frames later, as the real one does.
    const cleaner = () => { const kept = [new Float32Array(480), new Float32Array(480)]; return { processFrame(f) { kept.push(f.slice()); f.set(kept.shift()) } } }
    const long = 65
    const reel = new audio.Reel(pieces([tone(440, rate, rate * long).map((v) => v / 2)], rate, 1024))
    const [got] = await audio.cleaned(reel, 48000 * long, 48000, 480, cleaner, () => true)
    for (const at of [48000, 48000 * (long - 1)]) for (let i = at; i < at + 200; i++) near(got[i] / 32768, Math.sin((2 * Math.PI * 440 * i) / 48000) / 2, 2e-3, `${rate} at ${i}`)
    assert.equal(await audio.cleaned(reel, 48000 * long, 48000, 480, cleaner, () => false), null)
  }
})

test('two sounds cross only where there is sound of both', () => {
  const cross = { kind: 'dissolve', length: 20, angle: 0, soft: 0 }
  const media = [{ id: 'm', kind: 'video', duration: 100 / 24 }]
  const clip = (start, from, o = {}) => model.newClip('media', { media: 'm', start, length: 50, in: from, ...o })
  const heard = (a, b) => { const t = { ...model.newTrack('audio', 'A1'), clips: [a, b] }; return t.clips.map((c) => time.heard(t, c, media, 24)) }
  // Ten frames of footage on both sides of the cut, then none on one side, then none at all.
  assert.deepEqual(heard(clip(0, 0), clip(50, 25, { transition: cross })).map((h) => [h.from, h.to]), [[0, 60], [40, 100]])
  assert.deepEqual(heard(clip(0, 50), clip(50, 25, { transition: cross })).map((h) => [h.from, h.to]), [[0, 50], [40, 100]])
  const [a, b] = heard(clip(0, 50), clip(50, 0, { transition: cross }))
  assert.deepEqual([a.to, b.from, a.edge(49.9), b.edge(50)], [50, 50, 1, 1])
  const [c, d] = heard(clip(0, 50), clip(50, 25, { transition: cross }))
  for (const f of [41, 45, 49]) near(c.edge(f) ** 2 + d.edge(f) ** 2, 1, 1e-9)
})

test('a typed title never shows part of an emoji', async () => {
  const { drawTitle } = await import('../src/video/titles.ts')
  const drawn = []
  const ctx = new Proxy({ measureText: (s) => ({ width: s.length }), fillText: (s) => drawn.push(s) }, { get: (o, k) => o[k] ?? (() => {}), set: () => true })
  const title = { ...model.newTitle('a👩‍🚀b\ncd'), motion: 'type', motionLength: 6 }
  for (let at = 0; at < 8; at++) drawTitle({ width: 320, height: 180, getContext: () => ctx }, { title, in: 0, length: 90 }, at)
  const first = drawn.filter((_, i) => i % 2 === 0)
  assert.deepEqual([...new Set(first)], ['a', 'a👩‍🚀', 'a👩‍🚀b'])
  assert.deepEqual(drawn.slice(-2), ['a👩‍🚀b', 'cd'])
})
