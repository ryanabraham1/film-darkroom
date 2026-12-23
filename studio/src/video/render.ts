// Runs grades and stacks clips on the GPU. Pictures come in as decoded frames or canvases and go out finished.
import { apply } from '../engine/color'
import { mediumOf, scanLight, type FilmEngine } from '../engine/film'
import { fromHalf, type Gpu } from '../engine/gpu'
import { PACK_SHADER } from '../engine/shaders'
import type { Film } from '../state/edit'
import { lattice, latticeSize, unlattice, type Cube } from './lut'
import { atTime, graphOf, IN, OUT, TRANSITIONS, type Clip, type Graph, type GradeNode, type Group, type Sequence } from './model'
import { blendIndex, curveRows, gradeParams, keyParams, selects, windowParams, type LutUse } from './params'
import {
  BLEND, BLEND_SHADER, CLEAN, CLEAN_SHADER, CUBE_SHADER, CURVE_SIZE, FINISHING, FINISHING_SHADER, FRAME, FRAME_SHADER, FROM_P3_SHADER, GRADE_SHADER,
  KEY_SHADER, LAY, LAY_SHADER, PARALLEL_SHADER, PASSAGE, PASSAGE_SHADER, PICTURE, PICTURE_SHADER, SCOPE_SHADER, SCOPE_WORDS, SOFTEN, SOFTEN_SHADER, TO_LIGHT_SHADER,
} from './shaders'
import { decodeTable, encodeTable, fromWork, fromWorkMatrix, intoWork, outOfWork, spaceById, toWork, toWorkMatrix } from './spaces'
import { layersAt, type Shown } from './timeline'

/** One decoded frame as the decoder left it in memory. */
export interface Planes {
  data: Uint8Array<ArrayBuffer>
  format: string
  width: number
  height: number
  layout: { offset: number; stride: number }[]
  matrix: string | null
  full: boolean
  turn: number
  flip: boolean
}

/** What a clip shows before its grade, and the frames before it when they are wanted for denoising. */
export interface Footage { picture: GPUTexture; past: GPUTexture[] }

export interface Sources {
  footage: (shown: Shown, w: number, h: number, past: number) => Promise<Footage | null>
  /** The clip's own size, turned as it is shown. */
  size: (clip: Clip) => [number, number]
  cutout: (shown: Shown) => Promise<GPUTexture | null>
  steady: (shown: Shown) => [number, number, number, number] | null
  lut: (id: string) => { cube: Cube; into: string; out: string } | null
  groups: Group[]
}

interface Context {
  w: number
  h: number
  local: number
  frame: number
  cutout: GPUTexture | null
  past: GPUTexture[]
  lut: Sources['lut']
  /** The node whose selection is on show, and the node to stop at. */
  show?: string | null
  until?: string | null
  /** The node to stop just before. */
  into?: string | null
  /** For a lookup table: nothing that depends on where a pixel is. */
  flat?: boolean
}

export interface View { show?: string | null; until?: string | null; into?: string | null; ungraded?: boolean; only?: string | null }

const FILM_CUBE = 49
/** Bytes of idle pictures kept for the next ones, or six of the largest. A frame of 1080p takes under 100 MB, one of 4K under 400. */
const IDLE = 256e6
/** Bytes of LUTs kept on the GPU. */
const LUTS = 128e6
type Resource = GPUBuffer | GPUTextureView | GPUSampler

export class Studio {
  readonly gpu: Gpu
  private film: () => Promise<FilmEngine>
  private pool = new Map<string, GPUTexture[]>()
  private spare: GPUBuffer[] = []
  private encoder: GPUCommandEncoder | null = null
  private tables = new Map<string, GPUBuffer>()
  private cubes = new Map<string, GPUTexture>()
  private filmCubes = new Map<string, Promise<GPUTexture>>()
  private curves = new Map<string, GPUTexture>()
  private content = 0x40000000
  private turn: Promise<unknown> = Promise.resolve()
  /** Textures to destroy once the work that may read them is sent. */
  private doomed: GPUTexture[] = []
  private away = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private blank: { flat: GPUTexture; cube: GPUTexture; white: GPUTexture }

