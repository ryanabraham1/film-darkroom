// Everything a photo's edit holds, its neutral values, and small helpers to read and change it by path.

export type Point = [number, number]
export type CurveChannel = 'rgb' | 'red' | 'green' | 'blue'

export interface Film {
  id: string | null
  format: string
  medium: string
  /** A color print's own highlights and shadows, or both opened up as screens show them. */
  tones: 'true' | 'soft'
  ev: number
  push: number
  grain: number
  grainSize: number
  halation: number
  print: number
  contrast: number
  cyan: number
  magenta: number
  yellow: number
  couplers: number
  bleach: number
  expired: number
  shutter: number
  flash: number
}

export interface Light {
  exposure: number
  contrast: number
  highlights: number
  shadows: number
  whites: number
  blacks: number
}

export type WhiteBalanceMode =
  | 'asShot' | 'auto' | 'film' | 'daylight' | 'cloudy' | 'shade' | 'tungsten' | 'fluorescent' | 'flash' | 'custom'

export interface PointColor {
  l: number
  c: number
  h: number
  hue: number
  saturation: number
  luminance: number
  range: number
}

export interface Wheel { hue: number; saturation: number; luminance: number }

export type MaskOp = 'add' | 'subtract' | 'intersect'
export type MaskKind = 'brush' | 'linear' | 'radial' | 'tone' | 'color' | 'smart'

export interface Stroke { size: number; feather: number; flow: number; erase: boolean; points: number[] }

/** One shape of a mask. Places are fractions of the uncropped photo, so masks follow what they were drawn on. */
export interface MaskPart {
  id: string
  kind: MaskKind
  op: MaskOp
  invert: boolean
  /** linear: x0 y0 (full) x1 y1 (none). radial: cx cy rx ry angle, radii in photo heights. */
  shape: number[]
  feather: number
  /** tone: low, low end, high end, high, 0 to 1. */
  tones: [number, number, number, number]
  /** color: up to five Oklab samples, and how far from them still counts. */
  colors: [number, number, number][]
  reach: number
  strokes: Stroke[]
  /** smart: what was selected, by the name it is kept under, or nothing yet; and how far its edge is moved out. */
  area?: string
  edge?: number
}

export interface MaskAdjust {
  exposure: number
  contrast: number
  highlights: number
  shadows: number
  whites: number
  blacks: number
  temp: number
  tint: number
  saturation: number
  texture: number
  clarity: number
  dehaze: number
  sharpness: number
  noise: number
}

export interface Mask {
  id: string
  name: string
  visible: boolean
  invert: boolean
  amount: number
  parts: MaskPart[]
  adjust: MaskAdjust
}

/** A retouch: what lies at (x, y) is replaced from (sx, sy). Radius is a fraction of the photo's height. */
export interface Spot {
  id: string
  mode: 'heal' | 'clone'
  x: number
  y: number
  sx: number
  sy: number
  /** The painted line, as steps from (x, y) in turn across and down. Without one it is a round spot, as older edits have. */
  path?: number[]
  /** The place it copies from was found for it, and is found again when it moves. */
  auto?: boolean
  radius: number
  feather: number
  opacity: number
}

export interface Edit {
  film: Film
  light: Light
  wb: { mode: WhiteBalanceMode; temp: number; tint: number }
  color: { treatment: 'color' | 'bw'; vibrance: number; saturation: number }
  presence: { texture: number; clarity: number; dehaze: number }
  curve: {
    highlights: number
    lights: number
    darks: number
    shadows: number
    splits: [number, number, number]
    rgb: Point[]
    red: Point[]
    green: Point[]
    blue: Point[]
  }
  mixer: { hue: number[]; saturation: number[]; luminance: number[]; bw: number[]; points: PointColor[] }
  grading: { shadows: Wheel; midtones: Wheel; highlights: Wheel; global: Wheel; blending: number; balance: number }
  detail: {
    sharpen: number
    radius: number
    detail: number
    masking: number
    luminance: number
    luminanceDetail: number
    color: number
    colorDetail: number
  }
  lens: {
    distortion: number
    vignette: number
    midpoint: number
    red: number
    blue: number
    purple: number
    green: number
  }
  transform: { vertical: number; horizontal: number; rotate: number; aspect: number; scale: number; x: number; y: number }
  effects: {
    vignette: number
    midpoint: number
    roundness: number
    feather: number
    highlights: number
    grain: number
    grainSize: number
    grainRoughness: number
  }
  calibration: {
    shadowTint: number
    redHue: number
    redSaturation: number
    greenHue: number
    greenSaturation: number
    blueHue: number
    blueSaturation: number
  }
  crop: {
    x: number
    y: number
    w: number
    h: number
    angle: number
    /** Quarter turns clockwise, on top of the camera's own orientation. */
    turns: number
    flipX: boolean
    flipY: boolean
    aspect: string
  }
  spots: Spot[]
  masks: Mask[]
}

const wheel = (): Wheel => ({ hue: 0, saturation: 0, luminance: 0 })
const line = (): Point[] => [[0, 0], [1, 1]]
const eight = () => [0, 0, 0, 0, 0, 0, 0, 0]

