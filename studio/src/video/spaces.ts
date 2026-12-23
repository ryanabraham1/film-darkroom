// The ways footage is encoded: each camera's log curve and primaries, and the display ones. Everything is graded in
// one working space, Rec. 2020 primaries with a plain log curve, that every encoding is taken into and out of.
import {
  apply, baseCurve, inverseBaseCurve, invert, mul, P3_XYZ, REC2020_XYZ, SRGB_XYZ, srgbDecode, srgbEncode, XYZ_REC2020, type Mat3,
} from '../engine/color'

// --- The working curve --------------------------------------------------------------------------------------------
// Black is 0, middle gray 0.46, display white 0.87, and 1 is six stops over gray. Below black it goes on as a line.

export const WORK_C = 200
export const WORK_L = Math.log2(1 + WORK_C * 12)
const TOE = WORK_C / Math.LN2 / WORK_L
export const toWork = (x: number) => (x < 0 ? x * TOE : Math.log2(1 + WORK_C * x) / WORK_L)
export const fromWork = (y: number) => (y < 0 ? y / TOE : (2 ** (y * WORK_L) - 1) / WORK_C)

const n = (v: number) => (Number.isInteger(v) ? `${v}.0` : `${v}`)
export const WORK_WGSL = `
fn to_work(x: vec3f) -> vec3f { return select(log2(1.0 + ${n(WORK_C)} * max(x, vec3f(0.0))) / ${n(WORK_L)}, x * ${n(TOE)}, x < vec3f(0.0)); }
fn from_work(y: vec3f) -> vec3f { return select((exp2(min(y, vec3f(1.6)) * ${n(WORK_L)}) - 1.0) / ${n(WORK_C)}, y / ${n(TOE)}, y < vec3f(0.0)); }
`

// --- Primaries ----------------------------------------------------------------------------------------------------

/** Primaries and white as x, y pairs, adapted to D65 when the white is another one. */
function gamut(xy: number[], white: [number, number] = [0.3127, 0.329]): Mat3 {
  const [xr, yr, xg, yg, xb, yb] = xy
  const p = [xr / yr, xg / yg, xb / yb, 1, 1, 1, (1 - xr - yr) / yr, (1 - xg - yg) / yg, (1 - xb - yb) / yb]
  const w = [white[0] / white[1], 1, (1 - white[0] - white[1]) / white[1]]
  const s = apply(invert(p)!, w)
  const m = p.map((v, i) => v * s[i % 3])
  // Bradford, to the white the rest of the app uses.
  const bradford = [0.8951, 0.2664, -0.1614, -0.7502, 1.7135, 0.0367, 0.0389, -0.0685, 1.0296]
  const from = apply(bradford, w)
  const to = apply(bradford, [0.95047, 1, 1.08883])
  const scale = [to[0] / from[0], 0, 0, 0, to[1] / from[1], 0, 0, 0, to[2] / from[2]]
  return mul(mul(invert(bradford)!, mul(scale, bradford)), m)
}

const GAMUTS = {
  rec709: SRGB_XYZ,
  p3: P3_XYZ,
  rec2020: REC2020_XYZ,
  sgamut3cine: gamut([0.766, 0.275, 0.225, 0.8, 0.089, -0.087]),
  sgamut3: gamut([0.73, 0.28, 0.14, 0.855, 0.1, -0.05]),
  cinema: gamut([0.74, 0.27, 0.17, 1.14, 0.08, -0.1]),
  vgamut: gamut([0.73, 0.28, 0.165, 0.84, 0.1, -0.03]),
  awg3: gamut([0.684, 0.313, 0.221, 0.848, 0.0861, -0.102]),
  awg4: gamut([0.7347, 0.2653, 0.1424, 0.8576, 0.0991, -0.0308]),
  dgamut: gamut([0.71, 0.31, 0.21, 0.88, 0.09, -0.08]),
  redwide: gamut([0.780308, 0.304253, 0.121595, 1.493994, 0.095612, -0.084589]),
  davinci: gamut([0.8, 0.313, 0.1682, 0.9877, 0.079, -0.1155]),
  bmd5: gamut([0.7177215, 0.3171181, 0.228041, 0.861569, 0.1005841, -0.0820452]),
  ap1: gamut([0.713, 0.293, 0.165, 0.83, 0.128, 0.044], [0.32168, 0.33767]),
}

