// Brush strokes painted on the CPU as coverage, one byte a pixel. Each stroke builds up to its flow, then adds to or
// erases what is there. While a stroke is being drawn only what it has just covered is painted.
import type { Stroke } from '../state/edit'

/** Left, top, right and bottom, the last two not included. */
export type Rect = [number, number, number, number]

/** How large the pictures are that masks of a photo are kept in. */
export function layerSize(photo: { width: number; height: number }): [number, number] {
  const s = 1536 / Math.max(photo.width, photo.height)
  return [Math.max(1, Math.round(photo.width * s)), Math.max(1, Math.round(photo.height * s))]
}

const same = (a: Stroke, b: Stroke, points: number) =>
  a.size === b.size && a.feather === b.feather && a.flow === b.flow && a.erase === b.erase
  && b.points.length >= points && a.points.every((v, i) => i >= points || v === b.points[i])

export class BrushLayer {
  readonly width: number
  readonly height: number
  readonly bytes: Uint8Array<ArrayBuffer>
  /** Coverage of every stroke but the last, and of the last by itself. */
  private dry: Float32Array
  private wet: Float32Array
  private strokes: Stroke[] = []

  constructor(width: number, height: number) {
    this.width = width
    this.height = height
    this.bytes = new Uint8Array(width * height)
    this.dry = new Float32Array(width * height)
    this.wet = new Float32Array(width * height)
  }

  /** Whether these strokes only go on from the ones painted: more points on the last, or new strokes after it. */
  continues(strokes: Stroke[]): boolean {
    const n = this.strokes.length
    if (!n || strokes.length < n) return false
    const last = this.strokes[n - 1]
    return this.strokes.every((s, i) => i === n - 1 || s === strokes[i])
      && (last === strokes[n - 1] || same(last, strokes[n - 1], last.points.length))
  }

  /** Paints the strokes and says which part of `bytes` that changed, if any. */
  paint(strokes: Stroke[]): Rect | null {
    const { width: w, height: h } = this
    const on = this.continues(strokes)
    const first = on ? this.strokes.length - 1 : 0
    if (!on) for (const list of [this.dry, this.wet, this.bytes]) list.fill(0)
    let changed: Rect | null = on ? null : [0, 0, w, h]
    for (let i = first; i < strokes.length; i++) {
      const done = on && i === first ? this.strokes[i].points.length : 0
      // The stroke before this one is finished, and becomes part of what this one goes over.
      if (i > first) this.dryOut(strokes[i - 1])
      const area = this.dab(strokes[i], done)
      if (!area) continue
      this.lay(strokes[i], area)
      changed = changed ? [Math.min(changed[0], area[0]), Math.min(changed[1], area[1]), Math.max(changed[2], area[2]), Math.max(changed[3], area[3])] : area
    }
    this.strokes = strokes
    return changed
  }

  private dryOut(s: Stroke) {
    const { dry, wet } = this
    const flow = s.flow / 100
    for (let i = 0; i < wet.length; i++) {
      if (!wet[i]) continue
      const v = wet[i] * flow
      dry[i] = s.erase ? dry[i] * (1 - v) : 1 - (1 - dry[i]) * (1 - v)
      wet[i] = 0
    }
  }

  private lay(s: Stroke, [left, top, right, bottom]: Rect) {
    const { width: w, dry, wet, bytes } = this
    const flow = s.flow / 100
    for (let y = top; y < bottom; y++)
      for (let i = y * w + left, end = y * w + right; i < end; i++) {
        const v = wet[i] * flow
        bytes[i] = Math.round((s.erase ? dry[i] * (1 - v) : 1 - (1 - dry[i]) * (1 - v)) * 255)
      }
  }

  /** Covers the way from point to point, from the one at `done` on. */
  private dab(s: Stroke, done: number): Rect | null {
    const { width: w, height: h, wet } = this
    const r = Math.max(0.75, s.size * h)
    const hard = r * (1 - Math.min(0.98, s.feather / 100))
    let [left, top, right, bottom] = [w, h, 0, 0]
    const dot = (cx: number, cy: number) => {
      const [x0, x1] = [Math.max(0, Math.floor(cx - r)), Math.min(w - 1, Math.ceil(cx + r))]
      const [y0, y1] = [Math.max(0, Math.floor(cy - r)), Math.min(h - 1, Math.ceil(cy + r))]
      if (x1 < x0 || y1 < y0) return
      left = Math.min(left, x0); right = Math.max(right, x1 + 1); top = Math.min(top, y0); bottom = Math.max(bottom, y1 + 1)
      for (let y = y0; y <= y1; y++) {
        const dy = (y - cy) * (y - cy)
        for (let x = x0, i = y * w + x0; x <= x1; x++, i++) {
          const d2 = (x - cx) * (x - cx) + dy
          // Where the stroke is already full there is nothing to add.
          if (d2 >= r * r || wet[i] === 1) continue
          const d = Math.sqrt(d2)
          const t = d <= hard ? 1 : 1 - (d - hard) / (r - hard)
          const v = t * t * (3 - 2 * t)
          if (v > wet[i]) wet[i] = v
        }
      }
    }
    const p = s.points
    for (let i = done; i < p.length; i += 2) {
      const [x, y] = [p[i] * w, p[i + 1] * h]
      if (i === 0) { dot(x, y); continue }
      const [px, py] = [p[i - 2] * w, p[i - 1] * h]
      const n = Math.max(1, Math.ceil(Math.hypot(x - px, y - py) / Math.max(1, r * 0.2)))
      for (let k = 1; k <= n; k++) dot(px + ((x - px) * k) / n, py + ((y - py) * k) / n)
    }
    return right > left && bottom > top ? [left, top, right, bottom] : null
  }
}
