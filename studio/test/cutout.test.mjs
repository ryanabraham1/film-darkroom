import './setup.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'

const { whole, shapeOf, overlap, finer, Rotoscope, GRID } = await import('../src/video/rotoscope.ts')
const { frameOf, finished, Steady, inmost, resize, evened } = await import('../src/video/mattes.ts')

const [w, h] = [160, 96]
/** A picture with something to hold on to everywhere, and a patterned disc on it. */
const pattern = (x, y) => 0.5 + 0.2 * Math.sin(x * 0.9 + Math.sin(y * 0.4) * 2) + 0.2 * Math.sin(y * 1.1 + Math.cos(x * 0.5) * 2)
const picture = (cx, cy, r) => Float32Array.from({ length: w * h }, (_, i) => { const [x, y] = [i % w, Math.floor(i / w)]; return Math.hypot(x - cx, y - cy) < r ? pattern(x - cx + 300, y - cy + 70) : 0.3 + 0.1 * Math.sin(x * 0.3) * Math.sin(y * 0.37) })
/** What a network might say of it, with its line `off` pixels too far out. */
const field = (cx, cy, r, off = 0) => Float32Array.from({ length: w * h }, (_, i) => (r + off - Math.hypot((i % w) - cx, Math.floor(i / w) - cy)) * 3)
const area = (m) => m.reduce((s, v) => s + v, 0)

test('a line that jumps in and out is steadied, and does not trail behind what moves', () => {
  const spots = [[60, 44], [67, 46], [74, 48]]
  const off = [0, 1.2, 0]
  const all = spots.map(([x, y], i) => frameOf(i, field(x, y, 22, off[i]), picture(x, y, 22), w, h))
  const alone = finished(all[1], [])
  const steady = finished(all[1], [all[0], all[2]])
  const right = finished(frameOf(1, field(67, 46, 22), picture(67, 46, 22), w, h), [])
  assert.ok(Math.abs(area(steady) - area(right)) < Math.abs(area(alone) - area(right)) * 0.6, `${area(alone)} ${area(steady)} ${area(right)}`)
  // Its middle is where it is now, not between then and now.
  let [x, n] = [0, 0]
  steady.forEach((v, i) => { x += v * (i % w); n += v })
  assert.ok(Math.abs(x / n - 67) < 0.3, `middle at ${x / n}`)
})

test('a neighbor in which something else covers the subject does not eat into it', () => {
  const now = frameOf(1, field(70, 48, 22), picture(70, 48, 22), w, h)
  const half = field(70, 48, 22).map((v, i) => (i % w > 70 ? -20 : v))
  const near = area(finished(now, [frameOf(0, half, picture(70, 48, 22), w, h)]))
  assert.ok(Math.abs(near / area(finished(now, [])) - 1) < 0.02)
})

test('a frame without the subject stays empty', () => {
  const gone = frameOf(1, new Float32Array(w * h).fill(-20), picture(0, 0, 0), w, h)
  assert.equal(area(finished(gone, [frameOf(0, field(70, 48, 22), picture(70, 48, 22), w, h)])), 0)
})

test('soft coverage stays soft, and a part missed in one frame alone comes back', () => {
  const soft = (hole) => Float32Array.from({ length: w * h }, (_, i) => { const [x, y] = [i % w, Math.floor(i / w)]; const d = 22 - Math.hypot(x - 70, y - 48); return hole && Math.hypot(x - 78, y - 48) < 5 ? 0 : Math.min(1, Math.max(0, 0.5 + d / 12)) })
  const p = picture(70, 48, 22)
  const out = evened(frameOf(1, soft(true), p, w, h, true), [0, 2].map((i) => frameOf(i, soft(false), p, w, h, true)))
  assert.ok(out[48 * w + 78] > 0.9, `${out[48 * w + 78]}`)
  assert.ok(Math.abs(out[48 * w + 92] - soft(false)[48 * w + 92]) < 0.1)
})

