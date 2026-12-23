// Tools that look at the picture first: automatic color, matching shots, following windows, steadying, finding cuts.
import type { Draft } from 'immer'
import { uid } from '../state/edit'
import { notify } from '../state/library'
import { Cursor, openMedia } from './media'
import { framesTo, atTime, graphOf, localTime, type Clip, type GradeNode, type Tone } from './model'
import { grayOffset, inLight, windowAt } from './params'
import { survey } from './player'
import { currentClip, currentNode, edit, editClips, editNode, gradeTime, mediaById, sequence, setValue, startJob, video } from './store'
import { keepShake, type Shake } from './steady'
import { split, trackOf, withLinked } from './timeline'
import { after, Anchor, pyramid, step, through, type Gray } from './track'

const WHITE = 0.867

/** Lift and gain, for each channel, that take two of its levels to two others. The same formula as the shader's. */
export function twoPoints(low: number[], high: number[], toLow: number[], toHigh: number[]): { lift: Tone; gain: Tone } {
  const lift: Tone = [0, 0, 0, 0]
  const gain: Tone = [0, 0, 0, 0]
  for (let c = 0; c < 3; c++) {
    const [a, b, p, q] = [low[c], high[c], toLow[c], toHigh[c]].map((v) => v / WHITE)
    // a G + (1 - a) L = p and b G + (1 - b) L = q
    const det = a * (1 - b) - b * (1 - a)
    if (Math.abs(det) < 0.02) continue
    lift[c] = ((a * q - b * p) / det) / 0.3
    gain[c] = ((p * (1 - b) - q * (1 - a)) / det - 1) / 0.5
  }
  for (const t of [lift, gain]) {
    for (let c = 0; c < 3; c++) t[c] = Math.min(1, Math.max(-1, t[c]))
    // What all three share belongs to brightness.
    t[3] = (t[0] + t[1] + t[2]) / 3
    for (let c = 0; c < 3; c++) t[c] -= t[3]
  }
  return { lift, gain }
}

interface Spread { low: number[]; high: number[]; mean: number[]; dev: number[]; chroma: number }
export function spread(v: Float32Array): Spread {
  const list: number[][] = [[], [], []]
  let chroma = 0
  let n = 0
  for (let i = 0; i < v.length; i += 4) {
    if (v[i + 3] < 0.5) continue
    for (let c = 0; c < 3; c++) list[c].push(v[i + c])
    chroma += Math.max(v[i], v[i + 1], v[i + 2]) - Math.min(v[i], v[i + 1], v[i + 2])
    n++
  }
  const at = (q: number) => list.map((l) => l[Math.floor(q * (l.length - 1))] ?? 0)
  list.forEach((l) => l.sort((a, b) => a - b))
  const mean = list.map((l) => l.reduce((a, b) => a + b, 0) / Math.max(1, l.length))
  return { low: at(0.01), high: at(0.985), mean, dev: list.map((l, c) => Math.sqrt(l.reduce((a, b) => a + (b - mean[c]) ** 2, 0) / Math.max(1, l.length))), chroma: chroma / Math.max(1, n) }
}

/** The picture as a node's wheels meet it: what comes to the node, in the light the node gives it. */
async function met(clip: Clip, node: GradeNode): Promise<Float32Array | null> {
  const v = await survey(clip, video().frame, { into: node.id })
  if (v) for (let i = 0; i < v.length; i += 4) v.set(inLight(node, [v[i], v[i + 1], v[i + 2]]), i)
  return v
}
/** Sets whole wheels, on keys at the playhead where they are animated. */
function setTones(n: Draft<GradeNode>, tones: Partial<Record<'lift' | 'gamma' | 'gain' | 'offset', Tone>>) {
  const t = gradeTime()
  for (const [name, tone] of Object.entries(tones)) tone.forEach((v, i) => setValue(n as GradeNode, `${name}.${i}`, v, t))
}

