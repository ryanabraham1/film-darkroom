// From an edit to the numbers the shaders take.
import type { Edit, Mask, MaskPart, Point, Stroke, Wheel } from '../state/edit'
import { filmById } from '../state/films'
import {
  describeLight, lightXYZ, rebalance, apply, REC2020_XYZ, P3_LMS, LMS_OKLAB, srgbDecode, invert,
  type CameraColor, type Mat3, type Vec3,
} from './color'
import type { Analysis } from './analyse'
import { mediumOf, scanLight } from './film'
import type { Geometry } from './geometry'
import { ADJUST, FINISH, MASK_STRIDE, PART_STRIDE, PLACE, SCENE } from './shaders'

export interface PhotoFacts {
  width: number
  height: number
  baseline: number
  camera: CameraColor | null
  analysis: Analysis
}

const PRESETS: Record<string, [number, number]> = {
  daylight: [5500, 0], cloudy: [6500, 5], shade: [7500, 5], tungsten: [2850, 0], fluorescent: [3800, 21], flash: [5500, 5],
}

/** The light the photo is balanced for: its temperature and tint, and its XYZ. */
export function whiteOf(wb: Edit['wb'], photo: PhotoFacts, filmId: string | null): { temp: number; tint: number; xyz: Vec3 } {
  const shot: Vec3 = photo.camera?.white ?? lightXYZ(6504, 0)
  if (wb.mode === 'asShot') return { ...describeLight(shot), xyz: shot }
  if (wb.mode === 'auto') {
    const xyz = autoWhite(photo)
    return { ...describeLight(xyz), xyz }
  }
  const [temp, tint] = wb.mode === 'custom' ? [wb.temp, wb.tint]
    : wb.mode === 'film' ? [filmById(filmId)?.tungsten ? 3200 : 5500, 0] : PRESETS[wb.mode]
  return { temp, tint, xyz: lightXYZ(temp, tint) }
}

/** The light under which the photo's near-gray areas come out gray, half trusting the camera's own choice. */
function autoWhite(photo: PhotoFacts): Vec3 {
  const { gray } = photo.analysis
  return whiteForGray(photo, gray.map((v) => 1 + (v / gray[1] - 1) * 0.7) as Vec3)
}

/** The light that makes this decoded color neutral. */
export function whiteForGray(photo: PhotoFacts, rgb: Vec3): Vec3 {
  if (!photo.camera) {
    const xyz = apply(REC2020_XYZ, rgb)
    return [xyz[0] / xyz[1], 1, xyz[2] / xyz[1]]
  }
  const { matrix, toXYZ, white } = photo.camera
  const camera = apply(invert(matrix)!, rgb)
  const shot = apply(invert(toXYZ)!, white)
  const xyz = apply(toXYZ, camera.map((v, i) => v * shot[i]))
  return [xyz[0] / xyz[1], 1, xyz[2] / xyz[1]]
}

export function whiteMatrix(edit: Edit, photo: PhotoFacts): Mat3 {
  if (edit.wb.mode === 'asShot') return [1, 0, 0, 0, 1, 0, 0, 0, 1]
  return rebalance(photo.camera, whiteOf(edit.wb, photo, edit.film.id).xyz)
}

export function placeParams(edit: Edit, g: Geometry, o: { outW: number; outH: number; x: number; y: number; perPixel: number }) {
  // How many photo pixels one finished pixel spans, with Transform's scale counted in.
  const spans = (o.perPixel * 100) / edit.transform.scale
  return PLACE.pack({
    matrix: g.matrix, k: g.k, aspect: g.aspect, lod: Math.max(0, Math.log2(spans) - 0.25), outW: o.outW, outH: o.outH,
    tileX: o.x, tileY: o.y, vignette: (edit.lens.vignette / 100) * 2, midpoint: edit.lens.midpoint / 100,
    caRed: edit.lens.red * 0.00002, caBlue: edit.lens.blue * 0.00002, spots: edit.spots.length,
    cubic: spans < 1.01 ? 1 : 0,
  })
}

