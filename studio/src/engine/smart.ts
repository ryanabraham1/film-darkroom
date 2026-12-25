// Selections found by the neural models: from what a model says on its own coarse grid to a mask on the photo's edges.
import { depth, onEdges, resize } from '../video/mattes'
import { shapeOf } from '../video/rotoscope'

/** Models answer on a grid of this many places a side, over the part of the photo they were shown. */
export const GRID = 256
const CELLS = GRID * GRID
/** Left, top, right and bottom as fractions of the decoded photo. */
export type Box = [number, number, number, number]
type Floats = Float32Array<ArrayBuffer>
type Bytes = Uint8Array<ArrayBuffer>

/** What the model of people tells apart. */
export const HAIR = 1
export const SKIN = 2
export const FACE = 3
export const CLOTHES = 4
const KINDS = 6
export type Group = 'face' | 'neck' | 'hair' | 'skin' | 'clothes'
const GROUPS: Record<Group, number[]> = { face: [FACE], neck: [SKIN], hair: [HAIR], skin: [SKIN, FACE], clothes: [CLOTHES] }

/** What to select, in places on the photo: a part of a person, all parts of a kind, or what is clicked or framed. */
export type Want =
  | { by: 'part'; at: [number, number]; kind: number }
  | { by: 'group'; group: Group }
  | { by: 'point'; at: [number, number]; whole: boolean }
  | { by: 'box'; box: Box }

/** People in a view: how likely each place is of each kind, which kind that makes it, and which patch of that kind. */
export interface People { odds: Floats; kinds: Bytes; patches: Uint16Array<ArrayBuffer> }

/** Numbers the patches of places that touch and have the same value, from 1. Those of value 0 stay 0. */
export function patchesOf(v: ArrayLike<number>, w = GRID, h = GRID): { patches: Uint16Array<ArrayBuffer>; sizes: number[] } {
  const patches = new Uint16Array(w * h)
  const sizes = [0]
  const stack = new Int32Array(w * h)
  for (let s = 0; s < patches.length; s++) {
    if (!v[s] || patches[s] || sizes.length > 65535) continue
    const id = sizes.length
    let [top, size] = [1, 0]
    stack[0] = s
    patches[s] = id
    while (top) {
      const i = stack[--top]
      size++
      const x = i % w
      const go = (j: number) => { if (!patches[j] && v[j] === v[s]) { patches[j] = id; stack[top++] = j } }
      if (x > 0) go(i - 1)
      if (x < w - 1) go(i + 1)
      if (i >= w) go(i - w)
      if (i < w * (h - 1)) go(i + w)
    }
    sizes.push(size)
  }
  return { patches, sizes }
}

/** Reads the model of people, whose six values for each place lie together. */
export function peopleOf(logits: Float32Array): People {
  const odds = new Float32Array(CELLS * KINDS)
  const kinds = new Uint8Array(CELLS)
  for (let i = 0; i < CELLS; i++) {
    let [best, sum] = [0, 0]
    for (let k = 1; k < KINDS; k++) if (logits[i * KINDS + k] > logits[i * KINDS + best]) best = k
    for (let k = 0; k < KINDS; k++) sum += odds[k * CELLS + i] = Math.exp(logits[i * KINDS + k] - logits[i * KINDS + best])
    for (let k = 0; k < KINDS; k++) odds[k * CELLS + i] /= sum
    kinds[i] = best
  }
  // Specks are the model guessing.
  const { patches, sizes } = patchesOf(kinds)
  for (let i = 0; i < CELLS; i++) if (sizes[patches[i]] < 24) kinds[i] = patches[i] = 0
  return { odds, kinds, patches }
}

export const cellAt = (box: Box, [x, y]: [number, number]): number => {
  const place = (v: number, a: number, b: number) => Math.min(GRID - 1, Math.max(0, Math.floor(((v - a) / (b - a)) * GRID)))
  return place(y, box[1], box[3]) * GRID + place(x, box[0], box[2])
}

