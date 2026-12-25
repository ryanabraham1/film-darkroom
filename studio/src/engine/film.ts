// Drives the film engine: a photo in scene light goes in, the finished print, slide or scan comes out, both as
// textures on the GPU this app draws with. How the engine is set up and what its settings mean follow
// web/src/vogel-webgpu-developer.js (Copyright MUAStudio Inc., Apache-2.0), cut down to photographs.
import type { Film } from '../state/edit'
import { FORMATS, filmById, usualMedium, type FilmInfo } from '../state/films'
import { SLOT, SLOTS, type Slot } from './slots'

interface EngineModule {
  HEAPU8: Uint8Array
  HEAPF32: Float32Array
  HEAPF64: Float64Array
  HEAP32: Int32Array
  UTF8ToString(p: number): string
  stringToUTF8(s: string, p: number, n: number): void
  lengthBytesUTF8(s: string): number
  _malloc(n: number): number
  _free(p: number): void
  ccall(name: string, ret: string, types: string[], args: number[], options: { async: boolean }): Promise<number>
  _vogelGpu: EngineGpu
  [name: string]: unknown
}

interface EngineGpu {
  textures: Map<number, { tex: GPUTexture }>
  modules: Map<string, GPUShaderModule>
  computePipelines: Map<number, unknown>
  computeByKey: Map<string, number>
  renderPipelines: Map<number, unknown>
  renderByKey: Map<string, number>
  nextId: number
  hadError: boolean
  lastError: string
}

export interface CameraSensor {
  /** 81 reds, 81 greens, 81 blues, 380 to 780 nm. */
  curve: Float32Array
  matrix: Float32Array
  kelvin: number
}

const MEDIUM = { direct: 0, digital: 1, print: 2, paper: 3, multigrade: 4, labScan: 5, telecine: 6 }
const PRINT_FILMS = new Set(['vision2383', 'vision2393', 'eterna-cp', 'eterna-cp-3521xd', 'exr-5386', 'agfa-cp30'])
const LOG10_2 = Math.log10(2)
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

function mediumKind(film: FilmInfo, id: string): { kind: number; id: string } {
  if (id === 'negative') return { kind: MEDIUM.direct, id: '' }
  const slide = film.kind === 'slide'
  if (id === 'lab-scan') return { kind: slide ? MEDIUM.direct : MEDIUM.labScan, id: '' }
  if (id === 'telecine') return { kind: slide ? MEDIUM.direct : MEDIUM.telecine, id: '' }
  if (id === 'screen') return { kind: slide ? MEDIUM.direct : MEDIUM.digital, id: '' }
  if (PRINT_FILMS.has(id)) return { kind: MEDIUM.print, id }
  if (film.kind === 'bw' || id === 'vc_bw_multigrade') return { kind: MEDIUM.multigrade, id: 'vc_bw_multigrade' }
  return { kind: MEDIUM.paper, id }
}

export function mediumOf(film: Film): string {
  const info = filmById(film.id)
  return !info ? 'screen' : film.medium === 'auto' ? usualMedium(info) : film.medium
}

/** Whether a way of seeing the film is a color print, whose highlights and shadows can be softened. */
export const hasTones = (medium: string) => !['negative', 'screen', 'lab-scan', 'telecine', 'vc_bw_multigrade'].includes(medium)

