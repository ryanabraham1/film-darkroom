// The arithmetic of attaching one thing to another that moves: where it goes, and the fewest keys that say so.
import type { Point } from '../state/edit'
import type { Key } from './model'

/** Something to hold on to, on the frame in pixels: where it is, and an arrow that turns and grows with it. */
export interface Hook { x: number; y: number; ax: number; ay: number }
export interface Place { x: number; y: number; scale: number; rotate: number }

/** Where a clip placed like `rest` when the hook was at `from` goes for each of `hooks`, as if stuck to it. */
export function ride(rest: Place, from: Hook, hooks: Hook[], w: number, h: number, o: { scale: boolean; turn: boolean }): Place[] {
  const [dx, dy] = [w * (0.5 + rest.x / 100) - from.x, h * (0.5 + rest.y / 100) - from.y]
  const long = Math.hypot(from.ax, from.ay) || 1
  const first = Math.atan2(from.ay, from.ax)
  let last = 0
  // Turns are counted on from the hook's own frame both ways, so that none jumps by a whole circle.
  const turns = hooks.map((k) => { const a = Math.atan2(k.ay, k.ax) - first; last += Math.atan2(Math.sin(a - last), Math.cos(a - last)); return last })
  const near = turns[Math.max(0, hooks.indexOf(from))] ?? 0
  const off = Math.round(near / (2 * Math.PI)) * 2 * Math.PI
  return hooks.map((k, i) => {
    const s = o.scale ? Math.hypot(k.ax, k.ay) / long : 1
    const r = o.turn ? turns[i] - off : 0
    return {
      x: ((k.x + s * (dx * Math.cos(r) - dy * Math.sin(r))) / w - 0.5) * 100, y: ((k.y + s * (dx * Math.sin(r) + dy * Math.cos(r))) / h - 0.5) * 100,
      scale: rest.scale * s, rotate: rest.rotate + (r * 180) / Math.PI,
    }
  })
}

/** Leaves out the keys that a straight line between the others already passes through, to within `slack`. */
export function thin(points: [number, number][], slack: number): Key[] {
  const keep = new Set([0, points.length - 1])
  const parts: [number, number][] = [[0, points.length - 1]]
  while (parts.length) {
    const [a, b] = parts.pop()!
    let [worst, at] = [slack, -1]
    for (let i = a + 1; i < b; i++) {
      const u = (points[i][0] - points[a][0]) / (points[b][0] - points[a][0])
      const miss = Math.abs(points[a][1] + (points[b][1] - points[a][1]) * u - points[i][1])
      if (miss > worst) [worst, at] = [miss, i]
    }
    if (at >= 0) { keep.add(at); parts.push([a, at], [at, b]) }
  }
  return [...keep].sort((a, b) => a - b).map((i) => ({ t: points[i][0], v: points[i][1], ease: 'linear' }))
}

/** The middle of what a mask shows, from 0 to 1 both ways, or null when it shows next to nothing. */
export function middleOf(mask: Uint8Array, w: number, h: number): Point | null {
  let [sum, x, y] = [0, 0, 0]
  for (let j = 0, i = 0; j < h; j++) for (let k = 0; k < w; k++, i++) { const v = mask[i]; sum += v; x += v * k; y += v * j }
  return sum < 255 * w * h * 0.0003 ? null : [(x / sum + 0.5) / w, (y / sum + 0.5) / h]
}

/** Fills in the moments nothing was found at, and evens out the small differences between frames. */
export function even(points: (Point | null)[], sigma: number): Point[] | null {
  const known = points.flatMap((p, i) => (p ? [i] : []))
  if (!known.length) return null
  let k = 0
  const full = points.map((p, i): Point => {
    if (p) return p
    while (k < known.length - 1 && known[k + 1] < i) k++
    const [a, b] = [known[k], known[Math.min(k + 1, known.length - 1)]]
    if (i <= a || a === b) return points[a]!
    const u = Math.min(1, (i - a) / (b - a))
    return [points[a]![0] + (points[b]![0] - points[a]![0]) * u, points[a]![1] + (points[b]![1] - points[a]![1]) * u]
  })
  const n = Math.ceil(sigma * 2.5)
  return full.map((_, i) => {
    // As far on one side as on the other, so that neither end is pulled inward.
    const r = Math.min(n, i, full.length - 1 - i)
    let [sum, x, y] = [0, 0, 0]
    for (let d = -r; d <= r; d++) { const g = Math.exp(-0.5 * (d / sigma) ** 2); sum += g; x += g * full[i + d][0]; y += g * full[i + d][1] }
    return [x / sum, y / sum]
  })
}
