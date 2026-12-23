// What a video project holds: its media, its timelines, and the grade of every clip. Plain data, all of it, so that a
// project can be kept, copied and undone whole. Times on a timeline are whole frames of it.
import { neutral, uid, type Film, type Point } from '../state/edit'

export type Ease = 'smooth' | 'linear' | 'hold'
/** A value at a moment, counted in timeline frames from the start of the clip's own footage, so trims never move it. */
export interface Key { t: number; v: number; ease: Ease }
export type Keys = Record<string, Key[]>

// --- Grades -------------------------------------------------------------------------------------------------------

/** Red, green, blue and brightness of a wheel. */
export type Tone = [number, number, number, number]
export type WindowKind = 'ellipse' | 'box' | 'gradient' | 'path'

/** How a window moved from the frame it was drawn on: x, y, scale and turn for each frame from `from`. */
export interface Path { from: number; at: number; moves: [number, number, number, number][] }

export interface Window {
  id: string
  kind: WindowKind
  name: string
  on: boolean
  op: 'add' | 'subtract' | 'intersect'
  invert: boolean
  x: number
  y: number
  /** Half its size, as a part of the frame's height. */
  w: number
  h: number
  rotate: number
  soft: number
  opacity: number
  /** For a drawn path: points around its middle, in the same units as `w`. */
  points: Point[]
  /** The drawn path at other moments, when it is animated. */
  shapes: { t: number; points: Point[] }[]
  path: Path | null
}

export interface HueCurves { hueHue: Point[]; hueSat: Point[]; hueLum: Point[]; lumSat: Point[]; satSat: Point[]; satLum: Point[] }
export const ZONES = ['black', 'dark', 'shadow', 'light', 'highlight', 'specular'] as const
export type Zone = (typeof ZONES)[number]
/** Exposure in stops, a color push as x and y, and saturation. */
export interface ZoneTone { ev: number; x: number; y: number; sat: number }

export const WARP_HUES = 12
export const WARP_RINGS = 4

export interface Keyer {
  on: boolean
  invert: boolean
  hue: number
  hueWidth: number
  hueSoft: number
  satLow: number
  satHigh: number
  satSoft: number
  lumLow: number
  lumHigh: number
  lumSoft: number
  /** Below this a key is cleaned to nothing, above that to everything. */
  black: number
  white: number
  blur: number
  spill: number
}

export interface Effects {
  grain: number; grainSize: number; grainColor: number
  halation: number; halationSize: number
  glow: number; glowSize: number; glowFrom: number
  vignette: number; vignetteMid: number; vignetteRound: number; vignetteFeather: number
  fringe: number; distort: number
  weave: number; dust: number; scratches: number; flicker: number
  pixelate: number; posterize: number
}

export interface GradeNode {
  id: string
  kind: 'grade' | 'parallel' | 'layer'
  name: string
  on: boolean
  x: number
  y: number
  mix: number
  blend: Blend
  exposure: number; temp: number; tint: number
  contrast: number; pivot: number
  lift: Tone; gamma: Tone; gain: Tone; offset: Tone
  low: Tone; mid: Tone; high: Tone; lowEdge: number; highEdge: number
  zones: Record<Zone, ZoneTone>
  shadows: number; highlights: number; whites: number; blacks: number
  saturation: number; boost: number; hue: number
  mixer: number[]; mono: boolean; keepLuma: boolean
  curves: { y: Point[]; r: Point[]; g: Point[]; b: Point[] }
  softLow: number; softHigh: number
  hues: HueCurves
  /** For each hue and ring of saturation: hue turn in degrees, saturation and brightness as parts of one. */
  warp: [number, number, number][]
  keyer: Keyer
  windows: Window[]
  /** Which side of the clip's cutout this node works on. */
  subject: 'off' | 'subject' | 'background'
  invertKey: boolean
  blur: number; sharpen: number; sharpenSize: number; detail: number; mist: number
  noise: { luma: number; color: number; frames: number; motion: number }
  film: Film
  filmMix: number
  /** 'lut' looks the film's color up; 'engine' develops every frame, with its real grain and halation. */
  filmMode: 'lut' | 'engine'
  lut: string | null
  lutMix: number
  fx: Effects
  keys: Keys
}

/** `slot` orders what goes into a mixer. A key edge carries a node's selection instead of its picture. */
export interface Edge { from: string; to: string; slot: number; key: boolean }
export interface Graph { nodes: GradeNode[]; edges: Edge[] }
export interface Version { id: string; name: string; graph: Graph }

