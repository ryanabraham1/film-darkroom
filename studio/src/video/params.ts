// From a node to the numbers its shaders take.
import { apply, lightXYZ, rebalance, type Mat3 } from '../engine/color'
import { curveThrough } from '../engine/settings'
import type { Point } from '../state/edit'
import { BLENDS, ZONES, type GradeNode, type HueCurves, type Keyer, type Tone, type Window } from './model'
import { CURVE_SIZE, GRADE, KEY, WARP_SIZE, WINDOW_STRIDE } from './shaders'
import { fromWork, toWork } from './spaces'

const pc = (v: number) => v / 100
/** A wheel's color and brightness as one push for each channel. */
const push = (t: Tone) => [t[0] + t[3], t[1] + t[3], t[2] + t[3]]
const still = (t: Tone) => t.every((v) => v === 0)
const isLine = (p: Point[]) => p.length === 2 && p[0][0] === 0 && p[0][1] === 0 && p[1][0] === 1 && p[1][1] === 1

/** Warmer is to the right, as a photographer sets it, and so is magenta. */
export function lightMatrix(node: Pick<GradeNode, 'exposure' | 'temp' | 'tint'>): Mat3 {
  const gain = 2 ** node.exposure
  const m = node.temp || node.tint ? rebalance(null, lightXYZ(1e6 / (153.8 - node.temp * 0.8), node.tint * 1.2)) : [1, 0, 0, 0, 1, 0, 0, 0, 1]
  return m.map((v) => v * gain)
}

/** A working color in the light a node gives it. */
export function inLight(node: Pick<GradeNode, 'exposure' | 'temp' | 'tint'>, work: number[]): number[] {
  return node.exposure || node.temp || node.tint ? apply(lightMatrix(node), work.map(fromWork)).map(toWork) : work
}
/** The offset that makes a color gray after lift, gain and gamma, which are the shader's own. Its brightness stays. */
export function grayOffset(node: GradeNode, work: number[]): Tone {
  const WHITE = 0.867
  const [lift, gain, gamma] = [push(node.lift), push(node.gain), push(node.gamma)]
  const lit = inLight(node, work).map((v) => v + node.offset[3] * 0.25)
  const slope = [0, 1, 2].map((c) => 1 + gain[c] * 0.5 - lift[c] * 0.3)
  const out = lit.map((v, c) => { const x = (v / WHITE) * slope[c] + lift[c] * 0.3; return x > 0 ? x ** (2 ** -gamma[c]) : x })
  const y = (out[0] + out[1] + out[2]) / 3
  const back = [0, 1, 2].map((c) => (((y > 0 ? y ** (2 ** gamma[c]) : y) - lift[c] * 0.3) / (Math.abs(slope[c]) < 0.05 ? 1 : slope[c])) * WHITE)
  return [...back.map((v, c) => Math.min(1, Math.max(-1, (v - lit[c]) / 0.25))), node.offset[3]] as Tone
}

/** A hue curve goes around: what leaves on the right comes back on the left. */
export function around(points: Point[]): (x: number) => number {
  if (!points.length) return () => 0.5
  return curveThrough([...points.map(([x, y]) => [x - 1, y] as Point), ...points, ...points.map(([x, y]) => [x + 1, y] as Point)])
}
export const across = (points: Point[]) => (points.length > 1 ? curveThrough(points) : () => points[0]?.[1] ?? 0.5)

export function curveRows(node: GradeNode): Float32Array {
  const out = new Float32Array(CURVE_SIZE * 4 * 3)
  const { y, r, g, b } = node.curves
  const one = [r, g, b, y].map(curveThrough)
  const h = node.hues
  const hue = [h.hueHue, h.hueSat, h.hueLum].map(around)
  const [lumSat, satSat, satLum] = [h.lumSat, h.satSat, h.satLum].map(across)
  for (let i = 0; i < CURVE_SIZE; i++) {
    const x = i / (CURVE_SIZE - 1)
    one.forEach((f, c) => (out[i * 4 + c] = f(x)))
    hue.forEach((f, c) => (out[(CURVE_SIZE + i) * 4 + c] = f(x)))
    out.set([lumSat(x), satSat(x), satLum(x), 0], (CURVE_SIZE * 2 + i) * 4)
  }
  return out
}

