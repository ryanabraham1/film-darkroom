// Draws the timeline and plays it. Sound keeps the time; pictures follow it, and one that is not ready is left out.
import { renderer } from '../state/session'
import { notify } from '../state/library'
import { LATE, levelOf, makeMix, playInto, setMix, type Mix } from './audio'
import { freeMasks, maskAt } from './cutouts'
import { Cursor, openMedia, rawOf } from './media'
import { activeSequence, endOf, graphOf, localTime, type Clip, type Media, type Sequence, type Version } from './model'
import { Studio, type Sources, type View } from './render'
import { SCREEN, SCREEN_SHADER } from './shaders'
import { fromWork, spaceById } from './spaces'
import { currentClip, currentNode, letGo, mediaById, put, redraw, sequence, video } from './store'
import { allClips, sequenceEnd, type Shown } from './timeline'
import { drawTitle, isStill } from './titles'
import { drawMarks, foundOf } from './marks'
import { steadyAt } from './steady'

let made: Promise<Studio> | undefined
export const studio = () => (made ??= renderer().then((r) => new Studio(r.gpu, () => r.film())).catch((error) => { made = undefined; throw error }))

// --- Footage for the renderer -------------------------------------------------------------------------------------

/** Pictures already on the GPU, so that a grade being changed does not decode its frame again. */
class Shelf {
  private kept = new Map<string, GPUTexture>()
  private bytes = 0
  private limit: number
  constructor(limit: number) { this.limit = limit }
  get(key: string) {
    const t = this.kept.get(key)
    if (t) { this.kept.delete(key); this.kept.set(key, t) }
    return t
  }
  add(key: string, t: GPUTexture, s: Studio) {
    this.kept.set(key, t)
    this.bytes += t.width * t.height * 8
    while (this.bytes > this.limit && this.kept.size > 6) {
      const [old, gone] = this.kept.entries().next().value!
      this.kept.delete(old)
      this.bytes -= gone.width * gone.height * 8
      s.give(gone)
    }
  }
  clear(s: Studio) {
    for (const t of this.kept.values()) s.give(t)
    this.kept.clear()
    this.bytes = 0
  }
}

/** One set of readers: the viewer has one, and each export its own, so that neither moves the other's. */
export class Projector implements Sources {
  private cursors = new Map<string, Cursor>()
  private shelf: Shelf
  private canvas = new OffscreenCanvas(16, 16)
  private s: Studio
  private media: (id: string | null) => Media | undefined
  private fps: () => number
  groups: Sources['groups'] = []
  /** What an export works from, which stays as it was while the project is changed. */
  fixed: { sequence: Sequence; luts: ReturnType<typeof video>['luts'] } | null = null
  problems = new Map<string, string>()

  constructor(s: Studio, media: (id: string | null) => Media | undefined, fps: () => number, limit = 256e6) {
    this.s = s
    this.media = media
    this.fps = fps
    this.shelf = new Shelf(limit)
  }

  size = (clip: Clip): [number, number] => {
    if (clip.kind !== 'media') { const s = this.fixed?.sequence ?? sequence(); return [s.width, s.height] }
    const m = this.media(clip.media)
    return [m?.width ?? 0, m?.height ?? 0]
  }
  lut: Sources['lut'] = (id) => (this.fixed?.luts ?? video().luts).find((l) => l.id === id) ?? null
  steady = (shown: Shown) => (shown.clip.steady ? steadyAt(shown.clip.steady, shown.local) : null)
  cutout = async ({ clip, local }: Shown) => (clip.cutout ? maskAt(this.s, clip.cutout.id, local / this.fps()) : null)

  private cursor(key: string, id: string) {
    let c = this.cursors.get(`${key} ${id}`)
    if (!c) this.cursors.set(`${key} ${id}`, (c = new Cursor(id)))
    c.used = performance.now()
    if (this.cursors.size > 12) {
      const [old, gone] = [...this.cursors].reduce((a, b) => (b[1].used < a[1].used ? b : a))
      if (gone !== c) { gone.close(); this.cursors.delete(old) }
    }
    return c
  }

