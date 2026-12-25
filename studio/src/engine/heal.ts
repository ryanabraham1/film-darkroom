// Healing: the shape of what is painted over, what the shader is told about it, and the search for a place to copy
// from. Places are fractions of the decoded photo, and lengths are in photo heights unless they say otherwise.
import type { Spot } from '../state/edit'

type Shape = Pick<Spot, 'x' | 'y' | 'radius' | 'path'>

/** The points of a retouch on the photo, one after another as x and y. A spot is a stroke of one point. */
export const pathOf = (s: Shape): number[] => (s.path ? s.path.map((v, i) => v + (i % 2 ? s.y : s.x)) : [s.x, s.y])

/** How far a place is from a line through points, all in the same units. */
function away(p: ArrayLike<number>, x: number, y: number): number {
  let least = p.length > 2 ? Infinity : (x - p[0]) ** 2 + (y - p[1]) ** 2
  for (let i = 2; i < p.length; i += 2) {
    const [ax, ay, dx, dy] = [p[i - 2], p[i - 1], p[i] - p[i - 2], p[i + 1] - p[i - 1]]
    const t = Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)))
    least = Math.min(least, (x - ax - t * dx) ** 2 + (y - ay - t * dy) ** 2)
  }
  return Math.sqrt(least)
}

/** A painted line with only the points its shape needs, held to the one nearest its middle. */
export function strokeOf(points: number[], radius: number, aspect: number): { x: number; y: number; path: number[] } {
  const keep = new Set([0, points.length - 2])
  const slack = radius * 0.08
  const parts = [[0, points.length - 2]]
  while (parts.length) {
    const [a, b] = parts.pop()!
    const line = [points[a] * aspect, points[a + 1], points[b] * aspect, points[b + 1]]
    let [far, at] = [slack, -1]
    for (let i = a + 2; i < b; i += 2) {
      const d = away(line, points[i] * aspect, points[i + 1])
      if (d > far) [far, at] = [d, i]
    }
    if (at > 0) { keep.add(at); parts.push([a, at], [at, b]) }
  }
  const p = [...keep].sort((a, b) => a - b).flatMap((i) => [points[i], points[i + 1]])
  const lengths = [0]
  for (let i = 2; i < p.length; i += 2) lengths.push(lengths[lengths.length - 1] + Math.hypot((p[i] - p[i - 2]) * aspect, p[i + 1] - p[i - 1]))
  const half = lengths[lengths.length - 1] / 2
  const n = Math.max(1, lengths.findIndex((v) => v >= half))
  const t = lengths.length > 1 && half > 0 ? (half - lengths[n - 1]) / (lengths[n] - lengths[n - 1]) : 0
  const on = (c: number) => (p.length > 2 ? p[n * 2 - 2 + c] + (p[n * 2 + c] - p[n * 2 - 2 + c]) * t : p[c])
  const [x, y] = [on(0), on(1)]
  return { x, y, path: p.map((v, i) => Math.round((v - (i % 2 ? y : x)) * 1e6) / 1e6) }
}

// --- For the shader -----------------------------------------------------------------------------------------------

/** Numbers each retouch has in front, before the points of its line and of the ring around it. */
export const SPOT_STRIDE = 16
/** A painted stroke takes its light from the ring this far out, in radii, and no further along it than REACH. */
const OUT = 1.08
const REACH = 6