export async function autoColor() {
  const clip = currentClip()
  const node = currentNode()
  if (!clip || !node) return
  const v = await met(clip, atTime(node, gradeTime()))
  if (!v) return
  const s = spread(v)
  // Blacks and whites meet across the channels, and the range is opened as far as a picture usually fills it.
  const [low, high] = [Math.min(...s.low), Math.max(...s.high)]
  const toLow = Math.max(0.03, Math.min(low, 0.1))
  const toHigh = Math.min(0.84, Math.max(high, 0.72))
  const half = (a: number[], t: number) => a.map((x) => x + (t - x) * 0.85)
  const { lift, gain } = twoPoints(s.low, s.high, half(s.low, toLow), half(s.high, toHigh))
  const middle = s.mean.reduce((a, b) => a + b, 0) / 3
  const now = toLow + ((middle - low) / Math.max(0.05, high - low)) * (toHigh - toLow)
  const y = Math.max(-0.5, Math.min(0.5, -Math.log2(Math.log(0.44 / WHITE) / Math.log(Math.min(0.95, Math.max(0.05, now / WHITE)))) * 0.6))
  editNode('Automatic color', (n) => setTones(n, { lift, gain, gamma: [0, 0, 0, y], offset: [0, 0, 0, 0] }))
}

/** Gives the clip in hand the color of a reference: each channel's middle and spread. */
export async function matchTo(reference: Float32Array) {
  const clip = currentClip()
  const node = currentNode()
  if (!clip || !node) return
  const v = await met(clip, atTime(node, gradeTime()))
  if (!v) return
  const [a, b] = [spread(v), spread(reference)]
  const { lift, gain } = twoPoints(a.mean.map((m, c) => m - a.dev[c]), a.mean.map((m, c) => m + a.dev[c]), b.mean.map((m, c) => m - b.dev[c]), b.mean.map((m, c) => m + b.dev[c]))
  const grown = (1 + (gain[3] + (gain[0] + gain[1] + gain[2]) / 3) * 0.5)
  editNode('Match color', (n) => {
    setTones(n, { lift, gain, gamma: [0, 0, 0, 0], offset: [0, 0, 0, 0] })
    setValue(n as GradeNode, 'saturation', Math.round(Math.min(60, Math.max(-50, (b.chroma / Math.max(0.01, a.chroma * grown) - 1) * 70))), gradeTime())
  })
}

/** Offsets that make a color, as it comes to the node, gray once the node's light and wheels have worked on it. */
export function balanceTo(work: [number, number, number]) {
  const node = currentNode()
  if (!node) return
  const offset = grayOffset(atTime(node, gradeTime()), work)
  editNode('Pick gray', (n) => setTones(n, { offset }))
}

// --- Following ----------------------------------------------------------------------------------------------------

const WIDE = 480
export class Looker {
  private cursor: Cursor
  private canvas: OffscreenCanvas
  private ctx: OffscreenCanvasRenderingContext2D
  private fps: number
  constructor(id: string, ratio: number, fps: number, wide = WIDE) {
    this.cursor = new Cursor(id)
    this.canvas = new OffscreenCanvas(wide, Math.max(16, Math.round(wide / ratio / 2) * 2))
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true })!
    this.fps = fps
  }
  async gray(local: number): Promise<Gray | null> {
    const sample = await this.cursor.at(local / this.fps + 0.002)
    if (!sample) return null
    const { width: w, height: h } = this.canvas
    sample.draw(this.ctx, 0, 0, w, h)
    const { data } = this.ctx.getImageData(0, 0, w, h)
    const out = new Float32Array(w * h)
    for (let i = 0; i < out.length; i++) out[i] = (data[i * 4] * 0.3 + data[i * 4 + 1] * 0.59 + data[i * 4 + 2] * 0.11) / 255
    return { w, h, data: out }
  }
  close() { this.cursor.close() }
}

const span = (c: Clip) => {
  const [a, b] = [localTime(c, c.start), localTime(c, c.start + c.length - 1)]
  return [Math.floor(Math.min(a, b)), Math.ceil(Math.max(a, b))] as const
}