export const HUES_FLAT = (): HueCurves => ({ hueHue: [], hueSat: [], hueLum: [], lumSat: [], satSat: [], satLum: [] })
const line = (): Point[] => [[0, 0], [1, 1]]
export const flatCurves = () => ({ y: line(), r: line(), g: line(), b: line() })
export const noEffects = (): Effects => ({
  grain: 0, grainSize: 50, grainColor: 40, halation: 0, halationSize: 40, glow: 0, glowSize: 40, glowFrom: 60,
  vignette: 0, vignetteMid: 50, vignetteRound: 0, vignetteFeather: 60, fringe: 0, distort: 0,
  weave: 0, dust: 0, scratches: 0, flicker: 0, pixelate: 0, posterize: 0,
})
export const newKeyer = (): Keyer => ({
  on: false, invert: false, hue: 120, hueWidth: 60, hueSoft: 20, satLow: 0, satHigh: 100, satSoft: 10,
  lumLow: 0, lumHigh: 100, lumSoft: 10, black: 0, white: 100, blur: 0, spill: 0,
})
export const noFilm = (): Film => ({ ...neutral().film, id: null })

export function newNode(name = '', at: Partial<GradeNode> = {}): GradeNode {
  return {
    id: uid(), kind: 'grade', name, on: true, x: 0, y: 0, mix: 100, blend: 'normal',
    exposure: 0, temp: 0, tint: 0, contrast: 0, pivot: 0.464,
    lift: [0, 0, 0, 0], gamma: [0, 0, 0, 0], gain: [0, 0, 0, 0], offset: [0, 0, 0, 0],
    low: [0, 0, 0, 0], mid: [0, 0, 0, 0], high: [0, 0, 0, 0], lowEdge: 0.33, highEdge: 0.62,
    zones: Object.fromEntries(ZONES.map((z) => [z, { ev: 0, x: 0, y: 0, sat: 0 }])) as Record<Zone, ZoneTone>,
    shadows: 0, highlights: 0, whites: 0, blacks: 0, saturation: 0, boost: 0, hue: 0,
    mixer: [1, 0, 0, 0, 1, 0, 0, 0, 1], mono: false, keepLuma: false,
    curves: flatCurves(), softLow: 0, softHigh: 0, hues: HUES_FLAT(),
    warp: [], keyer: newKeyer(), windows: [], subject: 'off', invertKey: false,
    blur: 0, sharpen: 0, sharpenSize: 20, detail: 0, mist: 0, noise: { luma: 0, color: 0, frames: 0, motion: 50 },
    film: noFilm(), filmMix: 100, filmMode: 'lut', lut: null, lutMix: 100, fx: noEffects(), keys: {},
    ...at,
  }
}

export const IN = 'in'
export const OUT = 'out'
export function newGraph(): Graph {
  const node = newNode('')
  return { nodes: [node], edges: [{ from: IN, to: node.id, slot: 0, key: false }, { from: node.id, to: OUT, slot: 0, key: false }] }
}

/** Whether a node still does nothing at all. */
export function untouched(node: GradeNode): boolean {
  const { id: _i, x: _x, y: _y, name: _n, ...now } = node
  const { id: _j, x: _u, y: _v, name: _m, ...base } = newNode()
  return JSON.stringify(now) === JSON.stringify(base)
}

// --- Clips --------------------------------------------------------------------------------------------------------

export const BLENDS = [
  ['normal', 'Normal'], ['multiply', 'Multiply'], ['screen', 'Screen'], ['overlay', 'Overlay'], ['soft', 'Soft light'],
  ['add', 'Add'], ['subtract', 'Subtract'], ['difference', 'Difference'], ['darken', 'Darken'], ['lighten', 'Lighten'],
  ['color', 'Color'], ['luma', 'Brightness'],
] as const
export type Blend = (typeof BLENDS)[number][0]

export const TRANSITIONS = [
  ['dissolve', 'Dissolve', 'Fades'], ['film', 'Film dissolve', 'Fades'], ['black', 'Through black', 'Fades'], ['white', 'Through white', 'Fades'],
  ['blur', 'Soft focus', 'Fades'], ['melt', 'Brightness melt', 'Fades'],
  ['wipe', 'Wipe', 'Moves'], ['slide', 'Slide over', 'Moves'], ['push', 'Push', 'Moves'], ['whip', 'Whip pan', 'Moves'],
  ['zoom', 'Zoom through', 'Moves'], ['spin', 'Spin', 'Moves'],
  ['iris', 'Iris', 'Shapes'], ['clock', 'Clock', 'Shapes'], ['blinds', 'Blinds', 'Shapes'], ['blocks', 'Blocks', 'Shapes'],
  ['burn', 'Film burn', 'Film'], ['leak', 'Light leak', 'Film'], ['roll', 'Frame roll', 'Film'], ['glitch', 'Glitch', 'Film'],
] as const
export type TransitionKind = (typeof TRANSITIONS)[number][0]
/** Sits on the cut at the head of its clip, half before it and half after. */
export interface Transition { kind: TransitionKind; length: number; angle: number; soft: number }

