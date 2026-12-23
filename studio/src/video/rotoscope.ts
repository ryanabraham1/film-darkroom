// Following one subject through a clip with EdgeTAM (Zhou et al.): what it looked like in the frames before is kept as
// a memory, and each new frame is read in the light of it. The networks are run by whoever makes one of these; what is
// remembered, which of their answers is believed, and when the subject counts as gone, is decided here.

export interface Tensor { data?: unknown; dims: readonly number[]; getData?: () => Promise<unknown>; dispose?: () => void }
export interface Net { run: (feeds: Record<string, never>, fetches?: string[]) => Promise<Record<string, Tensor>> }
export type MakeTensor = new (type: 'float32' | 'int32' | 'bool', data: never, dims: number[]) => Tensor
/** A place on the picture from 0 to 1, and whether it belongs to the subject. */
export type Dot = [x: number, y: number, on: boolean]
export interface Seen {
  /** How strongly each place of a 256 by 256 grid belongs to the subject; over zero it does. */
  mask: Float32Array
  there: boolean
  /** From 0 to 1, how far this frame can be trusted. */
  sure: number
}
interface Memory { tokens: Float32Array; pos: Float32Array; pointer: Float32Array; area: number }

export const SIDE = 1024
export const GRID = 256
const F = 64
const WIDE = 256
const DEEP = 64

const floats = async (t: Tensor) => (t.getData ? await t.getData() : t.data) as Float32Array

/** Picture order to one place after another, and back. */
function turned(v: Float32Array, places: boolean): Float32Array {
  const n = F * F
  const out = new Float32Array(n * WIDE)
  for (let c = 0; c < WIDE; c++) for (let i = 0; i < n; i++) if (places) out[i * WIDE + c] = v[c * n + i]; else out[c * n + i] = v[i * WIDE + c]
  return out
}

/** Four times as fine, evenly between the values. */
export function finer(v: Float32Array, n = GRID, k = SIDE / GRID): Float32Array {
  const N = n * k
  const mid = new Float32Array(N * n)
  const out = new Float32Array(N * N)
  const [low, high, part] = [new Int32Array(N), new Int32Array(N), new Float32Array(N)]
  for (let i = 0; i < N; i++) { const s = Math.min(n - 1, Math.max(0, (i + 0.5) / k - 0.5)); low[i] = s; high[i] = Math.min(n - 1, low[i] + 1); part[i] = s - low[i] }
  for (let y = 0; y < n; y++) for (let x = 0; x < N; x++) { const a = v[y * n + low[x]]; mid[y * N + x] = a + (v[y * n + high[x]] - a) * part[x] }
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) { const a = mid[low[y] * N + x]; out[y * N + x] = a + (mid[high[y] * N + x] - a) * part[y] }
  return out
}

export interface Shape { area: number; x: number; y: number; firm: number; box: [number, number, number, number] }
/** Size and middle of what is over zero in a mask, and how little that hangs on where exactly the line is drawn. */
export function shapeOf(m: Float32Array, at = 0, n = GRID): Shape {
  let [area, x, y, inner, outer] = [0, 0, 0, 0, 0]
  const box: Shape['box'] = [n, n, -1, -1]
  for (let j = 0, i = at; j < n; j++) for (let k = 0; k < n; k++, i++) {
    const v = m[i]
    if (v > -1) outer++
    if (v > 1) inner++
    if (v <= 0) continue
    area++; x += k; y += j
    if (k < box[0]) box[0] = k
    if (k > box[2]) box[2] = k
    if (j < box[1]) box[1] = j
    if (j > box[3]) box[3] = j
  }
  return { area, x: x / Math.max(1, area), y: y / Math.max(1, area), firm: inner / Math.max(1, outer), box }
}
/** What two masks share, of all that either covers. */
export function overlap(a: Float32Array, b: Float32Array, from = 0): number {
  let [both, any] = [0, 0]
  for (let i = 0; i < b.length; i++) { const [p, q] = [a[from + i] > 0, b[i] > 0]; if (p && q) both++; if (p || q) any++ }
  return both / Math.max(1, any)
}

/** Whether the line around a shape is sure. In a small one even a sharp line takes up much of it, so its width counts too. */
const clear = ({ area, firm }: Shape) => firm > 0.8 || (firm > 0.6 && (1 - firm) * Math.sqrt(area) < 8)

/**
 * Which of the model's answers to clicks is meant: 1 is the largest thing there, 2 and 3 are parts of it, and 0 is its
 * answer when it has to give only one. It rates a coat over the person in it, so unless another answer is beyond
 * doubt, the whole is taken when its outline is clear. `fits` leaves out what goes against one of the clicks.
 */