test('every frame comes back once, in order, and one that is only leaned on does not', () => {
  const f = (i) => frameOf(i, field(70, 48, 20), picture(70, 48, 20), w, h)
  const s = new Steady()
  assert.deepEqual([4, 5, 6].flatMap((i) => s.add(f(i))).concat(s.end(), s.end()).map((r) => r.i), [4, 5, 6])
  const back = new Steady()
  assert.deepEqual([...back.add(f(4), false), ...back.add(f(3)), ...back.add(f(2)), ...back.end()].map((r) => r.i), [3, 2])
})

test('the inmost place is in the middle, or away from what is not meant', () => {
  const m = Uint8Array.from({ length: w * h }, (_, i) => (i % w >= 20 && i % w < 140 && Math.floor(i / w) >= 30 && Math.floor(i / w) < 70 ? 255 : 0))
  const [, y] = inmost(m, w, h)
  assert.ok(Math.abs(y * h - 50) < 2)
  const [x] = inmost(m, w, h, [40 / w, 50 / h])
  assert.ok(x * w > 95, `${x * w}`)
  assert.equal(inmost(new Uint8Array(w * h), w, h), null)
})

test('a click means the whole thing, unless a part is beyond doubt', () => {
  const s = (area, firm) => ({ area, firm, x: 0, y: 0, box: [0, 0, 1, 1] })
  // A coat over the gnome that wears it
  assert.equal(whole([0.8, 0.33, 0.63, 0.8], [s(550, 0.6), s(1880, 0.85), s(549, 0.73), s(511, 0.87)]), 1)
  // A tractor far away, over its bonnet: its line is as sharp as it can be at that size
  assert.equal(whole([0.48, 0.15, 0.29, 0.2], [s(211, 0.81), s(694, 0.73), s(192, 0.9), s(32, 0.68)]), 1)
  // One ball, over that ball with another
  assert.equal(whole([0.97, 0.61, 0.98, 0.11], [s(2680, 0.95), s(3801, 0.81), s(2709, 0.98), s(326, 0.7)]), 2)
  // What goes against a click is out, however sure
  assert.equal(whole([0.7, 0.9, 0.5, 0.3], [s(3000, 0.5), s(6000, 0.96), s(2800, 0.79), s(800, 0.4)], [false, false, true, true]), 2)
  assert.equal(whole([0.69, 0.12, 0.25, 0.74], [s(449, 0.65), s(6282, 0.83), s(2958, 0.84), s(453, 0.78)], [true, false, true, true]), 2)
})

test('grids are read where their places are', () => {
  const v = Float32Array.from({ length: 64 }, (_, i) => i % 8)
  const big = finer(v, 8, 4)
  assert.ok(Math.abs(big[16 * 32 + 16] - 3.625) < 1e-5)
  assert.ok(Math.abs(resize(v, 8, 8, 32, 32)[16 * 32 + 16] - 3.625) < 1e-5)
})

// --- A stand-in for the networks: the subject is a square whose place each frame says, and the memories used are kept.
const TABLES = new Float32Array(7 * 64 + 256)
function stand(script) {
  const asked = []
  let now = null
  const t = (data, dims) => ({ data, dims })
  class Make { constructor(type, data, dims) { Object.assign(this, { type, data, dims }) } }
  const square = ([x, y, r]) => Float32Array.from({ length: GRID * GRID }, (_, i) => (r && Math.abs((i % GRID) - x) < r && Math.abs(Math.floor(i / GRID) - y) < r ? 8 : -8))
  const nets = {
    see: { run: async () => ({ feats0: t(null), feats1: t(null), feats2: t(new Float32Array(256 * 4096)), pos2: t(new Float32Array(256 * 4096)) }) },
    recall: { run: async (f) => { asked.push(f.spatial_memory.dims[0] / 512); return { conditioned_features: t(new Float32Array(256 * 4096)) } } },
    cut: { run: async () => { const { object, masks, scores } = script[now](asked.at(-1)); const all = new Float32Array(4 * GRID * GRID); masks.forEach((m, k) => all.set(square(m), k * GRID * GRID)); return { masks: t(all), iou_scores: t(Float32Array.from(scores)), object_pointers: t(new Float32Array(4 * 256)), object_score_logits: t(Float32Array.of(object)) } } },
    keep: { run: async () => ({ memory_tokens: t(new Float32Array(512 * 64)), memory_pos_enc: t(new Float32Array(512 * 64)) }) },
  }
  const eye = new Rotoscope(nets, Make, TABLES)
  return { asked, look: (i, dots) => { now = i; return eye.look(new Float32Array(0), dots) } }
}
const same = (m, s = 0.95, object = 9) => () => ({ object, masks: [m, m, m, m], scores: [s, s, s + 0.01, s] })