/** The film settings as the engine's numbers, for a whole photo of `width` by `height` pixels. */
export function filmSlots(film: Film, info: FilmInfo, width: number, height: number, headroom: number, o: { seed?: number; steady?: boolean; metered?: boolean } = {}) {
  const v = new Float64Array(SLOTS.length)
  const put = (values: Partial<Record<Slot, number>>) => {
    for (const [name, value] of Object.entries(values)) v[SLOT[name as Slot]] = value as number
  }
  const medium = mediumKind(info, mediumOf(film))
  const slide = info.kind === 'slide'
  const mono = info.kind === 'bw'
  const negative = mediumOf(film) === 'negative'
  const onScreen = medium.kind === MEDIUM.digital || (medium.kind === MEDIUM.direct && slide)
  const gauge = FORMATS.find((f) => f.id === film.format) ?? FORMATS[3]
  const pixelsPerMM = Math.min(width, height) / gauge.short
  const scaled = (x: number) => clamp(x / 100, 0, 3)

  // Age and long exposures move each layer's curve; an old film also fogs.
  const shift = [0, 0, 0]
  const fog = [0, 0, 0]
  let agedGrain = 1
  if (film.expired > 0) {
    const decades = film.expired / 10
    ;[0.7, 1, 1.3].forEach((w, c) => {
      shift[c] += decades * w * LOG10_2
      fog[c] = 0.08 * decades * w
    })
    agedGrain += (fog[0] + fog[1] + fog[2]) / 3
  }
  if (film.shutter > 1) {
    const decades = Math.log10(Math.min(film.shutter, 3600))
    ;(mono ? [1, 1, 1] : [1.2, 0.8, 1]).forEach((w, c) => (shift[c] += 0.33 * decades * w * LOG10_2))
  }

  // Print colors in CC units, 0.01 of log exposure each, more light making more dye on a negative's paper.
  const light = (mono ? [0, 0, 0] : [film.cyan, film.magenta, film.yellow]).map((cc) => cc * 0.01 * (slide ? -1 : 1))
  const filtered = medium.kind === MEDIUM.paper && light.some((x) => x !== 0)
  const keys = medium.kind === MEDIUM.digital ? light.map((x) => clamp(x / 0.3, -1, 1)) : [0, 0, 0]
  const lights = light.map((x) => clamp(25 + (medium.kind === MEDIUM.print ? x / 0.025 : 0), 1, 50))
  const fixedTone = !mono && (medium.kind === MEDIUM.print || medium.kind === MEDIUM.paper)
  const enlarged = medium.kind === MEDIUM.paper || medium.kind === MEDIUM.multigrade
  const colorStops = filtered ? light[0] / LOG10_2 : 0
  const screenStops = onScreen ? film.print : 0
  // Where the engine does not solve the print's exposure itself, a stop of mid gray is a third of one of printing light.
  const rawPrint = fixedTone ? 0 : (enlarged ? -film.print / 3 : 0) + colorStops
  // Paper contrast is set as in a darkroom: magenta light for harder, yellow for softer, with the exposure to match.
  const harder = medium.kind === MEDIUM.multigrade ? Math.max(film.contrast, 0) / 100 : 0
  const softer = medium.kind === MEDIUM.multigrade ? Math.max(-film.contrast, 0) / 100 : 0
  const soft = film.tones === 'soft' ? 1 : 0
  const trim = fixedTone ? film.print + (slide ? 1 : -1) * colorStops : 0

  put({
    MEDIUM: medium.kind, EXPOSURE_EV: film.ev, PUSH_PULL_STOPS: film.push, ENABLE_MTF: o.steady ? 0 : 1,
    ENABLE_HALATION: film.halation > 0 ? 1 : 0, ENABLE_DIR: film.couplers > 0 ? 1 : 0, ENABLE_GRAIN: film.grain > 0 ? 1 : 0,
    BLEACH_BYPASS: clamp(film.bleach / 100, 0, 1), FRAME_SEED: 0x46494c4d + (o.seed ?? 0),
    PRINT_EXPOSURE_EV: screenStops + rawPrint + harder * 0.45 + softer * 0.75,
    VC_MAGENTA: harder * 0.9, VC_YELLOW: softer * 0.4, CALLIER_BLEND: harder,
    PRINTER_LIGHTS_R: lights[0], PRINTER_LIGHTS_G: lights[1], PRINTER_LIGHTS_B: lights[2],
    DICHROIC_C: keys[0], DICHROIC_M: keys[1], DICHROIC_Y: keys[2],
    DIGITAL_PAPER_GRADE: 2, AUTO_EXPOSE: onScreen && o.metered !== false ? 1 : 0, DIGITAL_REF_STYLE: onScreen ? 3 : 0,
    DISPLAY_GAMUT: 1, DISPLAY_TRANSFER: 1,
    GATE_WIDTH_MM: width / pixelsPerMM, GATE_HEIGHT_MM: height / pixelsPerMM,
    WB_R: 1, WB_G: 1, WB_B: 1,
    GRAIN_SCALE: clamp((film.grain / 100) * agedGrain, 0, 3), HALATION_SCALE: scaled(film.halation), DIR_SCALE: scaled(film.couplers),
    CAMERA_PREFLASH: clamp(film.flash / 100, 0, 1) * 0.25,
    HDR_HEADROOM: Math.max(headroom, 1), HDR_RANGE: 1, HDR_ROLLOFF: 1,
    GRAIN_MOTTLE_SHARE: -1, GRAIN_SIZE_SCALE: clamp(film.grainSize / 100, 0.25, 8), GRAIN_LUMA_CORR: -1,
    GRAIN_LAYER_R: 1, GRAIN_LAYER_G: 1, GRAIN_LAYER_B: 1, GRAIN_SOFTNESS: 1, GRAIN_COLOUR_SCALE: 1,
    HALATION_RETURN_RATIO: -1, HALATION_RGB_R: 1, HALATION_RGB_G: 1, HALATION_RGB_B: 1,
    ANTI_HALATION_SCALE: 1, BASE_THICKNESS_SCALE: 1,
    COUPLER_SELF_SCALE: 1, COUPLER_REACH_SCALE: 1, COUPLER_RG_SCALE: 1, COUPLER_GB_SCALE: 1,
    CURVE_SHIFT_R: shift[0], CURVE_SHIFT_G: shift[1], CURVE_SHIFT_B: shift[2],
    CURVE_FOG_R: fog[0], CURVE_FOG_G: fog[1], CURVE_FOG_B: fog[2],
    ENLARGER_KELVIN: 3200, NEG_VIEWING_MODE: negative ? 1 : 0,
    GRADE_GAMMA_R: 1, GRADE_GAMMA_G: 1, GRADE_GAMMA_B: 1, GRADE_GAIN_R: 1, GRADE_GAIN_G: 1, GRADE_GAIN_B: 1,
    GATE_RECT_R: width, GATE_RECT_B: height, GATE_RADIUS_PX: -1, CARRIER_SHADOW_PX: -1, CARRIER_CELL_PX: 1,
    PRINTER_PROFILE_ENABLED: filtered ? 1 : 0,
    PRINTER_MAGENTA: clamp(0.4 + (filtered ? light[0] - light[1] : 0), 0, 1.2),
    PRINTER_YELLOW: clamp(0.5 + (filtered ? light[0] - light[2] : 0), 0, 1.2),
    LAB_SCAN_LOOK: 1, LAB_SCAN_SCALE_R: 1, LAB_SCAN_SCALE_G: 1, LAB_SCAN_SCALE_B: 1,
    SCANNER_TIER: 2, SCANNER_CLEAR_R: 1, SCANNER_CLEAR_G: 1, SCANNER_CLEAR_B: 1, SCANNER_SEPARATION: 1,
    SCANNER_UNMIX_SCALE: 1, SCANNER_GAINS_R: 1, SCANNER_GAINS_G: 1, SCANNER_GAINS_B: 1,
    SCANNER_PEAKS_R: 1, SCANNER_PEAKS_G: 1, SCANNER_PEAKS_B: 1, SCANNER_BALANCE_MAX_D: 4,
    SCANNER_MAX_R: 1e30, SCANNER_MAX_G: 1e30, SCANNER_MAX_B: 1e30, SCANNER_OPAQUE_D: 4,
    SCANNER_DENOISE_DETAIL: 0.5, SCANNER_DENOISE_SIZE: 0.5,
    PRINT_TONE_MODE: fixedTone ? 3 : 0, PRINT_TONE_SHOULDER_PROTECT: soft, PRINT_TONE_SHADOW_OPEN: soft,
    PRINT_TONE_BPC_MODE: soft ? -1 : 0,
    PRINT_USER_TRIM_EV: clamp(trim, -6, 6), DELIVERY_INTENT: fixedTone ? 1 : 0,
    DELIVERY_CODE_LO: -1, DELIVERY_CODE_HI: -1,
    PRINT_FINISH_GAIN_R: 1, PRINT_FINISH_GAIN_G: 1, PRINT_FINISH_GAIN_B: 1, PRINT_FINISH_SATURATION: 1,
    PRINT_HDR_SHOULDER: 0.5, PRINT_HDR_HIGHLIGHT_CHROMA: 0.65, OUTPUT_SOFTNESS_SCALE: 1,
    EMULSION_GLOW_SCALE: 0, // the makers' sharpness curves already hold the light that scatters in the film
  })
  return { slots: v, medium: medium.id }
}

