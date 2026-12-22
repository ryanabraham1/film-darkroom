// Matrices, white points and the no-film tone curve, shared by the decoder, the renderer and the exporter.
// A matrix is nine numbers by rows.

export type Mat3 = number[]
export type Vec3 = [number, number, number]

export const mul = (a: Mat3, b: Mat3): Mat3 =>
  Array.from({ length: 9 }, (_, i) => {
    const r = Math.floor(i / 3) * 3
    const c = i % 3
    return a[r] * b[c] + a[r + 1] * b[c + 3] + a[r + 2] * b[c + 6]
  })

export const apply = (m: Mat3, v: ArrayLike<number>): Vec3 => [
  m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
  m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
  m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
]

export function invert(m: Mat3): Mat3 | null {
  const [a, b, c, d, e, f, g, h, i] = m
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g)
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null
  return [e * i - f * h, c * h - b * i, b * f - c * e, f * g - d * i, a * i - c * g, c * d - a * f,
    d * h - e * g, b * g - a * h, a * e - b * d].map((v) => v / det)
}

const D65: Vec3 = [0.95047, 1, 1.08883]

function fromPrimaries(xy: number[]): Mat3 {
  const [xr, yr, xg, yg, xb, yb] = xy
  const p = [xr / yr, xg / yg, xb / yb, 1, 1, 1, (1 - xr - yr) / yr, (1 - xg - yg) / yg, (1 - xb - yb) / yb]
  const s = apply(invert(p)!, D65)
  return p.map((v, i) => v * s[i % 3])
}

export const SRGB_XYZ = fromPrimaries([0.64, 0.33, 0.3, 0.6, 0.15, 0.06])
export const P3_XYZ = fromPrimaries([0.68, 0.32, 0.265, 0.69, 0.15, 0.06])
export const REC2020_XYZ = fromPrimaries([0.708, 0.292, 0.17, 0.797, 0.131, 0.046])
export const XYZ_REC2020 = invert(REC2020_XYZ)!
export const REC2020_P3 = mul(invert(P3_XYZ)!, REC2020_XYZ)
export const P3_REC2020 = mul(XYZ_REC2020, P3_XYZ)
export const P3_SRGB = mul(invert(SRGB_XYZ)!, P3_XYZ)
export const SRGB_REC2020 = mul(XYZ_REC2020, SRGB_XYZ)
export const REC2020_LUMA: Vec3 = [REC2020_XYZ[3], REC2020_XYZ[4], REC2020_XYZ[5]]

export const srgbDecode = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
export const srgbEncode = (v: number) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055)

// The no-film curve: a logistic in log exposure, mid gray to mid gray.
export const BASE_N = 1.6
export const BASE_K = 0.18 ** BASE_N * (1 / 0.1748 - 1)
export const BASE_TOP = 1.03
export const baseCurve = (x: number) => {
  const p = Math.max(x, 0) ** BASE_N
  return (BASE_TOP * p) / (p + BASE_K)
}
export const inverseBaseCurve = (y: number) => {
  const v = Math.min(Math.max(y, 0), 1)
  return ((BASE_K * v) / (BASE_TOP - v)) ** (1 / BASE_N)
}

/** The 1960 u, v of a light of this temperature: Planck's below 4000 K, daylight above 5000 K. */
function lightUV(kelvin: number): [number, number] {
  const t = kelvin
  // Krystek's rational fit to the Planckian locus.
  const pu = (0.860117757 + 1.54118254e-4 * t + 1.28641212e-7 * t * t) / (1 + 8.42420235e-4 * t + 7.08145163e-7 * t * t)
  const pv = (0.317398726 + 4.22806245e-5 * t + 4.20481691e-8 * t * t) / (1 - 2.89741816e-5 * t + 1.61456053e-7 * t * t)
  if (t <= 4000) return [pu, pv]
  const x = t <= 7000
    ? 0.244063 + 0.09911e3 / t + 2.9678e6 / t ** 2 - 4.607e9 / t ** 3
    : 0.23704 + 0.24748e3 / t + 1.9018e6 / t ** 2 - 2.0064e9 / t ** 3
  const y = -3 * x * x + 2.87 * x - 0.275
  const d = -2 * x + 12 * y + 3
  const du = (4 * x) / d
  const dv = (6 * y) / d
  const w = Math.min(1, (t - 4000) / 1000)
  return [pu + (du - pu) * w, pv + (dv - pv) * w]
}

const TINT = 1 / 3000

/** XYZ (Y = 1) of a light; positive tint is a greener light, whose correction is towards magenta. */
export function lightXYZ(kelvin: number, tint: number): Vec3 {
  const t = Math.min(Math.max(kelvin, 1800), 50000)
  const [u, v] = lightUV(t)
  const [u2, v2] = lightUV(t * 1.01)
  const length = Math.hypot(u2 - u, v2 - v) || 1
  // The normal to the locus that points to green (greater v).
  let nu = -(v2 - v) / length
  let nv = (u2 - u) / length
  if (nv < 0) [nu, nv] = [-nu, -nv]
  const uu = u + nu * tint * TINT
  const vv = v + nv * tint * TINT
  const d = 2 * uu - 8 * vv + 4
  const x = (3 * uu) / d
  const y = (2 * vv) / d
  return [x / y, 1, (1 - x - y) / y]
}