  private async picture(key: string, id: string, seconds: number, space: string, w: number, h: number): Promise<GPUTexture | null> {
    const sample = await this.cursor(key, id).at(seconds)
    if (!sample) return null
    const name = `${id} ${sample.timestamp.toFixed(4)} ${space} ${w}x${h}`
    const had = this.shelf.get(name)
    if (had) return had
    const raw = await rawOf(sample)
    let t: GPUTexture
    if ('planes' in raw) t = this.s.planes(raw.planes, space, w, h)
    else {
      t = this.s.image(raw.frame, space, w, h)
      raw.frame.close()
    }
    this.shelf.add(name, t, this.s)
    return t
  }

  footage: Sources['footage'] = async ({ clip, local }, w, h, past) => {
    if (clip.kind === 'title') {
      const still = clip.title && isStill(clip.title)
      const name = `title ${JSON.stringify(clip.title)} ${still ? '' : `${local} ${clip.in} ${clip.length}`} ${w}x${h}`
      let t = this.shelf.get(name)
      if (!t) {
        if (this.canvas.width !== w || this.canvas.height !== h) this.canvas = new OffscreenCanvas(w, h)
        drawTitle(this.canvas, clip, local)
        this.shelf.add(name, (t = this.s.image(this.canvas, 'rec709', w, h)), this.s)
      }
      return { picture: t, past: [] }
    }
    if (clip.kind === 'marks') {
      const found = clip.marks && (await foundOf(clip.marks.id))
      if (!clip.marks || !found?.frames.length) return null
      const i = Math.min(found.frames.length - 1, Math.max(0, Math.round(local * (clip.marks.per ?? 1))))
      const size = this.size(clip)
      const name = `marks ${JSON.stringify(clip.marks)} ${i} ${size} ${w}x${h}`
      let t = this.shelf.get(name)
      if (!t) {
        if (this.canvas.width !== w || this.canvas.height !== h) this.canvas = new OffscreenCanvas(w, h)
        drawMarks(this.canvas, clip.marks, found.frames[i], size)
        this.shelf.add(name, (t = this.s.image(this.canvas, 'rec709', w, h)), this.s)
      }
      return { picture: t, past: [] }
    }
    const m = this.media(clip.media)
    if (!m) return null
    const space = clip.space ?? m.space
    try {
      if (m.kind === 'image') {
        const name = `${m.id} ${space} ${w}x${h}`
        let t = this.shelf.get(name)
        if (!t) {
          const { bitmap } = await openMedia(m.id)
          if (!bitmap) return null
          this.shelf.add(name, (t = this.s.image(bitmap, space, w, h)), this.s)
        }
        return { picture: t, past: [] }
      }
      const id = clip.clean ?? m.id
      // A little past the frame's start, so that rounding never lands on the one before.
      const seconds = Math.min(local / this.fps() + 0.002, m.duration)
      const old: GPUTexture[] = []
      if (past) for (let i = Math.min(past, 3); i > 0; i--) {
        const t = seconds - i / (m.fps || 25)
        const p = t >= 0 ? await this.picture(`past ${clip.id}`, id, t, space, w, h) : null
        if (p) old.unshift(p)
      }
      const picture = await this.picture(clip.id, id, seconds, space, w, h)
      this.problems.delete(m.id)
      return picture ? { picture, past: old } : null
    } catch (error) {
      this.problems.set(m.id, error instanceof Error ? error.message : String(error))
      return null
    }
  }

  /** Gets a clip's first frame ready before it is due. */
  prepare(clip: Clip, frame: number) {
    const m = this.media(clip.media)
    if (m?.kind === 'video') void this.cursor(clip.id, clip.clean ?? m.id).at(localTime(clip, frame) / this.fps() + 0.002).catch(() => {})
  }
  close() {
    for (const c of this.cursors.values()) c.close()
    this.cursors.clear()
    this.shelf.clear(this.s)
    void freeMasks(this.s)
  }
}

