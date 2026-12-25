// Turns a photo and its edit into pixels. Work is kept in stages, and a stage is only redone when a setting it
// uses changes, so moving a color slider does not develop the film again.
import { areaOf, bringAreas } from '../state/areas'
import type { Edit } from '../state/edit'
import { filmById, type FilmInfo } from '../state/films'
import { resize } from '../video/mattes'
import { toWork } from '../video/spaces'
import { SIDE, usually, type Table } from './bake'
import { BrushLayer, layerSize } from './brush'
import { P3_SRGB, type Mat3 } from './color'
import type { Decoded } from './decode.worker'
import { FilmEngine, mediumOf, scanLight, type CameraSensor } from './film'
import { geometry, type Geometry } from './geometry'
import { fromHalf, type Gpu } from './gpu'
import { packSpots, type Area, type Piece } from './heal'
import {
  activeMasks, curveTable, finishParams, layersOf, maskParams, placeParams, sceneParams, type MaskLayer, type PhotoFacts,
} from './settings'
import {
  BLUR, BLUR_SHADER, COUNT_SHADER, FINISH_SHADER, HALVE, NOISE, NOISE_SHADER, PACK_SHADER, PLACE_SHADER, SCENE_SHADER, TABLE_SHADER, UPLOAD,
} from './shaders'

export interface Loaded extends PhotoFacts {
  id: string
  photo: GPUTexture
  tone: GPUTexture
  haze: GPUTexture
  sensor: CameraSensor | null
  /** Set once its textures are gone. */
  closed?: boolean
}

/** The photo was closed, or something more urgent came, before a drawing was done. Nothing is wrong. */
export class Closed extends Error {}

type Region = [number, number, number, number]

/** Textures of one place photos are drawn for (the fitted view, a thumbnail, a tile) and what they hold. */
interface Bench {
  width: number
  height: number
  keys: Record<string, string>
  textures: Map<string, GPUTexture>
}

const TILE = 2048
/** Pixels around a tile that denoising and blurring reach into. */
const MARGIN = 48

/** The edit with all of the photo in the frame, for the crop tool. */
const frame = (edit: Edit, uncropped: boolean): Edit => (uncropped ? { ...edit, crop: { ...edit.crop, x: 0, y: 0, w: 1, h: 1 } } : edit)

export class Renderer {
  private benches = new Map<string, Bench>()
  private drawn: { photo: string; texture: GPUTexture; layers: (BrushLayer | string)[] } | null = null
  private undrawn: GPUTexture | null = null
  private contents = new Map<string, number>()
  private nextContent = 1
  private engine: Promise<FilmEngine> | null = null
  private running: FilmEngine | null = null
  private spare: GPUBuffer[] = []
  private tables = new Map<Table, GPUTexture>()
  /** What cameras see of films, as far as the engine has worked it out and still has it, the last used at the end. */
  private met = new Set<string>()

  readonly gpu: Gpu

  constructor(gpu: Gpu) {
    this.gpu = gpu
  }

  film(): Promise<FilmEngine> {
    return (this.engine ??= FilmEngine.create(this.gpu.device, this.gpu.name).then((engine) => (this.running = engine), (error) => {
      this.engine = null
      throw error
    }))
  }

