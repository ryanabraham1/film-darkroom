// The photo being developed: opening it, drawing it, and what the view around it shows.
import { useSyncExternalStore } from 'react'
import type { Decoded } from '../engine/decode.worker'
import type { CameraSensor } from '../engine/film'
import { geometry, toSource } from '../engine/geometry'
import { Gpu } from '../engine/gpu'
import { Pace } from '../engine/pace'
import { Closed, Renderer, type Loaded } from '../engine/renderer'
import { VIEW, VIEW_SHADER } from '../engine/shaders'
import { openFile } from './db'
import { neutral, set as setPath, starting, type Edit } from './edit'
import { loadFilms } from './films'
import { commit, library, notify, photoById, update } from './library'

export type Tool = 'adjust' | 'crop' | 'heal' | 'masks'
export type Compare = 'off' | 'before' | 'split'
export type Zoom = 'fit' | number

interface SessionState {
  view: 'library' | 'develop' | 'video'
  photoId: string | null
  status: string | null
  error: string | null
  loaded: Loaded | null
  tool: Tool
  compare: Compare
  zoom: Zoom
  /** The middle of the view, as a fraction of the finished photo. */
  center: [number, number]
  clipping: boolean
  mask: string | null
  part: string | null
  overlay: boolean
  spot: string | null
  /** Healing strokes that are still being worked out. */
  mending: { points: number[]; radius: number }[]
  /** A color or white picker waiting for a click on the photo. */
  picking: null | { hint: string; pick: (u: number, v: number) => void }
  /** What the selecting models are busy with. */
  selecting: string | null
  histogram: Uint32Array | null
  exporting: boolean
  copied: { edit: Edit; groups: string[] } | null
  /** Goes up when films should be drawn again for the contact sheet. */
  sheet: number
}

let state: SessionState = {
  view: 'library', photoId: null, status: null, error: null, loaded: null, tool: 'adjust', compare: 'off', zoom: 'fit',
  center: [0.5, 0.5], clipping: false, mask: null, part: null, overlay: true, spot: null, mending: [], picking: null, selecting: null, histogram: null,
  exporting: false, copied: null, sheet: 0,
}
const listeners = new Set<() => void>()
export function setSession(patch: Partial<SessionState>) {
  // A control that goes away while it is held never says it is done: keep what it had reached.
  if (('view' in patch && patch.view !== state.view) || ('tool' in patch && patch.tool !== state.tool)) keepHeld()
  if (patch.view && patch.view !== 'develop' && state.view === 'develop') queueThumb(0)
  state = { ...state, ...patch }
  listeners.forEach((listener) => listener())
  if (['tool', 'compare', 'zoom', 'center', 'clipping', 'mask', 'overlay', 'loaded'].some((k) => k in patch)) draw()
}
export const useSession = <T>(select: (s: SessionState) => T): T =>
  useSyncExternalStore((l) => (listeners.add(l), () => listeners.delete(l)), () => select(state))
export const session = () => state

// --- The graphics device, started once ---------------------------------------------------------------------------

let started: Promise<Renderer> | undefined
export const renderer = () =>
  (started ??= (async () => {
    const [gpu] = await Promise.all([Gpu.create(), loadFilms()])
    gpu.onLost = () => setSession({ error: 'The graphics device stopped responding. Reload the page to go on; your edits are saved.' })
    return new Renderer(gpu)
  })().catch((error) => {
    started = undefined
    throw error
  }))

// --- Opening ------------------------------------------------------------------------------------------------------

interface Cameras { models: Record<string, { curve: number; measured: boolean; like?: string }>; curves: number[][] }
let cameras: Promise<Cameras> | undefined
const cameraData = () => 
  (cameras ??= fetch(new URL('data/cameras.json', document.baseURI)).then((r) => {
    if (!r.ok) throw new Error('The camera data could not be loaded. Check the connection and try again.')
    return r.json()
  }).catch((error) => {
    cameras = undefined
    throw error
  }))

/** The camera's measured response to light, if there is one for this model. */
export async function sensorFor(make: string, model: string): Promise<{ curve: number[]; measured: boolean; like?: string } | null> {
  const { models, curves } = await cameraData()
  const brand = make.trim().split(/\s+/)[0]
  const name = model.trim().toLowerCase().startsWith(brand.toLowerCase()) ? model.trim().slice(brand.length).trim() : model.trim()
  const found = models[`${brand} ${name}`.toLowerCase()]
  return found ? { ...found, curve: curves[found.curve] } : null
}