let projector: Projector | null = null
const project = async () => {
  const s = await studio()
  projector ??= new Projector(s, mediaById, () => sequence().fps)
  projector.groups = video().project?.groups ?? []
  return projector
}

// --- The viewer ---------------------------------------------------------------------------------------------------

/** The frame last drawn, still in working values, and as it is shown. */
export const shown: { work: GPUTexture | null; done: GPUTexture | null; scopes: Uint32Array | null; frame: number } = { work: null, done: null, scopes: null, frame: -1 }
const watchers = new Set<() => void>()
/** Called when new scopes have been counted. */
export const onScopes = (f: () => void) => (watchers.add(f), () => void watchers.delete(f))

let canvas: HTMLCanvasElement | null = null
let context: GPUCanvasContext | null = null
let shownIn: PredefinedColorSpace = 'srgb'
let drawing = false
let again = false
let still: { source: ImageBitmap; texture: GPUTexture } | null = null
let lastScopes = 0

export function attach(c: HTMLCanvasElement | null) {
  canvas = c
  context = null
  if (c) { void made?.then((s) => s.back(), () => {}); draw() }
}
/** Where the picture is in the viewer, in its CSS pixels. */
export const placed = { x: 0, y: 0, w: 1, h: 1 }

function layout(s: Sequence, c: HTMLCanvasElement) {
  const box = c.getBoundingClientRect()
  const room = video().page === 'color' ? 12 : 16
  const fit = Math.min((box.width - room * 2) / s.width, (box.height - room * 2) / s.height)
  const [w, h] = [Math.max(8, s.width * fit), Math.max(8, s.height * fit)]
  const next = { x: (box.width - w) / 2, y: (box.height - h) / 2, w, h }
  if (Math.abs(next.w - placed.w) > 0.1 || Math.abs(next.x - placed.x) > 0.1 || Math.abs(next.y - placed.y) > 0.1) {
    Object.assign(placed, next)
    moved.forEach((f) => f())
  }
  return box
}
const moved = new Set<() => void>()
export const onPlaced = (f: () => void) => (moved.add(f), () => void moved.delete(f))

/** The timeline that shows media by itself, before it is on any. */
function preview(): Sequence | null {
  const { source } = video()
  const m = source && mediaById(source.id)
  if (!m || m.kind === 'audio') return null
  const s = sequence()
  return { ...s, graph: null, tracks: [{ ...s.tracks[0], on: true, solo: false, clips: [sourceClip(m, s.fps)] }] }
}
const sourceClips = new Map<string, Clip>()
function sourceClip(m: Media, fps: number): Clip {
  const key = `${m.id} ${fps} ${m.space}`
  let c = sourceClips.get(key)
  if (!c) sourceClips.set(key, (c = plainClip(m, fps)))
  return c
}
let plainClip: (m: Media, fps: number) => Clip = () => { throw new Error('not ready') }
export const setPlainClip = (f: typeof plainClip) => (plainClip = f)

export function draw() {
  if (drawing) return void (again = true)
  // On the list of projects nothing is read any more.
  if (!video().project && projector) letGoOfAll()
  if (!canvas || !video().project) return
  drawing = true
  void (async () => {
    try {
      await paint()
    } catch (error) {
      if ((await made)?.gpu.lost) return
      if (!lastError || lastError !== String(error)) notify(`This frame could not be drawn: ${error instanceof Error ? error.message : error}`)
      lastError = String(error)
      console.error(error)
    } finally {
      drawing = false
      if (again) { again = false; draw() }
    }
  })()
}
let lastError = ''
redraw.now = draw