  async load(id: string, decoded: Decoded, sensor: CameraSensor | null): Promise<Loaded> {
    const { gpu } = this
    const { device } = gpu
    const { width, height, pixels, analysis } = decoded
    const limit = device.limits.maxTextureDimension2D
    if (width > limit || height > limit) throw new Error(`This photo is larger than this graphics device can hold (${limit} pixels a side).`)
    const levels = Math.max(1, Math.floor(Math.log2(Math.max(width, height))) - 4)
    const photo = gpu.texture(width, height, 'rgba16float', { mipLevelCount: levels })
    const upload = gpu.compute(UPLOAD)
    const scale = new Uint32Array(new Float32Array([decoded.scale]).buffer)[0]
    // Rows go up a slice at a time, so that neither the page nor the screen has to stand still for a whole photo.
    // A slice must start on a word.
    const rows = Math.max(2, Math.floor((8 * 1024 * 1024) / (width * 6)) & ~1)
    for (let y = 0; y < height; y += rows) {
      const n = Math.min(rows, height - y)
      const words = gpu.buffer(pixels.subarray(y * width * 3, (y + n) * width * 3))
      const u = gpu.buffer(new Uint32Array([width, n, y, scale]), GPUBufferUsage.UNIFORM)
      const encoder = device.createCommandEncoder()
      gpu.run(encoder, upload, [words, u, photo.createView({ baseMipLevel: 0, mipLevelCount: 1 })], width, n)
      device.queue.submit([encoder.finish()])
      words.destroy()
      u.destroy()
      await device.queue.onSubmittedWorkDone()
    }
    const encoder = device.createCommandEncoder()
    for (let level = 1; level < levels; level++)
      gpu.run(encoder, gpu.compute(HALVE), [
        photo.createView({ baseMipLevel: level - 1, mipLevelCount: 1 }), photo.createView({ baseMipLevel: level, mipLevelCount: 1 }),
      ], Math.max(1, width >> level), Math.max(1, height >> level))
    device.queue.submit([encoder.finish()])
    return {
      id, width, height, baseline: decoded.baseline, camera: decoded.camera, analysis, photo, sensor,
      tone: gpu.upload(analysis.tone, analysis.width, analysis.height),
      haze: gpu.upload(analysis.haze, analysis.width, analysis.height),
    }
  }

  private turn: Promise<unknown> = Promise.resolve()

  /** Drawings share textures, so they run one after another, whoever asks: the view, thumbnails or an export. */
  private alone<T>(photo: Loaded, work: () => Promise<T>, edit?: Edit): Promise<T> {
    const run = this.turn.then(async () => {
      if (edit) await bringAreas(edit)
      if (photo.closed) throw new Closed()
      return work()
    })
    this.turn = run.catch(() => {})
    return run
  }

  unload(photo: Loaded): Promise<void> {
    return this.alone(photo, async () => {
      photo.closed = true
      for (const texture of [photo.photo, photo.tone, photo.haze]) texture.destroy()
      for (const bench of this.benches.values()) if (Object.values(bench.keys).some((key) => key.includes(photo.id))) bench.keys = {}
    }).catch(() => {})
  }

  drop(name: string) {
    this.benches.get(name)?.textures.forEach((t) => t.destroy())
    this.benches.delete(name)
  }

  private bench(name: string, width: number, height: number): Bench {
    let bench = this.benches.get(name)
    if (!bench || bench.width !== width || bench.height !== height) {
      this.drop(name)
      bench = { width, height, keys: {}, textures: new Map() }
      this.benches.set(name, bench)
    }
    return bench
  }

  private surface(bench: Bench, name: string): GPUTexture {
    let texture = bench.textures.get(name)
    if (!texture) bench.textures.set(name, (texture = this.gpu.texture(bench.width, bench.height)))
    return texture
  }

  /** A parameter buffer that lives until the work now being recorded is submitted. */
  private params(data: Float32Array | Uint32Array, usage?: number): GPUBuffer {
    const buffer = this.gpu.buffer(data, usage)
    this.spare.push(buffer)
    return buffer
  }

  private submit(encoder: GPUCommandEncoder) {
    this.gpu.device.queue.submit([encoder.finish()])
    this.spare.splice(0).forEach((buffer) => buffer.destroy())
  }