function decode(id: string, bytes: ArrayBuffer, raw: boolean, type: string, onStatus: (s: string) => void): { done: Promise<Decoded>; stop: () => void } {
  const worker = new Worker(new URL('../engine/decode.worker.ts', import.meta.url), { type: 'module' })
  const done = new Promise<Decoded>((resolve, reject) => {
    worker.onmessage = ({ data }) => {
      if (data.status) onStatus(data.status)
      else if (data.error) reject(new Error(data.error))
      else resolve(data.decoded)
    }
    worker.onerror = (event) => reject(new Error(event.message || 'The decoder stopped.'))
    worker.postMessage({ task: 'decode', id, bytes, raw, type, base: document.baseURI }, [bytes])
  }).finally(() => worker.terminate())
  return { done, stop: () => worker.terminate() }
}

/** Decodes a photo onto the GPU. The caller unloads it. */
export async function load(id: string, onStatus: (s: string) => void = () => {}, wanted = () => true, onDecode: (stop: () => void) => void = () => {}): Promise<Loaded> {
  const photo = photoById(id)
  if (!photo) throw new Error('That photo is no longer here.')
  const [r, file] = await Promise.all([renderer(), openFile(id)])
  const bytes = await file.arrayBuffer()
  if (!wanted()) throw new Closed()
  const work = decode(id, bytes, photo.raw, photo.type, onStatus)
  onDecode(work.stop)
  const decoded = await work.done
  let sensor: CameraSensor | null = null
  if (decoded.camera && photo.shot) {
    const found = await sensorFor(photo.shot.make, photo.shot.model)
    if (found) sensor = { curve: new Float32Array(found.curve), matrix: new Float32Array(decoded.camera.matrix), kelvin: decoded.camera.kelvin }
  }
  if (!wanted()) throw new Closed()
  return r.load(id, decoded, sensor)
}

let opening = 0
/** Ends the decoding of a photo that is no longer wanted: holding an arrow key would otherwise start dozens. */
let stopDecoding: (() => void) | null = null
export async function openPhoto(id: string) {
  if (state.photoId === id && (state.loaded || state.status)) return setSession({ view: 'develop' })
  const turn = ++opening
  keepHeld()
  clearTimeout(thumbTimer)
  stopDecoding?.()
  stopDecoding = null
  const old = state.loaded
  setSession({
    view: 'develop', photoId: id, loaded: null, status: 'Opening', error: null, histogram: null, mask: null, part: null, spot: null, mending: [],
    picking: null, compare: 'off', zoom: 'fit', center: [0.5, 0.5], tool: state.tool === 'crop' ? 'adjust' : state.tool,
  })
  // The last photo's thumbnail may still be owed. It is drawn from what is loaded, then that is let go.
  if (old) void makeThumb(old, true).catch(() => {}).then(async () => (await renderer()).unload(old))
  await new Promise((resolve) => setTimeout(resolve, 60))
  if (turn !== opening) return
  try {
    const loaded = await load(id, (status) => turn === opening && setSession({ status }), () => turn === opening, (stop) => (stopDecoding = stop))
    if (turn !== opening) return (await renderer()).unload(loaded)
    update(id, { width: loaded.width, height: loaded.height })
    setSession({ loaded, status: null, sheet: state.sheet + 1 })
  } catch (error) {
    if (turn !== opening || error instanceof Closed) return
    setSession({ status: null, error: error instanceof Error ? error.message : String(error) })
  }
}

// --- Changing the edit --------------------------------------------------------------------------------------------

const NOTHING = neutral()
let live: { id: string; edit: Edit } | null = null
const editListeners = new Set<() => void>()
/** The edit on screen: the one being dragged, or else the photo's own. */
export const currentEdit = (): Edit => (live && live.id === state.photoId ? live.edit : photoById(state.photoId)?.edit) ?? NOTHING

export function useEdit<T>(select: (e: Edit) => T): T {
  return useSyncExternalStore((l) => (editListeners.add(l), () => editListeners.delete(l)), () => select(currentEdit()))
}
export const editChanged = () => {
  editListeners.forEach((l) => l())
  draw()
  queueThumb(1400)
}

