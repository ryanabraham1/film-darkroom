// Following part of a picture from frame to frame: the strongest corners in it, each found again in the next frame
// (Lucas and Kanade, coarse to fine), and the one move, turn and growth that most of them agree on.

export interface Gray { w: number; h: number; data: Float32Array }
export type Move = { x: number; y: number; scale: number; turn: number }

export function halve({ w, h, data }: Gray): Gray {
  const [a, b] = [w >> 1, h >> 1]
  const out = new Float32Array(a * b)
  for (let y = 0; y < b; y++) for (let x = 0; x < a; x++) {
    const i = y * 2 * w + x * 2
    out[y * a + x] = (data[i] + data[i + 1] + data[i + w] + data[i + w + 1]) / 4
  }
  return { w: a, h: b, data: out }
}
export function pyramid(g: Gray, levels = 4): Gray[] {
  const out = [g]
  while (out.length < levels && out[out.length - 1].w > 40 && out[out.length - 1].h > 40) out.push(halve(out[out.length - 1]))
  return out
}

function at({ w, h, data }: Gray, x: number, y: number): number {
  x = Math.min(w - 1.001, Math.max(0, x))
  y = Math.min(h - 1.001, Math.max(0, y))
  const [i, j] = [x | 0, y | 0]
  const [u, v] = [x - i, y - j]
  const p = j * w + i
  return (data[p] * (1 - u) + data[p + 1] * u) * (1 - v) + (data[p + w] * (1 - u) + data[p + w + 1] * u) * v
}

/** The best corners inside `inside`, spread out. */
export function corners(g: Gray, inside: (x: number, y: number) => boolean, most = 90): [number, number][] {
  const found: [number, number, number][] = []
  const step = 3
  for (let y = 5; y < g.h - 5; y += step) for (let x = 5; x < g.w - 5; x += step) {
    if (!inside(x, y)) continue
    let [a, b, c] = [0, 0, 0]
    for (let j = -3; j <= 3; j++) for (let i = -3; i <= 3; i++) {
      const p = (y + j) * g.w + x + i
      const gx = g.data[p + 1] - g.data[p - 1]
      const gy = g.data[p + g.w] - g.data[p - g.w]
      a += gx * gx; b += gx * gy; c += gy * gy
    }
    found.push([(a + c) / 2 - Math.sqrt(((a - c) / 2) ** 2 + b * b), x, y])
  }
  found.sort((p, q) => q[0] - p[0])
  const strong = found.length ? found[0][0] * 0.01 : 0
  const out: [number, number][] = []
  const apart = Math.max(4, Math.sqrt((found.length * step * step) / most) * 0.6)
  for (const [v, x, y] of found) {
    if (v < strong || v < 1e-5 || out.length >= most) break
    if (out.every(([p, q]) => Math.hypot(p - x, q - y) >= apart)) out.push([x, y])
  }
  return out
}

/** Where a point of `a` is in `b`, starting from a guess, or null when it cannot be told. */
export function follow(a: Gray[], b: Gray[], x: number, y: number, guess: [number, number] = [0, 0], r = 7): [number, number] | null {
  let [dx, dy] = [guess[0] / 2 ** a.length, guess[1] / 2 ** a.length]
  let miss = 0
  for (let l = Math.min(a.length, b.length) - 1; l >= 0; l--) {
    dx *= 2; dy *= 2
    if (l === Math.min(a.length, b.length) - 1) { dx = guess[0] / 2 ** l; dy = guess[1] / 2 ** l }
    const [p, q] = [x / 2 ** l, y / 2 ** l]
    const [A, B] = [a[l], b[l]]
    const n = 2 * r + 1
    const [gx, gy, v] = [new Float32Array(n * n), new Float32Array(n * n), new Float32Array(n * n)]
    let [xx, xy, yy] = [0, 0, 0]
    for (let j = -r, i = 0; j <= r; j++) for (let k = -r; k <= r; k++, i++) {
      v[i] = at(A, p + k, q + j)
      gx[i] = (at(A, p + k + 1, q + j) - at(A, p + k - 1, q + j)) / 2
      gy[i] = (at(A, p + k, q + j + 1) - at(A, p + k, q + j - 1)) / 2
      xx += gx[i] ** 2; xy += gx[i] * gy[i]; yy += gy[i] ** 2
    }
    const det = xx * yy - xy * xy
    if (det < 1e-9) { if (l === 0) return null; continue }
    for (let turn = 0; turn < 14; turn++) {
      let [ex, ey] = [0, 0]
      miss = 0
      // The two pictures may differ in brightness as a whole.
      let mean = 0
      const d = new Float32Array(n * n)
      for (let j = -r, i = 0; j <= r; j++) for (let k = -r; k <= r; k++, i++) { d[i] = v[i] - at(B, p + dx + k, q + dy + j); mean += d[i] }
      mean /= n * n
      for (let i = 0; i < n * n; i++) { const e = d[i] - mean; ex += e * gx[i]; ey += e * gy[i]; miss += Math.abs(e) }
      const [ux, uy] = [(yy * ex - xy * ey) / det, (xx * ey - xy * ex) / det]
      dx += ux; dy += uy
      if (ux * ux + uy * uy < 1e-4) break
    }
    miss /= n * n
  }
  const [nx, ny] = [x + dx, y + dy]
  if (!Number.isFinite(nx) || !Number.isFinite(ny) || nx < 0 || ny < 0 || nx >= b[0].w || ny >= b[0].h || miss > 0.09) return null
  return [nx, ny]
}

