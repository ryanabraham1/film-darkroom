import './setup.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'

const spaces = await import('../src/video/spaces.ts')
const lut = await import('../src/video/lut.ts')
const model = await import('../src/video/model.ts')
const time = await import('../src/video/timeline.ts')
const track = await import('../src/video/track.ts')
const { smooth } = await import('../src/video/steady.ts')
const params = await import('../src/video/params.ts')
const ride = await import('../src/video/ride.ts')
const marks = await import('../src/video/marks.ts')

const near = (a, b, e = 1e-6, what = '') => assert.ok(Math.abs(a - b) <= e, `${what} ${a} is not ${b}`)

test('the working curve undoes itself, below black and over white too', () => {
  for (const x of [-0.02, 0, 0.001, 0.18, 1, 4.25, 30]) near(spaces.fromWork(spaces.toWork(x)), x, 1e-9 + Math.abs(x) * 1e-9)
})

test('every encoding undoes itself and is not broken where its parts meet', () => {
  for (const s of spaces.SPACES) {
    let last = -Infinity
    for (let i = 5; i <= 100; i++) {
      const v = i / 100
      const x = s.decode(v)
      assert.ok(x >= last - 1e-9, `${s.id} goes back at ${v}`)
      last = x
      if (s.id === 'apple' || s.id === 'nlog' || s.id === 'pq') continue // Checked on light below: they start above zero.
      if (x < 0) continue // Under black there is nothing to give back in some of them.
      near(s.encode(x), v, 2e-3, s.id)
    }
    for (const x of [0.02, 0.18, 0.9]) near(s.decode(s.encode(x)), x, x * 0.004, s.id)
  }
})

test('middle gray is where each maker says it is', () => {
  // Code values for 18% gray from the makers' own papers, as parts of full scale.
  const gray = { slog3: 420 / 1023, logc3: 0.391, logc4: 0.2784, vlog: 0.423, clog2: 0.398, clog3: 0.343, flog2: 0.391, flog: 0.459, nlog: 0.364, dlog: 0.3988, apple: 0.488, dwg: 0.336, acescct: 0.4136, red: 0.3333, bmd5: 0.3836 }
  for (const [id, v] of Object.entries(gray)) near(spaces.spaceById(id).encode(0.18), v, 0.004, id)
})

test('gray stays gray through every set of primaries', () => {
  for (const s of spaces.SPACES) {
    const v = spaces.intoWork(s, [0.5, 0.5, 0.5])
    near(v[0], v[1], 1e-3, s.id)
    near(v[2], v[1], 1e-3, s.id)
  }
})

test('names say how footage was recorded', () => {
  for (const [name, id] of [['A001_SLog3_SGamut3Cine.mp4', 'slog3'], ['clip C-Log2.mov', 'clog2'], ['Canon Log 3 to 709.cube', 'clog3'], ['P100_VLOG.mov', 'vlog'], ['ARRI LogC4.mov', 'logc4'], ['FLog2.mov', 'flog2'], ['DJI_0001 D-Log.mp4', 'dlog'], ['Kodak 2383 D65.cube', 'cineon'], ['holiday.mp4', null]])
    assert.equal(spaces.guessSpace(name), id, name)
})

test('a LUT is written, read and looked up without changing', () => {
  const n = 9
  const data = new Float32Array(n ** 3 * 3)
  let i = 0
  for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++) { data[i++] = (r / 8) ** 0.8; data[i++] = (g / 8) * 0.9 + (b / 8) * 0.1; data[i++] = b / 8 }
  const cube = lut.parseCube(lut.writeCube({ size: n, low: [0, 0, 0], high: [1, 1, 1], data, title: 'A "test"' }, ['a note']))
  assert.equal(cube.size, n)
  data.forEach((v, k) => near(cube.data[k], v, 1e-6))
  lut.sampleCube(cube, [0.5, 0.25, 0.75]).forEach((v, c) => near(v, [0.5 ** 0.8, 0.3, 0.75][c], 1e-5))
  // Grays of a table that keeps them stay gray between its points.
  const same = lut.parseCube(`LUT_3D_SIZE 2\n${[0, 1].flatMap((b) => [0, 1].flatMap((g) => [0, 1].map((r) => `${r} ${g} ${b}`))).join('\n')}`)
  lut.sampleCube(same, [0.3, 0.3, 0.3]).forEach((v) => near(v, 0.3, 1e-6))
})