/** The masks that change anything. One that does not yet, while it is being drawn, need not have the photo made again. */
export const activeMasks = (edit: Edit) => edit.masks.filter((m) => m.visible && m.parts.length && m.amount && ADJUST.some((k) => m.adjust[k]))

const SCALES: Record<(typeof ADJUST)[number], number> = {
  exposure: 1, contrast: 0.01, highlights: 0.01, shadows: 0.01, whites: 0.01, blacks: 0.01, temp: 0.01, tint: 0.01,
  saturation: 0.01, texture: 0.01, clarity: 0.01, dehaze: 0.01, sharpness: 0.01, noise: 0.01,
}

/** The masks and their parts as flat numbers. Those that are pictures are numbered as `layersOf` lists them for `all`. */
export function maskParams(masks: Mask[], all = masks) {
  const heads: number[] = []
  const parts: number[] = []
  const layers = layersOf(all)
  let count = 0
  for (const mask of masks) {
    heads.push(mask.invert ? 1 : 0, count, mask.parts.length, mask.amount / 100, ...ADJUST.map((k) => mask.adjust[k] * SCALES[k]))
    for (const p of mask.parts) {
      const kind = ['brush', 'linear', 'radial', 'tone', 'color', 'smart'].indexOf(p.kind)
      const row = new Array<number>(PART_STRIDE).fill(0)
      row[0] = kind
      row[1] = ['add', 'subtract', 'intersect'].indexOf(p.op)
      row[2] = p.invert ? 1 : 0
      row[3] = p.feather / 100
      p.shape.forEach((v, i) => (row[4 + i] = i === 4 ? (v * Math.PI) / 180 : v))
      row[9] = Math.max(0, layers.findIndex((l) => l.part === p))
      if (p.kind === 'smart') row[4] = (p.edge ?? 0) / 100
      p.tones.forEach((v, i) => (row[10 + i] = v))
      row[14] = 0.02 + (p.reach / 100) * 0.22
      row[15] = p.colors.length
      p.colors.slice(0, 5).forEach((c, i) => c.forEach((v, k) => (row[16 + i * 3 + k] = v)))
      parts.push(...row)
      count++
    }
  }
  return {
    heads: heads.length ? new Float32Array(heads) : new Float32Array(MASK_STRIDE),
    parts: parts.length ? new Float32Array(parts) : new Float32Array(PART_STRIDE),
  }
}

/** A picture that a shape of a mask is read from: brush strokes, or what was selected, then how far each place is from its edge. */
export interface MaskLayer { part: MaskPart; strokes?: Stroke[]; area?: string; far?: boolean }
export const layersOf = (masks: Mask[]): MaskLayer[] => masks.flatMap((m) => m.parts.flatMap((part): MaskLayer[] =>
  part.kind === 'brush' ? [{ part, strokes: part.strokes }] : part.kind === 'smart' ? [{ part, area: part.area ?? '' }, { part, area: part.area ?? '', far: true }] : []))

export function sceneParams(edit: Edit, photo: PhotoFacts, g: Geometry, o: { outW: number; outH: number; x: number; y: number; show: number; masks: number; scale: number }) {
  const { light, presence, detail, lens } = edit
  const pc = (v: number) => v / 100
  const white = whiteMatrix(edit, photo)
  return SCENE.pack({
    matrix: g.matrix, k: g.k, aspect: g.aspect, outW: o.outW, outH: o.outH, tileX: o.x, tileY: o.y, white,
    baseline: photo.baseline, exposure: light.exposure, contrast: pc(light.contrast), highlights: pc(light.highlights),
    shadows: pc(light.shadows), whites: pc(light.whites), blacks: pc(light.blacks), texture: pc(presence.texture),
    clarity: pc(presence.clarity), dehaze: pc(presence.dehaze), sharpen: detail.sharpen / 100, sharpenDetail: pc(detail.detail),
    sharpenMask: pc(detail.masking), purple: pc(lens.purple), green: pc(lens.green), air: apply(white, photo.analysis.air),
    masks: o.masks, showMask: o.show, scale: o.scale,
  })
}