export interface Title {
  text: string
  font: string
  weight: number
  italic: boolean
  size: number
  color: string
  align: 'left' | 'center' | 'right'
  x: number
  y: number
  spacing: number
  leading: number
  outline: number
  outlineColor: string
  shadow: number
  box: number
  boxColor: string
  /** How it comes on and goes off, and over how many frames. */
  motion: 'none' | 'fade' | 'rise' | 'type' | 'track' | 'scroll'
  motionLength: number
}

export interface Cutout {
  on: boolean
  /** Names the kept masks. */
  id: string
  show: 'subject' | 'background'
  shrink: number
  feather: number
}

/** How tracking marks look. `per` is how many frames were looked at for each frame now, as it is for steadying. */
export interface Marks {
  id: string
  color: string
  ink: string
  fill: number
  outline: number
  /** How many arcs leave each box. */
  links: number
  /** The height of the numbers, in hundredths of the frame's. */
  text: number
  per?: number
}

export interface Clip {
  id: string
  kind: 'media' | 'title' | 'solid' | 'adjust' | 'marks'
  name: string
  media: string | null
  start: number
  length: number
  /** Where in the footage the clip starts, in timeline frames, and how fast it goes from there. */
  in: number
  speed: number
  /** Speeds the footage is taken at on the way, in parts of one, over `speed`. Keyed to the footage, as other keys are. */
  ramp: Key[]
  reverse: boolean
  freeze: boolean
  /** Clips with the same link are picked, moved and trimmed together. */
  link: string | null
  on: boolean
  mark: string
  transition: Transition | null
  // Picture
  space: string | null
  x: number; y: number; scale: number; stretch: number; rotate: number
  flipX: boolean; flipY: boolean
  cropL: number; cropT: number; cropR: number; cropB: number; cropSoft: number
  opacity: number
  blend: Blend
  fit: 'fit' | 'fill'
  versions: Version[]
  version: number
  group: string | null
  color: string
  title: Title | null
  marks: Marks | null
  cutout: Cutout | null
  /** Names a denoised copy of the footage, used in place of it. */
  clean: string | null
  /** `per` is how many frames were measured for each frame now, once the timeline's rate has changed. */
  steady: { on: boolean; id: string; smooth: number; zoom: boolean; per?: number } | null
  // Sound
  gain: number; pan: number
  fadeIn: number; fadeOut: number
  isolate: number
  keys: Keys
}

export interface Track {
  id: string
  kind: 'video' | 'audio'
  name: string
  on: boolean
  solo: boolean
  lock: boolean
  clips: Clip[]
  gain: number
  pan: number
  eq: { low: number; mid: number; midHz: number; high: number; cut: number }
  squash: { on: boolean; threshold: number; ratio: number; makeup: number }
}

export interface Marker { id: string; t: number; name: string; color: string }

export interface Sequence {
  id: string
  name: string
  width: number
  height: number
  fps: number
  tracks: Track[]
  markers: Marker[]
  range: [number, number] | null
  graph: Graph | null
  out: 'rec709' | 'rec709-22' | 'rec709-24' | 'p3'
  gain: number
}

export interface Media {
  id: string
  name: string
  kind: 'video' | 'audio' | 'image'
  /** In seconds. */
  duration: number
  width: number
  height: number
  fps: number
  sound: boolean
  codec: string
  deep: boolean
  space: string
  size: number
  added: number
  folder: string
}

export interface Still { id: string; name: string; graph: Graph; added: number }
export interface Group { id: string; name: string; graph: Graph }

export interface Project {
  id: string
  name: string
  media: Media[]
  sequences: Sequence[]
  active: string
  stills: Still[]
  groups: Group[]
  /** Media taken out of the project, whose files go once undo can no longer bring them back. */
  gone: string[]
}

