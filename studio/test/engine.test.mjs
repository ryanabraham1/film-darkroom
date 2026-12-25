import './setup.mjs'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'

const { analyse } = await import('../src/engine/analyse.ts')
const color = await import('../src/engine/color.ts')
const { covered, fitCrop, fromSource, geometry, toSource } = await import('../src/engine/geometry.ts')
const { curveThrough, finishParams, maskParams, regionCurve, sceneParams, whiteMatrix } = await import('../src/engine/settings.ts')
const { COMPUTE, DRAWN } = await import('../src/engine/film.ts')
const { iccProfile } = await import('../src/engine/export.ts')
const { GROUPS, neutral, newMaskAdjust, newPart, paste, revive, set, starting } = await import('../src/state/edit.ts')

const near = (a, b, e = 1e-6) => assert.ok(Math.abs(a - b) <= e, `${a} is not ${b}`)

test('the no-film curve keeps mid gray and undoes itself', () => {
  near(color.baseCurve(0.18), 0.18, 1e-4)
  for (const y of [0.01, 0.2, 0.7, 0.99]) near(color.baseCurve(color.inverseBaseCurve(y)), y, 1e-9)
})

test('color matrices keep white', () => {
  for (const m of [color.REC2020_P3, color.P3_REC2020, color.P3_SRGB, color.SRGB_REC2020]) color.apply(m, [1, 1, 1]).forEach((v) => near(v, 1, 1e-9))
  near(color.oklab([1, 1, 1])[0], 1, 1e-3)
  near(color.oklab([0.5, 0.5, 0.5])[1], 0, 1e-3)
})

test('a light and its temperature and tint are found from each other', () => {
  for (const [temp, tint] of [[2850, 0], [3800, 21], [5500, 0], [6500, 10], [9000, -30]]) {
    const found = color.describeLight(color.lightXYZ(temp, tint))
    near(found.temp, temp, temp * 0.01)
    near(found.tint, tint, 2)
  }
})

const photo = () => {
  const toXYZ = [0.6, 0.25, 0.1, 0.27, 0.7, 0.03, 0.02, 0.1, 0.97]
  return { width: 6000, height: 4000, baseline: 0, camera: color.cameraColor([2.1, 1, 1.6], toXYZ), analysis: { air: [1, 1, 1], gray: [1, 1, 1], tones: [] } }
}

test('white balance does nothing as shot, and warms for a colder light', () => {
  const p = photo()
  const edit = neutral()
  assert.deepEqual(whiteMatrix(edit, p), [1, 0, 0, 0, 1, 0, 0, 0, 1])
  const same = color.rebalance(p.camera, p.camera.white)
  same.forEach((v, i) => near(v, i % 4 ? 0 : 1, 1e-6))
  const cold = color.apply(whiteMatrix({ ...edit, wb: { mode: 'custom', temp: 9000, tint: 0 } }, p), [1, 1, 1])
  const warm = color.apply(whiteMatrix({ ...edit, wb: { mode: 'custom', temp: 3000, tint: 0 } }, p), [1, 1, 1])
  assert.ok(cold[0] / cold[2] > warm[0] / warm[2])
})

test('places go to the decoded photo and back, however it is turned', () => {
  for (const turns of [0, 1, 2, 3])
    for (const flipX of [false, true]) {
      const edit = neutral()
      Object.assign(edit.crop, { x: 0.1, y: 0.2, w: 0.6, h: 0.5, angle: 7, turns, flipX })
      Object.assign(edit.transform, { vertical: 20, horizontal: -10, scale: 110 })
      edit.lens.distortion = 40
      const g = geometry(edit, 6000, 4000)
      for (const [x, y] of [[0.2, 0.3], [0.9, 0.8]]) {
        const [u, v] = fromSource(g, ...toSource(g, x, y))
        near(u, x, 1e-4)
        near(v, y, 1e-4)
      }
    }
  const plain = geometry(neutral(), 6000, 4000)
  assert.deepEqual([plain.width, plain.height], [6000, 4000])
  assert.deepEqual(toSource(plain, 0.25, 0.75).map((v) => +v.toFixed(9)), [0.25, 0.75])
})