  /** Stages up to scene light, for the part of the photo the bench covers. */
  private scene(bench: Bench, photo: Loaded, edit: Edit, g: Geometry, outW: number, outH: number, x: number, y: number, showMask = -1) {
    const { gpu } = this
    const encoder = gpu.device.createCommandEncoder()
    const perPixel = g.width / outW
    const at = { outW, outH, x, y, perPixel }
    const spots = edit.spots
    const placeKey = JSON.stringify([photo.id, edit.crop, edit.transform, edit.lens, spots, at])
    const placed = this.surface(bench, 'placed')
    const { width, height } = bench
    if (bench.keys.place !== placeKey) {
      gpu.run(encoder, gpu.compute(PLACE_SHADER), [
        this.params(placeParams(edit, g, at)), this.params(packSpots(spots, g.aspect, photo.height)), photo.photo.createView(), gpu.sampler, placed.createView(),
      ], width, height)
      bench.keys = { place: placeKey }
    }
    const { detail } = edit
    const noiseKey = JSON.stringify([detail.luminance, detail.luminanceDetail, detail.color, detail.colorDetail, detail.radius])
    const steps = detail.luminance || detail.color ? [1, 2, 4, 8].map((s) => s / perPixel).filter((s) => s >= 0.7) : []
    // Three textures take turns, so that the last smoothing always ends in 'clean'.
    const source = steps.length ? this.surface(bench, 'clean') : placed
    const blurred = this.surface(bench, 'blurred')
    if (bench.keys.noise !== noiseKey) {
      const noise = (values: Partial<Parameters<typeof NOISE.pack>[0]>) => this.params(NOISE.pack({
        step: 1, light: 0, color: 0, keepLight: 0, keepColor: 0, gain: 2 ** photo.baseline, ...values,
      }))
      if (steps.length) {
        let [from, to] = [this.surface(bench, 'noiseA'), this.surface(bench, 'noiseB')]
        gpu.run(encoder, gpu.compute(NOISE_SHADER, 'enter'), [noise({}), placed.createView(), from.createView()], width, height)
        steps.forEach((step, i) => {
          const fade = 1.6 ** i
          const sl = (detail.luminance / 100) * 0.11 / fade
          const sc = (detail.color / 100) * 0.3 / fade
          gpu.run(encoder, gpu.compute(NOISE_SHADER, 'smooth_'), [noise({
            step: Math.max(1, Math.round(step)), light: sl ? 1 / (sl * sl) : 0, color: sc ? 1 / (sc * sc) : 0,
            keepLight: detail.luminance ? (detail.luminanceDetail / 100) * 0.4 : 1, keepColor: 4 + detail.colorDetail * 1.2,
          }), from.createView(), to.createView()], width, height)
          ;[from, to] = [to, from]
        })
        gpu.run(encoder, gpu.compute(NOISE_SHADER, 'leave'), [noise({}), from.createView(), source.createView()], width, height)
      }
      const half = this.surface(bench, 'half')
      const widths = { fine: detail.radius / perPixel, coarse: Math.max(4 / perPixel, 0.9) }
      gpu.run(encoder, gpu.compute(BLUR_SHADER), [this.params(BLUR.pack({ dx: 1, dy: 0, first: 1, ...widths })), source.createView(), half.createView()], width, height)
      gpu.run(encoder, gpu.compute(BLUR_SHADER), [this.params(BLUR.pack({ dx: 0, dy: 1, first: 0, ...widths })), half.createView(), blurred.createView()], width, height)
      bench.keys = { place: placeKey, noise: noiseKey }
    }
    const masks = showMask >= 0 ? edit.masks : activeMasks(edit)
    const target = this.surface(bench, showMask >= 0 ? 'mask' : 'scene')
    const { heads, parts } = maskParams(masks, edit.masks)
    gpu.run(encoder, gpu.compute(SCENE_SHADER), [
      this.params(sceneParams(edit, photo, g, { ...at, show: showMask, masks: masks.length, scale: 1 / perPixel })),
      this.params(heads), this.params(parts), source.createView(), blurred.createView(), photo.tone.createView(), photo.haze.createView(),
      this.maskLayers(photo, layersOf(edit.masks)).createView({ dimension: '2d-array' }), gpu.sampler, target.createView(),
    ], width, height)
    this.submit(encoder)
    return target
  }

  private sceneKey(photo: Loaded, edit: Edit, outW: number, outH: number) {
    const { film, crop, transform, lens, spots, detail, light, wb, presence } = edit
    // A film changes the scene only through the white balance that follows the film.
    const white = wb.mode === 'film' ? filmById(film.id)?.tungsten : 0
    return JSON.stringify([photo.id, crop, transform, lens, spots, detail, light, wb, white, presence, activeMasks(edit), outW, outH])
  }

