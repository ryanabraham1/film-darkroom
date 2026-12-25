// Runs the neural models, on the GPU where it can, away from the page. One task at a time; it is ended to stop one.
import * as ort from 'onnxruntime-web/webgpu'
import wasm from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url'
import {
  agree, answer, boundsOf, cellAt, covering, distances, fieldOfPeople, lay, outline, peopleOf, patchesOf, pixelsOf, GRID as CELLS, type Box, type People, type Want,
} from '../engine/smart'
import { frameOf, resize, Steady } from './mattes'
import { GRID, Rotoscope, SIDE, type Dot, type MakeTensor, type Net } from './rotoscope'

ort.env.wasm.wasmPaths = { wasm }
ort.env.wasm.numThreads = 1
ort.env.logLevel = 'error'

/** With `table`, the file holds plain numbers and not a network. `cpu` keeps a small one off the GPU. */
export interface Files { graph: string; data?: string; name?: string; table?: boolean; cpu?: boolean }
export interface Ready { i: number; mask: Uint8Array<ArrayBuffer> }
export type Ask =
  | { task: 'load'; id: number; models: Record<string, { half: Files; full: Files }> }
  /** `first`: a new clip begins. Masks come back one frame later than they are asked for, held steady; `rest` gives the last. */
  | { task: 'matte'; id: number; model: 'people' | 'fine'; image: ImageBitmap; i: number; w: number; h: number; first: boolean }
  /** With `dots` the subject is what they say. `back`: from here on the frames go the other way from the first one. */
  | { task: 'object'; id: number; image: ImageBitmap; i: number; w: number; h: number; dots: Dot[]; back: boolean }
  | { task: 'rest'; id: number }
  | { task: 'denoise'; id: number; image: ImageBitmap; amount: number }
  /** Part of a photo to select things in, kept under a name until another takes its place. */
  | { task: 'look'; id: number; view: string; box: Box; image: ImageBitmap }
  | { task: 'see'; id: number; view: string }
  | { task: 'want'; id: number; view: string; want: Want }
  /** Adds what is wanted to a mask of w by h, or with `off` takes it out. With `first`, what was found there stands if this view says otherwise. */
  | { task: 'take'; id: number; view: string; want: Want; first?: { view: string; want: Want }; mask: Uint8Array<ArrayBuffer> | null; w: number; h: number; off: boolean }
  /** The same with coverage that is already there. */
  | { task: 'lay'; id: number; cover: Uint8Array<ArrayBuffer>; mask: Uint8Array<ArrayBuffer> | null; w: number; h: number; off: boolean }
export interface Looked { kinds: Uint8Array<ArrayBuffer>; patches: Uint16Array<ArrayBuffer>; people: Box[] }
export interface Wanted { rings: number[][]; bounds: Box | null }
export interface Taken { mask: Uint8Array<ArrayBuffer>; far: Uint8Array<ArrayBuffer>; any: boolean }

const sessions = new Map<string, ort.InferenceSession>()
const tables = new Map<string, Float32Array>()
const say = (m: object, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(m, transfer)

/** Fetched once, then kept by the browser. */
async function fetched(url: string, note: (n: number, of: number) => void): Promise<Uint8Array<ArrayBuffer>> {
  const cache = await caches.open('darkroom-models').catch(() => null)
  const had = await cache?.match(url)
  if (had) return new Uint8Array(await had.arrayBuffer())
  const response = await fetch(url)
  if (!response.ok || !response.body) throw new Error(`The model could not be downloaded (${response.status}). Check the connection and try again.`)
  const total = Number(response.headers.get('content-length')) || 0
  const parts: Uint8Array<ArrayBuffer>[] = []
  let got = 0
  const reader = response.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
    got += value.length
    note(got, total)
  }
  const blob = new Blob(parts)
  await cache?.put(url, new Response(blob)).catch(() => {})
  return new Uint8Array(await blob.arrayBuffer())
}

