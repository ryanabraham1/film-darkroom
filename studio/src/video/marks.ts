// Tracking marks: boxes that hold on to the bright, dark or moving parts of a clip, with their places written beside
// them and arcs from one to the next. They are found once and kept; how they look can be changed after.
import * as db from '../state/db'
import type { Marks } from './model'
import type { Gray } from './track'

export type Find = 'bright' | 'dark' | 'moving'
/** A box: which one it is, then its left, top, right and bottom, from 0 to 1. */
export type Box = [number, number, number, number, number]
/** The boxes on every frame of the timeline from the start of the clip. */
export interface Found { frames: Box[][] }

const kept = new Map<string, Promise<Found | null>>()
export const foundOf = (id: string) => {
  let f = kept.get(id)
  if (!f) kept.set(id, (f = db.read<Found>('settings', `video:marks:${id}`).then((v) => v ?? null)))
  return f
}
export async function keepFound(id: string, found: Found) {
  kept.set(id, Promise.resolve(found))
  await db.write('settings', `video:marks:${id}`, found)
}

/** How far each pixel is toward being marked. */
export function strength(now: Gray, before: Gray | null, find: Find): Float32Array {
  if (find === 'bright') return now.data
  return now.data.map((v, i) => (find === 'dark' ? 1 - v : before ? Math.abs(v - before.data[i]) : 0))
}
/** The level that `part` of the values are above, but never one that picks up mere noise. */
export function levelOf(values: Float32Array[], part: number, least: number): number {
  const bins = new Uint32Array(1024)
  let n = 0
  for (const list of values) for (const v of list) { bins[Math.min(1023, Math.max(0, (v * 1024) | 0))]++; n++ }
  let i = 1023
  for (let sum = bins[i]; sum < n * part && i > 0; sum += bins[i]) i--
  return Math.max(least, i / 1024)
}

/** The largest separate patches over a level, as left, top, right and bottom. */
export function patches({ w, h }: { w: number; h: number }, v: Float32Array, level: number, most: number): [number, number, number, number][] {
  const seen = new Uint8Array(w * h)
  const found: { n: number; box: [number, number, number, number] }[] = []
  const stack: number[] = []
  for (let i = 0; i < seen.length; i++) {
    if (seen[i] || v[i] <= level) continue
    let [n, x0, y0, x1, y1] = [0, w, h, 0, 0]
    stack.push(i)
    seen[i] = 1
    while (stack.length) {
      const p = stack.pop()!
      const [x, y] = [p % w, (p / w) | 0]
      n++
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y)
      for (let b = Math.max(0, y - 1); b <= Math.min(h - 1, y + 1); b++) for (let a = Math.max(0, x - 1); a <= Math.min(w - 1, x + 1); a++) {
        const q = b * w + a
        if (!seen[q] && v[q] > level) { seen[q] = 1; stack.push(q) }
      }
    }
    // Specks are noise, and a box around everything says nothing.
    if (n >= Math.max(3, w * h * 0.00012) && (x1 - x0 + 1) * (y1 - y0 + 1) < w * h * 0.6) found.push({ n, box: [x0 / w, y0 / h, (x1 + 1) / w, (y1 + 1) / h] })
  }
  return found.sort((a, b) => b.n - a.n).slice(0, most).map((f) => f.box)
}

/** Gives each box the number of the one nearest to it a frame before, and new numbers to the rest. */
export function numbered(boxes: [number, number, number, number][], before: Box[], next: () => number, reach = 0.09): Box[] {
  const mid = (b: ArrayLike<number>, o = 0) => [(b[o] + b[o + 2]) / 2, (b[o + 1] + b[o + 3]) / 2]
  const pairs = boxes.flatMap((b, i) => before.map((o, j) => { const [p, q] = [mid(b), mid(o, 1)]; return { i, j, d: Math.hypot(p[0] - q[0], p[1] - q[1]) } })).filter((p) => p.d < reach).sort((a, b) => a.d - b.d)
  const ids = new Map<number, number>()
  const used = new Set<number>()
  for (const { i, j } of pairs) if (!ids.has(i) && !used.has(j)) { ids.set(i, before[j][0]); used.add(j) }
  return boxes.map((b, i) => [ids.get(i) ?? next(), ...b])
}

export function drawMarks(canvas: OffscreenCanvas, marks: Marks, boxes: Box[], size: [number, number]) {
  const { width: w, height: h } = canvas
  const ctx = canvas.getContext('2d')!
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.globalAlpha = 1
  ctx.clearRect(0, 0, w, h)
  const unit = Math.min(w, h) / 1080
  const list = [...boxes].sort((a, b) => a[0] - b[0])
  ctx.globalAlpha = marks.fill / 100
  ctx.fillStyle = marks.color
  for (const [, x0, y0, x1, y1] of list) ctx.fillRect(x0 * w, y0 * h, (x1 - x0) * w, (y1 - y0) * h)
  ctx.strokeStyle = ctx.fillStyle = marks.ink
  if (marks.outline > 0) {
    ctx.globalAlpha = marks.outline / 100
    ctx.lineWidth = Math.max(1, unit * 1.2)
    for (const [, x0, y0, x1, y1] of list) ctx.strokeRect(x0 * w, y0 * h, (x1 - x0) * w, (y1 - y0) * h)
  }
  const mid = ([, x0, y0, x1, y1]: Box) => [((x0 + x1) / 2) * w, ((y0 + y1) / 2) * h]
  ctx.globalAlpha = 0.75
  ctx.lineWidth = Math.max(0.8, unit * 1.3)
  ctx.setLineDash([unit * 5, unit * 5])
  for (let i = 0; i < list.length; i++) for (let k = 1; k <= Math.min(marks.links, Math.floor((list.length - 1) / 2) || 1); k++) {
    if (list.length < 2 || (list.length === 2 && i)) break
    const [a, b] = [mid(list[i]), mid(list[(i + k) % list.length])]
    // Which way an arc bends stays with its box, so that it does not flip over from frame to frame.
    const bend = (list[i][0] % 2 ? 1 : -1) * (0.35 + 0.2 * k)
    ctx.beginPath()
    ctx.moveTo(a[0], a[1])
    ctx.quadraticCurveTo((a[0] + b[0]) / 2 - (b[1] - a[1]) * bend, (a[1] + b[1]) / 2 + (b[0] - a[0]) * bend, b[0], b[1])
    ctx.stroke()
  }
  ctx.setLineDash([])
  if (marks.text > 0) {
    ctx.globalAlpha = 0.95
    const tall = (marks.text / 100) * h
    ctx.font = `${tall}px "Liberation Mono", "Courier New", monospace`
    ctx.textBaseline = 'alphabetic'
    for (const b of list) ctx.fillText(`x:${Math.round(b[1] * size[0])} y:${Math.round(b[2] * size[1])}`, b[1] * w, Math.max(tall, b[2] * h - tall * 0.4))
  }
  ctx.globalAlpha = 1
}
