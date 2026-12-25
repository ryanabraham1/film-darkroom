import './setup.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'

const { findSource, packSpots, pathOf, strokeOf, SPOT_STRIDE } = await import('../src/engine/heal.ts')

const W = 1800
const H = 1200
const noise = (x, y) => { const v = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453; return v - Math.floor(v) - 0.5 }

/** Reads pieces of a made-up photo, as the renderer does from its smaller copies. */
const reader = (color) => async (level, [x0, y0, x1, y1]) => {
  const k = 2 ** level
  const [width, height] = [Math.floor(W / k), Math.floor(H / k)]
  const [x, y] = [Math.floor(x0 * width), Math.floor(y0 * height)]
  const [w, h] = [Math.ceil(x1 * width) - x, Math.ceil(y1 * height) - y]
  const rgb = new Float32Array(w * h * 3)
  const n = Math.min(4, k)
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) for (let b = 0; b < n; b++) for (let a = 0; a < n; a++) {
    const c = color(Math.floor((x + i + (a + 0.5) / n) * k), Math.floor((y + j + (b + 0.5) / n) * k))
    for (let q = 0; q < 3; q++) rgb[(j * w + i) * 3 + q] += c[q] / (n * n)
  }
  return { level, width, height, x, y, w, h, rgb }
}
const spot = (points, radius, more = {}) => {
  const line = strokeOf(points.map((v, i) => v / (i % 2 ? H : W)), radius / H, W / H)
  return { id: 'a', mode: 'heal', radius: radius / H, feather: 40, opacity: 100, ...line, sx: line.x, sy: line.y, ...more }
}
const find = async (s, color, others = [], not = []) => {
  const o = await findSource(s, others, { width: W, height: H }, reader(color), not)
  return [o.x * W, o.y * H]
}
const sky = (x, y) => [0.2, 0.3, 0.5].map((v) => v * (1 + noise(x, y) * 0.04))

test('a stroke keeps its shape with few points, and its middle lies on it', () => {
  const straight = strokeOf(Array.from({ length: 100 }, (_, i) => [0.1 + i * 0.005, 0.5]).flat(), 0.01, 1.5)
  assert.equal(straight.path.length, 4)
  assert.ok(Math.abs(straight.x - 0.3475) < 1e-6 && straight.y === 0.5)
  const bent = strokeOf([0.1, 0.1, 0.1, 0.3, 0.3, 0.3], 0.01, 1)
  assert.deepEqual(pathOf(bent).map((v) => +v.toFixed(5)), [0.1, 0.1, 0.1, 0.3, 0.3, 0.3])
  assert.deepEqual(strokeOf([0.4, 0.6], 0.01, 1.5), { x: 0.4, y: 0.6, path: [0, 0] })
  // There and back again ends where it began.
  assert.equal(strokeOf([0.1, 0.1, 0.5, 0.1, 0.1, 0.1], 0.01, 1).path.length, 6)
})

test('a spot on a slanting edge is copied from along that edge', async () => {
  const edge = (x, y) => (y > 600 + (x - 900) * 0.5 ? [0.05, 0.08, 0.04] : sky(x, y))
  const color = (x, y) => (Math.hypot(x - 900, y - 600) < 14 ? [0.6, 0.02, 0.02] : edge(x, y))
  const [dx, dy] = await find(spot([900, 600], 22), color)
  assert.ok(Math.abs(dy - dx * 0.5) <= 1, `${dx} ${dy}`)
  assert.ok(Math.hypot(dx, dy) > 36)
})

test('what is copied holds nothing else, and is neither under the stroke nor under another one', async () => {
  const dots = [[900, 600], [955, 600], [845, 600], [900, 655], [900, 545]]
  const color = (x, y) => (dots.some(([a, b]) => Math.hypot(x - a, y - b) < 10) ? [0.05, 0.05, 0.05] : sky(x, y))
  const [dx, dy] = await find(spot([900, 600], 16), color)
  for (const [a, b] of dots) assert.ok(Math.hypot(900 + dx - a, 600 + dy - b) > 25, `${dx} ${dy}`)
  const other = spot([1000, 600], 60, { id: 'b' })
  const free = await find(spot([900, 600], 16), sky, [other])
  assert.ok(Math.hypot(free[0] - 100, free[1]) > 74)
})

test('a wire painted over from side to side is copied from beside it', async () => {
  const at = (x) => 400 + x * 0.1
  const color = (x, y) => (Math.abs(y - at(x)) < 4 ? [0.02, 0.02, 0.02] : y > 800 ? [0.1, 0.2, 0.05] : sky(x, y))
  const [dx, dy] = await find(spot([100, at(100), 900, at(900), 1700, at(1700)], 10), color)
  assert.ok(Math.abs(dy - dx * 0.1) > 13, `${dx} ${dy}`)
  assert.ok(at(1700) + dy < 800)
})

test('texture is matched: grass is healed from grass, though smooth green lies nearer', async () => {
  const color = (x, y) => (Math.hypot(x - 400, y - 600) < 12 ? [0.9, 0.9, 0.9] : [0.1, 0.2, 0.05].map((v) => v * (1 + (x < 440 ? noise(x >> 2, y >> 2) * 1.2 : 0))))
  const [dx] = await find(spot([400, 600], 18), color)
  assert.ok(400 + dx < 424, `${dx}`)
})

test('asked again, it finds somewhere else', async () => {
  const s = spot([900, 600], 20)
  const first = await find(s, sky)
  const second = await find(s, sky, [], [{ x: first[0] / W, y: first[1] / H }])
  assert.ok(Math.hypot(first[0] - second[0], first[1] - second[1]) > 28)
})

test('in a corner, and with nowhere good to go, a place is still found', async () => {
  const corner = await find(spot([5, 5], 30), sky)
  assert.ok(corner[0] >= 0 && corner[1] >= 0 && Math.hypot(...corner) > 30)
  const most = await find(spot([100, 300, 1700, 300, 1700, 900, 100, 900], 170), sky)
  assert.ok(most.every(Number.isFinite))
})

test('the shader is told of old spots as before, and of strokes with a ring that keeps clear of others', () => {
  const old = { id: 'o', mode: 'heal', x: 0.5, y: 0.5, sx: 0.6, sy: 0.5, radius: 0.02, feather: 40, opacity: 100 }
  const line = spot([400, 600, 800, 600], 20, { sy: 0.6 })
  const across = spot([600, 500, 600, 700], 20, { id: 'c' })
  const p = packSpots([old, line, across], 1.5, H)
  const head = (i) => Array.from(p.subarray(i * SPOT_STRIDE, (i + 1) * SPOT_STRIDE))
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} ${b}`)
  ;[0.1, 0, 0.02, 0.4, 1, 1].forEach((v, i) => near(head(0)[i], v))
  assert.deepEqual([head(0)[7], head(0)[9], head(0)[10], head(0)[11]], [1, 20, 0, 0])
  near(p[head(0)[8]], 0.5 + 0.02 / 1.5)
  const [first, n] = [head(1)[8], head(1)[9]]
  assert.ok(n > 40)
  for (let k = 0; k < n; k++) {
    const [x, y] = [p[first + k * 2] * W, p[first + k * 2 + 1] * H]
    const d = Math.hypot(x - Math.min(800, Math.max(400, x)), y - 600)
    assert.ok(d > 21 && d < 22.5, `${x} ${y}`)
    assert.ok(Math.abs(x - 600) >= 20 - 1e-3, `${x}`)
  }
})