/** Points all around a stroke, relative to its middle as its path is, in photo heights. */
function around(path: number[], radius: number, aspect: number): number[] {
  const p = path.map((v, i) => (i % 2 ? v : v * aspect))
  const r = radius * OUT
  const gap = radius * 0.45
  const ring: number[] = []
  const near = new Map<string, number[]>()
  const put = (x: number, y: number) => {
    if (away(p, x, y) < r * 0.999) return
    const [cx, cy] = [Math.floor(x / gap), Math.floor(y / gap)]
    for (let j = -1; j < 2; j++) for (let i = -1; i < 2; i++) {
      const others = near.get(`${cx + i} ${cy + j}`) ?? []
      for (let k = 0; k < others.length; k += 2) if (Math.hypot(others[k] - x, others[k + 1] - y) < gap * 0.6) return
    }
    ring.push(x, y)
    const cell = near.get(`${cx} ${cy}`)
    if (cell) cell.push(x, y)
    else near.set(`${cx} ${cy}`, [x, y])
  }
  for (let i = 2; i < p.length; i += 2) {
    const [dx, dy] = [p[i] - p[i - 2], p[i + 1] - p[i - 1]]
    const long = Math.hypot(dx, dy)
    if (!long) continue
    const n = Math.max(1, Math.round(long / gap))
    for (let k = 0; k <= n; k++) for (const side of [r, -r]) put(p[i - 2] + (dx * k) / n - (dy / long) * side, p[i - 1] + (dy * k) / n + (dx / long) * side)
  }
  for (let i = 0; i < p.length; i += 2) for (let k = 0; k < 20; k++) put(p[i] + r * Math.cos(k * 0.314159265), p[i + 1] + r * Math.sin(k * 0.314159265))
  return ring
}
const rings = new WeakMap<number[], { key: string; ring: number[] }>()
function ringOf(path: number[], radius: number, aspect: number) {
  const key = `${radius} ${aspect}`
  const had = rings.get(path)
  if (had?.key === key) return had.ring
  const ring = around(path, radius, aspect)
  rings.set(path, { key, ring })
  return ring
}

/** Everything the shader needs to know of the retouches of a photo `height` pixels high. */
export function packSpots(spots: Spot[], aspect: number, height: number): Float32Array<ArrayBuffer> {
  const tail: number[] = []
  const base = spots.length * SPOT_STRIDE
  const lines = spots.map((s) => pathOf(s).map((v, i) => (i % 2 ? v : v * aspect)))
  const heads = spots.flatMap((s, n) => {
    const line = pathOf(s)
    const [ox, oy] = [s.sx - s.x, s.sy - s.y]
    let ring: number[] = []
    if (s.mode === 'heal' && s.path) {
      const inside = (x: number, y: number) => x >= 0 && y >= 0 && x <= 1 && y <= 1
      const all = ringOf(s.path, s.radius, aspect)
      const on: number[] = []
      const clear: number[] = []
      for (let i = 0; i < all.length; i += 2) {
        const [x, y] = [s.x + all[i] / aspect, s.y + all[i + 1]]
        if (!inside(x, y) || !inside(x + ox, y + oy)) continue
        on.push(x, y)
        // What another retouch covers is as bad a guide to the light here as what this one does.
        if (!spots.some((o, m) => m !== n && o.opacity > 0 && away(lines[m], x * aspect, y) < o.radius)) clear.push(x, y)
      }
      ring = clear.length >= 12 ? clear : on
    } else if (s.mode === 'heal') {
      for (let k = 0; k < 20; k++) ring.push(s.x + (s.radius * Math.cos(k * 0.314159265)) / aspect, s.y + s.radius * Math.sin(k * 0.314159265))
    }
    const at = base + tail.length
    for (const v of line) tail.push(v)
    for (const v of ring) tail.push(v)
    const [xs, ys] = [line.filter((_, i) => !(i % 2)), line.filter((_, i) => i % 2)]
    const low = (v: number[]) => v.reduce((a, b) => Math.min(a, b))
    const high = (v: number[]) => v.reduce((a, b) => Math.max(a, b))
    return [
      ox, oy, s.radius, s.feather / 100, s.opacity / 100, s.mode === 'heal' ? 1 : 0, at, line.length / 2, at + line.length, ring.length / 2,
      // Spots from before there were strokes stay exactly as they were: the ring read as finely as the photo, all of it.
      s.path ? 1 / (REACH * REACH + 0.01) : 0, s.path ? Math.max(0, Math.log2(s.radius * height * 0.25)) : 0,
      low(xs) - s.radius / aspect, low(ys) - s.radius, high(xs) + s.radius / aspect, high(ys) + s.radius,
    ]
  })
  return Float32Array.from([...heads, ...tail, 0])
}

// --- Where to copy from -------------------------------------------------------------------------------------------