export const newTrack = (kind: Track['kind'], name: string): Track => ({
  id: uid(), kind, name, on: true, solo: false, lock: false, clips: [], gain: 0, pan: 0,
  eq: { low: 0, mid: 0, midHz: 1500, high: 0, cut: 20 }, squash: { on: false, threshold: -20, ratio: 3, makeup: 0 },
})

/** Tracks are kept bottom to top: video 1 first, then audio 1 first. */
export const newSequence = (name: string, o: Partial<Sequence> = {}): Sequence => ({
  id: uid(), name, width: 1920, height: 1080, fps: 24, markers: [], range: null, graph: null, out: 'rec709', gain: 0,
  tracks: [newTrack('video', 'V1'), newTrack('video', 'V2'), newTrack('audio', 'A1'), newTrack('audio', 'A2')], ...o,
})

export function newProject(name: string): Project {
  const sequence = newSequence('Timeline 1')
  return { id: uid() + uid(), name, media: [], sequences: [sequence], active: sequence.id, stills: [], groups: [], gone: [] }
}

export const newTitle = (text = 'Title'): Title => ({
  text, font: 'Inter Variable', weight: 600, italic: false, size: 9, color: '#ffffff', align: 'center', x: 50, y: 50, spacing: 0,
  leading: 120, outline: 0, outlineColor: '#000000', shadow: 0, box: 0, boxColor: '#000000', motion: 'fade', motionLength: 12,
})

export const newMarks = (): Marks => ({ id: '', color: '#d01208', ink: '#ffffff', fill: 50, outline: 0, links: 1, text: 1.1 })

export function newClip(kind: Clip['kind'], o: Partial<Clip>): Clip {
  return {
    id: uid(), kind, name: '', media: null, start: 0, length: 1, in: 0, speed: 1, ramp: [], reverse: false, freeze: false, link: null, on: true, mark: '',
    transition: null, space: null, x: 0, y: 0, scale: 100, stretch: 100, rotate: 0, flipX: false, flipY: false,
    cropL: 0, cropT: 0, cropR: 0, cropB: 0, cropSoft: 0, opacity: 100, blend: 'normal', fit: 'fit',
    versions: [{ id: uid(), name: 'Grade 1', graph: newGraph() }], version: 0, group: null, color: '#808080', title: null, marks: null,
    cutout: null, clean: null, steady: null, gain: 0, pan: 0, fadeIn: 0, fadeOut: 0, isolate: 0, keys: {}, ...o,
  }
}

export const graphOf = (clip: Clip): Graph => clip.versions[clip.version]?.graph ?? clip.versions[0].graph
export const activeSequence = (p: Project): Sequence => p.sequences.find((s) => s.id === p.active) ?? p.sequences[0]
export const endOf = (c: Clip) => c.start + c.length

// --- Keyframes ----------------------------------------------------------------------------------------------------

export function valueAt(keys: Key[], t: number): number {
  if (t <= keys[0].t) return keys[0].v
  for (let i = 1; i < keys.length; i++) {
    const [a, b] = [keys[i - 1], keys[i]]
    if (t >= b.t) continue
    if (a.ease === 'hold') return a.v
    const u = (t - a.t) / (b.t - a.t)
    return a.v + (b.v - a.v) * (a.ease === 'smooth' ? u * u * (3 - 2 * u) : u)
  }
  return keys[keys.length - 1].v
}

/** Puts a key at `t`, in order, in place of one already there. */
export function putKey(keys: Key[], t: number, v: number, ease: Ease = 'smooth'): Key[] {
  const old = keys.find((k) => Math.abs(k.t - t) < 0.5)
  return [...keys.filter((k) => k !== old), { t, v, ease: old?.ease ?? ease }].sort((a, b) => a.t - b.t)
}

/** A copy of something with keys, as it is at a moment. What has none is handed back as it is. */
export function atTime<T extends { keys: Keys }>(thing: T, t: number): T {
  const paths = Object.keys(thing.keys).filter((p) => thing.keys[p].length)
  if (!paths.length) return thing
  const copy = { ...thing } as Record<string, unknown>
  for (const path of paths) {
    const steps = path.split('.')
    let at = copy
    for (const step of steps.slice(0, -1)) {
      const inner = at[step]
      at[step] = Array.isArray(inner) ? [...inner] : { ...(inner as object) }
      at = at[step] as Record<string, unknown>
    }
    at[steps[steps.length - 1]] = valueAt(thing.keys[path], t)
  }
  return copy as T
}

/** The clip's own time at a frame of the timeline: what keys, tracks and masks are counted in. */
export function localTime(clip: Clip, frame: number): number {
  if (clip.freeze) return clip.in
  const gone = frame - clip.start
  return footageAt(clip, clip.reverse ? clip.length - 1 - gone : gone)
}