/** The move that takes `from` to `to` for most pairs. Those that do not agree are left out. */
export function agree(from: [number, number][], to: [number, number][], still = false, trust: (x: number, y: number) => number = () => 1): { m: [number, number, number, number]; kept: number } | null {
  const n = from.length
  if (n < (still ? 1 : 2)) return null
  // [a, b, x, y]: x' = a x - b y + x0, y' = b x + a y + y0
  const fit = (ids: number[]): [number, number, number, number] => {
    let [mx, my, nx, ny] = [0, 0, 0, 0]
    for (const i of ids) { mx += from[i][0]; my += from[i][1]; nx += to[i][0]; ny += to[i][1] }
    mx /= ids.length; my /= ids.length; nx /= ids.length; ny /= ids.length
    let [s, c, d] = [0, 0, 0]
    for (const i of ids) {
      const [x, y, u, v] = [from[i][0] - mx, from[i][1] - my, to[i][0] - nx, to[i][1] - ny]
      s += x * x + y * y; c += x * u + y * v; d += x * v - y * u
    }
    const [a, b] = still || s < 1e-6 ? [1, 0] : [c / s, d / s]
    return [a, b, nx - a * mx + b * my, ny - b * mx - a * my]
  }
  const off = (m: number[], i: number) => Math.hypot(m[0] * from[i][0] - m[1] * from[i][1] + m[2] - to[i][0], m[1] * from[i][0] + m[0] * from[i][1] + m[3] - to[i][1])
  let best: number[] = []
  let most = 0
  const worth = from.map(([x, y]) => trust(x, y))
  let seed = 7
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
  for (let k = 0; k < 120; k++) {
    const pick = still ? [Math.floor(random() * n)] : [Math.floor(random() * n), Math.floor(random() * n)]
    if (!still && pick[0] === pick[1]) continue
    const m = fit(pick)
    const near = from.map((_, i) => i).filter((i) => off(m, i) < 1.2)
    const votes = near.reduce((v, i) => v + worth[i], 0)
    if (votes > most) { most = votes; best = near }
  }
  if (best.length < (still ? 1 : 2)) return null
  return { m: fit(best), kept: most / worth.reduce((a, b) => a + b, 0) }
}

/** One frame to the next, for what is inside `inside`. Where two things there move apart, the more trusted one wins. */
export function step(a: Gray[], b: Gray[], inside: (x: number, y: number) => boolean, guess: [number, number] = [0, 0], trust?: (x: number, y: number) => number): { m: [number, number, number, number]; sure: number } | null {
  const points = corners(a[0], inside)
  const from: [number, number][] = []
  const to: [number, number][] = []
  for (const [x, y] of points) {
    const there = follow(a, b, x, y, guess)
    if (!there) continue
    // A point that does not come back to where it was did not really get there.
    const back = follow(b, a, there[0], there[1], [x - there[0], y - there[1]])
    if (!back || Math.hypot(back[0] - x, back[1] - y) > 0.8) continue
    from.push([x, y])
    to.push(there)
  }
  if (!from.length) return null
  const found = agree(from, to, from.length < 6, trust)
  return found && { m: found.m, sure: (found.kept * from.length) / Math.max(1, points.length) }
}

type Sim = [number, number, number, number]
export const through = ([a, b, x, y]: Sim, p: number, q: number): [number, number] => [a * p - b * q + x, b * p + a * q + y]
/** One move after another. */
export const after = (n: Sim, m: Sim): Sim => [n[0] * m[0] - n[1] * m[1], n[1] * m[0] + n[0] * m[1], n[0] * m[2] - n[1] * m[3] + n[2], n[1] * m[2] + n[0] * m[3] + n[3]]

/**
 * Holds on to what was in the first frame. Going only from each frame to the next, small errors add up; here every
 * frame is also laid against the first one, for as long as enough of it can still be recognized.
 */
export class Anchor {
  private first: Gray[]
  private points: { x: number; y: number; missed: number }[]
  private trust: (x: number, y: number) => number
  private start: number

  constructor(first: Gray[], inside: (x: number, y: number) => boolean, trust: (x: number, y: number) => number) {
    this.first = first
    this.trust = trust
    this.points = corners(first[0], inside, 140).map(([x, y]) => ({ x, y, missed: 0 }))
    this.start = this.points.length
  }

  /** A better idea of the move since the first frame than the one given, or that one when there is none. */
  hold(now: Gray[], guess: Sim): Sim {
    if (this.start < 5) return guess
    const scale = Math.hypot(guess[0], guess[1])
    if (scale < 0.75 || scale > 1.35 || Math.abs(Math.atan2(guess[1], guess[0])) > 0.35) return guess
    const from: [number, number][] = []
    const to: [number, number][] = []
    for (const p of this.points) {
      if (p.missed > 4) continue
      const [u, v] = through(guess, p.x, p.y)
      const there = follow(this.first.slice(0, 2), now.slice(0, 2), p.x, p.y, [u - p.x, v - p.y])
      // One that keeps ending up elsewhere belongs to something else, and is let go for good.
      if (!there || Math.hypot(there[0] - u, there[1] - v) > 3.5) { p.missed++; continue }
      from.push([p.x, p.y])
      to.push(there)
      p.missed = Math.max(0, p.missed - 1)
    }
    if (from.length < Math.max(5, this.start * 0.12)) return guess
    const found = agree(from, to, false, this.trust)
    return found && found.kept > 0.45 ? found.m : guess
  }
}