/** Follows what is inside a window, forward, backward or both, and ties the window to it. */
export async function followWindow(id: string, way: 'forward' | 'backward' | 'both') {
  const clip = currentClip()
  const m = mediaById(clip?.media ?? null)
  const node = currentNode()
  const w = node?.windows.find((x) => x.id === id)
  if (video().level === 'timeline' || !clip || !m || m.kind !== 'video' || !node || !w) return notify('A window can follow only what is in a video clip.')
  const nodeId = node.id
  const s = sequence()
  const [low, high] = span(clip)
  const here = Math.round(gradeTime())
  const ratio = m.width / m.height
  const job = startJob('Following the window')
  const look = new Looker(m.id, ratio, s.fps)
  const found = new Map<number, [number, number, number, number]>()
  let lost: number | null = null
  try {
    const start = windowAt(w, here, ratio)
    found.set(here, [start.x, start.y, 1, 0])
    const total = (way !== 'backward' ? high - here : 0) + (way !== 'forward' ? here - low : 0)
    let done = 0
    for (const dir of way === 'both' ? [1, -1] : way === 'forward' ? [1] : [-1]) {
      let last = await look.gray(here)
      if (!last) break
      let lastP = pyramid(last)
      let [x, y, scale, turn] = [start.x, start.y, 1, 0]
      let guess: [number, number] = [0, 0]
      let total_: [number, number, number, number] = [1, 0, 0, 0]
      let anchor: Anchor | null = null
      for (let f = here + dir; dir > 0 ? f <= high : f >= low; f += dir) {
        if (job.stopped) break
        const next = await look.gray(f)
        if (!next) break
        const nextP = pyramid(next)
        const { h } = next
        const [rx, ry] = [start.w * scale, start.h * scale]
        const angle = turn + (start.rotate * Math.PI) / 180
        // How far out a point is, 1 being the window's edge. What is meant is in the middle; the edge is often background.
        const out = (px: number, py: number) => {
          const [dx, dy] = [px / h - x, py / h - y]
          const [u, v] = [dx * Math.cos(angle) + dy * Math.sin(angle), -dx * Math.sin(angle) + dy * Math.cos(angle)]
          const [p, q] = [u / Math.max(rx, 0.03), v / Math.max(ry, 0.03)]
          return w.kind === 'gradient' ? Math.abs(v) / 0.3 : w.kind === 'box' ? Math.max(Math.abs(p), Math.abs(q)) : Math.hypot(p, q)
        }
        const inside = (px: number, py: number) => out(px, py) < (w.kind === 'gradient' ? 1 : 0.9)
        const trust = (px: number, py: number) => (w.kind === 'gradient' ? 1 : Math.exp(-5 * out(px, py) ** 2))
        const move = step(lastP, nextP, inside, guess, trust)
        if (!move || move.sure < 0.12) { lost = f; break }
        anchor ??= new Anchor(lastP, inside, trust)
        const [px, py] = [x * h, y * h]
        total_ = anchor.hold(nextP, after(move.m, total_))
        const [nx, ny] = through(total_, start.x * h, start.y * h)
        guess = [nx - px, ny - py]
        x = nx / h; y = ny / h
        scale = Math.hypot(total_[0], total_[1])
        turn = Math.atan2(total_[1], total_[0])
        found.set(f, [x, y, scale, turn])
        last = next; lastP = nextP
        job.step(++done / Math.max(1, total), `Frame ${done} of ${total}`)
        if (done % 6 === 0) await new Promise((r) => setTimeout(r, 0))
      }
    }
  } finally {
    look.close()
    job.end()
  }
  const keys = [...found.keys()].sort((a, b) => a - b)
  if (keys.length < 2) return notify('There is not enough detail inside the window to follow. Make it larger, or put it over an edge or pattern.')
  // What was followed the other way before is kept, joined on where the two meet.
  const old = w.path
  const from = Math.min(keys[0], old && way !== 'both' ? old.from : Infinity)
  const to = Math.max(keys[keys.length - 1], old && way !== 'both' ? old.from + old.moves.length - 1 : -Infinity)
  const moves = Array.from({ length: to - from + 1 }, (_, i) => {
    const f = from + i
    const own = found.get(f)
    if (own) return own
    const o = old?.moves[f - old.from]
    const ref = old?.moves[here - old.from]
    const now = found.get(here)!
    return o && ref ? ([o[0] - ref[0] + now[0], o[1] - ref[1] + now[1], (o[2] / ref[2]) * now[2], o[3] - ref[3] + now[3]] as [number, number, number, number]) : found.get(f < keys[0] ? keys[0] : keys[keys.length - 1])!
  })
  const wasAt = windowAt(w, here, ratio)
  edit('Follow', (d, p) => {
    const graphs = [...d.tracks.flatMap((t) => t.clips.map((c) => graphOf(c as Clip))), ...p.groups.map((g) => g.graph)]
    const n = graphs.flatMap((g) => g.nodes).find((x) => x.id === nodeId) as GradeNode | undefined
    const target = n?.windows.find((x) => x.id === id)
    if (!target) return
    target.path = { from, at: here, moves }
    Object.assign(target, { x: wasAt.x / ratio, y: wasAt.y, w: wasAt.w, h: wasAt.h, rotate: wasAt.rotate })
  })
  if (lost !== null) notify(`The window lost what it was following at frame ${lost - low}. Move it there by hand and follow on from that frame.`)
}