test('one-channel LUTs, input ranges and broken files are understood', () => {
  const one = lut.parseCube('LUT_1D_SIZE 3\n0 0 0\n0.25 0.5 0.75\n1 1 1\n')
  lut.sampleCube(one, [0.5, 0.5, 0.5]).forEach((v, c) => near(v, [0.25, 0.5, 0.75][c], 1e-4))
  const wide = lut.parseCube('LUT_3D_SIZE 2\nDOMAIN_MIN -1 -1 -1\nDOMAIN_MAX 1 1 1\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n')
  near(lut.sampleCube(wide, [0, 0, 0])[0], 0.5)
  assert.throws(() => lut.parseCube('hello'), /not a \.cube|no LUT size/)
  assert.throws(() => lut.parseCube('LUT_3D_SIZE 2\n0 0 0\n'), /should have 8/)
})

const media = [{ id: 'm', kind: 'video', duration: 10, sound: true }]
const clip = (start, length, more = {}) => model.newClip('media', { media: 'm', start, length, ...more })
const made = (video, audio = []) => {
  const s = model.newSequence('t')
  s.tracks[0].clips = video
  s.tracks[2].clips = audio
  return s
}
const at = (t) => t.clips.map((c) => [c.start, c.length, c.in])

test('a clip placed over others trims, splits and replaces them', () => {
  const s = made([clip(0, 50), clip(50, 50, { in: 10 })])
  time.place(s.tracks[0], clip(40, 20, { in: 100 }))
  assert.deepEqual(at(s.tracks[0]), [[0, 40, 0], [40, 20, 100], [60, 40, 20]])
  time.place(s.tracks[0], clip(10, 5, { in: 7 }))
  assert.deepEqual(at(s.tracks[0]).slice(0, 3), [[0, 10, 0], [10, 5, 7], [15, 25, 15]])
})

test('cutting keeps every frame where it was, backward clips too', () => {
  for (const reverse of [false, true]) {
    const s = made([clip(10, 60, { in: 24, speed: 1.5, reverse })])
    const before = Array.from({ length: 60 }, (_, i) => model.localTime(s.tracks[0].clips[0], 10 + i))
    time.split(s, 33)
    const after = Array.from({ length: 60 }, (_, i) => { const c = s.tracks[0].clips.find((x) => 10 + i < model.endOf(x)); return model.localTime(c, 10 + i) })
    before.forEach((v, i) => near(after[i], v, 1e-9, `${reverse} ${i}`))
  }
})

test('linked sound is cut with its picture and the halves stay paired', () => {
  const s = made([clip(0, 60, { link: 'a' })], [clip(0, 60, { link: 'a' })])
  time.split(s, 20)
  const [v, a] = [s.tracks[0].clips, s.tracks[2].clips]
  assert.equal(v[1].link, a[1].link)
  assert.notEqual(v[0].link, v[1].link)
})

test('trims stop at the end of the footage and at the next clip', () => {
  const s = made([clip(0, 100, { in: 20 }), clip(120, 50)])
  assert.equal(time.trim(s, media, s.tracks[0].clips[0].id, 'tail', 500, 'trim'), 20)
  assert.equal(time.trim(s, media, s.tracks[0].clips[0].id, 'head', -500, 'ripple'), -20)
  assert.deepEqual(at(s.tracks[0]), [[0, 140, 0], [140, 50, 0]])
})

test('ripple, roll, slip and slide each move only what they should', () => {
  const fresh = () => made([clip(0, 50, { in: 20 }), clip(50, 50, { in: 60 }), clip(100, 50, { in: 90 })])
  let s = fresh()
  time.trim(s, media, s.tracks[0].clips[1].id, 'tail', -10, 'ripple')
  assert.deepEqual(at(s.tracks[0]), [[0, 50, 20], [50, 40, 60], [90, 50, 90]])
  s = fresh()
  time.trim(s, media, s.tracks[0].clips[1].id, 'head', 5, 'roll')
  assert.deepEqual(at(s.tracks[0]), [[0, 55, 20], [55, 45, 65], [100, 50, 90]])
  s = fresh()
  time.trim(s, media, s.tracks[0].clips[1].id, 'head', 8, 'slip')
  assert.deepEqual(at(s.tracks[0]), [[0, 50, 20], [50, 50, 52], [100, 50, 90]])
  s = fresh()
  time.trim(s, media, s.tracks[0].clips[1].id, 'head', 6, 'slide')
  assert.deepEqual(at(s.tracks[0]), [[0, 56, 20], [56, 50, 60], [106, 44, 96]])
})