/** Shows an edit without adding it to the history: what a control does while it is held. */
export function preview(edit: Edit) {
  if (!state.photoId) return
  live = { id: state.photoId, edit }
  editChanged()
}

export function apply(label: string, edit: Edit = currentEdit(), merge = false) {
  if (!state.photoId) return
  live = null
  commit(state.photoId, label, edit, merge)
  editChanged()
}

/** Lets go of what a held control was showing. */
export function dropHeld() {
  live = null
}
/** Keeps what a held control was showing, if it differs from the photo's edit. */
function keepHeld() {
  const held = live
  live = null
  const photo = held && photoById(held.id)
  if (held && photo && JSON.stringify(held.edit) !== JSON.stringify(photo.edit)) commit(held.id, 'Adjust', held.edit)
}

export const change = (label: string, path: string, value: unknown, held = false) =>
  held ? preview(setPath(currentEdit(), path, value)) : apply(label, setPath(currentEdit(), path, value))

export function resetPaths(label: string, paths: string[]) {
  const photo = photoById(state.photoId)
  const base = starting(photo?.raw ?? false)
  let edit = currentEdit()
  for (const path of paths) edit = setPath(edit, path, path.split('.').reduce<any>((v, k) => v[k], base))
  apply(label, edit)
}

// --- Drawing ------------------------------------------------------------------------------------------------------

let canvas: HTMLCanvasElement | null = null
let context: GPUCanvasContext | null = null
let pipeline: GPURenderPipeline | null = null
/** Room kept around the fitted photo, in CSS pixels. */
export const PADDING = 24

export interface Placement { x: number; y: number; w: number; h: number; scale: number }

export const outputSize = (edit: Edit, loaded: Loaded, whole = state.tool === 'crop') => geometry(edit, loaded.width, loaded.height, whole)

/** Where the finished photo lies on the canvas, in CSS pixels; `half` 1 and 2 are the sides of a split view. */
export function placement(half: 0 | 1 | 2 = state.compare === 'split' ? 2 : 0): Placement | null {
  if (!canvas || !state.loaded) return null
  const g = outputSize(currentEdit(), state.loaded)
  const ratio = devicePixelRatio
  const width = half ? canvas.clientWidth / 2 : canvas.clientWidth
  const height = canvas.clientHeight
  const fit = Math.min((width - PADDING * 2) / g.width, (height - PADDING * 2) / g.height)
  const zoom = state.tool === 'crop' ? 'fit' : state.zoom
  const scale = zoom === 'fit' ? fit : zoom / ratio
  const [w, h] = [g.width * scale, g.height * scale]
  const left = half === 2 ? width : 0
  const place = (size: number, room: number, center: number) => {
    if (zoom === 'fit' || size <= room) return (room - size) / 2
    return Math.min(0, Math.max(room - size, room / 2 - center * size))
  }
  const snap = (v: number) => Math.round(v * ratio) / ratio
  return { x: snap(left + place(w, width, state.center[0])), y: snap(place(h, height, state.center[1])), w, h, scale }
}

interface Layer { texture: GPUTexture; rect: [number, number, number, number]; clip: [number, number, number, number]; mask?: GPUTexture; nearest?: boolean }
type Region = [number, number, number, number]
interface Detail { key: string; texture: GPUTexture; region: Region; full: [number, number] }
/** The last parts drawn at full size: of the photo as edited, and as it was. */
const details: { after?: Detail; before?: Detail } = {}
let painting = false
let again = false
let settle = 0
let frame = 0
/** The view has been drawn but not yet in full detail. Thumbnails wait for that. */
let unsettled = false
/** How finely to draw while a control is held, without a film and with one, which is the heavier by far. */
const paces = [new Pace(0), new Pace(2)]
/** The view was last drawn smaller than it is shown, to keep up with the hand. */
let rough = false

export function attach(next: HTMLCanvasElement | null) {
  canvas = next
  context = null
  if (next) draw()
}

export function draw() {
  if (painting) again = true
  else if (!frame) frame = requestAnimationFrame(() => ((frame = 0), void paintAll()))
}