/** Part of the photo at 1 / 2^level of its size: `width` by `height` in all, with `x`, `y`, `w`, `h` of it in `rgb`, as linear light. */
export interface Piece { level: number; width: number; height: number; x: number; y: number; w: number; h: number; rgb: Float32Array }
export type Area = [number, number, number, number]
export type ReadPiece = (level: number, area: Area) => Promise<Piece>

interface Place { x: number; y: number }
interface Size { width: number; height: number }

/** As even steps to the eye, about one in the middle of what is around the stroke. */
function toned(piece: Piece, scale: number) {
  const n = piece.w * piece.h
  const rgb = new Float32Array(n * 3)
  for (let i = 0; i < n * 3; i++) rgb[i] = Math.cbrt(Math.max(0, piece.rgb[i])) * scale
  const rough = new Float32Array(n)
  for (let y = 0, i = 0; y < piece.h; y++) for (let x = 0; x < piece.w; x++, i++) {
    const [a, b] = [x + 1 < piece.w ? i + 1 : i, y + 1 < piece.h ? i + piece.w : i]
    rough[i] = Math.abs(rgb[a * 3 + 1] - rgb[i * 3 + 1]) + Math.abs(rgb[b * 3 + 1] - rgb[i * 3 + 1])
  }
  return { rgb, rough }
}

/** Distances from a stroke in its own radii, over a piece, as far as `reach`. */
function field(s: Shape, p: Piece, reach: number): Float32Array {
  const out = new Float32Array(p.w * p.h).fill(Infinity)
  const r = s.radius * p.height
  const line = pathOf(s).map((v, i) => (i % 2 ? v * p.height - p.y - 0.5 : v * p.width - p.x - 0.5))
  if (line.length === 2) line.push(line[0], line[1])
  for (let i = 2; i < line.length; i += 2) {
    const [ax, ay, bx, by] = [line[i - 2], line[i - 1], line[i], line[i + 1]]
    // In short parts, so that a long slanting line does not have all of the piece looked through.
    const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / (r * 4)))
    for (let k = 0; k < n; k++) {
      const part = [ax + ((bx - ax) * k) / n, ay + ((by - ay) * k) / n, ax + ((bx - ax) * (k + 1)) / n, ay + ((by - ay) * (k + 1)) / n]
      const [x0, x1] = [Math.max(0, Math.floor(Math.min(part[0], part[2]) - r * reach)), Math.min(p.w - 1, Math.ceil(Math.max(part[0], part[2]) + r * reach))]
      const [y0, y1] = [Math.max(0, Math.floor(Math.min(part[1], part[3]) - r * reach)), Math.min(p.h - 1, Math.ceil(Math.max(part[1], part[3]) + r * reach))]
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const d = away(part, x, y) / r
        if (d < out[y * p.w + x]) out[y * p.w + x] = d
      }
    }
  }
  return out
}

/** At most `most` of them, evenly but not in a pattern. */
function some(list: number[], most: number): number[] {
  if (list.length <= most) return list
  const step = list.length / most
  return Array.from({ length: most }, (_, i) => list[Math.floor((i + ((i * 0.618034) % 1)) * step)] ?? list[list.length - 1])
}

const DIFFERENT = 0.04