async function paint() {
  const st = await studio()
  const src = await project()
  const c = canvas
  // Nothing can be drawn once the graphics device is gone. The app says so, once.
  if (!c || !video().project || st.gpu.lost) return
  const v = video()
  const s = preview() ?? sequence()
  const box = layout(s, c)
  const ratio = Math.min(devicePixelRatio, 2)
  const [cw, ch] = [Math.max(1, Math.round(box.width * ratio)), Math.max(1, Math.round(box.height * ratio))]
  if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; context = null }
  const { device } = st.gpu
  const format: GPUTextureFormat = 'rgba16float'
  const colorSpace = s.out === 'p3' ? 'display-p3' : 'srgb'
  if (!context || shownIn !== colorSpace) {
    context = c.getContext('webgpu') as GPUCanvasContext
    context.configure({ device, format, alphaMode: 'opaque', colorSpace })
    shownIn = colorSpace
  }
  // No finer than the screen, nor than what was asked for.
  const size = Math.min(1, (placed.w * ratio) / s.width) / (v.playing || v.quality > 1 ? v.quality : 1)
  const [w, h] = [Math.max(16, Math.round((s.width * size) / 2) * 2), Math.max(16, Math.round((s.height * size) / 2) * 2)]
  const frame = shownFrame(s)
  const keyed: View = v.page === 'color' && v.showKey ? { show: currentNode()?.id, only: v.level === 'timeline' ? null : currentClip()?.id } : {}
  if (v.source) keyed.show = undefined
  const target = await st.alone(async () => {
    const work = await st.compose(s, frame, w, h, src, keyed)
    const done = st.finish(work, s.out, frame, 255, true)
    let other: GPUTexture | null = null
    if (v.compare?.with === 'ungraded') {
      const plain = await st.compose(s, frame, w, h, src, { ungraded: true })
      other = st.finish(plain, s.out, frame, 255)
      st.give(plain)
    } else if (v.compare?.image) {
      if (still?.source !== v.compare.image) {
        still?.texture.destroy()
        const t = device.createTexture({ size: [v.compare.image.width, v.compare.image.height], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT })
        device.queue.copyExternalImageToTexture({ source: v.compare.image }, { texture: t }, [t.width, t.height])
        still = { source: v.compare.image, texture: t }
      }
    }
    st.flush()
    st.give(shown.work)
    st.give(shown.done)
    Object.assign(shown, { work, done, frame })
    if (canvas === c && context) {
      const encoder = device.createCommandEncoder()
      const pipeline = screenPipeline(device, format)
      const info = st.gpu.buffer(SCREEN.pack({
        x: placed.x * ratio, y: placed.y * ratio, w: placed.w * ratio, h: placed.h * ratio, canvasW: cw, canvasH: ch,
        split: v.compare && (other || still) ? v.compare.split : -1, splitWay: v.compare?.way ?? 0, nearest: 0, warn: v.warn ? 1 : 0, clear: 0,
      }))
      const pass = encoder.beginRenderPass({ colorAttachments: [{ view: context.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0.106, g: 0.106, b: 0.106, a: 1 } }] })
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
        { binding: 0, resource: { buffer: info } }, { binding: 1, resource: done.createView() },
        { binding: 2, resource: (other ?? (v.compare?.image ? still?.texture : null) ?? done).createView() }, { binding: 3, resource: st.gpu.sampler },
      ] }))
      pass.draw(4)
      pass.end()
      device.queue.submit([encoder.finish()])
      info.destroy()
    }
    st.give(other)
    return done
  })
  // Hold playback to what the GPU keeps up with, rather than queue frames it will show late.
  if (v.playing) await device.queue.onSubmittedWorkDone()
  if (v.scopeOn && v.page === 'color' && performance.now() - lastScopes > (v.playing ? 90 : 0)) {
    lastScopes = performance.now()
    // The picture may have been let go of in the meantime.
    if (shown.done !== target) return
    shown.scopes = await st.scopes(target)
    watchers.forEach((f) => f())
  }
}
let screen_: { device: GPUDevice; pipeline: GPURenderPipeline } | null = null
function screenPipeline(device: GPUDevice, format: GPUTextureFormat) {
  if (screen_?.device !== device) {
    const module = device.createShaderModule({ code: SCREEN_SHADER })
    screen_ = { device, pipeline: device.createRenderPipeline({ layout: 'auto', vertex: { module, entryPoint: 'corner' }, fragment: { module, entryPoint: 'paint', targets: [{ format }] }, primitive: { topology: 'triangle-strip' } }) }
  }
  return screen_.pipeline
}

