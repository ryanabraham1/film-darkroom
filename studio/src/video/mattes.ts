// From what a network says of each frame to masks fit to cut with: put on the picture's own edges, and held steady from
// one frame to the next by laying the frames around each over it where the subject has moved to.
import { agree, corners, follow, pyramid, through, type Gray } from './track'

type Floats = Float32Array<ArrayBuffer>

/** Values on one grid read on another. */
export function resize(v: Float32Array, w: number, h: number, W: number, H: number): Floats {
  const out = new Float32Array(W * H)
  for (let y = 0; y < H; y++) {
    const sy = Math.min(h - 1, Math.max(0, ((y + 0.5) * h) / H - 0.5))
    const y0 = Math.floor(sy); const y1 = Math.min(h - 1, y0 + 1); const t = sy - y0
    for (let x = 0; x < W; x++) {
      const sx = Math.min(w - 1, Math.max(0, ((x + 0.5) * w) / W - 0.5))
      const x0 = Math.floor(sx); const x1 = Math.min(w - 1, x0 + 1); const s = sx - x0
      out[y * W + x] = (v[y0 * w + x0] * (1 - s) + v[y0 * w + x1] * s) * (1 - t) + (v[y1 * w + x0] * (1 - s) + v[y1 * w + x1] * s) * t
    }
  }
  return out
}

/** The mean of the square around each place. */
export function boxed(v: Float32Array, w: number, h: number, r: number): Floats {
  const mid = new Float32Array(w * h)
  const out = new Float32Array(w * h)
  for (let y = 0; y < h; y++) {
    let sum = 0
    for (let x = -r; x < w; x++) {
      if (x + r < w) sum += v[y * w + x + r]
      if (x - r - 1 >= 0) sum -= v[y * w + x - r - 1]
      if (x >= 0) mid[y * w + x] = sum / (Math.min(w - 1, x + r) - Math.max(0, x - r) + 1)
    }
  }
  for (let x = 0; x < w; x++) {
    let sum = 0
    for (let y = -r; y < h; y++) {
      if (y + r < h) sum += mid[(y + r) * w + x]
      if (y - r - 1 >= 0) sum -= mid[(y - r - 1) * w + x]
      if (y >= 0) out[y * w + x] = sum / (Math.min(h - 1, y + r) - Math.max(0, y - r) + 1)
    }
  }
  return out
}

/** Pulls a rough mask onto the edges of the picture under it (a guided filter, He et al.). */
export function onEdges(mask: Float32Array, g: Float32Array, w: number, h: number, r = Math.max(2, Math.round(h / 90)), least = 4e-4, hard = 1.35): Floats {
  const times = (a: Float32Array, b: Float32Array) => { const o = new Float32Array(a.length); for (let i = 0; i < o.length; i++) o[i] = a[i] * b[i]; return o }
  const [mg, mm, gg, gm] = [g, mask, times(g, g), times(g, mask)].map((v) => boxed(v, w, h, r))
  const a = new Float32Array(w * h)
  const b = new Float32Array(w * h)
  for (let i = 0; i < a.length; i++) {
    a[i] = (gm[i] - mg[i] * mm[i]) / (gg[i] - mg[i] * mg[i] + least)
    b[i] = mm[i] - a[i] * mg[i]
  }
  const [ma, mb] = [boxed(a, w, h, r), boxed(b, w, h, r)]
  const out = new Float32Array(w * h)
  for (let i = 0; i < out.length; i++) { const x = (ma[i] * g[i] + mb[i] - 0.5) * hard + 0.5; out[i] = x < 0 ? 0 : x > 1 ? 1 : x }
  return out
}

export const FAR = 5
/** How unsure the network is of where the line runs, in pixels: the middle value along it. */
function vague(field: Float32Array, w: number, h: number): number {
  const all: number[] = []
  for (let y = 2; y < h - 2; y++) for (let x = 2; x < w - 2; x++) {
    const i = y * w + x
    if (field[i] <= 0 || (field[i - 1] > 0 && field[i + 1] > 0 && field[i - w] > 0 && field[i + w] > 0)) continue
    all.push(4 / Math.max(0.05, Math.hypot(field[i + 2] - field[i - 2], field[i + 2 * w] - field[i - 2 * w])))
  }
  return all.sort((a, b) => a - b)[all.length >> 1] ?? 0
}
/** How far each place lies inside the line where a field crosses zero, in pixels, up to FAR either way. */
export function depth(field: Float32Array, w: number, h: number): Floats {
  const out = new Float32Array(w * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x
    const gx = (field[y * w + Math.min(w - 1, x + 2)] - field[y * w + Math.max(0, x - 2)]) / 4
    const gy = (field[Math.min(h - 1, y + 2) * w + x] - field[Math.max(0, y - 2) * w + x]) / 4
    const d = field[i] / Math.max(0.02, Math.hypot(gx, gy))
    out[i] = d < -FAR ? -FAR : d > FAR ? FAR : d
  }
  return out
}