/**
 * Light through the film for ways of seeing it that the engine gives no exposure or color of their own: a slide or
 * negative on a light box, and the two scanners. Brightness in stops, colors in CC units off the opposite light.
 */
export function scanLight(film: Film): [number, number, number] {
  const info = filmById(film.id)
  if (!info) return [1, 1, 1]
  const { kind } = mediumKind(info, mediumOf(film))
  const slide = info.kind === 'slide'
  const colorless = kind === MEDIUM.direct || kind === MEDIUM.labScan || kind === MEDIUM.telecine || (kind === MEDIUM.digital && slide)
  const unlit = kind === MEDIUM.labScan || kind === MEDIUM.telecine || (kind === MEDIUM.direct && !slide)
  const cc = colorless && info.kind !== 'bw' ? [film.cyan, film.magenta, film.yellow] : [0, 0, 0]
  return cc.map((v) => 2 ** (unlit ? film.print : 0) * 10 ** (-v * 0.012)) as [number, number, number]
}

// What the engine compiles before it first develops anything, whatever film that is.
export const COMPUTE = `build_exposure_lut build_bayes_exposure_lut build_film_to_receiver_lut build_print_to_xyz_lut build_print_to_xyz_status_a_lut
  build_digital_reference_lut upstream_expose pyramid_downsample separable_blur separable_blur_h16 separable_blur_v16 separable_blur_v16_mix
  scatter_combine medium_mtf_density_2d medium_mtf_density_mono_2d develop_pre_dir develop_finalize_emulsion_u16
  develop_finalize_emulsion_mono_r32f direct_view_to_linear direct_view_mono_to_linear digital_to_linear digital_mono_to_linear
  output_effects hdr_histogram_reduce hdr_preview_composite emulsion_deposit_dye emulsion_fft_512 emulsion_synthesize_silver
  emulsion_pack_fine_atlas emulsion_aperture_convolve emulsion_pitch_stats emulsion_pitch_normalize film_stats_reduce_u16
  film_stats_reduce_mono print_expose_color print_expose_mono_vc linear_sum_pass print_develop_u16 print_display_to_linear
  print_display_mono_to_linear print_calib_probe print_meter_grid print_meter_grid_mono`.split(/\s+/)