test('deleting and closing up moves the other tracks only where they are free', () => {
  const s = made([clip(0, 50), clip(50, 50), clip(100, 50)], [clip(100, 50)])
  time.remove(s, [s.tracks[0].clips[1].id], true)
  assert.deepEqual([at(s.tracks[0]).map((c) => c[0]), at(s.tracks[2]).map((c) => c[0])], [[0, 50], [50]])
  const held = made([clip(0, 50), clip(50, 50), clip(100, 50)], [clip(20, 200)])
  time.remove(held, [held.tracks[0].clips[1].id], true)
  assert.equal(held.tracks[2].clips[0].start, 20)
})

test('locked tracks are left alone', () => {
  const s = made([clip(0, 50)])
  s.tracks[0].lock = true
  time.split(s, 20)
  time.remove(s, [s.tracks[0].clips[0].id], true)
  time.move(s, [s.tracks[0].clips[0].id], 10, 0)
  assert.deepEqual(at(s.tracks[0]), [[0, 50, 0]])
})

test('moved clips keep their distances and never start before the beginning', () => {
  const s = made([clip(10, 20), clip(40, 20)])
  time.move(s, s.tracks[0].clips.map((c) => c.id), -100, 1)
  assert.deepEqual([at(s.tracks[0]), at(s.tracks[1]).map((c) => c[0])], [[], [0, 30]])
})

test('a transition shows both clips around their cut, and runs from one to the other', () => {
  const s = made([clip(0, 50), clip(50, 50, { in: 60, transition: { kind: 'dissolve', length: 20, angle: 0, soft: 0 } })])
  const show = (f) => { const [l] = time.layersAt(s, f); return [l.clip.start, l.from?.clip.start, l.t] }
  assert.deepEqual(show(39), [0, undefined, undefined])
  assert.deepEqual(show(40).slice(0, 2), [50, 0])
  assert.ok(show(40)[2] < 0.05 && show(59)[2] > 0.95)
  assert.deepEqual(show(60), [50, undefined, undefined])
  // The incoming clip is already on the footage before its head.
  near(time.layersAt(s, 45)[0].local, 55)
})

test('crossfaded sounds keep the same power through the cut', () => {
  const s = made([], [clip(0, 50), clip(50, 50, { transition: { kind: 'dissolve', length: 20, angle: 0, soft: 0 } })])
  const [a, b] = s.tracks[2].clips.map((c) => time.heard(s.tracks[2], c))
  assert.deepEqual([a.to, b.from], [60, 40])
  for (const f of [42, 50, 57]) near(a.edge(f) ** 2 + b.edge(f) ** 2, 1, 1e-9)
})

test('speed changes keep the same footage, and time stays readable', () => {
  const s = made([clip(0, 100), clip(100, 20)])
  time.setSpeed(s, media, [s.tracks[0].clips[0].id], 2, true)
  assert.deepEqual(at(s.tracks[0]), [[0, 50, 0], [50, 20, 0]])
  assert.equal(time.timecode(24 * 3661 + 5, 24), '01:01:01:05')
  assert.equal(time.readTimecode('1:01:01:05', 24), 24 * 3661 + 5)
  assert.equal(time.readTimecode('nope', 24), null)
})

test('animated values pass through their keys and leave the rest alone', () => {
  const n = model.newNode('', { keys: { 'lift.1': [{ t: 0, v: 0, ease: 'linear' }, { t: 10, v: 1, ease: 'hold' }, { t: 20, v: 5, ease: 'smooth' }] } })
  assert.equal(model.atTime(n, 5).lift[1], 0.5)
  assert.equal(model.atTime(n, 15).lift[1], 1)
  assert.equal(model.atTime(n, 99).lift[1], 5)
  assert.equal(n.lift[1], 0)
  assert.deepEqual(model.putKey(n.keys['lift.1'], 10, 7).map((k) => k.v), [0, 7, 5])
})

test('an older project gets what it lacks', () => {
  const p = JSON.parse(JSON.stringify(model.newProject('x')))
  p.sequences[0].tracks[0].clips = [clip(0, 10)]
  delete p.gone
  delete p.sequences[0].tracks[0].clips[0].versions[0].graph.nodes[0].fx
  const r = model.revive(p)
  assert.deepEqual(r.gone, [])
  assert.equal(r.sequences[0].tracks[0].clips[0].versions[0].graph.nodes[0].fx.grain, 0)
})