/** Works out how the camera shook, for the frames of a clip. */
export async function steady(clip: Clip) {
  const m = mediaById(clip.media)
  if (m?.kind !== 'video') return
  const s = sequence()
  const [low, high] = span(clip)
  const job = startJob(`Steadying ${clip.name}`)
  const look = new Looker(m.id, m.width / m.height, s.fps, 400)
  const moves: Shake['moves'] = [[0, 0, 0, 0]]
  try {
    let last = await look.gray(low)
    let lastP = last && pyramid(last)
    for (let f = low + 1; f <= high && last && !job.stopped; f++) {
      const next = await look.gray(f)
      if (!next) break
      const nextP = pyramid(next)
      const was = moves[moves.length - 1]
      const move = step(lastP!, nextP, () => true)
      if (move && move.sure > 0.15) {
        const [a, b, tx, ty] = move.m
        const [cx, cy] = [next.w / 2, next.h / 2]
        moves.push([was[0] + (a * cx - b * cy + tx - cx) / next.h, was[1] + (b * cx + a * cy + ty - cy) / next.h, was[2] + Math.log(Math.hypot(a, b)), was[3] + Math.atan2(b, a)])
      } else moves.push([...was])
      last = next; lastP = nextP
      job.step((f - low) / Math.max(1, high - low), `Frame ${f - low} of ${high - low}`)
      if (f % 6 === 0) await new Promise((r) => setTimeout(r, 0))
    }
  } finally {
    look.close()
    job.end()
  }
  if (job.stopped || moves.length < 2) return
  const id = uid()
  await keepShake(id, { from: low, moves })
  editClips('Steady', [clip.id], (c) => { c.steady = { on: true, id, smooth: c.steady?.smooth ?? 50, zoom: c.steady?.zoom ?? true } })
}

/** Finds the cuts inside footage that was already edited, and cuts it there. */
export async function findCuts(clip: Clip) {
  const m = mediaById(clip.media)
  if (m?.kind !== 'video') return
  const s = sequence()
  await openMedia(m.id)
  const job = startJob(`Finding cuts in ${clip.name}`)
  const look = new Looker(m.id, m.width / m.height, s.fps, 64)
  const diffs: number[] = []
  const [low, high] = span(clip)
  try {
    let last = await look.gray(low)
    for (let f = low + 1; f <= high && last && !job.stopped; f++) {
      const next = await look.gray(f)
      if (!next) break
      let d = 0
      for (let i = 0; i < next.data.length; i++) d += Math.abs(next.data[i] - last.data[i])
      diffs.push(d / next.data.length)
      last = next
      job.step((f - low) / Math.max(1, high - low))
      if (f % 20 === 0) await new Promise((r) => setTimeout(r, 0))
    }
  } finally {
    look.close()
    job.end()
  }
  if (job.stopped) return
  // A cut stands far out from the change just before and after it, as fast movement does not.
  const cuts = diffs.flatMap((d, i) => {
    const near = [...diffs.slice(Math.max(0, i - 8), i), ...diffs.slice(i + 1, i + 9)]
    const usual = near.reduce((a, b) => a + b, 0) / Math.max(1, near.length)
    return d > 0.06 && d > usual * 3.5 && d >= Math.max(...near) ? [i + 1] : []
  })
  if (!cuts.length) return notify('No cuts were found in this clip.')
  edit('Cut at scene changes', (d) => {
    for (const at of cuts) {
      const frame = Math.round(clip.reverse ? clip.start + clip.length - framesTo(clip, clip.in + at) : clip.start + framesTo(clip, clip.in + at))
      const track = d.tracks.find((t) => t.id === trackOf(s, clip.id)!.id)!
      const under = track.clips.find((c) => c.start < frame && c.start + c.length > frame)
      if (under) split(d, frame, withLinked(d, [under.id]))
    }
  })
  notify(`${cuts.length} ${cuts.length === 1 ? 'cut' : 'cuts'} found.`)
}