  /** What masks are drawn or selected, one layer each. Only what a stroke has just covered is painted and sent. */
  private maskLayers(photo: Loaded, wanted: MaskLayer[]): GPUTexture {
    const { device } = this.gpu
    const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    if (!wanted.length) return (this.undrawn ??= device.createTexture({ size: [1, 1, 1], format: 'r8unorm', usage }))
    const [w, h] = layerSize(photo)
    const had = this.drawn?.photo === photo.id ? this.drawn : null
    const fits = had?.texture.depthOrArrayLayers === wanted.length
    if (!fits) this.drawn?.texture.destroy()
    const texture = fits ? had!.texture : device.createTexture({ size: [w, h, wanted.length], format: 'r8unorm', usage })
    const send = (bytes: Uint8Array<ArrayBuffer>, i: number, [left, top, right, bottom]: number[]) =>
      device.queue.writeTexture({ texture, origin: [left, top, i] }, bytes.subarray(top * w + left, (bottom - 1) * w + right), { bytesPerRow: w }, [right - left, bottom - top])
    const layers = wanted.map(({ strokes, area = '', far }, i) => {
      const old = had?.layers[i]
      if (strokes) {
        const layer = old instanceof BrushLayer ? old : new BrushLayer(w, h)
        const changed = layer.paint(strokes)
        const part = fits && old === layer ? changed : [0, 0, w, h]
        if (part) send(layer.bytes, i, part)
        return layer
      }
      const name = `${area} ${far ? 'far' : ''}`
      if (fits && old === name) return name
      const kept = areaOf(area)
      let bytes = kept?.[far ? 'far' : 'mask'] ?? new Uint8Array(w * h)
      // Pasted from a photo of another size.
      if (kept && (kept.w !== w || kept.h !== h)) bytes = Uint8Array.from(resize(Float32Array.from(bytes), kept.w, kept.h, w, h))
      send(bytes, i, [0, 0, w, h])
      return name
    })
    this.drawn = { photo: photo.id, texture, layers }
    return texture
  }

  private finish(source: GPUTexture, target: GPUTexture, edit: Edit, o: { outW: number; outH: number; x: number; y: number; scale: number; depth: number }) {
    const { gpu } = this
    const curves = gpu.upload(curveTable(edit.curve), 1024, 1)
    const encoder = gpu.device.createCommandEncoder()
    gpu.run(encoder, gpu.compute(FINISH_SHADER), [
      this.params(finishParams(edit, o)), source.createView(), curves.createView(), target.createView(),
    ], target.width, target.height)
    this.submit(encoder)
    curves.destroy()
  }

  /**
   * The whole photo at a size, for the fitted view and thumbnails. `plain` leaves out what the engine has not made yet:
   * what this camera's sensor sees that others do not, and the grain. Both are hard to notice at this size, but the
   * first takes a graphics card up to a hundred times as long as the picture, once for each film in each light, the
   * second ten times as long, once for each film, and nothing else is drawn meanwhile.
   */
  whole(name: string, photo: Loaded, edit: Edit, outW: number, outH: number, uncropped = false, plain = false): Promise<GPUTexture> {
    return this.alone(photo, () => this.drawWhole(name, photo, edit, outW, outH, uncropped, plain), edit)
  }

  /** Whether `whole` would only have to finish the picture: everything heavier is as the edit wants it. */
  developed(name: string, photo: Loaded, edit: Edit, outW: number, outH: number, uncropped = false, plain = false): boolean {
    const bench = this.benches.get(name)
    return bench?.width === outW && bench.height === outH && bench.keys.scene === this.sceneKey(photo, frame(edit, uncropped), outW, outH)
      && (!edit.film.id || bench.keys.film === this.filmKey(photo, edit, plain))
  }

  /** The film and the camera's sensor as the engine is to have them. */
  private parts(photo: Loaded, edit: Edit, plain: boolean) {
    return {
      film: plain && !this.running?.hasGrain(edit.film) ? { ...edit.film, grain: 0 } : edit.film,
      sensor: plain && !this.met.has(this.meeting(photo, edit) ?? '') ? null : photo.sensor,
    }
  }

  private filmKey(photo: Loaded, edit: Edit, plain: boolean) {
    const { film, sensor } = this.parts(photo, edit, plain)
    return JSON.stringify([film, sensor?.kelvin ?? 0])
  }

  private meeting = (photo: Loaded, edit: Edit) => (photo.sensor && edit.film.id ? `${edit.film.id} ${photo.sensor.kelvin} ${photo.sensor.matrix.join()}` : null)

  /** Whether a `plain` picture would have all there is. */
  quick(photo: Loaded, edit: Edit): boolean {
    const key = this.meeting(photo, edit)
    return !edit.film.id || ((!key || this.met.has(key)) && !!this.running?.hasGrain(edit.film))
  }