test('once gone, the subject is looked for by what was pointed at alone', async () => {
  const here = [100, 100, 30]
  // It comes back elsewhere, and only a search without the last memories finds it.
  const back = (memories) => (memories === 1 ? same([200, 60, 30], 0.95, 4)() : same([0, 0, 0], 0, -3)())
  const { asked, look } = stand([same(here), same(here), same(here), same([0, 0, 0], 0, -6), same([0, 0, 0], 0, -6), back, same([200, 60, 30])])
  const seen = []
  for (let i = 0; i < 7; i++) seen.push(await look(i, i ? [] : [[0.4, 0.4, true]]))
  assert.deepEqual(seen.map((s) => s.there), [true, true, true, false, false, true, true])
  assert.deepEqual(asked, [1, 2, 3, 1, 1, 2])
  assert.equal(Math.round(shapeOf(seen[5].mask).x), 200)
})

test('of a subject in two halves the whole is taken, but not one much larger than it was', async () => {
  const whole = [100, 100, 30]
  const part = [90, 100, 18]
  const { look } = stand([
    same(whole),
    () => ({ object: 9, masks: [part, whole, part, part], scores: [0.95, 0.7, 0.96, 0.9] }),
    () => ({ object: 9, masks: [part, [100, 100, 60], part, part], scores: [0.95, 0.7, 0.96, 0.9] }),
  ])
  const first = await look(0, [[0.4, 0.4, true]])
  assert.ok(overlap((await look(1, [])).mask, first.mask) > 0.99)
  assert.ok(shapeOf((await look(2, [])).mask).area < 1400)
})

test('mask textures are destroyed, but never while a picture may still read them', async () => {
  globalThis.GPUTextureUsage ??= { TEXTURE_BINDING: 4, COPY_DST: 2 }
  const { maskAt, freeMasks, showMasks, pack } = await import('../src/video/cutouts.ts')
  const made = []
  let recorded = []
  let turn = Promise.resolve()
  const s = {
    gpu: { device: { createTexture: () => { const t = { gone: false, destroy() { this.gone = true } }; made.push(t); return t }, queue: { writeTexture() {} } } },
    alone: (work) => { const run = turn.then(work, work); turn = run.catch(() => {}); return run },
    flush() { assert.ok(recorded.every((t) => !t.gone), 'work was sent that reads a destroyed texture'); recorded = [] },
  }
  showMasks('m', { w: 4, h: 4, fps: 1, from: 0, frames: await Promise.all(Array.from({ length: 60 }, () => pack(new Uint8Array(16)))) })
  await s.alone(async () => {
    for (let i = 0; i < 60; i++) recorded.push(await maskAt(s, 'm', i))
    assert.equal(made.filter((t) => t.gone).length, 0)
    s.flush()
  })
  await turn
  assert.deepEqual([made.length, made.filter((t) => t.gone).length], [60, 20])
  // The player closes with a picture half made, whose masks come after that.
  const last = s.alone(async () => { recorded.push(await maskAt(s, 'm', 0), await maskAt(s, 'm', 59)) })
  await freeMasks(s)
  await last
  await turn
  assert.ok(made.every((t) => t.gone))
  assert.equal((await maskAt(s, 'm', 5)).gone, false)
})