test('what moves, turns and grows is followed', () => {
  const [w, h] = [240, 160]
  const spots = Array.from({ length: 70 }, (_, i) => [((i * 61) % 97) / 97 * w, ((i * 37) % 89) / 89 * h, 3 + (i % 4), 0.3 + ((i * 13) % 7) / 10])
  const view = (m) => {
    const data = new Float32Array(w * h).fill(0.2)
    for (const [x, y, r, v] of spots) {
      const [u, q] = track.through(m, x, y)
      for (let j = Math.max(0, Math.floor(q - 12)); j < Math.min(h, q + 12); j++) for (let i = Math.max(0, Math.floor(u - 12)); i < Math.min(w, u + 12); i++) data[j * w + i] += v * Math.exp(-((i - u) ** 2 + (j - q) ** 2) / (r * r))
    }
    return track.pyramid({ w, h, data }, 3)
  }
  const move = [1.02 * Math.cos(0.03), 1.02 * Math.sin(0.03), 4.3, -2.6]
  const found = track.step(view([1, 0, 0, 0]), view(move), () => true)
  move.forEach((v, i) => near(found.m[i], v, i < 2 ? 0.004 : 0.5))
})

test('steadying takes out shake and leaves a pan', () => {
  const moves = Array.from({ length: 200 }, (_, i) => [i * 0.004 + (i % 2 ? 0.01 : -0.01), 0, 0, 0])
  const { moves: fix } = smooth({ from: 0, moves }, 50)
  const left = moves.map((m, i) => m[0] - fix[i][0])
  for (let i = 20; i < 180; i++) near(left[i], i * 0.004, 0.005)
})

test('whatever cuts linked clips leaves both later halves linked to each other alone', () => {
  const both = () => made([clip(0, 100, { link: 'a' })], [clip(0, 100, { link: 'a' })])
  const cuts = {
    room: (s) => time.makeRoom(s, 40, 10),
    lift: (s) => time.lift(s, 40, 50, false),
    place: (s) => { const links = new Map(); time.place(s.tracks[0], clip(40, 10), links); time.place(s.tracks[2], clip(40, 10), links) },
  }
  for (const [name, cut] of Object.entries(cuts)) {
    const s = both()
    cut(s)
    const [v, a] = [s.tracks[0].clips, s.tracks[2].clips]
    assert.equal(v[0].link, 'a', name)
    assert.equal(a[0].link, 'a', name)
    assert.ok(v.at(-1).link && v.at(-1).link !== 'a', name)
    assert.equal(v.at(-1).link, a.at(-1).link, name)
  }
})

test('trimming a frozen frame does not change which frame it is', () => {
  const s = made([clip(0, 40, { freeze: true, in: 12 })])
  time.trim(s, [], s.tracks[0].clips[0].id, 'head', 5, 'trim')
  assert.equal(s.tracks[0].clips[0].in, 12)
  time.split(s, 20)
  assert.deepEqual(s.tracks[0].clips.map((c) => c.in), [12, 12])
})

test('a transition gets shorter with the clip it leads into, and markers stay where nothing closed up', () => {
  const s = made([clip(0, 50), clip(50, 50, { transition: { kind: 'dissolve', length: 40, angle: 0, soft: 0 } })])
  time.trim(s, media, s.tracks[0].clips[1].id, 'tail', -44, 'trim')
  assert.equal(s.tracks[0].clips[1].transition.length, 12)
  s.markers.push({ id: 'k', t: 90, name: '', color: '' })
  s.tracks.forEach((t) => { t.clips = [clip(0, 100)] })
  time.remove(s, [], true)
  time.closeGap(s, s.tracks[0].id, 200)
  assert.equal(s.markers[0].t, 90)
})

test('another frame rate leaves everything at the time it was', () => {
  const s = made([clip(24, 48, { in: 12, fadeIn: 6, steady: { on: true, id: 'x', smooth: 50, zoom: true }, title: { ...model.newTitle(), motionLength: 12 } })])
  const c = s.tracks[0].clips[0]
  const w = { shapes: [{ t: 24, points: [] }], path: { from: 0, at: 12, moves: Array.from({ length: 24 }, (_, i) => [i, 0, 1, 0]) } }
  c.versions[0].graph.nodes[0].windows = [w]
  s.graph = model.newGraph()
  s.graph.nodes[0].keys = { exposure: [{ t: 24, v: 1, ease: 'linear' }] }
  const from = s.fps
  time.setRate(s, from * 2)
  assert.deepEqual([c.start, c.length, c.in, c.fadeIn, c.title.motionLength, c.steady.per], [48, 96, 24, 12, 24, 0.5])
  assert.equal(w.shapes[0].t, 48)
  assert.equal(w.path.at, 24)
  assert.equal(w.path.moves.length, 47)
  near(w.path.moves[40][0], 20)
  assert.equal(s.graph.nodes[0].keys.exposure[0].t, 48)
})