test('a clockwise turn puts the left edge on top', () => {
  const edit = neutral()
  edit.crop.turns = 1
  const [x, y] = toSource(geometry(edit, 6000, 4000), 0.5, 0)
  near(x, 0, 1e-9)
  near(y, 0.5, 1e-9)
})

test('straightening shrinks the crop to what the photo covers', () => {
  const edit = neutral()
  edit.crop.angle = 12
  assert.ok(!covered(geometry(edit, 6000, 4000)))
  const fitted = fitCrop(edit, 6000, 4000)
  assert.ok(covered(geometry(fitted, 6000, 4000)))
  assert.ok(fitted.crop.w > 0.6)
})

test('curves pass through their points and never turn back between rising ones', () => {
  const f = curveThrough([[0, 0], [0.3, 0.1], [0.35, 0.6], [1, 1]])
  near(f(0.3), 0.1)
  let last = -1
  for (let i = 0; i <= 200; i++) {
    assert.ok(f(i / 200) >= last - 1e-9)
    last = f(i / 200)
  }
  const flat = regionCurve(neutral().curve)
  for (const x of [0, 0.3, 1]) near(flat(x), x)
})

test('every setting reaches the shaders without a gap', () => {
  const edit = starting(true)
  edit.masks.push({ id: 'a', name: 'a', visible: true, invert: false, amount: 100, parts: [newPart('linear'), newPart('radial', 'subtract')], adjust: { ...newMaskAdjust(), exposure: 1 } })
  const p = photo()
  const g = geometry(edit, p.width, p.height)
  const at = { outW: 600, outH: 400, x: 0, y: 0 }
  for (const list of [sceneParams(edit, p, g, { ...at, show: -1, masks: 1, scale: 0.1 }), finishParams(edit, { ...at, scale: 0.1, depth: 255 }), maskParams(edit.masks).heads, maskParams(edit.masks).parts])
    assert.ok(list.every(Number.isFinite))
  assert.equal(maskParams(edit.masks).parts.length, 64)
})

test('the photo is measured the same on both sides of a flat gray', () => {
  const [w, h] = [96, 64]
  const a = analyse(new Float32Array(w * h * 3).fill(0.18), w, h)
  near(a.tones[50], Math.log2(0.18), 1e-3)
  for (let i = 0; i < w * h; i += 97) near(a.tone[i * 4] * Math.log2(0.18) + a.tone[i * 4 + 1], Math.log2(0.18), 1e-3)
  a.gray.forEach((v) => near(v / a.gray[1], 1, 1e-3))
})

test('settings are copied by group, and old edits gain what is new', () => {
  const from = set(set(neutral(), 'light.exposure', 1), 'crop.angle', 5)
  const to = paste(neutral(), from, ['light'])
  assert.equal(to.light.exposure, 1)
  assert.equal(to.crop.angle, 0)
  assert.deepEqual(new Set(GROUPS.flatMap((g) => g.keys)), new Set(Object.keys(neutral())))
  assert.equal(revive({ light: { exposure: 2 } }).light.contrast, 0)
})

test('a new photo prints true tones, and one developed before that choice stays soft', () => {
  assert.equal(neutral().film.tones, 'true')
  assert.equal(revive({ film: { id: 'portra400' } }).film.tones, 'soft')
  assert.equal(revive({ film: { id: 'portra400', tones: 'true' } }).film.tones, 'true')
  assert.equal(revive({}).film.tones, 'true')
})