async function paintAll() {
  // Something started between asking for a frame and getting it: that must not swallow this drawing.
  if (painting) return void (again = true)
  painting = true
  unsettled = true
  clearTimeout(settle)
  clearTimeout(sheetTimer)
  try {
    do {
      again = false
      await paintOnce()
    } while (again)
    // A hand that only pauses should not have to wait for all of the detail.
    settle = window.setTimeout(() => void settled(), live ? 350 : 160)
  } catch (error) {
    if (error instanceof Closed) return
    console.error(error)
    setSession({ error: error instanceof Error ? error.message : String(error) })
  } finally {
    painting = false
  }
}

/** The size the whole photo is drawn at for the view: that of its place on screen, never above its own. */
function fitted(edit: Edit, loaded: Loaded): [number, number] {
  const g = outputSize(edit, loaded)
  const half = state.compare === 'split' ? 2 : 1
  const ratio = devicePixelRatio
  const s = Math.min(1, ((canvas!.clientWidth / half - PADDING * 2) * ratio) / g.width, ((canvas!.clientHeight - PADDING * 2) * ratio) / g.height)
  return [Math.max(16, Math.round(g.width * s)), Math.max(16, Math.round(g.height * s))]
}

export function beforeEdit(edit: Edit): Edit {
  const base = starting(photoById(state.photoId)?.raw ?? false)
  return { ...base, crop: edit.crop, transform: edit.transform, lens: edit.lens }
}

const detailKey = (edit: Edit, id: string) => `${id}${JSON.stringify(edit)}`

/** Draws the view. While a control is held it may be drawn smaller, unless `fully`. */
async function paintOnce(fully = false) {
  const { loaded } = state
  if (!canvas || !loaded || state.view !== 'develop' || canvas.clientWidth < 80) return
  const r = await renderer()
  if (!canvas || state.loaded !== loaded) return
  const start = performance.now()
  const edit = currentEdit()
  const cropping = state.tool === 'crop'
  const [w, h] = fitted(edit, loaded)
  let pace: Pace | undefined
  rough = false
  const layers: Layer[] = []
  const full: Layer['clip'] = [0, 0, canvas.clientWidth, canvas.clientHeight]
  const add = (texture: GPUTexture, half: 0 | 1 | 2, extra: Partial<Layer> = {}) => {
    const p = placement(half)
    if (!p || !canvas) return
    const side = canvas.clientWidth / 2
    layers.push({ texture, rect: [p.x, p.y, p.w, p.h], clip: half === 1 ? [0, 0, side, canvas.clientHeight] : half === 2 ? [side, 0, side, canvas.clientHeight] : full, ...extra })
  }
  const addDetail = (detail: Detail | undefined, of: Edit, half: 0 | 1 | 2) => {
    if (!detail || detail.key !== detailKey(of, loaded.id) || state.zoom === 'fit' || cropping) return
    const p = placement(half)
    if (!p) return
    const s = p.w / detail.full[0]
    const [x, y, dw, dh] = detail.region
    layers.push({ texture: detail.texture, rect: [p.x + x * s, p.y + y * s, dw * s, dh * s], clip: layers[layers.length - 1].clip, nearest: s * devicePixelRatio >= 1.99 })
  }
  if (state.compare !== 'off' && !cropping) {
    const before = await r.whole('before', loaded, beforeEdit(edit), w, h)
    const half = state.compare === 'split' ? 1 : 0
    add(before, half)
    addDetail(details.before, beforeEdit(edit), half)
  }
  if (state.compare !== 'before' || cropping) {
    // Settings that only finish the picture are quick at any size. The rest have the scene or the film made again.
    if (!fully && live && !r.developed('fit', loaded, edit, w, h, cropping)) pace = paces[edit.film.id ? 1 : 0]
    // Below 800 pixels little time is left to save, and the picture gets too soft to judge.
    const scale = pace ? Math.max(pace.scale, Math.min(1, 800 / Math.max(w, h))) : 1
    rough = scale < 1
    const [name, dw, dh] = rough ? ['draft', Math.max(16, Math.round(w * scale)), Math.max(16, Math.round(h * scale))] as const : ['fit', w, h] as const
    const out = await r.whole(name, loaded, edit, dw, dh, cropping)
    const index = edit.masks.findIndex((m) => m.id === state.mask)
    const show = state.tool === 'masks' && state.overlay && index >= 0
    const half = state.compare === 'split' && !cropping ? 2 : 0
    const mask = show ? await r.mask(name, loaded, edit, index, dw, dh) : undefined
    add(out, half, { mask })
    if (!mask) {
      const detail = details.after
      if (detail && !cropping && state.zoom !== 'fit' && detail.key !== detailKey(edit, loaded.id) && r.partDeveloped('detail after', loaded, edit, ...detail.full, detail.region)) {
        detail.texture = await r.part('detail after', loaded, edit, ...detail.full, detail.region)
        detail.key = detailKey(edit, loaded.id)
      }
      addDetail(detail, edit, half)
    }
  }
  if (state.loaded !== loaded) return
  present(r.gpu, layers)
  // One frame at a time: frames sent faster than they are drawn only queue up, and the picture trails the hand.
  await r.gpu.device.queue.onSubmittedWorkDone()
  pace?.took(performance.now() - start)
}