async function load(id: number, models: Record<string, { half: Files; full: Files }>) {
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' })
  const half = adapter?.features.has('shader-f16')
  const wanted = Object.entries(models).filter(([k]) => !sessions.has(k) && !tables.has(k)).map(([k, m]) => [k, half ? m.half : m.full] as const)
  const sizes = new Map<string, [number, number]>()
  const note = (url: string) => (n: number, of: number) => {
    sizes.set(url, [n, of])
    const all = [...sizes.values()].reduce((s, v) => [s[0] + v[0], s[1] + v[1]], [0, 0])
    say({ id, progress: all[1] ? all[0] / all[1] : 0, note: `Downloading the model, ${Math.round(all[0] / 1e6)} MB` })
  }
  for (const [key, files] of wanted) {
    const [graph, data] = await Promise.all([fetched(files.graph, note(files.graph)), files.data ? fetched(files.data, note(files.data)) : null])
    if (files.table) { tables.set(key, new Float32Array(graph.buffer)); continue }
    say({ id, progress: 1, note: 'Starting the model' })
    const options: ort.InferenceSession.SessionOptions = {
      // In its own preferred layout this runtime gets some of these models wrong on some GPUs: masks with holes in them.
      executionProviders: adapter && !files.cpu ? [{ name: 'webgpu', preferredLayout: 'NCHW' }, 'wasm'] : ['wasm'], graphOptimizationLevel: 'all',
      // Working out large tables ahead of time takes over 1 GB for the model of clicks, and nothing reads most of them.
      extra: { optimization: { constant_folding_max_output_size_in_bytes: '4194304' } },
      // The finest features are large and only the next network reads them: they never need to leave the GPU.
      ...(adapter && key === 'see' ? { preferredOutputLocation: { feats0: 'gpu-buffer', feats1: 'gpu-buffer' } as const } : {}),
      ...(data ? { externalData: [{ path: files.name!, data }] } : {}),
    }
    sessions.set(key, await ort.InferenceSession.create(graph, options))
  }
}

let canvas = new OffscreenCanvas(16, 16)
function pixels(image: ImageBitmap, w: number, h: number): Uint8ClampedArray {
  if (canvas.width !== w || canvas.height !== h) canvas = new OffscreenCanvas(w, h)
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(image, 0, 0, w, h)
  return ctx.getImageData(0, 0, w, h).data
}
function planar(px: Uint8ClampedArray, mean: number[], dev: number[]): Float32Array<ArrayBuffer> {
  const n = px.length / 4
  const out = new Float32Array(n * 3)
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) out[c * n + i] = (px[i * 4 + c] / 255 - mean[c]) / dev[c]
  return out
}
const IMAGENET = [[0.485, 0.456, 0.406], [0.229, 0.224, 0.225]]

const sigmoid = (v: number) => 1 / (1 + Math.exp(-v))

const bytes = (v: Float32Array) => Uint8Array.from(v, (x) => Math.round(Math.min(1, Math.max(0, x)) * 255))
function grays(px: Uint8ClampedArray): Float32Array {
  const g = new Float32Array(px.length / 4)
  for (let i = 0; i < g.length; i++) g[i] = (px[i * 4] * 0.3 + px[i * 4 + 1] * 0.59 + px[i * 4 + 2] * 0.11) / 255
  return g
}

let steady = new Steady()
const ready = (list: { i: number; mask: Float32Array }[]): Ready[] => list.map(({ i, mask }) => ({ i, mask: bytes(mask) }))

async function matte({ model, image, i, w, h, first }: Ask & { task: 'matte' }) {
  if (first) steady = new Steady()
  const s = sessions.get(model)!
  let [iw, ih] = [1024, 1024]
  if (model === 'people') {
    const k = 512 / Math.min(image.width, image.height)
    ;[iw, ih] = [image.width, image.height].map((v) => Math.max(32, Math.round((v * k) / 32) * 32))
  }
  const px = pixels(image, iw, ih)
  const input = model === 'people' ? planar(px, [0.5, 0.5, 0.5], [0.5, 0.5, 0.5]) : planar(px, [0.5, 0.5, 0.5], [1, 1, 1])
  const out = await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, ih, iw]) })
  const last = out[s.outputNames[s.outputNames.length - 1]]
  let v = Float32Array.from(await last.getData() as Float32Array)
  if (v.some((x) => x < -0.01 || x > 1.01)) v = v.map(sigmoid)
  const [oh, ow] = last.dims.slice(-2)
  last.dispose()
  return { ready: ready(steady.add(frameOf(i, resize(v, ow, oh, w, h), grays(pixels(image, w, h)), w, h, true))) }
}

let eye: Rotoscope | null = null
let start: ReturnType<typeof frameOf> | null = null
/** Finds what is pointed at, or what is being followed, in the next frame. */
async function object({ image, i, w, h, dots, back }: Ask & { task: 'object' }) {
  if (dots.length) {
    const net = (k: string) => sessions.get(k) as unknown as Net
    eye = new Rotoscope({ see: net('see'), recall: net('recall'), cut: net('cut'), keep: net('keep') }, ort.Tensor as unknown as MakeTensor, tables.get('times')!)
    steady = new Steady()
  }
  if (back) {
    eye!.again()
    steady = new Steady()
    steady.add(start!, false)
  }
  const { mask, there, sure } = await eye!.look(planar(pixels(image, SIDE, SIDE), IMAGENET[0], IMAGENET[1]), dots)
  const field = there ? resize(mask, GRID, GRID, w, h) : new Float32Array(w * h).fill(-20)
  const frame = frameOf(i, field, grays(pixels(image, w, h)), w, h)
  if (dots.length) start = frame
  return { ready: ready(steady.add(frame)), sure }
}