/** Judges copying from (dx, dy) pixels away on one piece. Lower is better. */
function judge(spot: Spot, others: Spot[], p: Piece, far: number) {
  const own = field(spot, p, 2.2)
  const around: number[] = []
  let inside: number[] = []
  const taken = new Uint8Array(p.w * p.h)
  for (const o of others) {
    const d = field(o, p, 1.1)
    for (let i = 0; i < d.length; i++) if (d[i] < 1.1) taken[i] = 1
  }
  for (let i = 0; i < own.length; i++) {
    if (own[i] < 1) inside.push(i)
    else if (own[i] > 1.08 && own[i] < 2 && !taken[i]) around.push(i)
    if (own[i] < 1.08) taken[i] = 1
  }
  inside = some(inside, 350)
  const band = some(around, 450)
  let light = 0
  for (const i of band) light += Math.cbrt(Math.max(0, p.rgb[i * 3 + 1]))
  const { rgb, rough } = toned(p, 1 / Math.max(1e-3, light / Math.max(1, band.length)))

  let roughness = 0
  const mean = [0, 0, 0]
  for (const i of band) { roughness += rough[i] / band.length; for (let c = 0; c < 3; c++) mean[c] += rgb[i * 3 + c] / band.length }
  let spread = 0
  for (const i of band) for (let c = 0; c < 3; c++) spread += (rgb[i * 3 + c] - mean[c]) ** 2 / band.length
  const [inX, inY] = [inside.map((i) => i % p.w), inside.map((i) => Math.floor(i / p.w))]
  const [bandX, bandY] = [band.map((i) => i % p.w), band.map((i) => Math.floor(i / p.w))]
  const heal = spot.mode === 'heal'
  const diffs = new Float32Array(band.length * 3)

  return (dx: number, dy: number): number => {
    let [off, covered] = [0, 0]
    // Of the part copied: its spread and roughness, which tell of other things lying in it.
    let [r1, g1, b1, r2, rough1, n] = [0, 0, 0, 0, 0, 0]
    for (let k = 0; k < inside.length; k++) {
      const [x, y] = [inX[k] + dx, inY[k] + dy]
      if (x < 0 || y < 0 || x >= p.w || y >= p.h) { off++; continue }
      const j = y * p.w + x
      if (taken[j]) covered++
      const [r, g, b] = [rgb[j * 3], rgb[j * 3 + 1], rgb[j * 3 + 2]]
      r1 += r; g1 += g; b1 += b; r2 += r * r + g * g + b * b
      rough1 += rough[j]; n++
    }
    let cost = (off * 100 + covered * 10) / Math.max(1, inside.length)
    if (cost > 2 || !n) return cost + 10
    // What surrounds both must agree, up to a difference in light that healing evens out.
    let m = 0
    const shift = [0, 0, 0]
    let [s1, s2, t1, u1] = [0, 0, 0, 0]
    for (let k = 0; k < band.length; k++) {
      const [x, y] = [bandX[k] + dx, bandY[k] + dy]
      if (x < 0 || y < 0 || x >= p.w || y >= p.h) continue
      const [i, j] = [band[k], y * p.w + x]
      if (taken[j]) continue
      for (let c = 0; c < 3; c++) shift[c] += diffs[m * 3 + c] = rgb[j * 3 + c] - rgb[i * 3 + c]
      s1 += rgb[j * 3]; t1 += rgb[j * 3 + 1]; u1 += rgb[j * 3 + 2]
      s2 += rgb[j * 3] ** 2 + rgb[j * 3 + 1] ** 2 + rgb[j * 3 + 2] ** 2
      m++
    }
    if (band.length) cost += 0.05 * (1 - m / band.length)
    if (m) {
      let apart = 0
      for (let k = 0; k < m; k++) {
        const d = (diffs[k * 3] - shift[0] / m) ** 2 + (diffs[k * 3 + 1] - shift[1] / m) ** 2 + (diffs[k * 3 + 2] - shift[2] / m) ** 2
        apart += Math.min(d, DIFFERENT)
      }
      cost += apart / m + (heal ? 0.15 : 1) * (shift[0] ** 2 + shift[1] ** 2 + shift[2] ** 2) / (m * m)
      const within = r2 / n - (r1 * r1 + g1 * g1 + b1 * b1) / (n * n)
      const outside = s2 / m - (s1 * s1 + t1 * t1 + u1 * u1) / (m * m)
      cost += 2 * Math.max(0, within - outside * 1.1) + (rough1 / n - roughness) ** 2
    }
    // Nearby is more likely to be the same thing in the same light.
    return cost + (2e-4 + 0.08 * Math.min(spread, DIFFERENT)) * (Math.hypot(dx, dy) / far)
  }
}

/** Pixels on the longest way a search may read at once: enough for a line right across a photo. */
const MOST = 1.5e6

/**
 * Finds the place that a retouch had best be copied from: one whose surroundings continue those of the stroke, that is
 * as smooth or rough, holds nothing else, and is not itself covered. `not` are offsets that have been turned down.
 */