function present(gpu: Gpu, layers: Layer[]) {
  if (!canvas) return
  const { device } = gpu
  const ratio = devicePixelRatio
  const [cw, ch] = [Math.round(canvas.clientWidth * ratio), Math.round(canvas.clientHeight * ratio)]
  const format = navigator.gpu.getPreferredCanvasFormat()
  if (!context) {
    context = canvas.getContext('webgpu')!
    context.configure({ device, format, colorSpace: 'display-p3', alphaMode: 'opaque' })
  }
  if (canvas.width !== cw || canvas.height !== ch) {
    canvas.width = cw
    canvas.height = ch
  }
  if (!pipeline) {
    const module = device.createShaderModule({ code: VIEW_SHADER })
    pipeline = device.createRenderPipeline({
      layout: 'auto', vertex: { module, entryPoint: 'corner' }, fragment: { module, entryPoint: 'paint', targets: [{ format }] },
      primitive: { topology: 'triangle-strip' },
    })
  }
  const encoder = device.createCommandEncoder()
  const pass = encoder.beginRenderPass({
    colorAttachments: [{ view: context.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0.1059, g: 0.1059, b: 0.1059, a: 1 } }],
  })
  pass.setPipeline(pipeline)
  for (const layer of layers) {
    const [x, y, w, h] = layer.rect.map((v) => v * ratio)
    const [cx, cy, cW, cH] = layer.clip.map((v) => Math.round(v * ratio))
    const params = gpu.buffer(VIEW.pack({
      canvasW: cw, canvasH: ch, x, y, w, h, u0: 0, v0: 0, u1: 1, v1: 1, clipping: state.clipping ? 1 : 0, mask: layer.mask ? 1 : 0,
      nearest: layer.nearest ? 1 : 0, split: 0,
    }))
    pass.setScissorRect(cx, cy, Math.min(cW, cw - cx), Math.min(cH, ch - cy))
    pass.setBindGroup(0, device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: params } }, { binding: 1, resource: layer.texture.createView() },
        { binding: 2, resource: (layer.mask ?? layer.texture).createView() }, { binding: 3, resource: gpu.sampler },
      ],
    }))
    pass.draw(4)
  }
  pass.end()
  device.queue.submit([encoder.finish()])
}

/** Draws the part of the photo in view at its full size, if the view needs it and does not have it. */
async function sharpen(r: Renderer, loaded: Loaded, edit: Edit, half: 0 | 1 | 2, which: 'after' | 'before' = 'after'): Promise<boolean> {
  const p = placement(half)
  if (!p || !canvas) return false
  const g = outputSize(edit, loaded)
  const [w, h] = fitted(edit, loaded)
  // Below 100%, as many pixels as the screen shows, so that grain is averaged as it is on export.
  const shown = state.zoom === 'fit' ? 1 : Math.min(1, state.zoom)
  const [W, H] = [Math.max(1, Math.round(g.width * shown)), Math.max(1, Math.round(g.height * shown))]
  if (w >= W && h >= H) return false
  const side = half ? canvas.clientWidth / 2 : canvas.clientWidth
  const left = half === 2 ? side : 0
  const s = p.w / W
  // Some more than is visible, so that a small move of the view needs nothing new.
  const pad = 160
  const seen = [Math.max(0, Math.floor((left - p.x) / s)), Math.max(0, Math.floor(-p.y / s)),
    Math.min(W, Math.ceil((left + side - p.x) / s)), Math.min(H, Math.ceil((canvas.clientHeight - p.y) / s))]
  if (seen[2] <= seen[0] || seen[3] <= seen[1]) return false
  const key = detailKey(edit, loaded.id)
  const had = details[which]
  if (had?.key === key && had.full[0] === W && had.region[0] <= seen[0] && had.region[1] <= seen[1] && had.region[0] + had.region[2] >= seen[2] && had.region[1] + had.region[3] >= seen[3]) return false
  const [x0, y0] = [Math.max(0, seen[0] - pad), Math.max(0, seen[1] - pad)]
  const region: Region = [x0, y0, Math.min(W, seen[2] + pad) - x0, Math.min(H, seen[3] + pad) - y0]
  const texture = await r.part(`detail ${which}`, loaded, edit, W, H, region, 255, () => again)
  details[which] = { key, texture, region, full: [W, H] }
  return true
}