  private meet(photo: Loaded, edit: Edit) {
    const key = this.meeting(photo, edit)
    if (!key) return
    this.met.delete(key)
    this.met.add(key)
    // The engine keeps 64 tables of all kinds, a few for each film.
    if (this.met.size > 10) this.met.delete(this.met.values().next().value!)
  }

  private async drawWhole(name: string, photo: Loaded, edit: Edit, outW: number, outH: number, uncropped: boolean, plain: boolean): Promise<GPUTexture> {
    const bench = this.bench(name, outW, outH)
    const g = geometry(edit, photo.width, photo.height, uncropped)
    const framed = frame(edit, uncropped)
    const sceneKey = this.sceneKey(photo, framed, outW, outH)
    if (bench.keys.scene !== sceneKey) {
      this.scene(bench, photo, framed, g, outW, outH, 0, 0)
      bench.keys = { place: bench.keys.place, noise: bench.keys.noise, scene: sceneKey }
    }
    let source = this.surface(bench, 'scene')
    if (edit.film.id) {
      const filmKey = this.filmKey(photo, edit, plain)
      const film = this.surface(bench, 'film')
      if (bench.keys.film !== filmKey) {
        const scene = source
        const { film: developed, sensor } = this.parts(photo, edit, plain)
        const engine = await this.film()
        await engine.exclusive(async () => {
          const result = await engine.develop({
            film: developed, width: outW, height: outH, content: this.content(sceneKey), sensor, headroom: 1,
            fill: (target) => this.copy(scene, target, [0, 0], [0, 0], [outW, outH]),
          })
          this.copy(result, film, [0, 0], [0, 0], [outW, outH])
        })
        if (sensor) this.meet(photo, edit)
        bench.keys = { ...bench.keys, film: filmKey, finish: '' }
      }
      source = film
    }
    const { color, curve, mixer, grading, effects, calibration } = edit
    const finishKey = JSON.stringify([color, curve, mixer, grading, effects, calibration, edit.film.id && [edit.film.id, mediumOf(edit.film), scanLight(edit.film)]])
    const out = this.surface(bench, 'out')
    if (bench.keys.finish !== finishKey) {
      this.finish(source, out, edit, { outW, outH, x: 0, y: 0, scale: outW / g.width, depth: 255 })
      bench.keys = { ...bench.keys, finish: finishKey }
    }
    return out
  }

  /** The weights of one mask over the photo as the bench `name` last drew it. */
  mask(name: string, photo: Loaded, edit: Edit, index: number, outW: number, outH: number): Promise<GPUTexture> {
    return this.alone(photo, async () => this.scene(this.bench(name, outW, outH), photo, edit, geometry(edit, photo.width, photo.height), outW, outH, 0, 0, index), edit)
  }

  /**
   * Part of the photo at `outW` by `outH`, usually its full size. The film engine still gets the whole photo,
   * so that light scattered in from outside the part, and the place of every grain, are right. Ends early with
   * `Closed` when `stopped` says so, and what the bench held before is still there.
   */
  part(name: string, photo: Loaded, edit: Edit, outW: number, outH: number, region: Region, depth = 255, stopped = () => false): Promise<GPUTexture> {
    return this.alone(photo, () => this.drawPart(name, photo, edit, outW, outH, region, depth, stopped), edit)
  }

  /** Whether `part` would only have to finish the picture. */
  partDeveloped = (name: string, photo: Loaded, edit: Edit, outW: number, outH: number, region: Region) =>
    this.benches.get(name)?.keys.part === this.partKey(photo, edit, outW, outH, region)

  private partKey = (photo: Loaded, edit: Edit, outW: number, outH: number, region: Region) =>
    JSON.stringify([this.sceneKey(photo, edit, outW, outH), edit.film.id && edit.film, region])