/** A closed smooth line through a drawn path's points. */
export function smoothPath(points: Point[], per = 6): Point[] {
  if (points.length < 3) return []
  const n = points.length
  const out: Point[] = []
  for (let i = 0; i < n; i++) {
    const [a, b, c, d] = [-1, 0, 1, 2].map((k) => points[(i + k + n) % n])
    for (let s = 0; s < per; s++) {
      const t = s / per
      const f = (k: 0 | 1) => 0.5 * (2 * b[k] + (c[k] - a[k]) * t + (2 * a[k] - 5 * b[k] + 4 * c[k] - d[k]) * t * t + (3 * b[k] - a[k] - 3 * c[k] + d[k]) * t ** 3)
      out.push([f(0), f(1)])
    }
  }
  return out
}

/** A drawn path between the moments it was drawn at. */
export function shapeAt(w: Window, local: number): Point[] {
  if (!w.shapes.length) return w.points
  if (local <= w.shapes[0].t) return w.shapes[0].points
  for (let i = 1; i < w.shapes.length; i++) {
    const [a, b] = [w.shapes[i - 1], w.shapes[i]]
    if (local >= b.t) continue
    const u = (local - a.t) / (b.t - a.t)
    return a.points.length === b.points.length ? a.points.map((p, k) => [p[0] + (b.points[k][0] - p[0]) * u, p[1] + (b.points[k][1] - p[1]) * u]) : a.points
  }
  return w.shapes[w.shapes.length - 1].points
}

/** Takes a window out, with its keys. Those of the windows after it follow them to their new places. */
export function dropWindow(n: GradeNode, id: string) {
  const at = n.windows.findIndex((w) => w.id === id)
  if (at < 0) return
  n.windows.splice(at, 1)
  n.keys = Object.fromEntries(Object.entries(n.keys).flatMap(([path, keys]) => {
    const [, i, rest] = /^windows\.(\d+)\.(.+)$/.exec(path) ?? []
    return i === undefined || Number(i) < at ? [[path, keys]] : Number(i) === at ? [] : [[`windows.${Number(i) - 1}.${rest}`, keys]]
  }))
}

/** Where a window is at a moment of its clip, with what it was tracked to added. `ratio` is the frame's width by its height. */
export function windowAt(w: Window, local: number, ratio: number): { x: number; y: number; w: number; h: number; rotate: number } {
  const own = { x: w.x * ratio, y: w.y, w: w.w, h: w.h, rotate: w.rotate }
  const { path } = w
  if (!path?.moves.length) return own
  const at = (t: number) => path.moves[Math.min(path.moves.length - 1, Math.max(0, Math.round(t) - path.from))]
  const [x0, y0, s0, r0] = at(path.at)
  const [x1, y1, s1, r1] = at(local)
  // The path is of a point of the picture; the window rides on it, turning and growing around that point.
  const s = s1 / s0
  const r = r1 - r0
  const [dx, dy] = [own.x - x0, own.y - y0]
  return {
    x: x1 + s * (dx * Math.cos(r) - dy * Math.sin(r)), y: y1 + s * (dx * Math.sin(r) + dy * Math.cos(r)),
    w: own.w * s, h: own.h * s, rotate: own.rotate + (r * 180) / Math.PI,
  }
}

export function windowParams(windows: Window[], local: number, ratio: number) {
  const live = windows.filter((w) => w.on)
  const heads = new Float32Array(Math.max(1, live.length) * WINDOW_STRIDE)
  const points: number[] = []
  live.forEach((w, i) => {
    const at = windowAt(w, local, ratio)
    const o = i * WINDOW_STRIDE
    heads.set([
      ['ellipse', 'box', 'gradient', 'path'].indexOf(w.kind), at.x, at.y, at.w, at.h, (at.rotate * Math.PI) / 180, pc(w.soft), pc(w.opacity),
      w.invert ? 1 : 0, ['add', 'subtract', 'intersect'].indexOf(w.op), points.length / 2,
    ], o)
    if (w.kind === 'path') {
      const scale = at.w / w.w
      const line = smoothPath(shapeAt(w, local)).map(([x, y]) => [x * scale, y * scale])
      heads[o + 11] = line.length
      points.push(...line.flat())
    }
  })
  return { count: live.length, heads, points: points.length ? new Float32Array(points) : new Float32Array(2) }
}