  constructor(gpu: Gpu, film: () => Promise<FilmEngine>) {
    this.gpu = gpu
    this.film = film
    const cube = gpu.device.createTexture({ size: [2, 2, 2], dimension: '3d', format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
    this.blank = { flat: gpu.texture(1, 1), cube, white: gpu.upload(new Float32Array([1, 1, 1, 1]), 1, 1) }
  }

  /** One picture is made at a time; textures are shared between them. */
  alone<T>(work: () => Promise<T>): Promise<T> {
    const run = this.turn.then(work, work)
    this.turn = run.catch(() => {})
    return run
  }

  // --- Bookkeeping ------------------------------------------------------------------------------------------------

  take(w: number, h: number): GPUTexture {
    return this.pool.get(`${w}x${h}`)?.pop() ?? this.gpu.texture(w, h, 'rgba16float', {
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
    })
  }
  /** Hands a texture back. Work already recorded still reads it as it was: the GPU does things in order. */
  give(t: GPUTexture | null | undefined) {
    if (!t) return
    const key = `${t.width}x${t.height}`
    const free = this.pool.get(key) ?? []
    if (free.includes(t)) return
    free.push(t)
    this.pool.delete(key)
    this.pool.set(key, free)
    // Sizes no longer in use make way, and of this one what is more than a picture takes.
    let held = 0
    const size = (list: GPUTexture[]) => (list[0]?.width ?? 0) * (list[0]?.height ?? 0) * 8
    const most = Math.max(IDLE, ...[...this.pool.values()].map((list) => size(list) * 6))
    for (const [k, list] of [...this.pool].reverse()) {
      const each = size(list)
      while (list.length > (k === key ? 6 : 0) && held + list.length * each > most) this.doomed.push(list.shift()!)
      held += list.length * each
      if (!list.length) this.pool.delete(k)
    }
    if (this.away) this.settle()
  }

  /** Video is left: all that is kept for speed goes, after what is under way. An export may still go on, and makes again
   *  what it needs, so the same is done once more when nothing has been drawn for a while. */
  leave() {
    this.away = true
    this.release()
  }
  back() {
    this.away = false
    clearTimeout(this.timer)
  }
  private settle() {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.alone(async () => { if (this.away) this.release() }), 5000)
  }
  private release() {
    this.flush()
    for (const list of this.pool.values()) list.forEach((t) => t.destroy())
    for (const map of [this.cubes, this.curves, this.tables]) map.forEach((x) => x.destroy())
    // One still being developed is let go of when it is done.
    this.filmCubes.forEach((made) => void made.then((t) => t.destroy(), () => {}))
    for (const map of [this.pool, this.cubes, this.curves, this.tables, this.filmCubes]) map.clear()
  }
  private params(data: Float32Array | Uint32Array | Uint8Array, usage?: number) {
    const b = this.gpu.buffer(data, usage)
    this.spare.push(b)
    return b
  }
  private run(code: string, resources: Resource[], w: number, h: number) {
    this.encoder ??= this.gpu.device.createCommandEncoder()
    this.gpu.run(this.encoder, this.gpu.compute(code), resources, w, h)
  }
  flush() {
    if (this.encoder) this.gpu.device.queue.submit([this.encoder.finish()])
    this.encoder = null
    this.spare.splice(0).forEach((b) => b.destroy())
    this.doomed.splice(0).forEach((t) => t.destroy())
  }
  private keep<T>(map: Map<string, T>, key: string, most: number, make: () => T, drop: (v: T) => void): T {
    let v = map.get(key)
    if (v === undefined) v = make()
    map.delete(key)
    map.set(key, v)
    if (map.size > most) {
      const old = map.keys().next().value!
      const gone = map.get(old)!
      map.delete(old)
      // It may be in work not yet sent.
      this.flush()
      drop(gone)
    }
    return v
  }

  // --- In ---------------------------------------------------------------------------------------------------------

  private decoding(space: string) {
    return this.keep(this.tables, `in ${space}`, 40, () => this.gpu.buffer(decodeTable(spaceById(space))), (b) => b.destroy())
  }

  planes(p: Planes, space: string, w: number, h: number): GPUTexture {
    const out = this.take(w, h)
    const kind = p.format.startsWith('NV12') ? 1 : /^RGB/.test(p.format) ? 2 : /^BGR/.test(p.format) ? 3 : 0
    const bits = Number(/P(1\d)$/.exec(p.format)?.[1] ?? 8)
    const wide = p.format.startsWith('I444') || kind > 1
    const tall = wide || p.format.startsWith('I422')
    // Decoders that say nothing of the matrix mean the usual one for the size.
    const matrix = p.matrix && p.matrix !== 'rgb' ? p.matrix : p.height < 720 ? 'smpte170m' : 'bt709'
    const [kr, kb] = matrix.startsWith('bt2020') ? [0.2627, 0.0593] : /170m|470bg/.test(matrix) ? [0.299, 0.114] : [0.2126, 0.0722]
    const at = (i: number) => p.layout[i] ?? { offset: 0, stride: 0 }
    const info = FRAME.pack({
      w: p.width, h: p.height, outW: w, outH: h, kind, deep: bits > 8 ? 1 : 0,
      // Eight-bit levels are the unit: ten-bit black is 64, which is 16 of them.
      peak: bits > 8 ? 255 * 2 ** (bits - 8) : 255, offY: at(0).offset, offU: at(1).offset, offV: at(2).offset,
      strideY: at(0).stride, strideU: at(1).stride, strideV: at(2).stride, subX: wide ? 1 : 2, subY: tall ? 1 : 2, turn: p.turn, flip: p.flip ? 1 : 0,
      kr, kb, full: p.full ? 1 : 0, matrix: toWorkMatrix(spaceById(space)), cropX: 0, cropY: 0,
    })
    this.run(FRAME_SHADER, [this.params(info), this.params(p.data), this.decoding(space), out.createView()], w, h)
    this.flush()
    return out
  }

  image(source: ImageBitmap | OffscreenCanvas | HTMLCanvasElement | VideoFrame, space: string, w: number, h: number): GPUTexture {
    const [sw, sh] = 'displayWidth' in source ? [source.displayWidth, source.displayHeight] : [source.width, source.height]
    const raw = this.gpu.device.createTexture({
      size: [sw, sh], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    })
    this.gpu.device.queue.copyExternalImageToTexture({ source }, { texture: raw, premultipliedAlpha: true }, [sw, sh])
    const out = this.take(w, h)
    this.run(PICTURE_SHADER, [
      this.params(PICTURE.pack({ outW: w, outH: h, matrix: toWorkMatrix(spaceById(space)) })), raw.createView(), this.decoding(space), this.gpu.sampler, out.createView(),
    ], w, h)
    this.flush()
    raw.destroy()
    return out
  }

  /** One color all over. */
  color(hex: string): GPUTexture {
    const code = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    const work = intoWork(spaceById('rec709'), code)
    const out = this.take(8, 8)
    this.flush()
    this.gpu.write(out, Float32Array.from({ length: 256 }, (_, i) => (i % 4 === 3 ? 1 : work[i % 4])), 8, 8)
    return out
  }

  // --- Lookup tables ----------------------------------------------------------------------------------------------

  private cube(id: string, cube: Cube): GPUTexture {
    return this.keep(this.cubes, id, Math.max(4, Math.floor(LUTS / (cube.size ** 3 * 8))), () => {
      const n = cube.size
      const texture = this.gpu.device.createTexture({ size: [n, n, n], dimension: '3d', format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
      const rgba = new Float32Array(n ** 3 * 4)
      for (let i = 0; i < n ** 3; i++) rgba.set([cube.data[i * 3], cube.data[i * 3 + 1], cube.data[i * 3 + 2], 1], i * 4)
      this.gpu.writeCube(texture, rgba, n)
      return texture
    }, (t) => t.destroy())
  }

  private lut(node: GradeNode, find: Sources['lut']): { cube: GPUTexture; tables: GPUBuffer; use: LutUse } | null {
    const found = node.lut && node.lutMix > 0 ? find(node.lut) : null
    if (!found) return null
    const { cube, into, out } = found
    const tables = this.keep(this.tables, `${into} ${out}`, 40, () => {
      const both = new Float32Array(4096 * 2)
      both.set(encodeTable(spaceById(into)))
      both.set(decodeTable(spaceById(out)), 4096)
      return this.gpu.buffer(both)
    }, (b) => b.destroy())
    return { cube: this.cube(node.lut!, cube), tables, use: { amount: node.lutMix / 100, into: fromWorkMatrix(spaceById(into)), out: toWorkMatrix(spaceById(out)), low: cube.low, high: cube.high } }
  }

  /** A film with its print, developed once for every color of a lattice. What it does from place to place is left out. */
  filmCube(film: Film): Promise<GPUTexture> {
    const flat: Film = { ...film, grain: 0, grainSize: 100, halation: 0, format: '4x5' }
    const key = JSON.stringify(flat)
    let made = this.filmCubes.get(key)
    if (!made) {
      made = this.bake(flat)
      made.catch(() => this.filmCubes.delete(key))
    }
    this.filmCubes.delete(key)
    this.filmCubes.set(key, made)
    // Room for every film once and some prints besides, at a megabyte each.
    if (this.filmCubes.size > 90) {
      const old = this.filmCubes.keys().next().value!
      // Left to the browser to free: a grade under way may still be about to use it.
      this.filmCubes.delete(old)
    }
    return made
  }

  private async bake(film: Film): Promise<GPUTexture> {
    const n = FILM_CUBE
    const [across, h] = latticeSize(n)
    // Films seen by a scanner are exposed by what is in the picture. Beside the lattice goes an ordinary scene, many
    // times its size, so that each film is always exposed for that and never for the lattice.
    const w = across * 5
    const engine = await this.film()
    const { device } = this.gpu
    const flat = lattice(n, (r, g, b) => [r, g, b])
    const points = new Float32Array(w * h * 4)
    for (let y = 0; y < h; y++) {
      points.set(flat.subarray(y * across * 4, (y + 1) * across * 4), y * w * 4)
      for (let x = across; x < w; x++) {
        const u = (y * 0.618034 + x * 0.754878) % 1
        points.fill(toWork(0.18 * 2 ** (-0.4 + 1.5 * Math.log(Math.max(u, 0.012) / Math.max(1 - u, 0.012)) / 1.7)), (y * w + x) * 4, (y * w + x) * 4 + 3)
      }
    }
    return engine.exclusive(async () => {
      const work = this.gpu.upload(points, w, h)
      const light = this.gpu.texture(w, h)
      const seen = this.gpu.texture(w, h)
      const cube = device.createTexture({ size: [n, n, n], dimension: '3d', format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING })
      const own = (code: string, resources: Resource[], x: number, y: number, z?: number) => {
        const encoder = device.createCommandEncoder()
        if (z) this.gpu.run3d(encoder, this.gpu.compute(code), resources as GPUTextureView[], z)
        else this.gpu.run(encoder, this.gpu.compute(code), resources, x, y)
        device.queue.submit([encoder.finish()])
      }
      own(TO_LIGHT_SHADER, [work.createView(), light.createView()], w, h)
      const result = await engine.develop({
        film, width: w, height: h, content: 0x3fffffff, sensor: null, headroom: 1, steady: true,
        fill: (target) => {
          const encoder = device.createCommandEncoder()
          encoder.copyTextureToTexture({ texture: light }, { texture: target }, [w, h])
          device.queue.submit([encoder.finish()])
        },
      })
      const info = this.gpu.buffer(seenAs(film, 1), GPUBufferUsage.UNIFORM)
      own(FROM_P3_SHADER, [info, result.createView(), work.createView(), seen.createView()], w, h)
      own(CUBE_SHADER, [seen.createView(), cube.createView()], 0, 0, n)
      ;[work, light, seen].forEach((t) => t.destroy())
      info.destroy()
      return cube
    })
  }

  // --- A node -----------------------------------------------------------------------------------------------------

  /** A blurred copy, smaller than the picture where the blur allows. `sigma` is a part of the height. */
  private soften(source: GPUTexture, sigma: number, mode = 0, edge = 0, gain = 1): GPUTexture {
    const px = sigma * source.height
    const shrink = Math.max(1, 2 ** Math.floor(Math.log2(Math.max(1, px / 2.5))))
    const [w, h] = [Math.max(2, Math.round(source.width / shrink)), Math.max(2, Math.round(source.height / shrink))]
    // Going down in steps keeps small lights from being missed.
    let from = source
    let first = mode
    for (let s = 4; s < shrink; s *= 4) {
      const small = this.take(Math.max(2, Math.round(source.width / s)), Math.max(2, Math.round(source.height / s)))
      this.blur(from, small, 1.6, first, edge, gain)
      if (from !== source) this.give(from)
      from = small
      first = 0
    }
    const out = this.take(w, h)
    this.blur(from, out, Math.max(px / shrink, 0.3), first, edge, gain)
    if (from !== source) this.give(from)
    return out
  }
  private blur(from: GPUTexture, to: GPUTexture, sigma: number, mode: number, edge: number, gain: number) {
    const half = this.take(to.width, to.height)
    const pass = (a: GPUTexture, b: GPUTexture, dx: number, dy: number, m: number) => this.run(SOFTEN_SHADER, [
      this.params(SOFTEN.pack({ dx, dy, sigma, mode: m, edge, gain })), a.createView(), this.gpu.sampler, b.createView()], b.width, b.height)
    pass(from, half, 1, 0, mode)
    pass(half, to, 0, 1, 0)
    this.give(half)
  }

  private clean(source: GPUTexture, node: GradeNode, past: GPUTexture[]): GPUTexture | null {
    const { luma, color, frames, motion } = node.noise
    const made: GPUTexture[] = []
    let from = source
    const [w, h] = [source.width, source.height]
    const pass = (values: Parameters<typeof CLEAN.pack>[0], old: GPUTexture[] = []) => {
      const to = this.take(w, h)
      const at = (i: number) => (old[i] ?? this.blank.flat).createView()
      this.run(CLEAN_SHADER, [this.params(CLEAN.pack(values)), from.createView(), at(0), at(1), at(2), to.createView()], w, h)
      made.push(to)
      from = to
    }
    const same = past.filter((t) => t.width === w && t.height === h).slice(0, frames)
    if (same.length) pass({ step: 1, luma: 0, color: 0, past: same.length, motion: 0.012 + (motion / 100) * 0.07 }, same)
    if (luma || color)
      for (const [i, step] of [1, 2, 4].entries()) {
        const fade = 1.5 ** i
        const y = (luma / 100) * 0.075 / fade
        const c = (color / 100) * 0.16 / fade
        pass({ step: Math.max(1, Math.round((step * h) / 1080)), luma: y ? 1 / (y * y) : 1e9, color: c ? 1 / (c * c) : 1e9, past: 0, motion: 0 })
      }
    const out = made.pop()
    made.forEach((t) => this.give(t))
    return out ?? null
  }

  private async grade(raw: GradeNode, source: GPUTexture, outer: { key: GPUTexture; gain: number } | null, c: Context): Promise<GPUTexture> {
    const { gpu } = this
    let node = atTime(raw, c.local)
    if (c.flat) node = { ...node, windows: [], subject: 'off', blur: 0, sharpen: 0, detail: 0, mist: 0, noise: { ...node.noise, luma: 0, color: 0, frames: 0 }, fx: { ...node.fx, ...FLAT_FX }, filmMode: 'lut' }
    const { w, h } = c
    const show = c.show === raw.id
    const on = node.on && (node.mix > 0 || show)
    const out = this.take(w, h)
    if (!on) {
      this.copy(source, out)
      return out
    }
    const spare: GPUTexture[] = []
    const mine = (t: GPUTexture) => (spare.push(t), t)
    const cleaned = this.clean(source, node, c.past)
    const input = cleaned ? mine(cleaned) : source
    const keyed = selects(node) || !!outer
    let key = this.blank.white
    let keySoft = this.blank.white
    if (keyed) {
      key = mine(this.take(w, h))
      const windows = windowParams(node.windows, c.local, w / h)
      this.run(KEY_SHADER, [
        this.params(keyParams(node, w, h, windows.count, outer?.gain ?? 0)), this.params(windows.heads), this.params(windows.points), input.createView(),
        (c.cutout ?? this.blank.white).createView(), (outer?.key ?? this.blank.white).createView(), gpu.sampler, key.createView(),
      ], w, h)
      keySoft = node.keyer.on && node.keyer.blur > 0 ? mine(this.soften(key, (node.keyer.blur / 100) * 0.02)) : key
    }
    const { fx } = node
    const { flat } = this.blank
    const gain = 2 ** node.exposure
    const near = node.blur > 0 ? mine(this.soften(input, (node.blur / 100) ** 2 * 0.08 + 0.0004))
      : node.sharpen > 0 ? mine(this.soften(input, 0.0005 + (node.sharpenSize / 100) * 0.004)) : flat
    const wide = node.detail || node.mist > 0 ? mine(this.soften(input, node.mist > 0 ? 0.02 : 0.03)) : flat
    const glow = fx.glow > 0 ? mine(this.soften(input, 0.006 + (fx.glowSize / 100) * 0.06, 1, 0.35 + fx.glowFrom * 0.0055, gain)) : flat
    const red = fx.halation > 0 ? mine(this.soften(input, 0.0015 + (fx.halationSize / 100) * 0.012, 1, 0.74, gain)) : flat
    const lut = this.lut(node, c.lut)
    const film = node.film.id && node.filmMix > 0 ? node.film : null
    const engine = film && node.filmMode === 'engine'
    const cube = film && !engine ? await this.filmCube(film) : this.blank.cube
    const curves = this.keep(this.curves, JSON.stringify([node.curves, node.hues]), 80, () => gpu.upload(curveRows(node), CURVE_SIZE, 3), (t) => t.destroy())
    const step = (from: GPUTexture, to: GPUTexture, part?: 'before' | 'after') => this.run(GRADE_SHADER, [
      this.params(gradeParams(node, { w, h, frame: c.frame, keyed, film: film ? node.filmMix / 100 : 0, lut: lut?.use ?? null, show, part })),
      source.createView(), from.createView(), key.createView(), keySoft.createView(), near.createView(), wide.createView(), glow.createView(), red.createView(),
      curves.createView(), cube.createView({ dimension: '3d' }), (lut?.cube ?? this.blank.cube).createView({ dimension: '3d' }),
      lut?.tables ?? this.decodingPair(), gpu.sampler, to.createView(),
    ], w, h)
    if (engine) {
      const before = mine(this.take(w, h))
      step(input, before, 'before')
      step(mine(await this.develop(film, before, c.frame, node.filmMix / 100)), out, 'after')
    } else step(input, out)
    spare.forEach((t) => this.give(t))
    return out
  }
  private decodingPair() {
    return this.keep(this.tables, 'none', 40, () => this.gpu.buffer(new Float32Array(4096 * 2)), (b) => b.destroy())
  }

  /** One frame through the film engine itself, grain, halation and all. */
  private async develop(film: Film, work: GPUTexture, frame: number, amount: number): Promise<GPUTexture> {
    const [w, h] = [work.width, work.height]
    const light = this.take(w, h)
    this.run(TO_LIGHT_SHADER, [work.createView(), light.createView()], w, h)
    this.flush()
    const engine = await this.film()
    const out = this.take(w, h)
    await engine.exclusive(async () => {
      const result = await engine.develop({
        film, width: w, height: h, content: this.content++, sensor: null, headroom: 1, seed: Math.floor(frame) % 100000,
        fill: (target) => { this.copy(light, target); this.flush() },
      })
      this.run(FROM_P3_SHADER, [this.params(seenAs(film, amount), GPUBufferUsage.UNIFORM), result.createView(), work.createView(), out.createView()], w, h)
      this.flush()
    })
    this.give(light)
    return out
  }

  private copy(from: GPUTexture, to: GPUTexture) {
    this.encoder ??= this.gpu.device.createCommandEncoder()
    this.encoder.copyTextureToTexture({ texture: from }, { texture: to }, [Math.min(from.width, to.width), Math.min(from.height, to.height)])
  }

  // --- A graph ----------------------------------------------------------------------------------------------------

  /** Follows the graph back from its output. The result is the caller's to hand back. */
  async graph(graph: Graph, source: GPUTexture, c: Context): Promise<{ picture: GPUTexture; alpha: GPUTexture | null }> {
    const done = new Map<string, Promise<GPUTexture>>()
    const nodes = new Map(graph.nodes.map((n) => [n.id, n]))
    const into = (id: string, key: boolean) => graph.edges.filter((e) => e.to === id && e.key === key).sort((a, b) => a.slot - b.slot)
    const make = (id: string, trail: string[]): Promise<GPUTexture> => {
      if (id === IN || !nodes.has(id) || trail.includes(id)) return Promise.resolve(source)
      let made = done.get(id)
      if (!made) done.set(id, (made = work(id, [...trail, id])))
      return made
    }
    const idle = (n: GradeNode | undefined) => !!n && (!n.on || (n.kind === 'grade' && atTime(n, c.local).mix <= 0))
    /** The nearest node back along a wire that does something. */
    const live = (id: string, trail: string[]): string => (idle(nodes.get(id)) && !trail.includes(id) ? live(into(id, false)[0]?.from ?? IN, [...trail, id]) : id)
    const work = async (id: string, trail: string[]): Promise<GPUTexture> => {
      const node = nodes.get(id)!
      // One after another: they share the encoder and wait on the film engine.
      const inputs: GPUTexture[] = []
      const wires = into(id, false)
      for (const [i, e] of wires.entries()) {
        // A node that is off is as good as not there. Mixed in as it is, it would cover what the others do.
        const from = node.kind === 'grade' ? e.from : live(e.from, [])
        if (from !== IN || e.from === IN || (node.kind === 'layer' && !i)) inputs.push(await make(from, trail))
      }
      if (node.kind === 'grade') {
        const keyed = into(id, true)[0]
        const outer = keyed ? await make(keyed.from, trail) : source
        // A node hands on what it selects, however strongly it works there itself.
        const strength = nodes.get(keyed?.from ?? '')
        const gain = strength?.kind === 'grade' && !idle(strength) ? 100 / Math.max(1, atTime(strength, c.local).mix) : 1
        // Frames before this one can only be compared with what has not been graded yet.
        const first = !inputs[0] || inputs[0] === source
        return this.grade(node, inputs[0] ?? source, outer === source ? null : { key: outer, gain }, { ...c, past: first ? c.past : [] })
      }
      const mixed = atTime(node, c.local)
      if (!inputs.length || !node.on) {
        const out = this.take(c.w, c.h)
        this.copy(inputs[0] ?? source, out)
        return out
      }
      let sum: GPUTexture | null = null
      for (const [i, one] of inputs.entries()) {
        const out = this.take(c.w, c.h)
        if (node.kind === 'parallel')
          this.run(PARALLEL_SHADER, [
            this.params(new Float32Array([i, inputs.length, i === inputs.length - 1 ? 1 : 0, 0]), GPUBufferUsage.UNIFORM),
            (sum ?? this.blank.flat).createView(), one.createView(), out.createView()], c.w, c.h)
        else
          this.run(BLEND_SHADER, [
            this.params(BLEND.pack({ mode: i ? Math.max(0, blendIndex(node.blend)) : 0, amount: i ? mixed.mix / 100 : 1, opaque: 1 })),
            (sum ?? one).createView(), one.createView(), out.createView()], c.w, c.h)
        this.give(sum)
        sum = out
      }
      return sum!
    }
    const end = c.into && nodes.has(c.into) ? into(c.into, false)[0]?.from ?? IN : c.until && nodes.has(c.until) ? c.until : c.show && nodes.has(c.show) ? c.show : into(OUT, false)[0]?.from ?? IN
    const picture = await make(end, [])
    const cut = [c.into, c.until, c.show].some((id) => id && nodes.has(id)) ? undefined : into(OUT, true)[0]
    const alpha = cut ? await make(cut.from, []) : null
    for (const other of done.values()) {
      const t = await other
      if (t !== picture && t !== alpha) this.give(t)
    }
    return { picture, alpha: alpha === source ? null : alpha }
  }

  // --- A frame ----------------------------------------------------------------------------------------------------

  /** How many frames before its own a clip's denoising asks for. */
  static wants(graphs: Graph[]) {
    return Math.max(0, ...graphs.flatMap((g) => g.nodes.map((n) => (n.on ? n.noise.frames : 0))))
  }

  /** Whether a graph changes anything, or can be passed by. */
  private async graded(graphs: (Graph | null | undefined)[], source: GPUTexture, c: Context): Promise<{ picture: GPUTexture; alpha: GPUTexture | null; owned: boolean }> {
    let picture = source
    let alpha: GPUTexture | null = null
    let owned = false
    for (const g of graphs) {
      if (!g) continue
      const next = await this.graph(g, picture, c)
      if (next.picture !== picture) {
        if (owned && alpha !== picture) this.give(picture)
        picture = next.picture
        owned = true
      }
      if (next.alpha) { if (alpha !== picture) this.give(alpha); alpha = next.alpha }
      if (g.nodes.some((n) => n.id === (c.into ?? c.until ?? c.show))) break
    }
    return { picture, alpha, owned }
  }

  /** A clip, graded, where it belongs on the frame. */
  private async layer(shown: Shown, w: number, h: number, frame: number, src: Sources, view: View): Promise<GPUTexture | null> {
    const clip = atTime(shown.clip, shown.local)
    const [sw, sh] = src.size(clip)
    if (!sw || !sh) return null
    const base = clip.fit === 'fill' ? Math.max(w / sw, h / sh) : Math.min(w / sw, h / sh)
    const drawn = (base * clip.scale) / 100
    // Graded no larger than it will be seen, nor than it is.
    const size = Math.min(1, Math.max(drawn * Math.max(1, clip.stretch / 100), 0.05))
    const [gw, gh] = clip.kind === 'media' ? [Math.max(8, Math.round(sw * size)), Math.max(8, Math.round(sh * size))] : [w, h]
    const graph = graphOf(clip)
    const group = src.groups.find((g) => g.id === clip.group)?.graph
    const graphs = view.ungraded ? [] : [graph, group]
    const footage = clip.kind === 'solid' ? { picture: this.color(clip.color), past: [] } : await src.footage(shown, gw, gh, Studio.wants(graphs.filter((g) => !!g)))
    if (!footage) return null
    const [pw, ph] = [footage.picture.width, footage.picture.height]
    const cutout = clip.cutout || graphs.some((g) => g?.nodes.some((n) => n.subject !== 'off')) ? await src.cutout(shown) : null
    const c: Context = { w: pw, h: ph, local: shown.local, frame, cutout, past: footage.past, lut: src.lut, show: view.show, until: view.until, into: view.into }
    const made = await this.graded(graphs, footage.picture, c)
    let picture = made.picture
    let owned = made.owned
    if (made.alpha) {
      // A node's selection wired to the clip's transparency.
      const out = this.take(pw, ph)
      this.run(ALPHA_SHADER, [picture.createView(), made.alpha.createView(), footage.picture.createView(), out.createView()], pw, ph)
      if (owned) this.give(picture)
      if (made.alpha !== picture) this.give(made.alpha)
      picture = out
      owned = true
    } else if (owned) {
      // What a node leaves in alpha is what it selected. How much there is of the clip is what its footage says.
      const out = this.take(pw, ph)
      this.run(ALPHA_SHADER, [picture.createView(), this.blank.white.createView(), footage.picture.createView(), out.createView()], pw, ph)
      this.give(picture)
      picture = out
    }
    const out = this.take(w, h)
    const cut = clip.cutout?.on && cutout && !view.show ? clip.cutout : null
    const { cropL, cropT, cropR, cropB } = clip
    this.run(LAY_SHADER, [
      this.params(LAY.pack({
        outW: w, outH: h, matrix: placement(clip, clip.kind === 'media' ? [sw, sh] : [w, h], w, h, clip.steady?.on ? src.steady(shown) : null),
        cropL: cropL / 100, cropT: cropT / 100, cropR: cropR / 100, cropB: cropB / 100, cropSoft: (clip.cropSoft / 100) * 0.25,
        opacity: clip.opacity / 100, cut: cut ? (cut.show === 'subject' ? 1 : 2) : 0, cutSoft: cut ? cut.feather / 10 : 0, cutShrink: cut ? cut.shrink / 100 : 0,
        aspect: pw / ph, fine: drawn > 1.02 || clip.rotate % 90 !== 0 || (clip.kind === 'title' && clip.scale > 102) ? 1 : 0,
      })),
      picture.createView(), (cutout ?? this.blank.white).createView(), this.gpu.sampler, out.createView(),
    ], w, h)
    if (owned) this.give(picture)
    if (clip.kind === 'solid') this.give(footage.picture)
    return out
  }

  /** Everything on the timeline at a frame, in working values. The caller hands the result back. */
  async compose(s: Sequence, frame: number, w: number, h: number, src: Sources, view: View = {}): Promise<GPUTexture> {
    let under = this.take(w, h)
    this.clear(under)
    const layers = layersAt(s, frame)
    const only = layers.findIndex((l) => l.clip.id === view.only || l.from?.clip.id === view.only)
    for (const [i, layer] of layers.entries()) {
      // An adjustment clip is nothing without what is under it.
      const below = i < only && layers[only].clip.kind === 'adjust'
      if (view.only && i !== only && !below) continue
      const { clip } = layer
      const own = below ? {} : view.only ? { ...view, only: null } : view.show ? {} : view
      if (clip.kind === 'adjust') {
        const now = atTime(clip, layer.local)
        const c: Context = { w, h, local: layer.local, frame, cutout: null, past: [], lut: src.lut, show: own.show, until: own.until, into: own.into }
        const made = view.ungraded ? null : await this.graded([graphOf(clip)], under, c)
        if (made?.owned) {
          const out = this.take(w, h)
          this.run(BLEND_SHADER, [this.params(BLEND.pack({ mode: 0, amount: (now.opacity / 100) * fade(layer), opaque: 0 })), under.createView(), made.picture.createView(), out.createView()], w, h)
          const kept = this.take(w, h)
          this.run(ALPHA_SHADER, [out.createView(), this.blank.white.createView(), under.createView(), kept.createView()], w, h)
          ;[under, made.picture, out].forEach((t) => this.give(t))
          under = kept
        }
        if (made?.alpha !== made?.picture) this.give(made?.alpha)
        continue
      }
      let top = await this.layer(layer, w, h, frame, src, own)
      if (layer.transition) {
        const from = (layer.from && (await this.layer(layer.from, w, h, frame, src, own))) || this.take(w, h)
        if (!layer.from) this.clear(from)
        if (!top) { top = this.take(w, h); this.clear(top) }
        const out = this.take(w, h)
        const { kind, angle, soft } = layer.transition
        this.run(PASSAGE_SHADER, [
          this.params(PASSAGE.pack({ kind: TRANSITIONS.findIndex(([id]) => id === kind), t: layer.t ?? 1, angle, soft: soft / 100, outW: w, outH: h, seed: clip.start % 977 })),
          from.createView(), top.createView(), this.gpu.sampler, out.createView()], w, h)
        ;[from, top].forEach((t) => this.give(t))
        top = out
      }
      if (!top) continue
      const out = this.take(w, h)
      this.run(BLEND_SHADER, [this.params(BLEND.pack({ mode: Math.max(0, blendIndex(clip.blend)), amount: 1, opaque: 0 })), under.createView(), top.createView(), out.createView()], w, h)
      ;[under, top].forEach((t) => this.give(t))
      under = out
    }
    if (s.graph && !view.ungraded && !(view.only && view.show)) {
      const c: Context = { w, h, local: frame, frame, cutout: null, past: [], lut: src.lut, show: view.show, until: view.until, into: view.into }
      const made = await this.graded([s.graph], under, c)
      if (made.owned) {
        const kept = this.take(w, h)
        this.run(ALPHA_SHADER, [made.picture.createView(), this.blank.white.createView(), under.createView(), kept.createView()], w, h)
        ;[under, made.picture].forEach((t) => this.give(t))
        under = kept
      }
      if (made.alpha !== made.picture) this.give(made.alpha)
    }
    return under
  }

  private clear(t: GPUTexture) {
    this.run(CLEAR_SHADER, [t.createView()], t.width, t.height)
  }

  /** Working values to the finished code values, on black, or with what is empty left clear. */
  finish(work: GPUTexture, out: Sequence['out'], frame: number, dither: number, clear = false): GPUTexture {
    const to = this.take(work.width, work.height)
    this.run(FINISHING_SHADER, [
      this.params(FINISHING.pack({ out: ['rec709', 'rec709-22', 'rec709-24', 'p3'].indexOf(out), dither, frame: Math.floor(frame) % 65536, clear: clear ? 1 : 0 })),
      work.createView(), to.createView()], work.width, work.height)
    return to
  }

  // --- Out --------------------------------------------------------------------------------------------------------

  async scopes(picture: GPUTexture): Promise<Uint32Array> {
    const { device } = this.gpu
    const bins = device.createBuffer({ size: SCOPE_WORDS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
    const step = Math.max(1, Math.floor(picture.height / 540))
    this.run(SCOPE_SHADER, [picture.createView(), bins], picture.width / step, picture.height / step)
    this.flush()
    const counts = new Uint32Array(await this.gpu.read(bins, SCOPE_WORDS * 4))
    bins.destroy()
    return counts
  }

  /** A texture's values, four to a pixel, without the padding rows are read with. */
  async values(t: GPUTexture): Promise<Float32Array<ArrayBuffer>> {
    const row = Math.ceil((t.width * 8) / 256) * 256
    const { device } = this.gpu
    const buffer = device.createBuffer({ size: row * t.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    this.encoder ??= device.createCommandEncoder()
    this.encoder.copyTextureToBuffer({ texture: t }, { buffer, bytesPerRow: row }, [t.width, t.height])
    this.flush()
    await buffer.mapAsync(GPUMapMode.READ)
    const half = new Uint16Array(buffer.getMappedRange())
    const out = new Float32Array(t.width * t.height * 4)
    for (let y = 0; y < t.height; y++) for (let x = 0; x < t.width * 4; x++) out[y * t.width * 4 + x] = fromHalf(half[(y * row) / 2 + x])
    buffer.destroy()
    return out
  }

  /** A finished picture's bytes, red, green, blue and full alpha. */
  async bytes(picture: GPUTexture): Promise<Uint8Array<ArrayBuffer>> {
    const { width, height } = picture
    const out = this.gpu.device.createBuffer({ size: width * height * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
    const info = new Float32Array(16)
    new Uint32Array(info.buffer).set([width, height, 0, 0], 12)
    this.run(PACK_SHADER, [this.params(info, GPUBufferUsage.UNIFORM), picture.createView(), out], width, height)
    this.flush()
    const data = new Uint8Array(await this.gpu.read(out, width * height * 4))
    out.destroy()
    return data
  }

  /** A finished picture as an image to show or keep. */
  async bitmap(picture: GPUTexture): Promise<ImageData> {
    const data = await this.bytes(picture)
    return new ImageData(new Uint8ClampedArray(data.buffer), picture.width, picture.height)
  }

  /** What grades do to every color, from one encoding to another. What depends on a pixel's place cannot be in it. */
  measure(graphs: (Graph | null | undefined)[], lut: Sources['lut'], o: { size: number; from: string; to: string; title: string }): Promise<Cube> {
    return this.alone(async () => {
      const [w, h] = latticeSize(o.size)
      const from = spaceById(o.from)
      const source = this.gpu.upload(lattice(o.size, (r, g, b) => intoWork(from, [r, g, b])), w, h)
      const made = await this.graded(graphs, source, { w, h, local: 0, frame: 0, cutout: null, past: [], lut, flat: true })
      const work = await this.values(made.picture)
      if (made.owned) this.give(made.picture)
      source.destroy()
      const to = spaceById(o.to)
      const display = o.to.startsWith('rec709') || o.to === 'p3'
      const out = unlattice(o.size, work, w * 4)
      const m = fromWorkMatrix(to)
      for (let i = 0; i < out.length; i += 3) {
        let c: number[]
        if (display) {
          // Drawn inside the display's colors just as the finished picture is.
          const light = apply(m, [out[i], out[i + 1], out[i + 2]].map(fromWork))
          const gray = Math.max(0, 0.2126 * light[0] + 0.7152 * light[1] + 0.0722 * light[2])
          const low = Math.min(...light)
          c = (low < 0 ? light.map((v) => Math.max(0, gray + (v - gray) * (gray / Math.max(gray - low, 1e-6)))) : light).map(to.encode)
        } else c = outOfWork(to, [out[i], out[i + 1], out[i + 2]])
        for (let k = 0; k < 3; k++) out[i + k] = Math.min(1, Math.max(0, c[k] || 0))
      }
      return { size: o.size, low: [0, 0, 0], high: [1, 1, 1], data: out, title: o.title } satisfies Cube
    })
  }
}

const FLAT_FX = { grain: 0, halation: 0, glow: 0, vignette: 0, fringe: 0, distort: 0, weave: 0, dust: 0, scratches: 0, flicker: 0, pixelate: 0 }

/** How a developed film is looked at: light through it, how much of it, and the black it is measured from. */
function seenAs(film: Film, amount: number): Float32Array {
  return new Float32Array([...scanLight(film), amount, mediumOf(film) === 'vc_bw_multigrade' ? 0.0125 : 0, 0, 0, 0])
}

const fade = (l: { transition?: { length: number }; t?: number }) => (l.transition ? l.t ?? 1 : 1)

/** From a place on the frame to a place on the clip, both from 0 to 1, as two rows of three. */
export function placement(clip: Clip, [sw, sh]: [number, number], w: number, h: number, steady: [number, number, number, number] | null): number[] {
  const base = clip.fit === 'fill' ? Math.max(w / sw, h / sh) : Math.min(w / sw, h / sh)
  const s = Math.max((base * clip.scale) / 100, 1e-4)
  const [kx, ky] = [(s * clip.stretch) / 100 * (clip.flipX ? -1 : 1), s * (clip.flipY ? -1 : 1)]
  const r = (clip.rotate * Math.PI) / 180
  const [cx, cy] = [w * (0.5 + clip.x / 100), h * (0.5 + clip.y / 100)]
  const [co, si] = [Math.cos(r), Math.sin(r)]
  // Frame pixels from the clip's middle, turned back, then in clip pixels from its middle.
  let a = [co / kx, si / kx, -si / ky, co / ky]
  let o = [0, 0]
  if (steady) {
    // Where the camera shook to, in parts of the clip's height; undone before the clip's own placing.
    const [dx, dy, zoom, turn] = steady
    const [c2, s2] = [Math.cos(turn) * zoom, Math.sin(turn) * zoom]
    a = [c2 * a[0] - s2 * a[2], c2 * a[1] - s2 * a[3], s2 * a[0] + c2 * a[2], s2 * a[1] + c2 * a[3]]
    o = [dx * sh, dy * sh]
  }
  return [
    (a[0] * w) / sw, (a[1] * h) / sw, 0.5 + (o[0] - a[0] * cx - a[1] * cy) / sw,
    (a[2] * w) / sh, (a[3] * h) / sh, 0.5 + (o[1] - a[2] * cx - a[3] * cy) / sh,
  ]
}

/** One picture's color with another's coverage. */
const ALPHA_SHADER = `
@group(0) @binding(0) var color: texture_2d<f32>;
@group(0) @binding(1) var key: texture_2d<f32>;
@group(0) @binding(2) var from_: texture_2d<f32>;
@group(0) @binding(3) var target_: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(target_))) { return; }
  let k = textureLoad(key, min(id.xy, textureDimensions(key) - 1), 0).a * textureLoad(from_, min(id.xy, textureDimensions(from_) - 1), 0).a;
  textureStore(target_, id.xy, vec4f(textureLoad(color, id.xy, 0).rgb, k));
}`
const CLEAR_SHADER = `
@group(0) @binding(0) var target_: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (all(id.xy < textureDimensions(target_))) { textureStore(target_, id.xy, vec4f(0.0)); }
}`
