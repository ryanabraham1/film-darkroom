import './setup.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'

// The project is not kept anywhere here, and other tabs, which would hold the test open, are not told of it.
globalThis.window = { setTimeout: () => 0 }
globalThis.BroadcastChannel = undefined
globalThis.GPUTextureUsage = {}

const { parseCube, sampleCube, writeCube } = await import('../src/video/lut.ts')
const model = await import('../src/video/model.ts')
const params = await import('../src/video/params.ts')
const store = await import('../src/video/store.ts')
const commands = await import('../src/video/commands.ts')
const { Studio } = await import('../src/video/render.ts')

const near = (a, b, e = 1e-6, what = '') => assert.ok(Math.abs(a - b) <= e, `${what} ${a} is not ${b}`)

/** A project with clips one after another on one track, and the playhead on the first. */
function open(n = 1) {
  const project = model.newProject('Test')
  const s = project.sequences[0]
  const track = s.tracks.find((t) => t.kind === 'video')
  track.clips = Array.from({ length: n }, (_, i) => model.newClip('media', { name: `Clip ${i + 1}`, start: i * 10, length: 10 }))
  store.put({ project, past: [], future: [], frame: 0, picked: [], node: null, level: 'clip', page: 'color' })
  return () => store.sequence().tracks.find((t) => t.kind === 'video').clips
}
const wires = () => store.currentGraph().edges.map((e) => `${e.from}>${e.to}`)
const exposures = (clips) => clips.map((c) => model.graphOf(c).nodes[0].exposure)

test('picking gray makes the color gray once light and wheels have worked on it', () => {
  const color = [0.5, 0.44, 0.4]
  for (const at of [{}, { exposure: 1 }, { temp: 40, tint: -20 }, { lift: [0.1, 0, -0.1, 0.05], gain: [0.2, 0, 0, 0], gamma: [0, 0.2, 0, -0.1] }]) {
    const node = model.newNode('', at)
    const offset = params.grayOffset(node, color)
    // The same steps as the grade: light, offset, lift with gain, and gamma.
    const lit = params.inLight(node, color).map((v, c) => v + (offset[c] + offset[3]) * 0.25)
    const seen = lit.map((v, c) => ((v / 0.867) * (1 + (node.gain[c] + node.gain[3]) * 0.5 - (node.lift[c] + node.lift[3]) * 0.3) + (node.lift[c] + node.lift[3]) * 0.3) ** (2 ** -(node.gamma[c] + node.gamma[3])))
    near(seen[0], seen[1], 1e-6, JSON.stringify(at))
    near(seen[1], seen[2], 1e-6, JSON.stringify(at))
  }
})

test('a color left out of a key is out of it, softness and all, and the one added stays in', () => {
  const key = { ...model.newKeyer(), on: true, hue: 120, hueWidth: 80, hueSoft: 20 }
  const [leaf, moss] = [[120, 0.6, 0.5], [160, 0.6, 0.5]]
  assert.ok(params.keyOf(key, leaf) > 0.9 && params.keyOf(key, moss) > 0.5)
  const next = { ...key, ...params.leaveOut(key, moss, [leaf]) }
  assert.ok(params.keyOf(next, moss) < 0.1 && params.keyOf(next, leaf) > 0.5)
  // Of the same hue, it is told apart by how bright it is.
  const dark = [120, 0.6, 0.15]
  const other = { ...key, ...params.leaveOut(key, dark, [leaf]) }
  assert.ok(params.keyOf(other, dark) < 0.1 && params.keyOf(other, leaf) > 0.5)
})

test('a LUT that cannot be right is refused with a reason', () => {
  const rows = (n) => '0 0 0\n'.repeat(n)
  for (const [text, why] of [
    ['LUT_1D_SIZE 1\n0 0 0', /size 1 /], [`LUT_3D_SIZE 2.5\n${rows(8)}`, /size 2.5 /], [`LUT_3D_SIZE 200\n${rows(8)}`, /size 200 /],
    [`LUT_3D_SIZE 2\nDOMAIN_MIN 0 0 0\nDOMAIN_MAX 1 0 1\n${rows(8)}`, /range/], [`LUT_3D_SIZE 2\nDOMAIN_MAX 1 1\n${rows(8)}`, /range/],
    [`LUT_3D_SIZE 2\n${rows(7)}`, /8 colors but has 7/], ['LUT_3D_SIZE 2\n0 0 zero', /three numbers/], [rows(8), /no LUT size/],
  ]) assert.throws(() => parseCube(text), why)
})

