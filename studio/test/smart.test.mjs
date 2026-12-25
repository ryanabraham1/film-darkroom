import './setup.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'

const { GRID, HAIR, SKIN, FACE, CLOTHES, peopleOf, fieldOfPeople, cellAt, answer, outline, boundsOf, covering, lay, distances, agree, REACH } = await import('../src/engine/smart.ts')
const { activeMasks, maskParams, layersOf } = await import('../src/engine/settings.ts')
const { neutral, newMaskAdjust, newPart } = await import('../src/state/edit.ts')
const { PART_STRIDE } = await import('../src/engine/shaders.ts')

const ALL = [0, 0, 1, 1]
const grid = (f) => Float32Array.from({ length: GRID * GRID }, (_, i) => f(i % GRID, Math.floor(i / GRID)))
const count = (v) => v.reduce((n, x) => n + (x > 0), 0)

/** Someone in a shirt with bare arms, as the model of people would answer. */
function person() {
  const kind = (x, y) => (x >= 100 && x < 156 && y >= 30 && y < 45 ? HAIR : x >= 104 && x < 152 && y >= 45 && y < 100 ? FACE
    : x >= 114 && x < 142 && y >= 100 && y < 120 ? SKIN : x >= 80 && x < 176 && y >= 120 && y < 220 ? CLOTHES
      : ((x >= 60 && x < 80) || (x >= 176 && x < 196)) && y >= 130 && y < 210 ? SKIN : 0)
  const logits = new Float32Array(GRID * GRID * 6)
  for (let i = 0; i < GRID * GRID; i++) logits[i * 6 + kind(i % GRID, Math.floor(i / GRID))] = 6
  return peopleOf(logits)
}

test('a click on a neck takes the neck, not the face over it or the arms, which are skin too', () => {
  const p = person()
  const at = [0.5, 110 / GRID]
  assert.equal(p.kinds[cellAt(ALL, at)], SKIN)
  const neck = fieldOfPeople(p, ALL, { by: 'part', at, kind: SKIN })
  assert.equal(count(neck), 28 * 20)
  assert.equal(count(fieldOfPeople(p, ALL, { by: 'group', group: 'neck' })), 28 * 20)
  assert.equal(count(fieldOfPeople(p, ALL, { by: 'group', group: 'skin' })), 28 * 20 + 2 * 20 * 80 + 48 * 55)
  assert.equal(fieldOfPeople(p, ALL, { by: 'part', at: [0.02, 0.02], kind: SKIN }), null)
})

test('a click takes the whole of a thing or a part of it, and leaves out the model\'s scraps', () => {
  const disc = (r, scrap = false) => grid((x, y) => (scrap && x < 4 && y < 4 ? 3 : (r - Math.hypot(x - 128, y - 128)) * 2))
  const masks = new Float32Array(4 * GRID * GRID)
  ;[disc(30), disc(80, true), disc(32), disc(10)].forEach((m, k) => masks.set(m, k * GRID * GRID))
  const cell = 128 * GRID + 128
  const near = (v, r) => assert.ok(Math.abs(count(v) / (Math.PI * r * r) - 1) < 0.03, `${count(v)} for ${r}`)
  near(answer(masks, [0.8, 0.3, 0.7, 0.4], 'whole', cell), 80)
  near(answer(masks, [0.8, 0.3, 0.7, 0.4], 'part', cell), 30)
  near(answer(masks, [0.7, 0.3, 0.99, 0.4], 'whole', cell), 32)
  near(answer(masks, [0.7, 0.3, 0.99, 0.4], 'whole', cell, true), 80)
})