test('keys stay with their own window when one before it goes', () => {
  const n = model.newNode()
  n.windows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
  n.keys = { exposure: [1], 'windows.0.x': [2], 'windows.1.x': [3], 'windows.2.soft': [4] }
  params.dropWindow(n, 'b')
  assert.deepEqual(n.windows.map((w) => w.id), ['a', 'c'])
  assert.deepEqual(n.keys, { exposure: [1], 'windows.0.x': [2], 'windows.1.soft': [4] })
})

test('a clip attached to something keeps its place on it as it moves, turns and grows', () => {
  const [w, h] = [1920, 1080]
  const hook = (x, y, s, r) => ({ x, y, ax: s * Math.cos(r), ay: s * Math.sin(r) })
  // The thing turns right around, so its angle passes over the half circle where atan2 jumps.
  const hooks = Array.from({ length: 40 }, (_, i) => hook(500 + i * 10, 400 - i * 3, 100 * 1.01 ** (i - 25), (i - 25) * 0.2))
  const rest = { x: 10, y: -20, scale: 50, rotate: 5 }
  const places = ride.ride(rest, hooks[25], hooks, w, h, { scale: true, turn: true })
  for (const k of Object.keys(rest)) near(places[25][k], rest[k], 1e-9, k)
  const own = (p, k) => {
    const [dx, dy] = [w * (0.5 + p.x / 100) - k.x, h * (0.5 + p.y / 100) - k.y]
    const [s, r] = [Math.hypot(k.ax, k.ay), Math.atan2(k.ay, k.ax)]
    return [(dx * Math.cos(r) + dy * Math.sin(r)) / s, (dy * Math.cos(r) - dx * Math.sin(r)) / s]
  }
  const there = own(rest, hooks[25])
  places.forEach((p, i) => {
    own(p, hooks[i]).forEach((v, c) => near(v, there[c], 1e-9))
    near(p.rotate, 5 + ((i - 25) * 0.2 * 180) / Math.PI, 1e-6, 'turn')
    near(p.scale, 50 * 1.01 ** (i - 25), 1e-6, 'scale')
  })
  const loose = ride.ride(rest, hooks[25], hooks, w, h, { scale: false, turn: false })
  assert.ok(loose.every((p) => p.scale === 50 && p.rotate === 5))
  near(loose[26].x - loose[25].x, (10 / w) * 100, 1e-9)
})

test('keys are left out only where the line passes through them anyway', () => {
  const points = Array.from({ length: 60 }, (_, t) => [t, t < 30 ? t * 2 : 60 + Math.sin((t - 30) / 5) * 8])
  const keys = ride.thin(points, 0.05)
  assert.ok(keys.length < 45)
  assert.ok(keys.filter((k) => k.t < 30).length <= 3)
  for (const [t, v] of points) near(model.valueAt(keys, t), v, 0.05 + 1e-9)
})

test('the middle of a mask is found, and gaps in it are bridged', () => {
  const mask = new Uint8Array(40 * 20)
  for (let y = 4; y < 8; y++) for (let x = 10; x < 20; x++) mask[y * 40 + x] = 255
  const [x, y] = ride.middleOf(mask, 40, 20)
  near(x, 15 / 40, 1e-9)
  near(y, 6 / 20, 1e-9)
  assert.equal(ride.middleOf(new Uint8Array(800), 40, 20), null)
  const path = ride.even([null, [0.1, 0], null, null, [0.4, 0.3], [0.5, 0.4], null], 0.01)
  path.forEach(([u], i) => near(u, [0.1, 0.1, 0.2, 0.3, 0.4, 0.5, 0.5][i], 1e-9))
  assert.equal(ride.even([null, null], 1), null)
})