test('the written color profiles are well formed', () => {
  for (const space of ['srgb', 'display-p3']) {
    const p = iccProfile(space)
    const view = new DataView(p.buffer)
    assert.equal(view.getUint32(0), p.length)
    assert.equal(p.length % 4, 0)
    let sum = [0, 0, 0]
    for (let i = 0; i < view.getUint32(128); i++) {
      const name = String.fromCharCode(...p.subarray(132 + i * 12, 136 + i * 12))
      const at = view.getUint32(136 + i * 12)
      assert.ok(at + view.getUint32(140 + i * 12) <= p.length)
      if (/^[rgb]XYZ$/.test(name)) sum = sum.map((v, k) => v + view.getInt32(at + 8 + k * 4) / 65536)
    }
    ;[0.9642, 1, 0.8249].forEach((v, k) => near(sum[k], v, 2e-3))
  }
})

test('film and camera lists are complete', { skip: !existsSync(new URL('../public/data/films.json', import.meta.url)) && 'run npm run assets first' }, () => {
  const read = (name) => JSON.parse(readFileSync(new URL(`../public/data/${name}`, import.meta.url)))
  const films = read('films.json')
  assert.equal(films.length, 60)
  for (const id of ['portra160', 'portra800', 'velvia100', 'tmax400', 'cinestill50d']) assert.ok(films.some((f) => f.id === id))
  const { models, curves } = read('cameras.json')
  assert.equal(models['canon eos r8'].curve, models['canon eos r6 mark ii'].curve)
  assert.equal(models['canon eos r8'].measured, false)
  assert.ok(curves.every((c) => c.length === 243 && c.every((v) => v >= 0)))
})

test('the region sliders never fold the curve back', () => {
  for (const [shadows, darks, lights, highlights] of [[100, -100, 100, -100], [-100, 100, -100, 100], [-100, 0, 0, 0], [0, 0, 0, 100], [100, 100, 100, 100]]) {
    const f = regionCurve({ ...neutral().curve, shadows, darks, lights, highlights })
    for (let i = 1; i <= 1000; i++) assert.ok(f(i / 1000) >= f((i - 1) / 1000) - 1e-9 && f(i / 1000) <= 1)
  }
})

test('a turned or flipped photo keeps its Transform', () => {
  // The same rule as `turn` in ui/Tools.tsx: a quarter turn of the finished picture, not a different correction.
  const edit = neutral()
  Object.assign(edit.transform, { vertical: 30, horizontal: -20, rotate: 4, aspect: 25, scale: 120, x: 8, y: -5 })
  const before = geometry(edit, 6000, 4000)
  const t = edit.transform
  const a = 1.5
  const turned = { ...edit, crop: { ...edit.crop, turns: 1 }, transform: { ...t, horizontal: -t.vertical * a, vertical: t.horizontal * a, x: t.y, y: -t.x, aspect: -t.aspect } }
  const flipped = { ...edit, crop: { ...edit.crop, flipX: true, angle: -0 }, transform: { ...t, rotate: -t.rotate, horizontal: -t.horizontal, x: -t.x } }
  const after = geometry(turned, 6000, 4000)
  const mirror = geometry(flipped, 6000, 4000)
  for (const [u, v] of [[0.1, 0.2], [0.7, 0.9], [0.5, 0.5]]) {
    const want = toSource(before, v, 1 - u)
    toSource(after, u, v).forEach((x, i) => near(x, want[i], 1e-9))
    const same = toSource(before, 1 - u, v)
    toSource(mirror, u, v).forEach((x, i) => near(x, same[i], 1e-9))
  }
})

const shaders = new URL('../public/engine/shaders/wgsl-bundle.json', import.meta.url)
test('what the engine compiles before its first film is compiled ahead', { skip: !existsSync(shaders) && 'run npm run assets first' }, () => {
  const source = JSON.parse(readFileSync(shaders, 'utf8'))
  for (const stem of [...COMPUTE, ...DRAWN, 'fullscreen_vs']) assert.equal(source[stem]?.match(/@(?:compute|vertex|fragment)[^;{]*?fn \w+\(/g)?.length, 1, stem)
  assert.equal(new Set([...COMPUTE, ...DRAWN]).size, 50)
})