export const selects = (n: GradeNode) => n.keyer.on || n.windows.some((w) => w.on) || n.subject !== 'off'

export function keyParams(n: GradeNode, w: number, h: number, windows: number, outer: number) {
  const k = n.keyer
  return KEY.pack({
    outW: w, outH: h, keyer: k.on ? 1 : 0, keyInvert: k.invert ? 1 : 0, hue: k.hue, hueWidth: k.hueWidth, hueSoft: k.hueSoft,
    satLow: pc(k.satLow), satHigh: pc(k.satHigh), satSoft: pc(k.satSoft), lumLow: pc(k.lumLow), lumHigh: pc(k.lumHigh), lumSoft: pc(k.lumSoft),
    black: pc(k.black), white: pc(k.white), windows, subject: ['off', 'subject', 'background'].indexOf(n.subject), outer,
  })
}

/** How far a color key selects a color given as hue, saturation and brightness, by the shader's own rules. */
export function keyOf(k: Keyer, [h, s, l]: number[]): number {
  const smooth = (a: number, b: number, v: number) => { const t = Math.min(1, Math.max(0, (v - a) / (b - a))); return t * t * (3 - 2 * t) }
  const band = (v: number, low: number, high: number, soft: number) => smooth(low - Math.max(soft, 0.004), low + 0.001, v) * (1 - smooth(high - 0.001, high + Math.max(soft, 0.004), v))
  const away = Math.abs(((h - k.hue + 540) % 360) - 180)
  const hue = k.hueWidth >= 359 ? 1 : (1 - smooth(k.hueWidth / 2 - 0.01, k.hueWidth / 2 + Math.max(k.hueSoft, 0.1), away)) * smooth(0.008, 0.05, s)
  return hue * band(s, pc(k.satLow), k.satHigh > 99.5 ? 9 : pc(k.satHigh), pc(k.satSoft)) * band(l, k.lumLow < 0.5 ? -9 : pc(k.lumLow), k.lumHigh > 99.5 ? 9 : pc(k.lumHigh), pc(k.lumSoft))
}
/** Draws one range of a key in until it leaves a color out: the one that keeps most of `keep`, and then of its own width. */
export function leaveOut(k: Keyer, color: number[], keep: number[][]): Partial<Keyer> | null {
  const off = Math.abs(((color[0] - k.hue + 540) % 360) - 180)
  const ways: Partial<Keyer>[] = [{ hueWidth: Math.max(2, Math.floor((off - k.hueSoft) * 2) - 2) }]
  for (const [low, high, soft, v] of [['satLow', 'satHigh', k.satSoft, color[1] * 100], ['lumLow', 'lumHigh', k.lumSoft, color[2] * 100]] as const)
    ways.push({ [low]: Math.min(100, Math.ceil(v + soft + 1)) }, { [high]: Math.max(0, Math.floor(v - soft - 1)) })
  const good = ways.map((way) => {
    const next = { ...k, ...way }
    const part = Math.min(next.hueWidth / Math.max(1, k.hueWidth), (next.satHigh - next.satLow) / Math.max(1, k.satHigh - k.satLow), (next.lumHigh - next.lumLow) / Math.max(1, k.lumHigh - k.lumLow))
    return { way, part, kept: keep.filter((c) => keyOf(next, c) > 0.5).length, left: keyOf(next, color) }
  }).filter((w) => w.left < 0.1 && w.part > 0)
  return good.sort((a, b) => b.kept - a.kept || b.part - a.part)[0]?.way ?? null
}

export const hasHues = (h: HueCurves) => Object.values(h).some((p: Point[]) => p.some(([, y]) => y !== 0.5))

export interface LutUse { amount: number; into: Mat3; out: Mat3; low: number[]; high: number[] }