test('outlines are closed, smooth, and lie where the selection does, also at the edge of the photo', () => {
  const box = [0.2, 0.4, 0.6, 0.9]
  const ring = outline(grid((x, y) => 40 - Math.hypot(x + 0.5 - 128, y + 0.5 - 128)), box)
  assert.equal(ring.length, 1)
  for (let i = 0; i < ring[0].length; i += 2) {
    const [x, y] = [((ring[0][i] - 0.2) / 0.4) * GRID, ((ring[0][i + 1] - 0.4) / 0.5) * GRID]
    assert.ok(Math.abs(Math.hypot(x - 128, y - 128) - 40) < 0.1)
  }
  const cut = outline(grid((x) => 20 - x), ALL)
  assert.equal(cut.length, 1)
  assert.ok(cut[0].every((v) => v >= 0 && v <= 1))
  assert.equal(outline(grid((x, y) => (Math.hypot(x - 128, y - 128) > 20 ? 1 : -1)), ALL).length, 2)
  const b = boundsOf(grid((x, y) => (x >= 64 && x < 128 && y >= 0 && y < 32 ? 1 : -1)), box)
  ;[0.3, 0.4, 0.4, 0.4625].forEach((v, i) => assert.ok(Math.abs(b[i] - v) < 1e-9))
})

test('what is found from closer by is held against what was pointed at', () => {
  const wide = grid((x, y) => (x >= 64 && x < 128 && y >= 64 && y < 128 ? 1 : -1))
  const near = grid((x, y) => (x >= 64 && x < 192 && y >= 64 && y < 192 ? 1 : -1))
  assert.ok(agree(wide, ALL, near, [0.125, 0.125, 0.625, 0.625]) > 0.97)
  assert.ok(agree(wide, ALL, near, [0.5, 0.5, 1, 1]) < 0.01)
})

test('the edge of a mask goes to the edge in the picture', () => {
  const [w, h] = [600, 400]
  // The picture's edge is at 303, and the network puts it almost a step of its grid, 2.3 pixels, too far left.
  const gray = Float32Array.from({ length: w * h }, (_, i) => (i % w < 303 ? 0.7 : 0.2))
  const cover = covering(grid((x) => (301 / w) * GRID - x - 0.5), gray, w, h)
  const row = cover.subarray(200 * w, 201 * w)
  const edge = row.findIndex((v) => v < 0.5)
  assert.ok(Math.abs(edge - 303) <= 1, `${edge}`)
  assert.ok(row[295] > 0.98 && row[303] < 0.02)
})

test('selections that share an edge leave no seam, and what is taken away is gone', () => {
  const mask = new Uint8Array(40)
  const left = Float32Array.from({ length: 40 }, (_, i) => (i < 20 ? 1 : i === 20 ? 0.4 : 0))
  const right = left.map((v) => 1 - v)
  lay(mask, 40, left, [0, 0, 40, 1], false)
  lay(mask, 40, right, [0, 0, 40, 1], false)
  assert.ok(mask.every((v) => v >= 254))
  lay(mask, 40, right, [0, 0, 40, 1], true)
  assert.ok(mask[10] === 255 && mask[30] <= 1)
})

test('distances run evenly away from an edge on both sides', () => {
  const [w, h] = [200, 60]
  const far = distances(Uint8Array.from({ length: w * h }, (_, i) => (i % w < 100 ? 255 : 0)), w, h)
  const at = (x) => ((far[30 * w + x] - 128) / 127) * REACH
  for (const [x, d] of [[99, 0.5], [90, 9.5], [100, -0.5], [120, -20.5], [10, REACH], [190, -REACH]]) assert.ok(Math.abs(at(x) - d) < 0.6, `${x}: ${at(x)}`)
})

test('masks that change nothing yet do not have the photo made again, and layers keep their places without them', () => {
  const mask = (part, adjust = {}) => ({ id: part.id, name: '', visible: true, invert: false, amount: 100, parts: [part], adjust: { ...newMaskAdjust(), ...adjust } })
  const [a, b, c] = [newPart('brush'), newPart('smart'), newPart('smart')]
  Object.assign(b, { area: 'one' })
  Object.assign(c, { area: 'two', edge: 50 })
  const edit = { ...neutral(), masks: [mask(a), mask(b), mask(c, { exposure: 1 })] }
  assert.deepEqual(activeMasks(edit).map((m) => m.id), [c.id])
  assert.deepEqual(layersOf(edit.masks).map((l) => l.area ?? 'strokes'), ['strokes', 'one', 'one', 'two', 'two'])
  const { parts } = maskParams(activeMasks(edit), edit.masks)
  assert.equal(parts.length, PART_STRIDE)
  assert.deepEqual([parts[0], parts[4], parts[9]], [5, 0.5, 3])
})
