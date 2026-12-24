import './setup.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'

const { BrushLayer } = await import('../src/engine/brush.ts')
const { Pace } = await import('../src/engine/pace.ts')

const [W, H] = [192, 128]
const line = (n, s, more = {}) => ({
  size: 0.08, feather: 50, flow: 70, erase: false,
  points: Array.from({ length: n }, (_, i) => [0.1 + 0.8 * ((i * 0.01 + s * 0.13) % 1), 0.5 + 0.35 * Math.sin(i * 0.05 + s)]).flat(), ...more,
})
/** The plain way: every stroke in full, one over the other. */
function whole(strokes) {
  const total = new Float32Array(W * H)
  for (const s of strokes) {
    const r = Math.max(0.75, s.size * H), hard = r * (1 - Math.min(0.98, s.feather / 100))
    const stroke = new Float32Array(W * H)
    const dab = (cx, cy) => {
      for (let i = 0; i < stroke.length; i++) {
        const d = Math.hypot((i % W) - cx, Math.floor(i / W) - cy)
        if (d >= r) continue
        const t = d <= hard ? 1 : 1 - (d - hard) / (r - hard)
        stroke[i] = Math.max(stroke[i], t * t * (3 - 2 * t))
      }
    }
    for (let i = 0; i < s.points.length; i += 2) {
      const [x, y] = [s.points[i] * W, s.points[i + 1] * H]
      if (!i) { dab(x, y); continue }
      const [px, py] = [s.points[i - 2] * W, s.points[i - 1] * H]
      const n = Math.max(1, Math.ceil(Math.hypot(x - px, y - py) / Math.max(1, r * 0.2)))
      for (let k = 1; k <= n; k++) dab(px + ((x - px) * k) / n, py + ((y - py) * k) / n)
    }
    for (let i = 0; i < total.length; i++) {
      const v = (stroke[i] * s.flow) / 100
      total[i] = s.erase ? total[i] * (1 - v) : 1 - (1 - total[i]) * (1 - v)
    }
  }
  return total.map((v) => Math.round(v * 255))
}
const alike = (a, b) => assert.ok(a.every((v, i) => Math.abs(v - b[i]) <= 1))

test('a brush painted as the hand moves is the same as one painted at once', () => {
  const layer = new BrushLayer(W, H)
  const sent = new Uint8Array(W * H)
  const show = (strokes) => {
    const area = layer.paint(strokes)
    if (area) for (let y = area[1]; y < area[3]; y++) for (let x = area[0]; x < area[2]; x++) sent[y * W + x] = layer.bytes[y * W + x]
    // What is said to have changed is all that did.
    assert.deepEqual(sent, layer.bytes)
  }
  const all = [line(20, 0), line(16, 1, { erase: true, flow: 100 }), line(12, 2, { size: 0.2, feather: 100 }), line(1, 3, { feather: 0 })]
  for (let k = 0; k < all.length; k++)
    for (let n = 2; n <= all[k].points.length; n += 6) show([...all.slice(0, k), { ...all[k], points: all[k].points.slice(0, n) }])
  show(all)
  alike(layer.bytes, whole(all))
  assert.equal(layer.paint(all), null)
  // Taking strokes back, changing an old one and beginning again.
  for (const next of [all.slice(0, 2), [{ ...all[0], flow: 30 }, all[1]], [], [line(5, 4), all[0]]]) {
    show(next)
    alike(layer.bytes, whole(next))
  }
})

test('frames are drawn smaller when they are slow and larger again when they are not', () => {
  const settle = (pace, cost) => { for (let i = 0; i < 20; i++) pace.took(cost(pace.scale)); return pace.scale }
  const pace = new Pace(0)
  assert.equal(settle(pace, () => 5), 1)
  assert.equal(settle(pace, (s) => 80 * s * s), 0.5)
  assert.equal(settle(pace, (s) => 5000 * s * s), 0.35)
  assert.equal(settle(pace, (s) => 4 + 10 * s * s), 1)
  // At a steady cost it does not go back and forth.
  for (let cost = 10; cost < 200; cost += 3) {
    const p = new Pace(2)
    const at = settle(p, (s) => cost * s * s)
    for (let i = 0; i < 6; i++) { p.took(cost * p.scale ** 2); assert.equal(p.scale, at) }
  }
})