/** A smooth curve through the points that never overshoots them (Fritsch and Carlson). */
export function curveThrough(points: Point[]): (x: number) => number {
  const p = [...points].sort((a, b) => a[0] - b[0])
  const n = p.length
  const d = p.slice(1).map((q, i) => (q[1] - p[i][1]) / Math.max(q[0] - p[i][0], 1e-6))
  const m = p.map((_, i) => (i === 0 ? d[0] : i === n - 1 ? d[n - 2] : d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2))
  d.forEach((s, i) => {
    if (s === 0) return void (m[i] = m[i + 1] = 0)
    const [a, b] = [m[i] / s, m[i + 1] / s]
    const r = Math.hypot(a, b)
    if (r > 3) (m[i] = (3 * a * s) / r), (m[i + 1] = (3 * b * s) / r)
  })
  return (x) => {
    if (n < 2 || x <= p[0][0]) return p[0][1]
    if (x >= p[n - 1][0]) return p[n - 1][1]
    let i = 0
    while (x > p[i + 1][0]) i++
    const h = p[i + 1][0] - p[i][0]
    const t = (x - p[i][0]) / h
    const [t2, t3] = [t * t, t * t * t]
    return (2 * t3 - 3 * t2 + 1) * p[i][1] + (t3 - 2 * t2 + t) * h * m[i] + (3 * t2 - 2 * t3) * p[i + 1][1] + (t3 - t2) * h * m[i + 1]
  }
}

/** The four region sliders as a curve. Each bends what the last one gave, by little enough that it never folds back. */
export function regionCurve(c: Edit['curve']): (x: number) => number {
  const [a, b, d] = c.splits
  const bend = (amount: number, lo: number, peak: number, hi: number) => {
    const most = Math.min(0.16, 0.9 * (2 / Math.PI) * Math.min(peak - lo, hi - peak))
    return (x: number) => {
      if (x <= lo || x >= hi) return x
      const t = x < peak ? (x - lo) / (peak - lo) : (hi - x) / (hi - peak)
      return x + (most * amount) / 100 * Math.sin((t * Math.PI) / 2) ** 2
    }
  }
  const steps = [
    bend(c.shadows, 0, a * 0.55, b), bend(c.darks, a * 0.3, (a + b) / 2, d),
    bend(c.lights, a, (b + d) / 2, d + (1 - d) * 0.7), bend(c.highlights, b, d + (1 - d) * 0.45, 1),
  ]
  return (x) => steps.reduce((v, step) => step(v), x)
}

export function curveTable(c: Edit['curve']): Float32Array {
  const region = regionCurve(c)
  const all = curveThrough(c.rgb)
  const each = [c.red, c.green, c.blue].map(curveThrough)
  const out = new Float32Array(1024 * 4)
  for (let i = 0; i < 1024; i++) {
    const v = all(region(i / 1023))
    each.forEach((curve, k) => (out[i * 4 + k] = curve(v)))
    out[i * 4 + 3] = 1
  }
  return out
}

/** The Oklab hue, in radians, of a color wheel's angle (red at 0, green at 120). */
export function wheelHue(degrees: number): number {
  const h = ((degrees % 360) + 360) % 360
  const part = (n: number) => {
    const k = (n + h / 60) % 6
    return 1 - Math.max(0, Math.min(k, 4 - k, 1))
  }
  const rgb = [part(5), part(3), part(1)].map((v) => srgbDecode(0.35 + v * 0.45))
  const lab = apply(LMS_OKLAB, apply(P3_LMS, rgb).map(Math.cbrt))
  return Math.atan2(lab[2], lab[1])
}