const TILE = 256
const LAP = 24
/** Tiles that overlap and fade into each other, so that no seam shows. */
async function denoise(id: number, image: ImageBitmap, amount: number) {
  const s = sessions.get('denoise')!
  const [w, h] = [image.width, image.height]
  const px = pixels(image, w, h)
  const sum = new Float32Array(w * h * 3)
  const weight = new Float32Array(w * h)
  const spots = (n: number) => { const list = [0]; while (list[list.length - 1] + TILE < n) list.push(Math.min(list[list.length - 1] + TILE - LAP, n - TILE)); return list.map((v) => Math.max(0, v)) }
  const [xs, ys] = [spots(w), spots(h)]
  let done = 0
  for (const y0 of ys) for (const x0 of xs) {
    const n = TILE * TILE
    const v = new Float32Array(n * 3)
    for (let y = 0; y < TILE; y++) for (let x = 0; x < TILE; x++) {
      const i = (Math.min(h - 1, y0 + y) * w + Math.min(w - 1, x0 + x)) * 4
      for (let c = 0; c < 3; c++) v[c * n + y * TILE + x] = px[i + c] / 255
    }
    const out = await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', v, [1, 3, TILE, TILE]) })
    const r = await out[s.outputNames[0]].getData() as Float32Array
    for (let y = 0; y < TILE && y0 + y < h; y++) for (let x = 0; x < TILE && x0 + x < w; x++) {
      const k = Math.min(1, (Math.min(x, TILE - 1 - x) + 1) / LAP) * Math.min(1, (Math.min(y, TILE - 1 - y) + 1) / LAP)
      const i = (y0 + y) * w + x0 + x
      weight[i] += k
      for (let c = 0; c < 3; c++) sum[i * 3 + c] += r[c * n + y * TILE + x] * k
    }
    out[s.outputNames[0]].dispose()
    say({ id, progress: ++done / (xs.length * ys.length) })
  }
  const result = new Uint8ClampedArray(w * h * 4)
  for (let i = 0; i < w * h; i++) {
    for (let c = 0; c < 3; c++) result[i * 4 + c] = px[i * 4 + c] + (((sum[i * 3 + c] / weight[i]) * 255) - px[i * 4 + c]) * amount
    result[i * 4 + 3] = 255
  }
  return createImageBitmap(new ImageData(result, w, h))
}

// --- Selecting in a photo -----------------------------------------------------------------------------------------

interface View { box: Box; image: ImageBitmap; people: People; seen?: { feats0: ort.Tensor; feats1: ort.Tensor; feats2: ort.Tensor } }
const views = new Map<string, View>()

async function look({ view, box, image }: Ask & { task: 'look' }): Promise<Looked> {
  const old = views.get(view)
  views.delete(view)
  old?.image.close()
  if (old?.seen) Object.values(old.seen).forEach((t) => t.dispose())
  const px = pixels(image, CELLS, CELLS)
  const input = new Float32Array(CELLS * CELLS * 3)
  for (let i = 0; i < CELLS * CELLS; i++) for (let c = 0; c < 3; c++) input[i * 3 + c] = px[i * 4 + c] / 255
  const s = sessions.get('parts')!
  const out = await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', input, [1, CELLS, CELLS, 3]) })
  const found = out[s.outputNames[0]]
  const people = peopleOf(await found.getData() as Float32Array)
  found.dispose()
  views.set(view, { box, image, people })
  // Everyone in it, those who touch as one.
  const { patches, sizes } = patchesOf(people.kinds.map((k) => Number(k > 0)))
  const boxes = sizes.flatMap((size, id) => (id && size > 60 ? [boundsOf(Float32Array.from(patches, (v) => (v === id ? 1 : -1)), box)!] : []))
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
    const [a, b] = [boxes[i], boxes[j]]
    if (a[0] >= b[2] || b[0] >= a[2] || a[1] >= b[3] || b[1] >= a[3]) continue
    boxes[i] = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]
    boxes.splice(j, 1)
    j = i
  }
  return { kinds: people.kinds.slice(), patches: people.patches.slice(), people: boxes }
}