/** What waits until the hand is off the controls: full detail, the histogram, the thumbnail. */
async function settled() {
  const { loaded } = state
  if (!loaded || !canvas || state.view !== 'develop') return void (unsettled = false)
  if (painting) return void (settle = window.setTimeout(() => void settled(), 40))
  const r = await renderer()
  const edit = currentEdit()
  try {
    painting = true
    if (rough) await paintOnce(true)
    if (!again && state.zoom !== 'fit' && state.tool !== 'crop') {
      let drawn = false
      if (state.compare !== 'before') drawn = await sharpen(r, loaded, edit, state.compare === 'split' ? 2 : 0)
      if (!again && state.compare !== 'off') drawn = (await sharpen(r, loaded, beforeEdit(edit), state.compare === 'split' ? 1 : 0, 'before')) || drawn
      if (drawn && !again) await paintOnce(true)
    }
    if (!again && state.tool !== 'crop' && canvas && state.loaded === loaded) {
      const [w, h] = fitted(edit, loaded)
      const texture = state.compare === 'before' ? await r.whole('before', loaded, beforeEdit(edit), w, h) : await r.whole('fit', loaded, edit, w, h)
      const histogram = await r.histogram(texture)
      if (state.loaded === loaded) setSession({ histogram })
    }
  } catch (error) {
    if (error instanceof Closed) return
    console.error(error)
    notify(error instanceof Error ? error.message : String(error))
  } finally {
    painting = false
    if (again) void paintAll()
    else {
      unsettled = false
      sheetTimer = window.setTimeout(() => setSession({ sheet: state.sheet + 1 }), 700)
    }
  }
}

let sheetTimer = 0
let thumbTimer = 0
/** The edit each photo's thumbnail shows, for photos drawn since the page opened. */
const thumbs = new Map<string, string>()

function queueThumb(wait: number) {
  clearTimeout(thumbTimer)
  const { loaded } = state
  if (loaded) thumbTimer = window.setTimeout(() => void makeThumb(loaded).catch(console.error), wait)
}

/** Draws the thumbnail anew if the edit has changed since. `now` does not wait for the view to be done. */
async function makeThumb(loaded: Loaded, now = false) {
  if (!now && busy()) return queueThumb(150)
  const photo = photoById(loaded.id)
  if (!photo) return
  const key = JSON.stringify(photo.edit)
  if (thumbs.get(loaded.id) === key || (photo.at === 0 && !thumbs.has(loaded.id) && photo.thumb)) return
  const blob = await small(loaded, photo.edit, 640, 'thumb', now)
  if (!blob) return queueThumb(150)
  thumbs.set(loaded.id, key)
  update(loaded.id, { thumb: blob, stale: false })
}

/** A small JPEG of the photo with an edit, unless something more urgent is being drawn. */
export async function small(loaded: Loaded, edit: Edit, long: number, bench: string, now = false): Promise<Blob | null> {
  const r = await renderer()
  if (!now && busy()) return null
  const mine = !painting
  if (mine) painting = true
  try {
    const g = geometry(edit, loaded.width, loaded.height)
    const s = Math.min(1, long / Math.max(g.width, g.height))
    const texture = await r.whole(bench, loaded, edit, Math.max(16, Math.round(g.width * s)), Math.max(16, Math.round(g.height * s)))
    const bytes = await r.pixels(texture, 'srgb', false)
    const image = new OffscreenCanvas(texture.width, texture.height)
    image.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(bytes), texture.width, texture.height), 0, 0)
    return await image.convertToBlob({ type: 'image/jpeg', quality: 0.88 })
  } finally {
    if (mine) {
      painting = false
      if (again) void paintAll()
    }
  }
}
export const busy = () => painting || (unsettled && state.view === 'develop')