export function gradeParams(n: GradeNode, o: { w: number; h: number; frame: number; keyed: boolean; film: number; lut: LutUse | null; show: boolean; part?: 'before' | 'after' }) {
  // Around the film engine a node runs twice: up to the film, and from it on.
  const early = o.part !== 'after'
  const late = o.part !== 'before'
  const on = <T,>(when: boolean, v: T, rest: T) => (when ? v : rest)
  const none = [0, 0, 0]
  const same: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1]
  const fx = n.fx
  const zone = ZONES.flatMap((z) => [n.zones[z].ev, n.zones[z].x, n.zones[z].y, n.zones[z].sat])
  const warp = new Float32Array(WARP_SIZE)
  n.warp.forEach((v, i) => warp.set(v, i * 3))
  const { lut } = o
  return GRADE.pack({
    outW: o.w, outH: o.h, frame: Math.floor(o.frame) % 65536,
    light: on(early, lightMatrix(n), same), lift: on(early, push(n.lift), none), gamma: on(early, push(n.gamma), none),
    gain: on(early, push(n.gain), none), offset: on(early, push(n.offset), none), contrast: on(early, 2 ** (n.contrast / 100), 1), pivot: n.pivot,
    shadows: on(early, pc(n.shadows), 0), highlights: on(early, pc(n.highlights), 0), whites: on(early, pc(n.whites), 0), blacks: on(early, pc(n.blacks), 0),
    low: push(n.low), mid: push(n.mid), high: push(n.high), lowEdge: n.lowEdge, highEdge: n.highEdge,
    logs: early && !(still(n.low) && still(n.mid) && still(n.high)) ? 1 : 0, zones: early && zone.some((v) => v !== 0) ? 1 : 0, zone,
    mixing: early && n.mixer.some((v, i) => v !== (i % 4 ? 0 : 1)) ? 1 : 0, mixer: n.mixer, keepLuma: n.keepLuma ? 1 : 0, mono: early && n.mono ? 1 : 0,
    curves: early && !Object.values(n.curves).every(isLine) ? 1 : 0, hues: early && hasHues(n.hues) ? 1 : 0,
    warping: early && warp.some((v) => v !== 0) ? 1 : 0, warp, softLow: on(early, pc(n.softLow), 0), softHigh: on(early, pc(n.softHigh), 0),
    saturation: on(early, 1 + pc(n.saturation), 1), boost: on(early, pc(n.boost), 0), hue: on(early, n.hue, 0),
    blur: on(early, pc(n.blur), 0), sharpen: on(early, pc(n.sharpen), 0), detail: on(early, pc(n.detail), 0), mist: on(early, pc(n.mist), 0),
    film: o.part ? 0 : o.film, lut: late && lut ? lut.amount : 0, lutIn: lut?.into ?? same, lutOut: lut?.out ?? same,
    lutLow: lut?.low ?? none, lutHigh: lut?.high ?? [1, 1, 1],
    glow: on(early, pc(fx.glow), 0), halation: on(early, pc(fx.halation), 0), vignette: on(late, pc(fx.vignette), 0), vMid: pc(fx.vignetteMid),
    vRound: pc(fx.vignetteRound), vFeather: pc(fx.vignetteFeather), fringe: on(early, pc(fx.fringe), 0), distort: on(early, pc(fx.distort), 0),
    weave: on(early, pc(fx.weave), 0), dust: on(late, pc(fx.dust), 0), scratches: on(late, pc(fx.scratches), 0), flicker: on(late, pc(fx.flicker), 0),
    pixelate: on(early, pc(fx.pixelate), 0), posterize: on(late, pc(fx.posterize), 0),
    grain: on(late, pc(fx.grain), 0), grainSize: 0.8 + (fx.grainSize / 100) * 3.2, grainColor: pc(fx.grainColor),
    spill: early && n.keyer.on ? pc(n.keyer.spill) : 0, spillHue: n.keyer.hue, mix_: on(late, pc(n.mix), 1), invert: n.invertKey ? 1 : 0,
    keyed: late && o.keyed ? 1 : 0, show: late && o.show ? 1 : 0,
  })
}

export const blendIndex = (b: string) => BLENDS.findIndex(([id]) => id === b)
