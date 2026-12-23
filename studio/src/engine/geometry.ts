// Where each point of the finished photo comes from in the decoded one, on the CPU (handles, cropping) and as
// the matrix the shaders use. Places run 0 to 1 across and down.
import type { Edit } from '../state/edit'
import { invert, mul, type Mat3 } from './color'

export interface Geometry {
  /** Finished photo to decoded photo, before the lens correction. */
  matrix: Mat3
  inverse: Mat3
  /** Lens distortion: radius times 1 + k r², r = 1 at the corner. */
  k: number
  aspect: number
  /** Shape of the finished photo, width over height. */
  outAspect: number
  /** Size of the finished photo at full resolution. */
  width: number
  height: number
}

const swaps = (turns: number) => ((turns % 4) + 4) % 2 === 1

/** The whole photo after quarter turns, before cropping. */
export const frameSize = (edit: Pick<Edit, 'crop'>, width: number, height: number) =>
  swaps(edit.crop.turns) ? { width: height, height: width } : { width, height }

export function geometry(edit: Pick<Edit, 'crop' | 'transform' | 'lens'>, width: number, height: number, whole = false): Geometry {
  const { crop, transform: t } = edit
  const frame = frameSize(edit, width, height)
  const a = frame.width / frame.height
  // A crop starts and ends on whole pixels, so that cropping alone never blends one pixel into the next.
  const toPixels = (v: number, size: number) => Math.round(v * size) / size
  const rect = whole ? { x: 0, y: 0, w: 1, h: 1 } : {
    x: toPixels(crop.x, frame.width), y: toPixels(crop.y, frame.height),
    w: Math.max(1 / frame.width, toPixels(crop.w, frame.width)), h: Math.max(1 / frame.height, toPixels(crop.h, frame.height)),
  }
  const place = [rect.w, 0, rect.x, 0, rect.h, rect.y, 0, 0, 1]
  const center = [a, 0, -a / 2, 0, 1, -0.5, 0, 0, 1]
  const angle = (-(crop.angle + t.rotate) * Math.PI) / 180
  const [c, s] = [Math.cos(angle), Math.sin(angle)]
  const turn = [c, -s, 0, s, c, 0, 0, 0, 1]
  const zoom = 100 / t.scale
  const stretch = 2 ** (t.aspect / 200)
  const shift = [zoom / stretch, 0, (-t.x / 100) * a * zoom, 0, zoom * stretch, (t.y / 100) * zoom, 0, 0, 1]
  const tilt = [1, 0, 0, 0, 1, 0, (t.horizontal / 100) * 0.7, (t.vertical / 100) * 0.7, 1]
  const back = [1 / a, 0, 0.5, 0, 1, 0.5, 0, 0, 1]
  const flip = [crop.flipX ? -1 : 1, 0, crop.flipX ? 1 : 0, 0, crop.flipY ? -1 : 1, crop.flipY ? 1 : 0, 0, 0, 1]
  // A photo turned clockwise is read by turning its places anticlockwise.
  const quarter = [
    [1, 0, 0, 0, 1, 0, 0, 0, 1],
    [0, 1, 0, -1, 0, 1, 0, 0, 1],
    [-1, 0, 1, 0, -1, 1, 0, 0, 1],
    [0, -1, 1, 1, 0, 0, 0, 0, 1],
  ][((crop.turns % 4) + 4) % 4]
  const matrix = [center, turn, shift, tilt, back, flip, quarter].reduce((m, step) => mul(step, m), place)
  return {
    matrix,
    inverse: invert(matrix) ?? [1, 0, 0, 0, 1, 0, 0, 0, 1],
    k: (-edit.lens.distortion / 100) * 0.25,
    aspect: width / height,
    outAspect: (rect.w * frame.width) / (rect.h * frame.height),
    width: Math.max(1, Math.round(rect.w * frame.width)),
    height: Math.max(1, Math.round(rect.h * frame.height)),
  }
}

const project = (m: Mat3, x: number, y: number): [number, number] => {
  const w = m[6] * x + m[7] * y + m[8]
  return [(m[0] * x + m[1] * y + m[2]) / w, (m[3] * x + m[4] * y + m[5]) / w]
}

const bend = (g: Geometry, x: number, y: number, k: number): [number, number] => {
  const dx = (x - 0.5) * g.aspect
  const dy = y - 0.5
  const r2 = (dx * dx + dy * dy) / ((g.aspect * g.aspect + 1) / 4)
  const s = 1 + k * r2
  return [0.5 + ((x - 0.5) * s), 0.5 + (y - 0.5) * s]
}

export const toSource = (g: Geometry, x: number, y: number) => {
  const [u, v] = project(g.matrix, x, y)
  return bend(g, u, v, g.k)
}

export function fromSource(g: Geometry, x: number, y: number): [number, number] {
  let [u, v] = [x, y]
  for (let i = 0; g.k !== 0 && i < 8; i++) {
    const [bx, by] = bend(g, u, v, g.k)
    u += x - bx
    v += y - by
  }
  return project(g.inverse, u, v)
}

/** Whether every corner and edge middle of the finished photo lies on the decoded one. */
export function covered(g: Geometry): boolean {
  for (const [x, y] of [[0, 0], [1, 0], [0, 1], [1, 1], [0.5, 0], [0.5, 1], [0, 0.5], [1, 0.5]]) {
    const [u, v] = toSource(g, x, y)
    if (u < -1e-4 || v < -1e-4 || u > 1 + 1e-4 || v > 1 + 1e-4) return false
  }
  return true
}

/** The crop shrunk about its middle until nothing outside the photo shows. */
export function fitCrop(edit: Edit, width: number, height: number): Edit {
  const inside = (s: number) => {
    const { x, y, w, h } = edit.crop
    const crop = { ...edit.crop, x: x + (w * (1 - s)) / 2, y: y + (h * (1 - s)) / 2, w: w * s, h: h * s }
    return { crop, good: covered(geometry({ ...edit, crop }, width, height)) }
  }
  if (inside(1).good) return edit
  let [low, high] = [0.05, 1]
  for (let i = 0; i < 20; i++) {
    const mid = (low + high) / 2
    if (inside(mid).good) low = mid
    else high = mid
  }
  return { ...edit, crop: inside(low).crop }
}