test('a LUT written and read again gives the same colors', () => {
  const n = 5, data = new Float32Array(n ** 3 * 3)
  for (let i = 0; i < n ** 3; i++) data.set([(i % n) / 4, 1 - (Math.floor(i / n) % n) / 4, (Math.floor(i / n / n) / 4) ** 2], i * 3)
  const cube = { size: n, low: [0, 0, 0], high: [1, 1, 1], data, title: 'A "quoted" name' }
  const back = parseCube(writeCube(cube, ['A note']))
  for (const c of [[0, 0, 0], [1, 1, 1], [0.3, 0.7, 0.55]]) sampleCube(back, c).forEach((v, i) => near(v, sampleCube(cube, c)[i], 2e-6))
})

test('a grade is pasted onto the clip on screen, unless several are picked', () => {
  const clips = open(3)
  store.editNode('x', (n) => { n.exposure = 1 })
  commands.copyGrade()
  store.put({ frame: 12, picked: [clips()[2].id] }) // One clip left picked from Edit, while another is on screen.
  commands.pasteGrade()
  assert.deepEqual(exposures(clips()), [1, 1, 0])
  store.put({ picked: [clips()[1].id, clips()[2].id] })
  commands.pasteGrade()
  assert.deepEqual(exposures(clips()), [1, 1, 1])
})

test('a node taken out leaves its neighbours wired, and no mixer with nothing to mix', () => {
  open()
  const first = store.currentNode().id
  const second = commands.addNode('after')
  const third = commands.addNode('after')
  commands.removeNode(second)
  assert.deepEqual(wires().sort(), [`${first}>${third}`, `in>${first}`, `${third}>out`].sort())
  open()
  const one = store.currentNode().id
  const beside = commands.addNode('beside')
  assert.equal(store.currentGraph().nodes.length, 3)
  commands.removeNode(beside)
  assert.deepEqual(wires().sort(), [`in>${one}`, `${one}>out`].sort())
})

test('versions of a grade keep names of their own', () => {
  const clips = open()
  commands.addVersion(); commands.addVersion(); commands.dropVersion(); commands.addVersion()
  const names = clips()[0].versions.map((v) => v.name)
  assert.equal(new Set(names).size, names.length, names.join())
})

/** A graphics card that only says what is made and destroyed. */
function card() {
  const live = new Set()
  const thing = (o) => { const t = { ...o, createView: () => ({}), destroy: () => live.delete(t) }; live.add(t); return t }
  const texture = (width, height) => thing({ width, height })
  const gpu = { texture, upload: (_, w, h) => texture(w, h), buffer: () => thing({}), device: { createTexture: ({ size: [w, h] }) => texture(w, h), createCommandEncoder: () => ({ finish: () => ({}) }), queue: { submit() {} } } }
  return { gpu, live }
}
const bytes = (live) => [...live].reduce((n, t) => n + (t.width ?? 0) * (t.height ?? 0) * 8, 0)

test('idle pictures stay within their limit, and go only after the work that reads them is sent', () => {
  const { gpu, live } = card()
  const st = new Studio(gpu, async () => null)
  const held = Array.from({ length: 40 }, () => st.take(1920, 1080))
  held.forEach((t) => st.give(t))
  assert.equal(live.size, 40 + 3) // Nothing is destroyed before the work is sent. Three are Studio's own.
  st.flush()
  assert.ok(bytes(live) < 260e6, `${bytes(live)}`)
  // What one picture takes is kept, however large.
  const big = Array.from({ length: 6 }, () => st.take(3840, 2160))
  big.forEach((t) => st.give(t))
  st.flush()
  assert.equal([...live].filter((t) => t.width === 3840).length, 6)
  // A small one handed back does not send the large ones away.
  st.give(st.take(480, 270))
  st.flush()
  assert.ok([...live].filter((t) => t.width === 3840).length >= 5)
})

test('leaving lets go of every picture, after what is under way', async () => {
  const { gpu, live } = card()
  const st = new Studio(gpu, async () => null)
  const own = live.size
  let reading
  const work = st.alone(async () => { reading = st.take(640, 360); await new Promise((r) => setTimeout(r, 20)); assert.ok(live.has(reading)); st.give(reading) })
  const left = st.alone(async () => st.leave())
  await Promise.all([work, left])
  assert.equal(live.size, own)
  st.back()
})