// --- Curves -------------------------------------------------------------------------------------------------------

export interface Space {
  id: string
  name: string
  group: 'Display' | 'Camera log' | 'Exchange'
  gamut: keyof typeof GAMUTS
  /** Code value, 0 to 1, to scene light, middle gray 0.18. */
  decode: (v: number) => number
  encode: (x: number) => number
  /** What a file's name says when it is in, or made for, this encoding. */
  hint?: RegExp
}

/** A curve of the usual form: a log above `cut`, a line below it. */
function logCurve(o: { cut: number; a: number; b: number; c: number; d: number; e: number; f: number; base?: number }) {
  const log = (x: number) => Math.log(x) / Math.log(o.base ?? 10)
  const edge = o.c * log(o.a * o.cut + o.b) + o.d
  return {
    encode: (x: number) => (x > o.cut ? o.c * log(o.a * x + o.b) + o.d : o.e * x + o.f),
    decode: (v: number) => (v > edge ? ((o.base ?? 10) ** ((v - o.d) / o.c) - o.b) / o.a : (v - o.f) / o.e),
  }
}

/** A finished picture: display light with the app's own tone curve undone, so that one left alone comes out as it was. */
const display = (decode: (v: number) => number, encode: (x: number) => number) => ({
  decode: (v: number) => (v < 0 ? v : inverseBaseCurve(decode(Math.min(v, 1)))),
  encode: (x: number) => (x < 0 ? x : encode(Math.min(1, baseCurve(x)))),
})
const gamma = (g: number) => display((v) => v ** g, (x) => x ** (1 / g))