export async function findSource(spot: Spot, others: Spot[], photo: Size, read: ReadPiece, not: Place[] = []): Promise<Place> {
  const aspect = photo.width / photo.height
  const line = pathOf(spot)
  const [xs, ys] = [line.filter((_, i) => !(i % 2)), line.filter((_, i) => i % 2)]
  const { radius } = spot
  const box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
  const thin = Math.min((box[2] - box[0]) * aspect, box[3] - box[1]) + 2 * radius
  // Far enough to get clear of the stroke, and to have a choice.
  const far = Math.max(Math.min(12 * radius, 0.4), 0.06, thin * 1.7)
  const clip = (a: number[]) => a.map((v) => Math.min(1, Math.max(0, v))) as Area
  const wide = (by: number, dx = 0, dy = 0) => clip([
    Math.min(box[0], box[0] + dx) - by / aspect, Math.min(box[1], box[1] + dy) - by, Math.max(box[2], box[2] + dx) + by / aspect, Math.max(box[3], box[3] + dy) + by,
  ])
  const levelFor = (r: number, [x0, y0, x1, y1]: Area) => Math.max(0,
    Math.ceil(Math.log2((radius * photo.height) / r)), Math.ceil(Math.log2(((x1 - x0) * photo.width * (y1 - y0) * photo.height) / MOST) / 2))
  const room = wide(far + 2.2 * radius)
  let piece = await read(levelFor(8, room), room)
  let cost = judge(spot, others, piece, far * piece.height)
  let r = radius * piece.height
  const banned = (dx: number, dy: number) => not.some((o) => Math.hypot(dx / piece.height - o.x * aspect, dy / piece.height - o.y) < Math.max(1.5 * radius, 0.35 * thin))

  // Everywhere coarsely, then closer about the best few.
  const step = Math.max(1, Math.round(r / 2))
  const most = Math.ceil(far * piece.height)
  const found: { dx: number; dy: number; v: number }[] = []
  for (let dy = -most; dy <= most; dy += step) for (let dx = -most; dx <= most; dx += step) {
    if (dx * dx + dy * dy > most * most || dx * dx + dy * dy < r * r || banned(dx, dy)) continue
    found.push({ dx, dy, v: cost(dx, dy) })
  }
  if (!found.length) return { x: Math.min(...xs) > 1 - Math.max(...xs) ? -(2.6 * radius) / aspect : (2.6 * radius) / aspect, y: 0 }
  found.sort((a, b) => a.v - b.v)
  const best: typeof found = []
  for (const f of found) {
    if (best.length === 8) break
    if (best.every((b) => Math.hypot(b.dx - f.dx, b.dy - f.dy) > r)) best.push(f)
  }
  const closer = (from: { dx: number; dy: number }, by: number) => {
    let top = { ...from, v: Infinity }
    for (let dy = from.dy - by; dy <= from.dy + by; dy++) for (let dx = from.dx - by; dx <= from.dx + by; dx++) {
      const v = cost(dx, dy)
      if (v < top.v) top = { dx, dy, v }
    }
    return top
  }
  let to = best.map((b) => closer(b, step - 1)).reduce((a, b) => (b.v < a.v ? b : a))
  // And finer, so that edges running through meet to the pixel.
  while (piece.level > 0) {
    const [dx, dy] = [to.dx / piece.width, to.dy / piece.height]
    const area = wide(2.3 * radius, dx, dy)
    const level = Math.max(piece.level - 2, levelFor(64, area))
    if (level >= piece.level) break
    const by = 2 ** (piece.level - level)
    piece = await read(level, area)
    r = radius * piece.height
    cost = judge(spot, others, piece, far * piece.height)
    to = closer({ dx: Math.round(dx * piece.width), dy: Math.round(dy * piece.height) }, by)
  }
  // By whole pixels of the photo, so that what is copied stays as sharp as it was.
  return { x: Math.round((to.dx / piece.width) * photo.width) / photo.width, y: Math.round((to.dy / piece.height) * photo.height) / photo.height }
}