export const DRAWN = `fused_direct_view_frag fused_direct_view_mono_frag fused_digital_frag fused_digital_mono_frag display_pack_frag
  fused_print_display_frag fused_print_display_mono_frag`.split(/\s+/)

/**
 * Compiles those in the background, a few at a time, and hands them to the engine. Left to itself it compiles them in
 * a way that stops all else the browser draws, for seconds. One that fails here is left to it, to report.
 */
async function compile(device: GPUDevice, g: EngineGpu, shaders: Record<string, string>) {
  const load = (stem: string) => {
    let module = g.modules.get(stem)
    if (!module) g.modules.set(stem, (module = device.createShaderModule({ label: stem, code: shaders[stem] })))
    return { module, entryPoint: /@(?:compute|vertex|fragment)[^;{]*?fn (\w+)\(/.exec(shaders[stem])![1] }
  }
  const keep = (pipelines: Map<number, unknown>, byKey: Map<string, number>, key: string, pso: GPUComputePipeline | GPURenderPipeline) => {
    pipelines.set(g.nextId, { pso, bgl0: pso.getBindGroupLayout(0) })
    byKey.set(key, g.nextId++)
  }
  const jobs = [
    ...COMPUTE.map((stem) => async () => {
      const compute = load(stem)
      keep(g.computePipelines, g.computeByKey, `${stem}::${compute.entryPoint}`, await device.createComputePipelineAsync({ layout: 'auto', compute }))
    }),
    ...DRAWN.flatMap((stem) => (['rgba8unorm', 'rgba16float'] as const).map((format) => async () => {
      const [vertex, fragment] = [load('fullscreen_vs'), load(stem)]
      keep(g.renderPipelines, g.renderByKey, `fullscreen_vs::${vertex.entryPoint}->${stem}::${fragment.entryPoint}::${format}`,
        await device.createRenderPipelineAsync({ layout: 'auto', vertex, fragment: { ...fragment, targets: [{ format }] }, primitive: { topology: 'triangle-list' } }))
    })),
  ]
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) await job().catch(() => {})
  }))
}