const slog3 = {
  encode: (x: number) => (x >= 0.01125 ? (420 + Math.log10((x + 0.01) / 0.19) * 261.5) / 1023 : ((x * (171.2102946929 - 95)) / 0.01125 + 95) / 1023),
  decode: (v: number) => (v >= 171.2102946929 / 1023 ? 10 ** ((v * 1023 - 420) / 261.5) * 0.19 - 0.01 : ((v * 1023 - 95) * 0.01125) / (171.2102946929 - 95)),
}
const canon2 = {
  encode: (x: number) => {
    const y = x / 0.9
    return y < 0 ? -(0.24136077 * Math.log10(1 - 87.099375 * y)) + 0.092864125 : 0.24136077 * Math.log10(87.099375 * y + 1) + 0.092864125
  },
  decode: (v: number) => 0.9 * (v < 0.092864125 ? -(10 ** ((0.092864125 - v) / 0.24136077) - 1) / 87.099375 : (10 ** ((v - 0.092864125) / 0.24136077) - 1) / 87.099375),
}
const canon3 = {
  encode: (x: number) => {
    const y = x / 0.9
    return y < -0.014 ? -0.36726845 * Math.log10(1 - 14.98325 * y) + 0.12783901 : y <= 0.014 ? 1.9754798 * y + 0.12512219 : 0.36726845 * Math.log10(14.98325 * y + 1) + 0.12240537
  },
  decode: (v: number) => 0.9 * (v < 0.097465473 ? -(10 ** ((0.12783901 - v) / 0.36726845) - 1) / 14.98325
    : v <= 0.15277891 ? (v - 0.12512219) / 1.9754798 : (10 ** ((v - 0.12240537) / 0.36726845) - 1) / 14.98325),
}
const LC4 = (() => {
  const a = (2 ** 18 - 16) / 117.45
  const b = (1023 - 95) / 1023
  const c = 95 / 1023
  const s = (7 * Math.LN2 * 2 ** (7 - (14 * c) / b)) / (a * b)
  const t = (2 ** (14 * (-c / b) + 6) - 64) / a
  return {
    encode: (x: number) => (x >= t ? ((Math.log2(a * x + 64) - 6) / 14) * b + c : (x - t) / s),
    decode: (v: number) => (v >= 0 ? (2 ** (14 * ((v - c) / b) + 6) - 64) / a : v * s + t),
  }
})()
const APPLE = { r0: -0.05641088, rt: 0.01, c: 47.28711236, b: 0.00964052, g: 0.08550479, d: 0.69336945 }
const apple = {
  encode: (x: number) => (x >= APPLE.rt ? APPLE.g * Math.log2(x + APPLE.b) + APPLE.d : x >= APPLE.r0 ? APPLE.c * (x - APPLE.r0) ** 2 : 0),
  decode: (v: number) => (v >= APPLE.c * (APPLE.rt - APPLE.r0) ** 2 ? 2 ** ((v - APPLE.d) / APPLE.g) - APPLE.b : v >= 0 ? Math.sqrt(v / APPLE.c) + APPLE.r0 : APPLE.r0),
}
const intermediate = {
  encode: (x: number) => (x <= 0.00262409 ? x * 10.44426855 : 0.07329248 * (Math.log2(x + 0.0075) + 7)),
  decode: (v: number) => (v <= 0.02740668 ? v / 10.44426855 : 2 ** (v / 0.07329248 - 7) - 0.0075),
}
const acescct = {
  encode: (x: number) => (x <= 0.0078125 ? 10.5402377416545 * x + 0.0729055341958355 : (Math.log2(x) + 9.72) / 17.52),
  decode: (v: number) => (v <= 0.155251141552511 ? (v - 0.0729055341958355) / 10.5402377416545 : 2 ** (v * 17.52 - 9.72)),
}
const bmd5 = {
  encode: (x: number) => (x < 0.005 ? 8.283605932402494 * x + 0.09246575342465753 : 0.08692876065491224 * Math.log(x + 0.005494072432257808) + 0.5300133392291939),
  decode: (v: number) => (v < 0.13388378 ? (v - 0.09246575342465753) / 8.283605932402494 : Math.exp((v - 0.5300133392291939) / 0.08692876065491224) - 0.005494072432257808),
}
const red3g10 = {
  encode: (x: number) => (x + 0.01 < 0 ? (x + 0.01) * 15.1927 : 0.224282 * Math.log10((x + 0.01) * 155.975327 + 1)),
  decode: (v: number) => (v < 0 ? v / 15.1927 : (10 ** (v / 0.224282) - 1) / 155.975327) - 0.01,
}
const dlog = {
  encode: (x: number) => (x <= 0.0078 ? 6.025 * x + 0.0929 : Math.log10(x * 0.9892 + 0.0108) * 0.256663 + 0.584555),
  decode: (v: number) => (v <= 0.14 ? (v - 0.0929) / 6.025 : (10 ** (3.89616 * v - 2.27752) - 0.0108) / 0.9892),
}
const nlog = {
  encode: (x: number) => (x < 0.328 ? (650 / 1023) * Math.cbrt(x + 0.0075) : (150 / 1023) * Math.log(x) + 619 / 1023),
  decode: (v: number) => (v < 452 / 1023 ? ((v * 1023) / 650) ** 3 - 0.0075 : Math.exp((v * 1023 - 619) / 150)),
}
// HDR signals, placed so that their own middle gray comes to 0.18.
const hlg = {
  encode: (x: number) => {
    const e = Math.max(x, 0) / HLG_GRAY
    return e <= 1 / 12 ? Math.sqrt(3 * e) : 0.17883277 * Math.log(12 * e - 0.28466892) + 0.55991073
  },
  decode: (v: number) => HLG_GRAY * (v <= 0.5 ? (Math.max(v, 0) * Math.max(v, 0)) / 3 : (Math.exp((v - 0.55991073) / 0.17883277) + 0.28466892) / 12),
}
const HLG_GRAY = 0.18 / (0.38 ** 2 / 3)
const pq = {
  encode: (x: number) => {
    const p = (Math.max(x, 0) * (26 / 0.18) / 10000) ** 0.1593017578125
    return ((0.8359375 + 18.8515625 * p) / (1 + 18.6875 * p)) ** 78.84375
  },
  decode: (v: number) => {
    const p = Math.max(v, 0) ** (1 / 78.84375)
    return ((Math.max(p - 0.8359375, 0) / (18.8515625 - 18.6875 * p)) ** (1 / 0.1593017578125) * 10000 * 0.18) / 26
  },
}
const cineon = {
  encode: (x: number) => (685 + 300 * Math.log10(Math.max(x, 0) * (1 - 0.0107977516) + 0.0107977516)) / 1023,
  decode: (v: number) => (10 ** ((v * 1023 - 685) / 300) - 0.0107977516) / (1 - 0.0107977516),
}