/** The view as the model of clicks sees it. Made once, however often it is then clicked. */
async function see(view: View) {
  if (view.seen) return view.seen
  const out = await sessions.get('see')!.run({ pixel_values: new ort.Tensor('float32', planar(pixels(view.image, SIDE, SIDE), IMAGENET[0], IMAGENET[1]), [1, 3, SIDE, SIDE]) }, ['feats0', 'feats1', 'feats2'])
  const plain = await out.feats2.getData() as Float32Array
  // What the model adds to a picture that has none before it.
  const none = tables.get('times')!.subarray(448, 704)
  const feats2 = new ort.Tensor('float32', plain.map((v, i) => v + none[i >> 12]), [1, 256, 64, 64])
  out.feats2.dispose()
  return (view.seen = { feats0: out.feats0, feats1: out.feats1, feats2 })
}

/** Over zero where what is wanted lies in a view; null when it is not there. */
async function fieldOf(view: View, want: Want): Promise<Float32Array | null> {
  if (want.by === 'part' || want.by === 'group') return fieldOfPeople(view.people, view.box, want)
  const [x0, y0, x1, y1] = view.box
  const spots = want.by === 'box' ? want.box : want.at
  const points = Float32Array.from(spots, (v, i) => Math.min(1, Math.max(0, i % 2 ? (v - y0) / (y1 - y0) : (v - x0) / (x1 - x0))) * SIDE)
  const labels = Int32Array.from(want.by === 'box' ? [2, 3] : [1])
  const out = await sessions.get('cut')!.run({
    ...(await see(view)), input_points: new ort.Tensor('float32', points, [1, 1, labels.length, 2]), input_labels: new ort.Tensor('int32', labels, [1, 1, labels.length]),
  }, ['masks', 'iou_scores'])
  const [masks, scores] = await Promise.all([out.masks.getData(), out.iou_scores.getData()]) as Float32Array[]
  const cell = want.by === 'point' ? cellAt(view.box, want.at) : 0
  const field = answer(masks, scores, want.by === 'box' ? 'box' : want.whole ? 'whole' : 'part', cell, view.people.kinds[cell] > 0)
  Object.values(out).forEach((t) => t.dispose())
  return field.some((v) => v > 0) ? field : null
}

async function take({ view: name, want, first, mask, w, h, off }: Ask & { task: 'take' }): Promise<Taken> {
  let view = views.get(name)!
  let field = await fieldOf(view, want)
  if (first) {
    const wide = views.get(first.view)!
    const before = await fieldOf(wide, first.want)
    if (before && !(field && agree(before, wide.box, field, view.box) > 0.5)) [view, field] = [wide, before]
  }
  const out = mask ?? new Uint8Array(w * h)
  if (!field) return { mask: out, far: new Uint8Array(0), any: false }
  const at = pixelsOf(view.box, w, h)
  lay(out, w, covering(field, grays(pixels(view.image, at[2], at[3])), at[2], at[3]), at, off)
  return { mask: out, far: distances(out, w, h), any: true }
}

self.onmessage = async ({ data }: MessageEvent<Ask>) => {
  const { id } = data
  try {
    if (data.task === 'load') {
      await load(id, data.models)
      return say({ id, done: true })
    }
    if (data.task === 'rest') return say({ id, done: true, ready: ready(steady.end()) })
    if (data.task === 'look') return say({ id, done: true, ...(await look(data)) })
    if (data.task === 'see') { await see(views.get(data.view)!); return say({ id, done: true }) }
    if (data.task === 'want') {
      const view = views.get(data.view)!
      const field = await fieldOf(view, data.want)
      return say({ id, done: true, rings: field ? outline(field, view.box) : [], bounds: field && boundsOf(field, view.box) })
    }
    if (data.task === 'take') return say({ id, done: true, ...(await take(data)) })
    if (data.task === 'lay') {
      const { cover, w, h, off } = data
      const mask = data.mask ?? new Uint8Array(w * h)
      lay(mask, w, Float32Array.from(cover, (v) => v / 255), [0, 0, w, h], off)
      return say({ id, done: true, mask, far: distances(mask, w, h), any: cover.some((v) => v > 127) })
    }
    if (data.task === 'matte') say({ id, done: true, ...(await matte(data)) })
    else if (data.task === 'object') say({ id, done: true, ...(await object(data)) })
    else {
      const image = await denoise(id, data.image, data.amount)
      say({ id, done: true, image }, [image])
    }
    data.image.close()
  } catch (error) {
    say({ id, error: error instanceof Error ? error.message : String(error) })
  }
}