export function whole(scores: ArrayLike<number>, shapes: Shape[], fits: boolean[] = [false, true, true, true]): number {
  const worth = (k: number) => (shapes[k].area ? scores[k] + shapes[k].firm : 0)
  const best = (list: number[]) => list.reduce((a, b) => (worth(b) > worth(a) ? b : a))
  const open = [0, 1, 2, 3].filter((k) => fits[k])
  if (!open.length) return best([1, 2, 3])
  const certain = open.filter((k) => scores[k] > 0.9 && shapes[k].firm > 0.9)
  if (certain.length) return best(certain)
  if (fits[1]) return clear(shapes[1]) ? 1 : best(open)
  // The whole took in what does not belong. Next comes the largest that does not, before any scrap of it.
  const lines = open.filter((k) => clear(shapes[k]))
  return lines.length ? lines.reduce((a, b) => (shapes[b].area > shapes[a].area ? b : a)) : best(open)
}

/** How much of the first of two masks lies in the second. */
function within(a: Float32Array, b: Float32Array): number {
  let [both, all] = [0, 0]
  for (let i = 0; i < a.length; i++) if (a[i] > 0) { all++; if (b[i] > 0) both++ }
  return both / Math.max(1, all)
}

export class Rotoscope {
  private nets: Record<'see' | 'recall' | 'cut' | 'keep', Net>
  private make: MakeTensor
  private times: Float32Array
  private none: Float32Array
  private where: Float32Array | null = null
  /** Frames the user pointed at, and the frames just before this one that were sure. */
  private shown: Memory[] = []
  private recent: Memory[] = []
  /** One from a good while ago when all was well, for a subject that has changed since it was pointed at. */
  private steady: Memory | null = null
  private since = 0
  private gone = false

  /** `tables`: the model's encodings of how long ago a frame was, then what stands in for a memory when there is none. */
  constructor(nets: Record<'see' | 'recall' | 'cut' | 'keep', Net>, make: MakeTensor, tables: Float32Array) {
    this.nets = nets
    this.make = make
    this.times = tables.subarray(0, 7 * DEEP)
    this.none = tables.subarray(7 * DEEP, 7 * DEEP + WIDE)
  }

  private tensor = (data: Float32Array, dims: number[]) => new this.make('float32', data as never, dims)

  /** To go through the clip the other way from the frame that was pointed at. */
  again() { this.recent = []; this.steady = null; this.since = 0; this.gone = false }