export const SPACES: Space[] = [
  { id: 'rec709', name: 'Rec. 709 / sRGB', group: 'Display', gamut: 'rec709', ...display(srgbDecode, srgbEncode) },
  { id: 'rec709-22', name: 'Rec. 709, gamma 2.2', group: 'Display', gamut: 'rec709', ...gamma(2.2) },
  { id: 'rec709-24', name: 'Rec. 709, gamma 2.4', group: 'Display', gamut: 'rec709', ...gamma(2.4) },
  { id: 'p3', name: 'Display P3', group: 'Display', gamut: 'p3', ...display(srgbDecode, srgbEncode), hint: /display.?p3|p3.?d65/i },
  { id: 'hlg', name: 'HLG, Rec. 2020', group: 'Display', gamut: 'rec2020', ...hlg, hint: /hlg/i },
  { id: 'pq', name: 'PQ, Rec. 2020', group: 'Display', gamut: 'rec2020', ...pq, hint: /st2084|[-_ ]pq/i },
  { id: 'clog2', name: 'Canon Log 2, Cinema Gamut', group: 'Camera log', gamut: 'cinema', ...canon2, hint: /c.?log.?2|canon.?log.?2/i },
  { id: 'clog3', name: 'Canon Log 3, Cinema Gamut', group: 'Camera log', gamut: 'cinema', ...canon3, hint: /c.?log.?3|canon.?log/i },
  { id: 'slog3', name: 'Sony S-Log3, S-Gamut3.Cine', group: 'Camera log', gamut: 'sgamut3cine', ...slog3, hint: /s.?log.?3|s.?gamut|sl3/i },
  { id: 'slog3-g3', name: 'Sony S-Log3, S-Gamut3', group: 'Camera log', gamut: 'sgamut3', ...slog3 },
  { id: 'vlog', name: 'Panasonic V-Log, V-Gamut', group: 'Camera log', gamut: 'vgamut', ...logCurve({ cut: 0.01, a: 1, b: 0.00873, c: 0.241514, d: 0.598206, e: 5.6, f: 0.125 }), hint: /v.?log/i },
  { id: 'flog2', name: 'Fujifilm F-Log2, Rec. 2020', group: 'Camera log', gamut: 'rec2020', ...logCurve({ cut: 0.000889, a: 5.555556, b: 0.064829, c: 0.245281, d: 0.384316, e: 8.799461, f: 0.092864 }), hint: /f.?log.?2/i },
  { id: 'flog', name: 'Fujifilm F-Log, Rec. 2020', group: 'Camera log', gamut: 'rec2020', ...logCurve({ cut: 0.00089, a: 0.555556, b: 0.009468, c: 0.344676, d: 0.790453, e: 8.735631, f: 0.092864 }), hint: /f.?log/i },
  { id: 'nlog', name: 'Nikon N-Log, Rec. 2020', group: 'Camera log', gamut: 'rec2020', ...nlog, hint: /n.?log/i },
  { id: 'logc4', name: 'ARRI LogC4, Wide Gamut 4', group: 'Camera log', gamut: 'awg4', ...LC4, hint: /log.?c.?4/i },
  { id: 'logc3', name: 'ARRI LogC3, Wide Gamut 3', group: 'Camera log', gamut: 'awg3', ...logCurve({ cut: 0.010591, a: 5.555556, b: 0.052272, c: 0.24719, d: 0.385537, e: 5.367655, f: 0.092809 }), hint: /log.?c|alexa|arri/i },
  { id: 'dlog', name: 'DJI D-Log, D-Gamut', group: 'Camera log', gamut: 'dgamut', ...dlog, hint: /d.?log|dji/i },
  { id: 'apple', name: 'Apple Log, Rec. 2020', group: 'Camera log', gamut: 'rec2020', ...apple, hint: /apple.?log/i },
  { id: 'red', name: 'RED Log3G10, Wide Gamut', group: 'Camera log', gamut: 'redwide', ...red3g10, hint: /log3g10|rwg/i },
  { id: 'bmd5', name: 'Blackmagic Film, Gen 5', group: 'Camera log', gamut: 'bmd5', ...bmd5, hint: /blackmagic|bmd|bmpcc/i },
  { id: 'dwg', name: 'DaVinci Wide Gamut, Intermediate', group: 'Exchange', gamut: 'davinci', ...intermediate, hint: /dwg|davinci.?wide|intermediate/i },
  { id: 'acescct', name: 'ACEScct, AP1', group: 'Exchange', gamut: 'ap1', ...acescct, hint: /acescc/i },
  { id: 'cineon', name: 'Cineon film log, Rec. 709', group: 'Exchange', gamut: 'rec709', ...cineon, hint: /cineon|2383|2393|3510|3513|kodak.*print|fpe/i },
  { id: 'linear', name: 'Linear, Rec. 709', group: 'Exchange', gamut: 'rec709', decode: (v) => v, encode: (x) => x, hint: /linear/i },
]
const byId = new Map(SPACES.map((s) => [s.id, s]))
export const spaceById = (id: string): Space => byId.get(id) ?? SPACES[0]
export const isDisplay = (id: string) => /^(rec709|p3)/.test(id)