/** All that the engine makes the grain of a film from. Its size, its strength and the size of the picture come later. */
const grainOf = (film: Film) => JSON.stringify([film.id, film.push, film.expired, film.bleach > 0])

export class FilmEngine {
  private queue: Promise<unknown> = Promise.resolve()
  private slotsAt: number
  private curveAt: number
  private matrixAt: number
  private cachedAt: number

  private m: EngineModule
  private handle: number

  private started: Promise<void> | undefined
  /** The film whose grain the engine has made and still has. It keeps that of one at a time. */
  private grain = ''
  private compile: () => Promise<void>

  private constructor(m: EngineModule, handle: number, compile: () => Promise<void>) {
    this.m = m
    this.handle = handle
    this.compile = compile
    this.slotsAt = m._malloc(SLOTS.length * 8)
    this.curveAt = m._malloc(243 * 4)
    this.matrixAt = m._malloc(9 * 4)
    this.cachedAt = m._malloc(4)
  }

  static async create(device: GPUDevice, name: string, base = document.baseURI): Promise<FilmEngine> {
    const at = (path: string) => new URL(`engine/${path}`, base).href
    const load = async (path: string) => {
      const response = await fetch(at(path))
      if (!response.ok) throw new Error(`The film engine could not be loaded (${path}, ${response.status}).`)
      return response
    }
    const [create, pack, prior, shaders] = await Promise.all([
      import(/* @vite-ignore */ at('vogel.mjs')).then((x) => x.default),
      load('full_catalog.ffpack').then((r) => r.arrayBuffer()),
      load('rec2020-reflectance-prior.coeff').then((r) => r.arrayBuffer()),
      load('shaders/wgsl-bundle.json').then((r) => r.json()),
    ])
    const m = (await create({ locateFile: (file: string) => at(file) })) as EngineModule
    const maps = ['modules', 'computePipelines', 'computeByKey', 'renderPipelines', 'renderByKey', 'textures', 'buffers', 'samplers']
    Object.assign(m, {
      _vogelGpu: {
        device, deviceName: name, wgslSources: new Map(Object.entries(shaders)),
        ...Object.fromEntries(maps.map((key) => [key, new Map()])),
        nextId: 1, enc: null, uboAlign: 256, uboArenaSize: 2 * 1024 * 1024, uboArena: null, uboArenaCap: 0, uboOffset: 0,
        retiredUbos: [], texReadbackStaging: null, bufReadbackStaging: null, hadError: false, lastError: '', submitStartMs: 0,
      },
    })
    const fn = (key: string) => m[key] as (...args: number[]) => number
    const lend = (data: ArrayBuffer, use: (p: number, n: number) => number) => {
      const p = m._malloc(data.byteLength)
      if (!p) throw new Error('Not enough memory for the film engine.')
      m.HEAPU8.set(new Uint8Array(data), p)
      try {
        const result = use(p, data.byteLength)
        if (!result) throw new Error(`The film engine did not start: ${m.UTF8ToString(fn('_vogel_last_error')())}`)
        return result
      } finally {
        m._free(p)
      }
    }
    const handle = lend(pack, (p, n) => fn('_vogel_create')(p, n))
    lend(prior, (p, n) => fn('_vogel_load_reflectance_prior')(handle, p, n))
    return new FilmEngine(m, handle, () => compile(device, m._vogelGpu, shaders))
  }