function calibration(c: Edit['calibration']): Mat3 {
  // Each primary leans towards a neighbor and gains or loses strength; white stays where it is.
  const lean = (hue: number, sat: number, own: number, next: number, last: number) => {
    const v = [0, 0, 0]
    v[own] = 1
    v[hue > 0 ? next : last] += Math.abs(hue / 100) * 0.35
    const s = 1 + (sat / 100) * 0.5
    const gray = (v[0] + v[1] + v[2]) / 3
    return v.map((x) => gray + (x - gray) * s)
  }
  const cols = [
    lean(c.redHue, c.redSaturation, 0, 1, 2), lean(c.greenHue, c.greenSaturation, 1, 2, 0), lean(c.blueHue, c.blueSaturation, 2, 0, 1),
  ]
  const m = [0, 1, 2].flatMap((r) => cols.map((col) => col[r]))
  for (let r = 0; r < 3; r++) {
    const sum = m[r * 3] + m[r * 3 + 1] + m[r * 3 + 2]
    m[r * 3 + r] += 1 - sum
  }
  return m
}

const tone = (w: Wheel): [number, number, number] => {
  const h = wheelHue(w.hue)
  const s = (w.saturation / 100) * 0.09
  return [Math.cos(h) * s, Math.sin(h) * s, w.luminance / 100]
}

export function finishParams(edit: Edit, o: { outW: number; outH: number; x: number; y: number; scale: number; depth: number }) {
  const { color, mixer, grading: g, effects: e } = edit
  const hundredths = (list: number[]) => list.map((v) => v / 100)
  const any = (list: number[]) => list.some((v) => v !== 0)
  const mono = color.treatment === 'bw'
  const wheels = [g.shadows, g.midtones, g.highlights, g.global]
  return FINISH.pack({
    film: edit.film.id ? 1 : 0, scan: scanLight(edit.film), black: edit.film.id && mediumOf(edit.film) === 'vc_bw_multigrade' ? 0.0125 : 0, outW: o.outW, outH: o.outH, tileX: o.x, tileY: o.y, scale: o.scale, depth: o.depth,
    mono: mono ? 1 : 0, vibrance: color.vibrance / 100, saturation: color.saturation / 100,
    calibration: calibration(edit.calibration), shadowTint: edit.calibration.shadowTint / 100,
    hue: hundredths(mixer.hue), sat: hundredths(mixer.saturation), lum: hundredths(mixer.luminance), bw: hundredths(mixer.bw),
    mixing: (mono ? any(mixer.bw) : any([...mixer.hue, ...mixer.saturation, ...mixer.luminance])) ? 1 : 0,
    points: Math.min(8, mixer.points.length),
    point: mixer.points.slice(0, 8).flatMap((p) => [p.l, p.c, p.h, p.hue / 100, p.saturation / 100, p.luminance / 100, 0.03 + (p.range / 100) * 0.2, 0]),
    shadowsTone: tone(g.shadows), midTone: tone(g.midtones), highTone: tone(g.highlights), allTone: tone(g.global),
    pivot: 0.58 - (g.balance / 100) * 0.3, soft: 0.12 + (g.blending / 100) * 0.45,
    grading: wheels.some((w) => w.saturation || w.luminance) ? 1 : 0,
    vignette: e.vignette / 100, vMid: e.midpoint / 100, vRound: e.roundness / 100, vFeather: e.feather / 100, vHighlights: e.highlights / 100,
    grain: e.grain / 100, grainSize: 0.8 + (e.grainSize / 100) * 4, grainRough: e.grainRoughness / 100,
  })
}

/** What Auto sets: tones spread to use the range, from the photo's own spread. */
export function autoLight(photo: PhotoFacts): Edit['light'] {
  const at = (q: number) => photo.analysis.tones[q] + photo.baseline + 2.474
  const middle = (at(35) + at(50) + at(65)) / 3
  const exposure = Math.min(1.5, Math.max(-1.5, (-0.15 - middle) * 0.45))
  const [low, high] = [at(2) + exposure, at(98) + exposure]
  const round = (v: number) => Math.round(Math.min(70, Math.max(-70, v)))
  const span = high - low
  return {
    exposure: Math.round(exposure * 20) / 20, contrast: round((7.5 - span) * 4),
    highlights: round((2 - high) * 28), shadows: round((-4.2 - low) * 14),
    whites: round((2.3 - high) * 10), blacks: round((-6 - low) * 6),
  }
}