/** Skin of the body close under a face. Bare arms and hands lie farther off, or are cut off by clothes. */
function necks(p: People): Bytes {
  const near = new Uint8Array(CELLS)
  const faces = patchesOf(p.kinds.map((k) => Number(k === FACE)))
  faces.sizes.forEach((size, id) => {
    if (!id || size < 24) return
    let [x0, x1, y0, y1] = [GRID, -1, GRID, -1]
    faces.patches.forEach((v, i) => { if (v === id) { const [x, y] = [i % GRID, Math.floor(i / GRID)]; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y) } })
    const [w, h] = [x1 - x0 + 1, y1 - y0 + 1]
    for (let y = Math.max(0, Math.round(y0 + h * 0.45)); y <= Math.min(GRID - 1, y1 + h * 0.6); y++)
      for (let x = Math.max(0, Math.round(x0 - w * 0.25)); x <= Math.min(GRID - 1, x1 + w * 0.25); x++) near[y * GRID + x] = 1
  })
  return near
}

/** Over zero where the people model puts what is wanted, or null if it is not there. */
export function fieldOfPeople(p: People, box: Box, want: Want & { by: 'part' | 'group' }): Floats | null {
  let kinds: number[]
  let inside: (i: number) => boolean
  if (want.by === 'part') {
    const id = p.patches[cellAt(box, want.at)]
    if (!id || p.kinds[cellAt(box, want.at)] !== want.kind) return null
    kinds = [want.kind]
    // Its edge runs a little beyond the places where this kind is the likeliest, but not into another patch of it.
    inside = (i) => {
      const [x, y] = [i % GRID, Math.floor(i / GRID)]
      for (let b = Math.max(0, y - 2); b <= Math.min(GRID - 1, y + 2); b++) for (let a = Math.max(0, x - 2); a <= Math.min(GRID - 1, x + 2); a++) if (p.patches[b * GRID + a] === id) return true
      return false
    }
  } else {
    kinds = GROUPS[want.group]
    const near = want.group === 'neck' ? necks(p) : null
    inside = near ? (i) => near[i] === 1 : () => true
  }
  let any = false
  const out = new Float32Array(CELLS)
  for (let i = 0; i < CELLS; i++) {
    const odds = kinds.reduce((s, k) => s + p.odds[k * CELLS + i], 0)
    if (odds < 0.01 || !inside(i)) { out[i] = -5; continue }
    out[i] = Math.log(Math.max(odds, 0.01) / Math.max(1 - odds, 0.01))
    any ||= out[i] > 0
  }
  return any ? tidy(out, false) : null
}

/** Without the pinholes an answer often has nor, where it should be one thing, the scraps around it. */
export function tidy(field: Float32Array, one = true): Floats {
  const out = Float32Array.from(field)
  const { patches, sizes } = patchesOf(field.map((v) => (v > 0 ? 1 : 2)))
  const on = new Uint8Array(sizes.length)
  patches.forEach((id, i) => { if (field[i] > 0) on[id] = 1 })
  const most = Math.max(0, ...sizes.filter((_, id) => on[id]))
  for (let i = 0; i < CELLS; i++) {
    const id = patches[i]
    if (on[id] ? one && sizes[id] < most * 0.03 : sizes[id] < Math.max(6, most * 0.01)) out[i] = on[id] ? -1 : 1
  }
  return out
}

/**
 * Which of the four answers to a click is meant: all of a thing, or the part of it that was clicked. The second answer
 * is the largest thing there. On a person that is the person, however little the model thinks of it. On anything else
 * it is only taken with a fair outline, and not when another answer is as good as certain.
 */