/** The encoding a file's name points at, if any. The more specific names are listed first. */
export const guessSpace = (name: string): string | null => {
  const text = name.replace(/\.[^.]+$/, '')
  return SPACES.find((s) => s.hint?.test(text))?.id ?? null
}

export const toWorkMatrix = (space: Space): Mat3 => mul(XYZ_REC2020, GAMUTS[space.gamut])
export const fromWorkMatrix = (space: Space): Mat3 => invert(toWorkMatrix(space))!

// --- As the shaders take them -------------------------------------------------------------------------------------

export const TABLE = 4096
/** Scene light for code values over 0 to 1, as working values, which stay even where light would not. */
export function decodeTable(space: Space): Float32Array {
  return Float32Array.from({ length: TABLE }, (_, i) => toWork(space.decode(i / (TABLE - 1))))
}
/** Code values for working values from `TABLE_LOW` to `TABLE_HIGH`. */
export const TABLE_LOW = -0.1
export const TABLE_HIGH = 1.3
export function encodeTable(space: Space): Float32Array {
  return Float32Array.from({ length: TABLE }, (_, i) => {
    const v = space.encode(fromWork(TABLE_LOW + (i / (TABLE - 1)) * (TABLE_HIGH - TABLE_LOW)))
    return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0
  })
}

/** One color from an encoding to the working space and back, for tests and for what the interface shows. */
export const intoWork = (space: Space, rgb: number[]) => apply(toWorkMatrix(space), rgb.map(space.decode)).map(toWork)
export const outOfWork = (space: Space, work: number[]) => apply(fromWorkMatrix(space), work.map(fromWork)).map(space.encode)
