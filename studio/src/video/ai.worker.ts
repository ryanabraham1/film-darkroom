// Runs the neural models, on the GPU where it can, away from the page. One task at a time; it is ended to stop one.
import * as ort from 'onnxruntime-web/webgpu'
import wasm from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url'
import { frameOf, resize, Steady } from './mattes'
import { GRID, Rotoscope, SIDE, type Dot, type MakeTensor, type Net } from './rotoscope'

ort.env.wasm.wasmPaths = { wasm }
ort.env.wasm.numThreads = 1
ort.env.logLevel = 'error'

/** With `table`, the file holds plain numbers and not a network. `apart` names steps the GPU cannot do. */
export interface Files { graph: string; data?: string; name?: string; table?: boolean; apart?: string[] }
export interface Ready { i: number; mask: Uint8Array<ArrayBuffer> }
export type Ask =
  | { task: 'load'; id: number; models: Record<string, { half: Files; full: Files }> }
  /** `first`: a new clip begins. Masks come back one frame later than they are asked for, held steady; `rest` gives the last. */
  | { task: 'matte'; id: number; model: 'people' | 'fine'; image: ImageBitmap; i: number; w: number; h: number; first: boolean }
  /** With `dots` the subject is what they say. `back`: from here on the frames go the other way from the first one. */
  | { task: 'object'; id: number; image: ImageBitmap; i: number; w: number; h: number; dots: Dot[]; back: boolean }
  | { task: 'rest'; id: number }
  | { task: 'denoise'; id: number; image: ImageBitmap; amount: number }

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
      executionProviders: adapter ? [{ name: 'webgpu', preferredLayout: 'NCHW', forceCpuNodeNames: files.apart ?? [] }, 'wasm'] : ['wasm'], graphOptimizationLevel: 'all',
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
  const input = model === 'people' ? planar(px, [0.5, 0.5, 0.5], [0.5, 0.5, 0.5]) : planar(px, IMAGENET[0], IMAGENET[1])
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

self.onmessage = async ({ data }: MessageEvent<Ask>) => {
  const { id } = data
  try {
    if (data.task === 'load') {
      await load(id, data.models)
      return say({ id, done: true })
    }
    if (data.task === 'rest') return say({ id, done: true, ready: ready(steady.end()) })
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
