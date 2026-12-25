// What the tone and haze tools need to know about a photo as a whole, worked out once on a small copy: where its
// broad areas of light and dark are (guided filters after He, Sun and Tang), its haze, and its spread of tones.
import { REC2020_LUMA } from './color'

export interface Analysis {
  width: number
  height: number
  /** Per pixel of the small copy: slope and offset that turn a pixel's log2 light into its broad area's, then the same for a finer area. */
  tone: Float32Array
  haze: Float32Array
  /** The color of the haze itself, linear Rec. 2020. */
  air: [number, number, number]
  /** log2 light at each hundredth of the photo, darkest first. */
  tones: number[]
  /** Mean linear color of the near-neutral part of the photo. */
  gray: [number, number, number]
}

function box(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const tmp = new Float32Array(src.length)
  const out = new Float32Array(src.length)
  for (let y = 0; y < h; y++) {
    let sum = 0
    let n = 0
    const row = y * w
    for (let x = 0; x <= Math.min(r, w - 1); x++, n++) sum += src[row + x]
    for (let x = 0; x < w; x++) {
      tmp[row + x] = sum / n
      if (x + r + 1 < w) (sum += src[row + x + r + 1]), n++
      if (x - r >= 0) (sum -= src[row + x - r]), n--
    }
  }
  const sums = new Float64Array(w)
  let n = 0
  for (let y = 0; y <= Math.min(r, h - 1); y++, n++) for (let x = 0; x < w; x++) sums[x] += tmp[y * w + x]
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) out[y * w + x] = sums[x] / n
    if (y + r + 1 < h) {
      n++
      for (let x = 0; x < w; x++) sums[x] += tmp[(y + r + 1) * w + x]
    }
    if (y - r >= 0) {
      n--
      for (let x = 0; x < w; x++) sums[x] -= tmp[(y - r) * w + x]
    }
  }
  return out
}

function least(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const pass = (from: Float32Array, n: number, m: number, step: number, line: number) => {
    const to = new Float32Array(from.length)
    for (let j = 0; j < m; j++) {
      const row = j * line
      // Where the least value in reach is. The reach is only searched again once that place has left it.
      let at = -1
      for (let i = 0; i < n; i++) {
        const end = Math.min(n - 1, i + r)
        if (at < i - r || at < 0) {
          at = Math.max(0, i - r)
          for (let k = at + 1; k <= end; k++) if (from[row + k * step] <= from[row + at * step]) at = k
        } else if (from[row + end * step] <= from[row + at * step]) at = end
        to[row + i * step] = from[row + at * step]
      }
    }
    return to
  }
  return pass(pass(src, w, h, 1, w), h, w, w, 1)
}

/** Slope and offset of `p` on `guide` around each pixel. */
function guided(guide: Float32Array, p: Float32Array, w: number, h: number, r: number, eps: number) {
  const product = (a: Float32Array, b: Float32Array) => a.map((v, i) => v * b[i])
  const mg = box(guide, w, h, r)
  const mp = p === guide ? mg : box(p, w, h, r)
  const gg = box(product(guide, guide), w, h, r)
  const gp = p === guide ? gg : box(product(guide, p), w, h, r)
  const a = new Float32Array(guide.length)
  const b = new Float32Array(guide.length)
  for (let i = 0; i < a.length; i++) {
    a[i] = (gp[i] - mg[i] * mp[i]) / (gg[i] - mg[i] * mg[i] + eps)
    b[i] = mp[i] - a[i] * mg[i]
  }
  return [box(a, w, h, r), box(b, w, h, r)]
}

const pack = (parts: Float32Array[]) => {
  const out = new Float32Array(parts[0].length * 4)
  parts.forEach((part, c) => part.forEach((v, i) => (out[i * 4 + c] = v)))
  return out
}

/** `rgb` is a small copy of the photo, linear Rec. 2020, three values a pixel. */
export function analyse(rgb: Float32Array, w: number, h: number): Analysis {
  const n = w * h
  const light = new Float32Array(n)
  const dark = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const [r, g, b] = [rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2]]
    light[i] = Math.log2(Math.max(REC2020_LUMA[0] * r + REC2020_LUMA[1] * g + REC2020_LUMA[2] * b, 2 ** -14))
    dark[i] = Math.min(r, g, b)
  }
  const long = Math.max(w, h)
  const veil = least(dark, w, h, Math.max(1, Math.round(long / 140)))
  // The air's color: the pixels whose darkest channel stays brightest over a patch.
  const count = Math.min(n, Math.max(16, Math.round(n / 500)))
  const edge = veil.slice().sort()[n - count]
  const order: number[] = []
  for (let i = 0; i < n; i++) if (veil[i] > edge) order.push(i)
  for (let i = 0; i < n && order.length < count; i++) if (veil[i] === edge) order.push(i)
  const air: [number, number, number] = [0, 0, 0]
  for (const i of order) for (let c = 0; c < 3; c++) air[c] += rgb[i * 3 + c] / order.length
  const ratio = new Float32Array(n)
  for (let i = 0; i < n; i++)
    ratio[i] = Math.min(rgb[i * 3] / Math.max(air[0], 1e-4), rgb[i * 3 + 1] / Math.max(air[1], 1e-4),
      rgb[i * 3 + 2] / Math.max(air[2], 1e-4), 1)
  const thick = least(ratio, w, h, Math.max(1, Math.round(long / 140)))

  const [a1, b1] = guided(light, light, w, h, Math.max(2, Math.round(long / 28)), 0.35)
  const [a2, b2] = guided(light, light, w, h, Math.max(2, Math.round(long / 60)), 1.2)
  const [a3, b3] = guided(light, thick, w, h, Math.max(2, Math.round(long / 36)), 0.05)

  const sorted = light.slice().sort()
  const tones = Array.from({ length: 101 }, (_, i) => sorted[Math.min(n - 1, Math.round((i / 100) * (n - 1)))])

  // Gray: iterate towards the pixels nearest neutral, leaving out what is nearly black or clipped.
  const gray: [number, number, number] = [1, 1, 1]
  const stops = rgb.map((v) => Math.log2(Math.max(v, 1e-5)))
  for (let pass = 0; pass < 6; pass++) {
    const sum = [0, 0, 0]
    const reach = pass === 0 ? 3 : 0.5
    const [red, green, blue] = gray.map(Math.log2)
    for (let i = 0; i < n; i++) {
      if (light[i] < tones[10] || light[i] > tones[97]) continue
      const g = stops[i * 3 + 1] - green
      const r = stops[i * 3] - red
      const b = stops[i * 3 + 2] - blue
      const off = Math.hypot(r - g, b - g)
      if (off > reach) continue
      const weight = 1 / (rgb[i * 3 + 1] + 0.01)
      for (let c = 0; c < 3; c++) sum[c] += rgb[i * 3 + c] * weight
    }
    if (!(sum[1] > 0)) break
    for (let c = 0; c < 3; c++) gray[c] = sum[c] / sum[1]
  }
  return { width: w, height: h, tone: pack([a1, b1, a2, b2]), haze: pack([a3, b3, a3, b3]), air, tones, gray }
}