/** For every place of `to` that belongs to the subject, how far off the same place of it is in `from`. Null when that cannot be told. */
export function drift(to: Frame, from: Frame): { x: Floats; y: Floats } | null {
  const { w, h } = to
  if (!to.area || !from.area) return null
  const shift = [from.x - to.x, from.y - to.y] as [number, number]
  const a: [number, number][] = []
  const b: [number, number][] = []
  for (const [x, y] of corners(to.gray[0], (p, q) => to.deep[q * w + p] > 2, 70)) {
    const there = follow(to.gray, from.gray, x, y, shift)
    if (!there) continue
    const back = follow(from.gray, to.gray, there[0], there[1], [x - there[0], y - there[1]])
    if (!back || Math.hypot(back[0] - x, back[1] - y) > 1) continue
    a.push([x, y])
    b.push(there)
  }
  if (a.length < 4) return null
  const whole = agree(a, b)
  if (!whole) return null
  // What bends does not move as one: around each point, the way that point went counts most.
  const rest = a.map(([x, y], i) => { const [u, v] = through(whole.m, x, y); return [b[i][0] - u, b[i][1] - v] })
  const near = a.map((_, i) => i).filter((i) => Math.hypot(rest[i][0], rest[i][1]) < (to.soft ? 40 : 12))
  const cell = 8
  const [gw, gh] = [Math.ceil(w / cell) + 1, Math.ceil(h / cell) + 1]
  const [gx, gy] = [new Float32Array(gw * gh), new Float32Array(gw * gh)]
  for (let j = 0; j < gh; j++) for (let k = 0; k < gw; k++) {
    const [px, py] = [k * cell, j * cell]
    let [sx, sy, n] = [0, 0, 0.3]
    for (const i of near) { const c = Math.exp(-((a[i][0] - px) ** 2 + (a[i][1] - py) ** 2) / 1200); sx += rest[i][0] * c; sy += rest[i][1] * c; n += c }
    const [u, v] = through(whole.m, px, py)
    gx[j * gw + k] = u - px + sx / n
    gy[j * gw + k] = v - py + sy / n
  }
  const [x, y] = [new Float32Array(w * h), new Float32Array(w * h)]
  for (let q = 0; q < h; q++) for (let p = 0; p < w; p++) {
    const [k, j] = [Math.floor(p / cell), Math.floor(q / cell)]
    const [s, t] = [p / cell - k, q / cell - j]
    const i = j * gw + k
    const mix = (g: Floats) => (g[i] * (1 - s) + g[i + 1] * s) * (1 - t) + (g[i + gw] * (1 - s) + g[i + gw + 1] * s) * t
    x[q * w + p] = mix(gx)
    y[q * w + p] = mix(gy)
  }
  return { x, y }
}

export interface Frame {
  i: number
  w: number
  h: number
  gray: Gray[]
  deep: Floats
  /** Coverage as the network gave it, where its soft places mean something, as in hair. */
  soft: Float32Array | null
  area: number
  x: number
  y: number
  vague: number
}
/** `field`: over zero where the subject is, w by h, or with `soft` its coverage. `gray`: the picture's brightness, likewise. */
export function frameOf(i: number, field: Float32Array, gray: Float32Array, w: number, h: number, soft = false): Frame {
  const deep = depth(soft ? field.map((v) => v - 0.5) : field, w, h)
  let [area, x, y] = [0, 0, 0]
  for (let k = 0; k < deep.length; k++) if (deep[k] > 0) { area++; x += k % w; y += Math.floor(k / w) }
  return { i, w, h, gray: pyramid({ w, h, data: gray }, 5), deep, soft: soft ? field : null, area, x: x / Math.max(1, area), y: y / Math.max(1, area), vague: soft ? 0 : vague(field, w, h) }
}