  private async drawPart(name: string, photo: Loaded, edit: Edit, outW: number, outH: number, region: Region, depth: number, stopped: () => boolean): Promise<GPUTexture> {
    const [x, y, w, h] = region
    const g = geometry(edit, photo.width, photo.height)
    const ready = this.partDeveloped(name, photo, edit, outW, outH, region)
    let bench = this.benches.get(name)!
    if (ready) { /* Only the finish is left. */ } else if (edit.film.id) {
      const content = this.sceneKey(photo, edit, outW, outH)
      const engine = await this.film()
      await engine.exclusive(async () => {
        const result = await engine.develop({
          film: edit.film, width: outW, height: outH, content: this.content(content),
          sensor: photo.sensor, headroom: 1, region: [x, y, w, h], slot: 1,
          // The engine takes its input to be filled from here on. If it is not, the next must not pass for the same.
          fill: (target) => this.tiles(photo, edit, g, outW, outH, [0, 0, outW, outH], target, stopped).catch((error) => {
            this.contents.delete(content)
            throw error
          }),
        })
        bench = this.bench(name, w, h)
        this.copy(result, this.surface(bench, 'film'), [0, 0], [0, 0], [w, h])
      })
      this.meet(photo, edit)
    } else {
      bench = this.bench(name, w, h)
      bench.keys = {}
      await this.tiles(photo, edit, g, outW, outH, region, this.surface(bench, 'film'))
    }
    bench.keys = { part: this.partKey(photo, edit, outW, outH, region) }
    const out = this.surface(bench, 'out')
    this.finish(this.surface(bench, 'film'), out, edit, { outW, outH, x, y, scale: outW / g.width, depth })
    return out
  }

  /** Scene light for a region, made in tiles so that a large photo never needs all its stages at full size at once. */
  private async tiles(photo: Loaded, edit: Edit, g: Geometry, outW: number, outH: number, [x, y, w, h]: Region, target: GPUTexture, stopped = () => false) {
    for (let ty = 0; ty < h; ty += TILE)
      for (let tx = 0; tx < w; tx += TILE) {
        const [cw, ch] = [Math.min(TILE, w - tx), Math.min(TILE, h - ty)]
        const bench = this.bench('tile', cw + 2 * MARGIN, ch + 2 * MARGIN)
        const scene = this.scene(bench, photo, edit, g, outW, outH, x + tx - MARGIN, y + ty - MARGIN)
        this.copy(scene, target, [MARGIN, MARGIN], [tx, ty], [cw, ch])
        await this.gpu.device.queue.onSubmittedWorkDone()
        if (stopped()) throw new Closed()
      }
    this.drop('tile')
  }

  private content(key: string): number {
    let id = this.contents.get(key)
    if (!id) {
      id = this.nextContent++
      this.contents.set(key, id)
      if (this.contents.size > 64) this.contents.delete(this.contents.keys().next().value!)
    }
    return id
  }

  private copy(from: GPUTexture, to: GPUTexture, at: [number, number], onto: [number, number], size: [number, number]) {
    const encoder = this.gpu.device.createCommandEncoder()
    encoder.copyTextureToTexture({ texture: from, origin: at }, { texture: to, origin: onto }, size)
    this.gpu.device.queue.submit([encoder.finish()])
  }