export function answer(masks: Float32Array, scores: ArrayLike<number>, wanted: 'whole' | 'part' | 'box', cell = 0, person = false): Floats {
  const take = (k: number) => tidy(masks.subarray(k * CELLS, (k + 1) * CELLS))
  if (wanted === 'box') return take(0)
  const fits = [0, 1, 2, 3].map((k) => masks[k * CELLS + cell] > 0)
  const open = [0, 2, 3].filter((k) => fits[k])
  const best = (open.length ? open : [0, 2, 3]).reduce((a, b) => (scores[b] > scores[a] ? b : a))
  if (wanted === 'whole' && fits[1] && (person || (scores[best] < 0.95 && shapeOf(masks, CELLS).firm > 0.5))) return take(1)
  return take(best)
}

/** Where a field is over zero, on the photo; null when nowhere. */
export function boundsOf(field: Float32Array, box: Box): Box | null {
  const { area, box: [x0, y0, x1, y1] } = shapeOf(field)
  if (!area) return null
  const [w, h] = [(box[2] - box[0]) / GRID, (box[3] - box[1]) / GRID]
  return [box[0] + x0 * w, box[1] + y0 * h, box[0] + (x1 + 1) * w, box[1] + (y1 + 1) * h]
}

/** How much two fields over different parts of the photo agree, of all that either covers. */
export function agree(a: Float32Array, of: Box, b: Float32Array, over: Box): number {
  let [both, any] = [0, 0]
  for (let i = 0; i < CELLS; i++) {
    const x = over[0] + (((i % GRID) + 0.5) / GRID) * (over[2] - over[0])
    const y = over[1] + ((Math.floor(i / GRID) + 0.5) / GRID) * (over[3] - over[1])
    const [p, q] = [a[cellAt(of, [x, y])] > 0, b[i] > 0]
    if (p && q) both++
    if (p || q) any++
  }
  return both / Math.max(1, any)
}

/**
 * The lines where a field crosses zero, as closed rings of places on the photo. Each cell is cut where its sides
 * cross, so the lines are smooth although the grid is coarse.
 */
export function outline(field: Float32Array, box: Box): number[][] {
  const n = GRID + 2
  // A border of nothing around it closes the rings at the photo's edge.
  const at = (x: number, y: number) => (x < 1 || y < 1 || x > GRID || y > GRID ? -1e-3 : Math.max(-4, Math.min(4, field[(y - 1) * GRID + x - 1])))
  const next = new Map<number, number>()
  const spot = new Map<number, [number, number]>()
  // A side is known by the place it starts from and whether it runs across or down.
  const side = (x: number, y: number, down: 0 | 1) => {
    const id = (y * n + x) * 2 + down
    if (!spot.has(id)) {
      const [a, b] = [at(x, y), at(x + 1 - down, y + down)]
      const t = a / (a - b)
      spot.set(id, down ? [x, y + t] : [x + t, y])
    }
    return id
  }
  for (let y = 0; y < n - 1; y++) for (let x = 0; x < n - 1; x++) {
    const c = Number(at(x, y) > 0) | (Number(at(x + 1, y) > 0) << 1) | (Number(at(x + 1, y + 1) > 0) << 2) | (Number(at(x, y + 1) > 0) << 3)
    if (c === 0 || c === 15) continue
    const [t, r, b, l] = [() => side(x, y, 0), () => side(x + 1, y, 1), () => side(x, y + 1, 0), () => side(x, y, 1)]
    // With the inside always on the same hand, every side is left by exactly one line.
    const go = (from: () => number, to: () => number) => next.set(from(), to())
    if (c === 1) go(l, t); else if (c === 2) go(t, r); else if (c === 3) go(l, r); else if (c === 4) go(r, b)
    else if (c === 5) { go(l, t); go(r, b) } else if (c === 6) go(t, b); else if (c === 7) go(l, b); else if (c === 8) go(b, l)
    else if (c === 9) go(b, t); else if (c === 10) { go(t, r); go(b, l) } else if (c === 11) go(b, r); else if (c === 12) go(r, l)
    else if (c === 13) go(r, t); else go(t, l)
  }
  const [w, h] = [(box[2] - box[0]) / GRID, (box[3] - box[1]) / GRID]
  const rings: number[][] = []
  for (const start of next.keys()) {
    const ring: number[] = []
    for (let i: number | undefined = start; i !== undefined && next.has(i);) {
      const [x, y] = spot.get(i)!
      ring.push(box[0] + Math.min(GRID, Math.max(0, x - 0.5)) * w, box[1] + Math.min(GRID, Math.max(0, y - 0.5)) * h)
      const to: number = next.get(i)!
      next.delete(i)
      i = to
    }
    if (ring.length > 6) rings.push(ring)
  }
  return rings
}