test('bright patches are boxed, and keep their numbers as they move', () => {
  const [w, h] = [120, 60]
  const frame = (at) => {
    const data = new Float32Array(w * h).fill(0.1)
    for (const [x, y, n] of [[10 + at, 10, 8], [80 - at, 40, 5]]) for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) data[(y + j) * w + x + i] = 0.9
    data[5 * w + 60] = 1 // A speck.
    return { w, h, data }
  }
  const level = marks.levelOf([frame(0).data], 0.01, 0.2)
  assert.ok(level > 0.1 && level < 0.9)
  let [n, before] = [0, []]
  for (let t = 0; t < 12; t++) {
    const seen = marks.patches({ w, h }, marks.strength(frame(t), null, 'bright'), level, 10)
    before = marks.numbered(seen, before, () => ++n)
    assert.equal(before.length, 2)
    const one = before.find((b) => b[0] === 1)
    near(one[1], (10 + t) / w, 1e-9)
    near(one[4], 18 / h, 1e-9)
  }
  assert.equal(n, 2)
  const moved = marks.strength(frame(3), frame(0), 'moving')
  assert.ok(moved[12 * w + 10] > 0.5 && moved[12 * w + 15] < 0.01)
})

const ramp = [{ t: 20, v: 1, ease: 'smooth' }, { t: 50, v: 4, ease: 'linear' }, { t: 80, v: 0.25, ease: 'hold' }, { t: 100, v: 2, ease: 'smooth' }]

test('a speed ramp takes as long as its speeds say, and reads the same both ways', () => {
  const flat = clip(0, 10, { ramp: [{ t: 0, v: 2, ease: 'smooth' }] })
  near(model.footageAt(flat, 10), 20)
  const c = clip(0, 10, { ramp })
  for (const x of [-10, 0, 20, 33.3, 50, 71, 80, 99, 100, 240]) near(model.footageAt(c, model.framesTo(c, x)), x, 1e-6)
  // From twice to half the speed evenly over 30 frames of footage: 30 ln(4) / 1.5 frames.
  const even = clip(0, 10, { ramp: [{ t: 0, v: 2, ease: 'linear' }, { t: 30, v: 0.5, ease: 'linear' }] })
  near(model.framesTo(even, 30), (30 * Math.log(4)) / 1.5, 1e-3)
  let last = -Infinity
  for (let n = -20; n < 150; n += 0.5) { const x = model.footageAt(c, n); assert.ok(x > last); last = x }
})

test('cutting, trimming and slipping a ramped clip keep every frame where it was', () => {
  for (const reverse of [false, true]) {
    const s = made([clip(10, 60, { in: 15, ramp, reverse })])
    const seen = (f) => model.localTime(s.tracks[0].clips.find((x) => f < model.endOf(x)), f)
    const before = Array.from({ length: 60 }, (_, i) => seen(10 + i))
    time.split(s, 31)
    before.forEach((v, i) => near(seen(10 + i), v, 1e-6, `${reverse} ${i}`))
    time.trim(s, media, s.tracks[0].clips[0].id, 'head', 7, 'trim')
    for (let i = 7; i < 60; i++) near(seen(10 + i), before[i], 1e-6, `${reverse} trimmed ${i}`)
  }
})

test('a ramp changes how long a clip is, not what it shows, and what follows moves along', () => {
  const s = made([clip(0, 100, { link: 'a' }), clip(100, 20)], [clip(0, 100, { link: 'a' })])
  time.setSpeed(s, media, [s.tracks[0].clips[0].id, s.tracks[2].clips[0].id], ramp, true)
  const [c, next] = s.tracks[0].clips
  assert.ok(Math.abs(model.footageAt(c, c.length) - 100) <= 2)
  assert.equal(next.start, c.length)
  assert.equal(s.tracks[2].clips[0].length, c.length)
  time.setSpeed(s, media, [c.id], [], true)
  assert.ok(Math.abs(c.length - 100) <= 2)
  // A clip of all its footage is all of it again, however often its speed was changed.
  const whole = made([clip(0, 240)])
  for (const v of [ramp, 3, [], 0.7, ramp, [], 1]) time.setSpeed(whole, media, [whole.tracks[0].clips[0].id], v, true)
  assert.equal(whole.tracks[0].clips[0].length, 240)
  // Never past the end of the footage.
  const end = made([clip(0, 240, { ramp: [] })])
  time.setSpeed(end, media, [end.tracks[0].clips[0].id], [{ t: 0, v: 0.5, ease: 'smooth' }], true)
  assert.equal(end.tracks[0].clips[0].length, 480)
  assert.equal(Math.floor(time.handles(end.tracks[0].clips[0], media[0], 24)[1]), 0)
})