// --- From the screen to the photo ---------------------------------------------------------------------------------

/** A point on the canvas as a fraction of the finished photo, and of the decoded one. */
export function locate(clientX: number, clientY: number) {
  const p = placement()
  if (!p || !canvas || !state.loaded) return null
  const box = canvas.getBoundingClientRect()
  const u = (clientX - box.left - p.x) / p.w
  const v = (clientY - box.top - p.y) / p.h
  const [x, y] = toSource(outputSize(currentEdit(), state.loaded), u, v)
  return { u, v, x, y, inside: u >= 0 && v >= 0 && u <= 1 && v <= 1 }
}

export async function sceneColor(u: number, v: number) {
  return (await renderer()).sample('fit', u, v)
}
/** The finished color as point colors see it: before they, vibrance, saturation and grading have changed it. */
export async function colorBeforePoints(u: number, v: number) {
  const { loaded } = state
  if (!loaded) return null
  const edit = currentEdit()
  const plain: Edit = { ...edit, color: { ...edit.color, vibrance: 0, saturation: 0 }, mixer: { ...edit.mixer, points: [] }, grading: neutral().grading, effects: { ...edit.effects, grain: 0 } }
  const r = await renderer()
  await r.whole('pick', loaded, plain, ...fitted(edit, loaded))
  return r.sample('pick', u, v, 'out')
}

export function zoomTo(zoom: Zoom, clientX?: number, clientY?: number) {
  const at = clientX === undefined || clientY === undefined ? null : locate(clientX, clientY)
  if (zoom === 'fit' || !at || !canvas || !state.loaded) return setSession({ zoom })
  // Keep the point under the pointer where it is.
  const box = canvas.getBoundingClientRect()
  const g = outputSize(currentEdit(), state.loaded)
  const s = zoom / devicePixelRatio
  const width = state.compare === 'split' ? canvas.clientWidth / 2 : canvas.clientWidth
  const left = state.compare === 'split' ? width : 0
  setSession({
    zoom,
    center: [at.u - (clientX! - box.left - left - width / 2) / (g.width * s), at.v - (clientY! - box.top - canvas.clientHeight / 2) / (g.height * s)],
  })
  setSession({ center: clampCenter(state.center) })
}

/** A view center kept to where moving the photo still changes what is seen. */
export function clampCenter([x, y]: [number, number]): [number, number] {
  const p = placement()
  if (!p || !canvas) return [x, y]
  const width = state.compare === 'split' ? canvas.clientWidth / 2 : canvas.clientWidth
  const keep = (v: number, size: number, room: number) => (size <= room ? 0.5 : Math.min(1 - room / 2 / size, Math.max(room / 2 / size, v)))
  return [keep(x, p.w, width), keep(y, p.h, canvas.clientHeight)]
}

/** Lets go of the open photo if it is one of these. */
export async function closePhotos(ids: string[]) {
  if (!state.photoId || !ids.includes(state.photoId)) return
  opening++
  const { loaded } = state
  stopDecoding?.()
  live = null
  setSession({ photoId: null, loaded: null, status: null, histogram: null })
  if (loaded) (await renderer()).unload(loaded)
}

let filling = false
const tried = new Set<string>()
/** Develops a preview for photos whose files carry none that this browser can show (HDR shots hold HEIC). */
export async function fillPreviews() {
  if (filling) return
  filling = true
  try {
    for (;;) {
      const photo = library().photos.find((p) => (p.stale || (!p.thumb && !tried.has(p.id))) && p.id !== state.photoId)
      if (!photo) return
      tried.add(photo.id)
      const loaded = await load(photo.id).catch(() => null)
      if (!loaded) {
        if (photo.stale) update(photo.id, { stale: false })
        continue
      }
      let blob: Blob | null = null
      const { edit } = photoById(photo.id) ?? photo
      while (!(blob = await small(loaded, edit, 640, 'thumb'))) await new Promise((r) => setTimeout(r, 80))
      ;(await renderer()).unload(loaded)
      update(photo.id, (p) => ({ thumb: blob, width: loaded.width, height: loaded.height, stale: p.edit !== edit }))
    }
  } catch (error) {
    console.error(error)
  } finally {
    filling = false
  }
}