/** The whole pixels of a mask that a part of the photo covers: left, top, width and height. */
export function pixelsOf(box: Box, w: number, h: number): [number, number, number, number] {
  const [x0, y0] = [Math.max(0, Math.floor(box[0] * w)), Math.max(0, Math.floor(box[1] * h))]
  return [x0, y0, Math.max(1, Math.min(w, Math.ceil(box[2] * w)) - x0), Math.max(1, Math.min(h, Math.ceil(box[3] * h)) - y0)]
}

/** A field as coverage of w by h pixels, drawn onto the edges of the picture there, whose brightness is `gray`. */
export function covering(field: Float32Array, gray: Float32Array, w: number, h: number): Floats {
  const deep = depth(resize(field, GRID, GRID, w, h), w, h)
  // One step of the grid is this many pixels, and the line can be off by about as much.
  const step = Math.max(w, h) / GRID
  const wide = Math.max(1, step * 0.5)
  const rough = deep.map((d) => Math.min(1, Math.max(0, 0.5 + d / (2 * wide))))
  return onEdges(rough, gray, w, h, Math.max(2, Math.round(step * 1.5)), 1e-3, 1.5)
}

/** Puts coverage of a part onto a mask or takes it out. Two that share an edge add up to all of it. */
export function lay(mask: Bytes, w: number, part: Float32Array, [x0, y0, pw, ph]: [number, number, number, number], take: boolean) {
  for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
    const i = (y0 + y) * w + x0 + x
    const v = mask[i] + (take ? -255 : 255) * part[y * pw + x]
    mask[i] = v < 0 ? 0 : v > 255 ? 255 : Math.round(v)
  }
}

/** How far `distances` tells, in pixels of the mask. */
export const REACH = 64
/** How far each pixel lies inside the mask's edge, or outside it, with 128 on the edge itself. */
export function distances(mask: Uint8Array, w: number, h: number): Bytes {
  const d = new Float32Array(w * h).fill(REACH)
  for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, i++) {
    const on = mask[i] > 127
    if ((x > 0 && mask[i - 1] > 127 !== on) || (x < w - 1 && mask[i + 1] > 127 !== on) || (y > 0 && mask[i - w] > 127 !== on) || (y < h - 1 && mask[i + w] > 127 !== on))
      d[i] = Math.abs(mask[i] - 127.5) / 255
  }
  const lower = (i: number, j: number, by: number) => { if (d[j] + by < d[i]) d[i] = d[j] + by }
  for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, i++) {
    if (x > 0) lower(i, i - 1, 1)
    if (y > 0) { lower(i, i - w, 1); if (x > 0) lower(i, i - w - 1, 1.4); if (x < w - 1) lower(i, i - w + 1, 1.4) }
  }
  for (let y = h - 1, i = w * h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--, i--) {
    if (x < w - 1) lower(i, i + 1, 1)
    if (y < h - 1) { lower(i, i + w, 1); if (x < w - 1) lower(i, i + w + 1, 1.4); if (x > 0) lower(i, i + w - 1, 1.4) }
  }
  const out = new Uint8Array(w * h)
  for (let i = 0; i < out.length; i++) out[i] = 128 + Math.round(((mask[i] > 127 ? d[i] : -d[i]) / REACH) * 127)
  return out
}