  /** Reads a frame, given as normalized planes of 1024 by 1024. With `dots` the subject is what they say. */
  async look(planes: Float32Array, dots: Dot[] = []): Promise<Seen> {
    const seen = await this.nets.see.run({ pixel_values: this.tensor(planes, [1, 3, SIDE, SIDE]) } as never, this.where ? ['feats0', 'feats1', 'feats2'] : ['feats0', 'feats1', 'feats2', 'pos2'])
    this.where ??= turned(await floats(seen.pos2), true)
    const plain = await floats(seen.feats2)
    // Its last memories say where it left the picture, and hold the search there. Once gone, it is looked for everywhere,
    // by what the user pointed at alone, then with a steadier memory besides.
    const tries: Memory[][] = dots.length || !this.gone ? [this.recent] : this.steady ? [[], [this.steady]] : [[]]
    const cut = async (features: Float32Array, points: number[], labels: number[]) => {
      const out = await this.nets.cut.run({
        feats0: seen.feats0, feats1: seen.feats1, feats2: this.tensor(features, [1, WIDE, F, F]),
        input_points: this.tensor(Float32Array.from(points, (v) => v * SIDE), [1, 1, labels.length, 2]), input_labels: new this.make('int32', Int32Array.from(labels) as never, [1, 1, labels.length]),
      } as never)
      const [masks, scores, pointers, object] = await Promise.all(['masks', 'iou_scores', 'object_pointers', 'object_score_logits'].map((k) => floats(out[k])))
      return { scores, object: object[0], shapes: [0, 1, 2, 3].map((k) => shapeOf(masks, k * GRID * GRID)), mask: (k: number) => masks.slice(k * GRID * GRID, (k + 1) * GRID * GRID), pointer: (k: number) => pointers.slice(k * WIDE, (k + 1) * WIDE) }
    }
    const points = dots.flatMap(([x, y]) => [x, y])
    const labels = dots.map(([, , on]) => Number(on))
    const fit = (m: Float32Array) => dots.every(([x, y, on]) => m[Math.min(GRID - 1, Math.floor(y * GRID)) * GRID + Math.min(GRID - 1, Math.floor(x * GRID))] > 0 === on)
    let features = plain
    let got!: Awaited<ReturnType<typeof cut>>
    let best = 0
    for (const recent of tries) {
      features = this.shown.length ? await this.recalled(plain, recent) : plain.map((v, i) => v + this.none[i >> 12])
      got = await cut(features, dots.length ? points : [0, 0], dots.length ? labels : [-1])
      if (dots.length) best = whole(got.scores, got.shapes, [0, 1, 2, 3].map((k) => (k > 0 || dots.length > 1) && fit(got.mask(k))))
      else {
        best = [1, 2, 3].reduce((a, k) => (got.scores[k] > got.scores[a] ? k : a))
        // Behind a post, the surest answer is the side that shows most. The whole is better, as long as it is no larger
        // than the subject has been: where that would take in something like it, its outline is unclear.
        const [all, part] = [got.shapes[1], got.shapes[best]]
        const most = 1.15 * Math.max(...this.shown.concat(this.recent.slice(0, 8)).map((m) => m.area))
        if (all.firm > 0.75 && got.scores[1] > 0.55 && all.area > part.area * 1.1 && all.area < most && within(got.mask(best), got.mask(1)) > 0.95) best = 1
      }
      if (got.object > (this.gone ? 1 : 0)) break
    }
    let mask = got.mask(best)
    if (dots.length && got.shapes[best].area) {
      // Asked again with a frame around what it found, it draws the same thing more carefully.
      const [x0, y0, x1, y1] = got.shapes[best].box
      const again = await cut(features, [x0 / GRID, y0 / GRID, (x1 + 1) / GRID, (y1 + 1) / GRID, ...points], [2, 3, ...labels])
      if (overlap(again.mask(0), mask) > 0.75 && (fit(again.mask(0)) || !fit(mask))) { got = again; best = 0; mask = got.mask(0) }
    }
    const { scores } = got
    const there = dots.length > 0 || got.object > (this.gone ? 1 : 0)
    const sure = there ? scores[best] : 0
    if (there) {
      if (this.gone) this.recent = []
      const kept = await this.nets.keep.run({
        vision_features: seen.feats2, pred_masks_high_res: this.tensor(finer(mask), [1, 1, SIDE, SIDE]), is_mask_from_pts: new this.make('bool', Uint8Array.of(dots.length ? 1 : 0) as never, [1]),
      } as never)
      const memory = { tokens: (await floats(kept.memory_tokens)).slice(), pos: (await floats(kept.memory_pos_enc)).slice(), pointer: got.pointer(best), area: got.shapes[best].area }
      if (dots.length) this.shown.push(memory)
      else { this.recent.unshift(memory); this.recent.length = Math.min(this.recent.length, 15) }
      if (sure > 0.9 && ++this.since % 8 === 0) this.steady = memory
      Object.values(kept).forEach((t) => t.dispose?.())
    }
    this.gone = !there
    Object.values(seen).forEach((t) => t.dispose?.())
    return { mask, there, sure }
  }

  private async recalled(plain: Float32Array, recent: Memory[]): Promise<Float32Array> {
    const blocks: [Memory, number][] = [...this.shown.map((m) => [m, 6] as [Memory, number]), ...recent.slice(0, 6).map((m, i) => [m, i] as [Memory, number]).reverse()]
    const size = blocks[0][0].tokens.length
    const [tokens, pos] = [new Float32Array(size * blocks.length), new Float32Array(size * blocks.length)]
    blocks.forEach(([m, age], b) => {
      tokens.set(m.tokens, b * size)
      for (let i = 0; i < size; i++) pos[b * size + i] = m.pos[i] + this.times[age * DEEP + (i % DEEP)]
    })
    const known = [...this.shown, ...recent].slice(0, 16)
    const pointers = new Float32Array(known.length * WIDE)
    known.forEach((m, i) => pointers.set(m.pointer, i * WIDE))
    const out = await this.nets.recall.run({
      current_vision_features: this.tensor(turned(plain, true), [F * F, 1, WIDE]), current_vision_position_embeddings: this.tensor(this.where!, [F * F, 1, WIDE]),
      spatial_memory: this.tensor(tokens, [tokens.length / DEEP, 1, DEEP]), spatial_memory_position_embeddings: this.tensor(pos, [pos.length / DEEP, 1, DEEP]),
      pointer_memory: this.tensor(pointers, [pointers.length / DEEP, 1, DEEP]), pointer_memory_position_embeddings: this.tensor(new Float32Array(pointers.length), [pointers.length / DEEP, 1, DEEP]),
    } as never)
    const v = turned(await floats(out.conditioned_features), false)
    out.conditioned_features.dispose?.()
    return v
  }
}