/** The mask of a frame, evened out with those of its neighbors wherever they say much the same of the subject. */
export function evened(now: Frame, around: Frame[]): Floats {
  const { w, h } = now
  const own = (f: Frame) => f.soft ?? f.deep
  // Pixels of depth, or parts of coverage.
  const apart = now.soft ? 0.25 : 1.5
  const base = own(now)
  const laid: Floats[] = []
  for (const other of around) {
    const way = drift(now, other)
    if (!way) continue
    const from = own(other)
    const v = new Float32Array(w * h).fill(NaN)
    for (let i = 0; i < v.length; i++) {
      if (!now.soft && Math.abs(base[i]) >= FAR) continue
      const x = (i % w) + way.x[i]
      const y = Math.floor(i / w) + way.y[i]
      if (x < 0 || y < 0 || x > w - 1.01 || y > h - 1.01) continue
      const [p, q] = [Math.floor(x), Math.floor(y)]
      const [s, t] = [x - p, y - q]
      const k = q * w + p
      v[i] = (from[k] * (1 - s) + from[k + 1] * s) * (1 - t) + (from[k + w] * (1 - s) + from[k + w + 1] * s) * t
    }
    laid.push(v)
  }
  const out = new Float32Array(w * h)
  for (let i = 0; i < out.length; i++) {
    let [sum, n] = [base[i], 1]
    for (const v of laid) if (v[i] === v[i]) { const c = Math.exp(-(((v[i] - base[i]) / apart) ** 2)); sum += v[i] * c; n += c }
    out[i] = sum / n
    // A part that is there before and after, but not now, was only missed; and the other way around.
    if (now.soft && laid.length > 1 && Math.abs(laid[0][i] - laid[1][i]) < 0.2) {
      const mean = (laid[0][i] + laid[1][i]) / 2
      if (Math.abs(mean - base[i]) > 0.4) out[i] = mean
    }
  }
  return out
}

/** How wide the edge of a frame is: a pixel to either side, and more where it moves fast enough to be blurred and the network is vague about it. */
export function softness(now: Frame, around: Frame[]): number {
  const speed = Math.max(0, ...around.filter((f) => f.area).map((f) => Math.hypot(f.x - now.x, f.y - now.y)))
  return 1 + Math.min(3, Math.max(0, now.vague - 0.45) * 5) * Math.min(1, Math.max(0, speed - 4) / 8)
}

export function finished(now: Frame, around: Frame[]): Floats {
  const { w, h } = now
  if (!now.area && !now.soft) return new Float32Array(w * h)
  const v = evened(now, around)
  if (now.soft) return v
  const wide = softness(now, around)
  for (let i = 0; i < v.length; i++) v[i] = Math.min(1, Math.max(0, 0.5 + v[i] / (2 * wide)))
  if (wide < 1.05) return v
  // The picture shows best how far a blur reaches. On sharp edges it would only add its own unrest.
  const drawn = onEdges(v, now.gray[0].data, w, h)
  const part = Math.min(1, (wide - 1) / 2)
  for (let i = 0; i < v.length; i++) v[i] += (drawn[i] - v[i]) * part
  return v
}

/** Takes frames one after another, and gives each back finished once the one after it is known. */
export class Steady {
  private last: Frame[] = []
  private open = false
  /** `shown`: false for a frame that is only there for the next one to be laid against. */
  add(frame: Frame, shown = true): { i: number; mask: Floats }[] {
    const ready = shown ? this.end(frame) : []
    this.last = [...this.last.slice(-1), frame]
    this.open = shown
    return ready
  }
  /** The one still waiting. */
  end(next?: Frame): { i: number; mask: Floats }[] {
    const now = this.last[this.last.length - 1]
    if (!now || !this.open) return []
    this.open = false
    return [{ i: now.i, mask: finished(now, [...this.last.slice(0, -1), ...(next ? [next] : [])]) }]
  }
}

/** The place deepest inside a mask, and away from another place, from 0 to 1 across the picture. */
export function inmost(mask: Uint8Array, w: number, h: number, away?: [number, number]): [number, number] | null {
  const d = new Float32Array(w * h)
  const at = (x: number, y: number) => (x < 0 || y < 0 || x >= w || y >= h ? 0 : d[y * w + x])
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (mask[y * w + x] > 127) d[y * w + x] = Math.min(at(x - 1, y) + 1, at(x, y - 1) + 1, at(x - 1, y - 1) + 1.4, at(x + 1, y - 1) + 1.4)
  let best = -1
  let most = 0
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
    const i = y * w + x
    if (!d[i]) continue
    d[i] = Math.min(d[i], at(x + 1, y) + 1, at(x, y + 1) + 1, at(x + 1, y + 1) + 1.4, at(x - 1, y + 1) + 1.4)
    const v = away ? Math.min(d[i], Math.hypot(x - away[0] * w, y - away[1] * h) / 3) : d[i]
    if (v > most) { most = v; best = i }
  }
  return best < 0 ? null : [((best % w) + 0.5) / w, (Math.floor(best / w) + 0.5) / h]
}