/** The working color a node is given at a place on the frame, or the finished one when no node is named. */
export async function colorAt(u: number, v: number, node: string | null): Promise<[number, number, number] | null> {
  const st = await studio()
  const src = await project()
  const state = video()
  return st.alone(async () => {
    const s = sequence()
    let t = shown.work
    if (node) {
      const view: View = { into: node, only: state.level === 'timeline' ? null : currentClip()?.id }
      t = await st.compose(state.level === 'timeline' ? s : { ...s, graph: null }, state.frame, 480, Math.max(2, Math.round((480 * s.height) / s.width)), src, view)
    }
    if (!t) return null
    const all = await st.values(t)
    if (node) st.give(t)
    const [x, y] = [Math.floor(u * t.width), Math.floor(v * t.height)]
    const sum = [0, 0, 0]
    let n = 0
    for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
      const [px, py] = [x + i, y + j]
      if (px < 0 || py < 0 || px >= t.width || py >= t.height) continue
      for (let c = 0; c < 3; c++) sum[c] += all[(py * t.width + px) * 4 + c]
      n++
    }
    return sum.map((x) => x / n) as [number, number, number]
  })
}

/** The clip's picture in working values, for the automatic tools: before its grade, after all of it, or as it comes to a node. */
export async function survey(clip: Clip, frame: number, graded: boolean | { into: string } = false): Promise<Float32Array | null> {
  const st = await studio()
  const src = await project()
  const s = sequence()
  return st.alone(async () => {
    const whole = typeof graded === 'object' && video().level === 'timeline'
    const t = await st.compose(whole ? s : { ...s, graph: null }, frame, 256, Math.max(2, Math.round((256 * s.height) / s.width / 2) * 2), src, {
      ungraded: !graded, only: whole ? null : clip.id, into: typeof graded === 'object' ? graded.into : null,
    })
    const v = await st.values(t)
    st.give(t)
    return v
  })
}
export const lightOf = (work: number[]) => work.map(fromWork)

/** Right after the last clip, where the playhead stands when one was added, the last frame stays in sight. */
const shownFrame = (s: Sequence) => {
  const { frame } = video(), end = sequenceEnd(s)
  return end && frame === end ? end - 1 : frame
}

/** Draws a frame at some size and hands back an image of it. `change` may stand in another grade for a clip. */
export async function snapshot(o: { frame?: number; width: number; clip?: string; version?: Version; dither?: boolean }): Promise<ImageData | null> {
  if (!video().project) return null
  const st = await studio()
  const src = await project()
  const base = sequence()
  let s = base
  if (o.version && o.clip) s = { ...base, tracks: base.tracks.map((t) => (t.clips.some((c) => c.id === o.clip) ? { ...t, clips: t.clips.map((c) => (c.id === o.clip ? { ...c, versions: [o.version!], version: 0 } : c)) } : t)) }
  const w = Math.min(o.width, 8192)
  return st.alone(async () => {
    const work = await st.compose(s, o.frame ?? shownFrame(s), w, Math.max(2, Math.round((w * s.height) / s.width)), src, o.version ? { only: o.clip } : {})
    const done = st.finish(work, s.out, 0, o.dither ? 255 : 0)
    const image = await st.bitmap(done)
    st.give(work)
    st.give(done)
    return image
  })
}
export async function snapshotUrl(o: Parameters<typeof snapshot>[0]): Promise<Blob | null> {
  const image = await snapshot(o)
  if (!image) return null
  const c = new OffscreenCanvas(image.width, image.height)
  c.getContext('2d')!.putImageData(image, 0, 0)
  return c.convertToBlob({ type: 'image/jpeg', quality: 0.86 })
}