export function neutral(): Edit {
  return {
    film: {
      id: null, format: '35mm', medium: 'auto', tones: 'true', ev: 0, push: 0, grain: 100, grainSize: 100, halation: 100, print: 0, contrast: 0,
      cyan: 0, magenta: 0, yellow: 0, couplers: 100, bleach: 0, expired: 0, shutter: 0, flash: 0,
    },
    light: { exposure: 0, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0 },
    wb: { mode: 'asShot', temp: 5500, tint: 0 },
    color: { treatment: 'color', vibrance: 0, saturation: 0 },
    presence: { texture: 0, clarity: 0, dehaze: 0 },
    curve: {
      highlights: 0, lights: 0, darks: 0, shadows: 0, splits: [0.25, 0.5, 0.75],
      rgb: line(), red: line(), green: line(), blue: line(),
    },
    mixer: { hue: eight(), saturation: eight(), luminance: eight(), bw: eight(), points: [] },
    grading: { shadows: wheel(), midtones: wheel(), highlights: wheel(), global: wheel(), blending: 50, balance: 0 },
    detail: {
      sharpen: 0, radius: 1, detail: 25, masking: 0, luminance: 0, luminanceDetail: 50, color: 0, colorDetail: 50,
    },
    lens: { distortion: 0, vignette: 0, midpoint: 50, red: 0, blue: 0, purple: 0, green: 0 },
    transform: { vertical: 0, horizontal: 0, rotate: 0, aspect: 0, scale: 100, x: 0, y: 0 },
    effects: {
      vignette: 0, midpoint: 50, roundness: 0, feather: 50, highlights: 0, grain: 0, grainSize: 25, grainRoughness: 50,
    },
    calibration: {
      shadowTint: 0, redHue: 0, redSaturation: 0, greenHue: 0, greenSaturation: 0, blueHue: 0, blueSaturation: 0,
    },
    crop: { x: 0, y: 0, w: 1, h: 1, angle: 0, turns: 0, flipX: false, flipY: false, aspect: 'original' },
    spots: [],
    masks: [],
  }
}

/** What a RAW file starts from: a little sharpening and color noise reduction, as RAW converters do. */
export function starting(raw: boolean): Edit {
  const edit = neutral()
  if (raw) {
    edit.detail.sharpen = 40
    edit.detail.color = 25
  }
  return edit
}

export const newMaskAdjust = (): MaskAdjust => ({
  exposure: 0, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0, temp: 0, tint: 0, saturation: 0,
  texture: 0, clarity: 0, dehaze: 0, sharpness: 0, noise: 0,
})

export const uid = () => crypto.randomUUID().slice(0, 8)

export function newPart(kind: MaskKind, op: MaskOp = 'add'): MaskPart {
  return {
    id: uid(), kind, op, invert: false, feather: kind === 'smart' ? 0 : 50, area: '', edge: 0, tones: [0, 0, 1, 1], colors: [], reach: 25, strokes: [],
    shape: kind === 'linear' ? [0.5, 0.2, 0.5, 0.5] : kind === 'radial' ? [0.5, 0.5, 0.3, 0.3, 0] : [],
  }
}

export type Path = string

export function get(source: unknown, path: Path): unknown {
  return path.split('.').reduce<unknown>((value, key) => (value as Record<string, unknown>)?.[key], source)
}

/** A copy of `source` with `path` set, sharing every branch that did not change. */
export function set<T>(source: T, path: Path, value: unknown): T {
  const [key, ...rest] = path.split('.')
  const copy = (Array.isArray(source) ? [...source] : { ...source }) as Record<string, unknown>
  copy[key] = rest.length ? set(copy[key], rest.join('.'), value) : value
  return copy as T
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** The parts of an edit that can be copied to other photos, and what they are called. */
export const GROUPS: { id: string; label: string; keys: (keyof Edit)[]; off?: boolean }[] = [
  { id: 'film', label: 'Film', keys: ['film'] },
  { id: 'light', label: 'Light', keys: ['light'] },
  { id: 'wb', label: 'White balance', keys: ['wb'] },
  { id: 'color', label: 'Color', keys: ['color', 'mixer', 'grading', 'calibration'] },
  { id: 'presence', label: 'Presence', keys: ['presence'] },
  { id: 'curve', label: 'Tone curve', keys: ['curve'] },
  { id: 'detail', label: 'Detail', keys: ['detail'] },
  { id: 'lens', label: 'Lens', keys: ['lens'] },
  { id: 'effects', label: 'Effects', keys: ['effects'] },
  { id: 'transform', label: 'Transform', keys: ['transform'], off: true },
  { id: 'crop', label: 'Crop', keys: ['crop'], off: true },
  { id: 'masks', label: 'Masks', keys: ['masks'], off: true },
  { id: 'spots', label: 'Healing', keys: ['spots'], off: true },
]

export function paste(target: Edit, from: Partial<Edit>, groups: Iterable<string>): Edit {
  const wanted = new Set(groups)
  const out = { ...target }
  for (const group of GROUPS)
    if (wanted.has(group.id))
      for (const key of group.keys)
        if (from[key] !== undefined) (out as Record<string, unknown>)[key] = structuredClone(from[key])
  return out
}

export const isEdited = (edit: Edit, raw: boolean) => !same(edit, starting(raw))

/** An edit read back from storage or a file, with anything a newer version added filled in. */
export function revive(saved: Partial<Edit>): Edit {
  const base = neutral() as unknown as Record<string, unknown>
  for (const [key, value] of Object.entries(saved)) {
    if (!(key in base) || value == null) continue
    const plain = typeof value === 'object' && !Array.isArray(value)
    base[key] = plain ? { ...(base[key] as object), ...(value as object) } : value
  }
  const edit = base as unknown as Edit
  // Photos printed before there was a choice were softened, and were edited to look right that way.
  if (edit.film.id && !saved.film?.tones) edit.film.tones = 'soft'
  return edit
}