  private fn(name: string) {
    return this.m[`_vogel_${name}`] as (...args: number[]) => number
  }

  private error() {
    return this.m.UTF8ToString(this.fn('last_error')()) || this.m._vogelGpu.lastError || 'unknown error'
  }

  private texture(id: number): GPUTexture {
    const texture = this.m._vogelGpu.textures.get(id)?.tex
    if (!texture) throw new Error('The film engine lost a texture.')
    return texture
  }

  private withString<T>(text: string, use: (p: number) => T): T {
    const n = this.m.lengthBytesUTF8(text) + 1
    const p = this.m._malloc(n)
    this.m.stringToUTF8(text, p, n)
    try {
      return use(p)
    } finally {
      this.m._free(p)
    }
  }

  /** Whether a film can be developed without its grain being made first, which takes ten times as long as the picture. */
  hasGrain(film: Film): boolean {
    return film.grain <= 0 || this.grain === grainOf(film)
  }

  /** Has it ready to develop, which takes a while the first time. The first film to be developed does this too. */
  start(): Promise<void> {
    return (this.started ??= this.compile())
  }

  /** Runs `work` once everything asked for before it is done: the engine does one thing at a time. */
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work)
    this.queue = run.catch(() => {})
    return run
  }

  /**
   * Develops a region of a photo. `fill` is handed the engine's own input texture, and only when the engine
   * does not still have the content that `content` names. Call inside `exclusive`, and copy the result out
   * before the next call: the texture is used again.
   */
  async develop(o: {
    film: Film
    width: number
    height: number
    content: number
    fill: (target: GPUTexture) => void | Promise<void>
    sensor: CameraSensor | null
    headroom: number
    region?: [number, number, number, number]
    slot?: 0 | 1
    /** Another number is another piece of film: the grain of each frame of a video. */
    seed?: number
    /** Color only, pixel by pixel, for a lookup table. */
    steady?: boolean
    /** Off: a slide is not brightened for how light the picture is. */
    metered?: boolean
  }): Promise<GPUTexture> {
    const { m, handle } = this
    const info = filmById(o.film.id)
    if (!info) throw new Error(`There is no film called ${o.film.id}.`)
    await this.start()
    const input = this.fn('prepare_input_gpu')(handle, o.width, o.height, o.content >>> 0, 0x44524b31, this.cachedAt)
    if (!input) throw new Error(`The film engine could not take this photo: ${this.error()}`)
    if (!m.HEAP32[this.cachedAt >> 2]) await o.fill(this.texture(input))

    const { slots, medium } = filmSlots(o.film, info, o.width, o.height, o.headroom, o)
    this.fn('desc_reset')(handle)
    this.withString(info.id, (stock) => this.withString(medium, (print) => this.fn('desc_set_strings')(handle, stock, print)))
    if (o.sensor) {
      m.HEAPF32.set(o.sensor.curve, this.curveAt >> 2)
      m.HEAPF32.set(o.sensor.matrix, this.matrixAt >> 2)
      this.fn('desc_set_camera_sensor')(handle, this.curveAt, 1, o.sensor.kelvin, 0, this.matrixAt, 1)
    }
    m.HEAPF64.set(slots, this.slotsAt >> 3)
    this.fn('desc_apply_slots')(handle, this.slotsAt, slots.length)
    const [x, y, w, h] = o.region ?? [0, 0, o.width, o.height]
    const id = await m.ccall('vogel_render_still_gpu', 'number', Array(7).fill('number'), [handle, o.slot ?? 0, x, y, w, h, 1], { async: true })
    if (!id) throw new Error(`${info.name} could not be developed: ${this.error()}`)
    if (o.film.grain > 0) this.grain = grainOf(o.film)
    return this.texture(id)
  }
}