  async histogram(source: GPUTexture): Promise<Uint32Array> {
    const { gpu } = this
    const bins = gpu.device.createBuffer({ size: 4096, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
    const encoder = gpu.device.createCommandEncoder()
    gpu.run(encoder, gpu.compute(COUNT_SHADER), [source.createView(), bins], source.width / 2, source.height / 2)
    gpu.device.queue.submit([encoder.finish()])
    const counts = new Uint32Array(await gpu.read(bins, 4096))
    bins.destroy()
    return counts
  }

  /** Finished pixels as bytes (RGBA) or 16-bit values, in Display P3 or sRGB. */
  async pixels(source: GPUTexture, space: 'srgb' | 'display-p3', deep: boolean): Promise<ArrayBuffer> {
    const out = this.packed(source, space, deep)
    const data = await this.gpu.read(out, out.size)
    out.destroy()
    return data
  }

  private packed(source: GPUTexture, space: 'srgb' | 'display-p3', deep: boolean): GPUBuffer {
    const { gpu } = this
    const { width, height } = source
    const size = width * height * (deep ? 8 : 4)
    const out = gpu.device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
    const info = new Float32Array(16)
    const m: Mat3 = P3_SRGB
    for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) info[c * 4 + r] = m[r * 3 + c]
    new Uint32Array(info.buffer).set([width, height, deep ? 1 : 0, space === 'srgb' ? 1 : 0], 12)
    const encoder = gpu.device.createCommandEncoder()
    gpu.run(encoder, gpu.compute(PACK_SHADER), [this.params(info, GPUBufferUsage.UNIFORM), source.createView(), out], width, height)
    this.submit(encoder)
    return out
  }

  /**
   * The photo on each of some films at its usual settings, or on none, small. All are drawn and read back together.
   * A film comes with its table; one without is developed.
   */
  cards(photo: Loaded, edit: Edit, films: { film: FilmInfo | null; table?: Table }[], width: number, height: number): Promise<ImageData[]> {
    return this.alone(photo, async () => {
      const { gpu } = this
      const size = width * height * 4
      const all = gpu.device.createBuffer({ size: size * films.length, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST })
      let sample = null as { of: string; colors: Float32Array } | null
      for (const [i, { film, table }] of films.entries()) {
        const on: Edit = { ...edit, film: { ...usually(film?.id ?? null), format: film && /^instax/.test(film.id) ? film.format : '35mm' } }
        const bench = this.bench('cards', width, height)
        const key = this.sceneKey(photo, on, width, height)
        let out: GPUTexture
        if (film && table) {
          if (bench.keys.scene !== key) {
            this.scene(bench, photo, on, geometry(on, photo.width, photo.height), width, height, 0, 0)
            bench.keys = { place: bench.keys.place, noise: bench.keys.noise, scene: key }
          }
          // The engine shows a slide as bright as lets its lightest hundredth be white.
          if (film.kind === 'slide' && sample?.of !== key) sample = { of: key, colors: await this.colors(this.surface(bench, 'scene')) }
          const lift = film.kind === 'slide' ? liftOf(table, sample!.colors) : 1
          const encoder = gpu.device.createCommandEncoder()
          gpu.run(encoder, gpu.compute(TABLE_SHADER), [
            this.params(new Float32Array([lift, 0, 0, 0]), GPUBufferUsage.UNIFORM), this.surface(bench, 'scene').createView(), this.table(table).createView(),
            gpu.sampler, this.surface(bench, 'film').createView(),
          ], width, height)
          this.submit(encoder)
          out = this.surface(bench, 'out')
          this.finish(this.surface(bench, 'film'), out, on, { outW: width, outH: height, x: 0, y: 0, scale: width / geometry(on, photo.width, photo.height).width, depth: 255 })
          bench.keys = { ...bench.keys, film: '', finish: '' }
        } else out = await this.drawWhole('cards', photo, on, width, height, false, true)
        const packed = this.packed(out, 'srgb', false)
        const encoder = gpu.device.createCommandEncoder()
        encoder.copyBufferToBuffer(packed, 0, all, i * size, size)
        gpu.device.queue.submit([encoder.finish()])
        packed.destroy()
      }
      const bytes = await gpu.read(all, all.size)
      all.destroy()
      return films.map((_, i) => new ImageData(new Uint8ClampedArray(bytes, i * size, size), width, height))
    }, edit)
  }

  private table(table: Table): GPUTexture {
    let texture = this.tables.get(table)
    if (!texture) {
      texture = this.gpu.device.createTexture({ size: [SIDE, SIDE, SIDE], dimension: '3d', format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
      this.gpu.device.queue.writeTexture({ texture }, table, { bytesPerRow: SIDE * 8, rowsPerImage: SIDE }, [SIDE, SIDE, SIDE])
      this.tables.set(table, texture)
    }
    return texture
  }

  /** Every third pixel of every third row. */
  private async colors(source: GPUTexture): Promise<Float32Array> {
    const { device } = this.gpu
    const { width, height } = source
    const row = Math.ceil((width * 8) / 256) * 256
    const buffer = device.createBuffer({ size: row * height, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    const encoder = device.createCommandEncoder()
    encoder.copyTextureToBuffer({ texture: source }, { buffer, bytesPerRow: row }, [width, height])
    device.queue.submit([encoder.finish()])
    await buffer.mapAsync(GPUMapMode.READ)
    const half = new Uint16Array(buffer.getMappedRange())
    const rgb: number[] = []
    for (let y = 1; y < height; y += 3) for (let x = 1; x < width; x += 3) for (let c = 0; c < 3; c++) rgb.push(fromHalf(half[(y * row) / 2 + x * 4 + c]))
    buffer.destroy()
    return Float32Array.from(rgb)
  }

  /** Part of the photo as it was decoded, at 1 / 2^level of its size or the smallest there is, for a search to look through. */
  async piece(photo: Loaded, level: number, [x0, y0, x1, y1]: Area): Promise<Piece> {
    if (photo.closed) throw new Closed()
    const { device } = this.gpu
    const mip = Math.min(level, photo.photo.mipLevelCount - 1)
    const [width, height] = [Math.max(1, photo.width >> mip), Math.max(1, photo.height >> mip)]
    const [x, y] = [Math.min(width - 1, Math.floor(x0 * width)), Math.min(height - 1, Math.floor(y0 * height))]
    const [w, h] = [Math.max(1, Math.min(width, Math.ceil(x1 * width)) - x), Math.max(1, Math.min(height, Math.ceil(y1 * height)) - y)]
    const row = Math.ceil((w * 8) / 256) * 256
    const buffer = device.createBuffer({ size: row * h, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    const encoder = device.createCommandEncoder()
    encoder.copyTextureToBuffer({ texture: photo.photo, mipLevel: mip, origin: [x, y] }, { buffer, bytesPerRow: row }, [w, h])
    device.queue.submit([encoder.finish()])
    await buffer.mapAsync(GPUMapMode.READ)
    const half = new Uint16Array(buffer.getMappedRange())
    const rgb = new Float32Array(w * h * 3)
    for (let j = 0, o = 0; j < h; j++) for (let i = (j * row) / 2, end = i + w * 4; i < end; i += 4) {
      rgb[o++] = fromHalf(half[i]); rgb[o++] = fromHalf(half[i + 1]); rgb[o++] = fromHalf(half[i + 2])
    }
    buffer.destroy()
    return { level: mip, width, height, x, y, w, h, rgb }
  }

  /** The linear scene color under a point of the fitted view before any light or color setting. */
  async sample(name: string, u: number, v: number, stage: 'placed' | 'out' = 'placed'): Promise<[number, number, number] | null> {
    const bench = this.benches.get(name)
    const texture = bench?.textures.get(stage)
    if (!bench || !texture) return null
    const n = 5
    const x = Math.max(0, Math.min(bench.width - n, Math.round(u * bench.width - n / 2)))
    const y = Math.max(0, Math.min(bench.height - n, Math.round(v * bench.height - n / 2)))
    const buffer = this.gpu.device.createBuffer({ size: 256 * n, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    const encoder = this.gpu.device.createCommandEncoder()
    encoder.copyTextureToBuffer({ texture, origin: [x, y] }, { buffer, bytesPerRow: 256 }, [n, n])
    this.gpu.device.queue.submit([encoder.finish()])
    await buffer.mapAsync(GPUMapMode.READ)
    const half = new Uint16Array(buffer.getMappedRange())
    const sum: [number, number, number] = [0, 0, 0]
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) sum[c] += fromHalf(half[j * 128 + i * 4 + c]) / (n * n)
    buffer.destroy()
    return sum
  }
}

/** How much brighter the engine shows a slide of these colors: until its lightest hundredth is as clear as bare film, or eight times. */
function liftOf(table: Table, colors: Float32Array): number {
  const n = SIDE
  const seen = new Float32Array(colors.length / 3)
  for (let i = 0; i < seen.length; i++) {
    let at = 0
    let [fr, fg, fb] = [0, 0, 0]
    for (let c = 2; c >= 0; c--) {
      const x = Math.min(1, Math.max(0, toWork(colors[i * 3 + c]))) * (n - 1)
      const k = Math.min(n - 2, Math.floor(x))
      at = at * n + k
      if (c === 2) fb = x - k
      else if (c === 1) fg = x - k
      else fr = x - k
    }
    let v = 0
    for (let k = 0; k < 8; k++) {
      const w = (k & 1 ? fr : 1 - fr) * (k & 2 ? fg : 1 - fg) * (k & 4 ? fb : 1 - fb)
      if (w) v += w * fromHalf(table[(at + (k & 1) + (k & 2 ? n : 0) + (k & 4 ? n * n : 0)) * 4 + 1])
    }
    seen[i] = v ** 3
  }
  const clear = fromHalf(table[(n ** 3 - 1) * 4 + 1]) ** 3
  return Math.min(8, Math.max(1, clear / Math.max(1e-4, seen.sort()[Math.floor(seen.length * 0.99)])))
}