// --- Playing ------------------------------------------------------------------------------------------------------

let audio: AudioContext | null = null
let mix: Mix | null = null
let turn = 0
let live = new Set<AudioScheduledSourceNode>()

export const mixer = () => mix
export const levels = (): { master: [number, number]; tracks: Record<string, number> } | null =>
  mix && video().playing ? { master: mix.meters.map(levelOf) as [number, number], tracks: Object.fromEntries([...mix.tracks].map(([id, t]) => [id, levelOf(t.meter)])) } : null

export function stop() {
  turn++
  live.forEach((n) => n.stop())
  live = new Set()
  mix?.master.disconnect()
  mix = null
  if (video().playing) put({ playing: 0, frame: Math.round(video().frame) })
}

/** The last frame there is, of the timeline or of footage looked at by itself. */
export const lastFrame = () => {
  const { source } = video()
  const m = source && mediaById(source.id)
  return Math.max(0, (m ? Math.round(m.duration * sequence().fps) : sequenceEnd(sequence())) - 1)
}

export async function play(rate = 1) {
  stop()
  letGo()
  const mine = turn
  const s = sequence()
  const end = lastFrame()
  if (end <= 0) return
  const { range, fps } = s
  const { loop } = video()
  const [low, high] = loop && range && !video().source ? [range[0], range[1] - 1] : [0, end]
  let from = video().frame
  if (rate > 0 && from >= high) from = low
  if (rate < 0 && from <= low) from = high
  if (loop && (from < low || from > high)) from = low
  put({ playing: rate, frame: from, dropped: 0 })
  audio ??= new AudioContext({ sampleRate: 48000, latencyHint: 'playback' })
  await audio.resume().catch(() => {})
  const src = await project()
  if (mine !== turn) return
  let begun = performance.now() / 1000 + 0.05
  let clock = () => performance.now() / 1000
  let follow: (now: Sequence) => void = () => {}
  /** Goes round without a break. False when the sound of the next round is not ready, and everything has to start again. */
  let round = (): boolean => false
  if (rate === 1) {
    const ctx = audio
    mix = makeMix(ctx)
    setMix(mix, s)
    let at = ctx.currentTime + 0.12
    begun = at + LATE
    // What is heard now left the context a moment ago.
    clock = () => ctx.currentTime - Math.min(0.2, ctx.outputLatency || 0)
    const { source } = video()
    const m = source && mediaById(source.id)
    const heardNow: Sequence = m ? { ...s, tracks: [{ ...(s.tracks.find((t) => t.kind === 'audio') ?? s.tracks[0]), kind: 'audio', on: true, solo: false, clips: m.sound ? [plainClip(m, fps)] : [] }] } : s
    if (m) setMix(mix, heardNow)
    const sound = (now: Sequence, start: number, due: number, more = false) => {
      const own = more ? live : (live = new Set())
      void playInto(mix!, now, video().project!.media, start, due, {
        ahead: 1.5, live: own, to: loop ? high + 1 : undefined, stopped: () => live !== own, problem: (c, e) => notify(`The sound of ${c.name} could not be played: ${e instanceof Error ? e.message : e}`),
      })
    }
    sound(heardNow, from, at)
    // Clips changed while they play are heard as they are now, once the change has come to rest.
    const clips = (x: Sequence) => x.tracks.filter((t) => t.kind === 'audio').map((t) => t.clips)
    let playing = clips(s)
    let seen = playing
    let since = 0
    let next: number | null = null
    round = () => {
      if (next === null) return false
      from = low
      at = next
      begun = at + LATE
      next = null
      return true
    }
    follow = (now) => {
      const over = at + (high + 1 - from) / fps
      if (loop && next === null && over - ctx.currentTime < 1) sound(m ? heardNow : now, low, (next = over), true)
      if (m) return
      const fresh = clips(now)
      if (fresh.length !== seen.length || fresh.some((c, i) => c !== seen[i])) { seen = fresh; since = performance.now() }
      if (seen === playing || performance.now() - since < 150) return
      playing = seen
      const due = ctx.currentTime + 0.12
      next = null
      live.forEach((n) => n.stop(due))
      setMix(mix!, now)
      sound(now, from + (due - at) * fps, due)
    }
  }
  let was = Math.floor(from)
  let dropped = 0
  const tick = () => {
    if (mine !== turn) return
    if (video().loop !== loop) return void play(rate)
    const now = sequence()
    follow(now)
    const frame = from + Math.max(0, clock() - begun) * fps * rate
    // What is added past the end while it plays is played too.
    const top = loop ? high : lastFrame()
    if (rate > 0 ? frame > top + 0.999 : frame < low) {
      if (loop && round()) { was = low; put({ frame: low }); return void requestAnimationFrame(tick) }
      if (loop) { put({ frame: low }); void play(rate); return }
      stop()
      put({ frame: rate > 0 ? top : low })
      return
    }
    const f = Math.floor(frame)
    if (f !== was && !drawing) {
      dropped += Math.max(0, Math.abs(f - was) - 1)
      was = f
      put({ frame: f, dropped })
      if (!video().source) for (const c of allClips(now)) if (c.kind === 'media' && rate > 0 && c.start > f && c.start - f < fps * 1.2) src.prepare(c, c.start - (c.transition ? c.transition.length / 2 : 0))
    }
    if (mix) setMix(mix, video().source ? { ...now, tracks: now.tracks.filter((t) => t.kind === 'audio').slice(0, 1).map((t) => ({ ...t, on: true, solo: false })) } : now)
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
}
export const toggle = () => (video().playing ? stop() : void play(1))

export function seek(frame: number) {
  const playing = video().playing
  if (playing) stop()
  put({ frame: Math.max(0, Math.min(Math.round(frame), Math.max(lastFrame(), video().source ? 0 : sequenceEnd(sequence()) + sequence().fps * 600))) })
}
/** From footage looked at by itself back to where the playhead was on the timeline. */
export function closeSource() {
  const { source } = video()
  if (!source) return
  stop()
  put({ source: null, frame: source.back })
}
/** Faster each time it is asked for, in either direction. */
export function shuttle(way: 1 | -1) {
  const now = video().playing
  void play(Math.sign(now) === way ? Math.max(-8, Math.min(8, now * 2)) : way)
}
/** To the next or last cut. */
export function hop(way: 1 | -1) {
  if (video().source) return seek(way > 0 ? lastFrame() : 0)
  const s = sequence()
  const f = video().frame
  const cuts = [...new Set([0, ...allClips(s).flatMap((c) => [c.start, endOf(c)]), ...s.markers.map((m) => m.t)])].sort((a, b) => a - b)
  seek((way > 0 ? cuts.find((c) => c > f) : [...cuts].reverse().find((c) => c < f)) ?? f)
}

export function closePlayer() {
  stop()
  letGoOfAll()
}
/** Everything on the graphics card goes, once the pictures under way are done with it. */
function letGoOfAll() {
  const old = projector
  projector = null
  void made?.then((s) => s.alone(async () => {
    old?.close()
    s.give(shown.work)
    s.give(shown.done)
    Object.assign(shown, { work: null, done: null, scopes: null, frame: -1 })
    still?.texture.destroy()
    still = null
    s.leave()
  }), () => {})
}
/** Reads footage again after its file has changed. */
export function reload() {
  projector?.close()
  projector = null
  draw()
}
export { activeSequence, graphOf, spaceById }