/** The temperature and tint whose light is this XYZ. */
export function describeLight(xyz: Vec3): { temp: number; tint: number } {
  const sum = xyz[0] + 15 * xyz[1] + 3 * xyz[2]
  const u = (4 * xyz[0]) / sum
  const v = (6 * xyz[1]) / sum
  const miss = (mired: number) => {
    const [a, b] = lightUV(1e6 / mired)
    return Math.hypot(u - a, v - b)
  }
  let best = 20
  for (let m = 20; m <= 555; m += 5) if (miss(m) < miss(best)) best = m
  for (let step = 2.5; step > 0.01; step /= 2)
    for (const m of [best - step, best + step]) if (m >= 20 && m <= 555 && miss(m) < miss(best)) best = m
  const temp = 1e6 / best
  const [a, b] = lightUV(temp)
  const [c, d] = lightUV(temp * 1.01)
  const length = Math.hypot(c - a, d - b) || 1
  let nu = -(d - b) / length
  let nv = (c - a) / length
  if (nv < 0) [nu, nv] = [-nu, -nv]
  const tint = ((u - a) * nu + (v - b) * nv) / TINT
  return { temp: Math.round(temp / 10) * 10, tint: Math.round(Math.min(150, Math.max(-150, tint))) }
}

export interface CameraColor {
  /** Balanced camera values to linear Rec. 2020, rows adding up to one. */
  matrix: Mat3
  /** Balanced-for-daylight camera values to XYZ, the decoder's own. */
  toXYZ: Mat3
  /** The as-shot white as the camera measured it: XYZ, Y = 1. */
  white: Vec3
  kelvin: number
}

/**
 * The matrix that takes a photo decoded on its as-shot white to another white, worked in the camera's own
 * channels, which is what choosing the white before decoding would have done.
 */
export function rebalance(camera: CameraColor | null, white: Vec3): Mat3 {
  if (!camera) {
    // No camera to go by: scale in the cone space the eye adapts in (Bradford).
    const bradford = [0.8951, 0.2664, -0.1614, -0.7502, 1.7135, 0.0367, 0.0389, -0.0685, 1.0296]
    const from = apply(bradford, white)
    const to = apply(bradford, D65)
    const scale = [to[0] / from[0], 0, 0, 0, to[1] / from[1], 0, 0, 0, to[2] / from[2]]
    return mul(XYZ_REC2020, mul(invert(bradford)!, mul(scale, mul(bradford, REC2020_XYZ))))
  }
  const toCamera = invert(camera.toXYZ)!
  const shot = apply(toCamera, camera.white)
  const wanted = apply(toCamera, white)
  const gains = shot.map((v, i) => v / Math.max(wanted[i], 1e-6))
  const green = gains[1]
  const scale = [gains[0] / green, 0, 0, 0, 1, 0, 0, 0, gains[2] / green]
  return mul(camera.matrix, mul(scale, invert(camera.matrix)!))
}

/** What the decoder says of its camera, as `CameraColor`. Follows scanSource in web/src/camera-profile.js. */
export function cameraColor(balance: number[], toXYZ: Mat3): CameraColor | null {
  if (balance.length !== 3 || !balance.every((v) => Number.isFinite(v) && v > 0)) return null
  const xyz = apply(toXYZ, balance.map((v) => 1 / v))
  if (!xyz.every((v) => Number.isFinite(v) && v > 0) || !invert(toXYZ)) return null
  const white: Vec3 = [xyz[0] / xyz[1], 1, xyz[2] / xyz[1]]
  // The decoder's matrix into sRGB keeps white, each row adding up to one, which finds the channel levels.
  const toSRGB = mul(invert([0.412453, 0.35758, 0.180423, 0.212671, 0.71516, 0.072169, 0.019334, 0.119193, 0.950227])!, toXYZ)
  const levels = invert(toSRGB)
  if (!levels) return null
  const level = [0, 1, 2].map((c) => levels[c * 3] + levels[c * 3 + 1] + levels[c * 3 + 2])
  if (!level.every((v) => Number.isFinite(v) && v > 0)) return null
  const matrix = mul(SRGB_REC2020, toSRGB.map((v, i) => v * level[i % 3]))
  return { matrix, toXYZ, white, kelvin: describeLight(white).temp }
}

export function oklab(rec2020: ArrayLike<number>): Vec3 {
  const lms = apply(REC2020_LMS, rec2020).map(Math.cbrt)
  return apply(LMS_OKLAB, lms)
}
const XYZ_LMS = [0.8189330101, 0.3618667424, -0.1288597137, 0.0329845436, 0.9293118715, 0.0361456387, 0.0482003018,
  0.2643662691, 0.633851707]
export const LMS_OKLAB = [0.2104542553, 0.793617785, -0.0040720468, 1.9779984951, -2.428592205, 0.4505937099,
  0.0259040371, 0.7827717662, -0.808675766]
export const REC2020_LMS = mul(XYZ_LMS, REC2020_XYZ)
export const P3_LMS = mul(XYZ_LMS, P3_XYZ)