// --- Speed ramps --------------------------------------------------------------------------------------------------
// The speed is known for every place in the footage. How long the footage up to a place takes to play is the sum of
// one over it, and where the footage is after some time is that sum read backwards.

interface Pace { from: number; to: number; first: number; last: number; step: number; sum: Float64Array }
const paces = new Map<string, Pace>()
function paceOf(ramp: Key[]): Pace {
  const name = JSON.stringify(ramp)
  let p = paces.get(name)
  if (!p) {
    const [a, b] = [ramp[0], ramp[ramp.length - 1]]
    // Fine enough that a cut or a key never lands a visible part of a frame off.
    const n = Math.max(1, Math.min(60000, Math.ceil((b.t - a.t) * 8)))
    const step = (b.t - a.t) / n
    const sum = new Float64Array(n + 1)
    for (let i = 0; i < n; i++) sum[i + 1] = sum[i] + step / Math.max(valueAt(ramp, a.t + (i + 0.5) * step), 0.01)
    p = { from: a.t, to: b.t, first: Math.max(a.v, 0.01), last: Math.max(b.v, 0.01), step, sum }
    paces.set(name, p)
    if (paces.size > 60) paces.delete(paces.keys().next().value!)
  }
  return p
}
/** How long the footage from the ramp's first key to a place takes. */
function spent({ from, to, first, last, step, sum }: Pace, x: number): number {
  if (x <= from) return (x - from) / first
  if (x >= to) return sum[sum.length - 1] + (x - to) / last
  const i = Math.min(sum.length - 2, Math.floor((x - from) / step))
  return sum[i] + (sum[i + 1] - sum[i]) * ((x - from) / step - i)
}
function reached({ from, to, first, last, step, sum }: Pace, t: number): number {
  const end = sum[sum.length - 1]
  if (t <= 0) return from + t * first
  if (t >= end) return to + (t - end) * last
  let [a, b] = [0, sum.length - 1]
  while (b - a > 1) { const m = (a + b) >> 1; if (sum[m] <= t) a = m; else b = m }
  return from + (a + (t - sum[a]) / (sum[b] - sum[a])) * step
}
type Paced = Pick<Clip, 'in' | 'speed' | 'ramp'>
/** The place in the footage after `n` frames of the timeline, counted from the clip's earliest footage. */
export function footageAt(c: Paced, n: number): number {
  if (!c.ramp?.length) return c.in + n * c.speed
  const p = paceOf(c.ramp)
  return reached(p, spent(p, c.in) + n * c.speed)
}
/** The other way round: how many frames of the timeline it takes to get to a place in the footage. */
export function framesTo(c: Paced, x: number): number {
  if (!c.ramp?.length) return (x - c.in) / c.speed
  const p = paceOf(c.ramp)
  return (spent(p, x) - spent(p, c.in)) / c.speed
}
/** How fast a clip goes at a place in its footage. */
export const speedAt = (c: Paced, x: number) => c.speed * (c.ramp?.length ? valueAt(c.ramp, x) : 1)

/** Fills in what a project kept by an older version of the app does not have. */
export function revive(p: Project): Project {
  const node = (n: GradeNode): GradeNode => {
    const base = newNode()
    return {
      ...base, ...n, zones: { ...base.zones, ...n.zones }, curves: { ...base.curves, ...n.curves }, hues: { ...base.hues, ...n.hues },
      keyer: { ...base.keyer, ...n.keyer }, noise: { ...base.noise, ...n.noise }, film: { ...base.film, ...n.film }, fx: { ...base.fx, ...n.fx },
    }
  }
  const graph = (g: Graph): Graph => ({ edges: g.edges, nodes: g.nodes.map(node) })
  return {
    ...newProject(p.name), ...p,
    stills: (p.stills ?? []).map((s) => ({ ...s, graph: graph(s.graph) })),
    groups: (p.groups ?? []).map((s) => ({ ...s, graph: graph(s.graph) })),
    sequences: p.sequences.map((s) => ({
      ...newSequence(s.name), ...s, graph: s.graph && graph(s.graph),
      tracks: s.tracks.map((t) => ({
        ...newTrack(t.kind, t.name), ...t,
        clips: t.clips.map((c) => ({ ...newClip(c.kind, {}), ...c, versions: c.versions.map((v) => ({ ...v, graph: graph(v.graph) })) })),
      })),
    })),
  }
}
