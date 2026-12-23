// Editing a timeline: placing, cutting, trimming and moving clips. Every function changes the sequence it is given,
// which the store hands it as a draft.
import { uid } from '../state/edit'
import { endOf, footageAt, framesTo, localTime, speedAt, type Clip, type Key, type Graph, type Media, type Sequence, type Track, type Transition } from './model'

export const sequenceEnd = (s: Sequence) => s.tracks.reduce((m, t) => t.clips.reduce((n, c) => Math.max(n, endOf(c)), m), 0)
export const allClips = (s: Sequence) => s.tracks.flatMap((t) => t.clips)
export const findClip = (s: Sequence, id: string | null) => allClips(s).find((c) => c.id === id)
export const trackOf = (s: Sequence, id: string) => s.tracks.find((t) => t.clips.some((c) => c.id === id))
const sort = (t: Track) => t.clips.sort((a, b) => a.start - b.start)
const timed = (c: Clip) => c.kind === 'media' && !c.freeze

/** Footage a clip could still use before its head and after its tail, in timeline frames. */
export function handles(clip: Clip, media: Media | undefined, fps: number): [number, number] {
  if (!timed(clip) || !media || media.kind === 'image') return [Infinity, Infinity]
  const total = media.duration * fps
  const before = Math.max(0, -framesTo(clip, 0))
  const after = Math.max(0, framesTo(clip, total) - clip.length)
  return clip.reverse ? [after, before] : [before, after]
}

/** Moves the head of a clip by `by` frames, its footage staying where it is. */
function moveHead(c: Clip, by: number) {
  if (timed(c) && !c.reverse) c.in = footageAt(c, by)
  // A frozen frame stays the one it is.
  if (!timed(c) && !c.freeze) c.in += by
  c.start += by
  c.length -= by
}
function moveTail(c: Clip, by: number) {
  if (timed(c) && c.reverse) c.in = footageAt(c, -by)
  c.length += by
}

/** For one edit: the new link shared by the later halves of linked clips that it cuts at the same place. */
export type Links = Map<string, string>

/** A second clip from `at` on, with the first one ending there. */
function cut(track: Track, clip: Clip, at: number, links: Links = new Map()): Clip | null {
  if (at <= clip.start || at >= endOf(clip)) return null
  const rest: Clip = { ...(JSON.parse(JSON.stringify(clip)) as Clip), id: uid(), transition: null, fadeIn: 0 }
  if (clip.link) {
    const key = `${clip.link} ${at}`
    if (!links.has(key)) links.set(key, uid())
    rest.link = links.get(key)!
  }
  moveHead(rest, at - clip.start)
  moveTail(clip, at - endOf(clip))
  clip.fadeOut = 0
  track.clips.push(rest)
  sort(track)
  return rest
}

/** Clears a stretch of a track, trimming or splitting what is in the way. */
export function clear(track: Track, from: number, to: number, keep: Set<string> = new Set(), links?: Links) {
  if (to <= from) return
  for (const c of [...track.clips]) {
    if (keep.has(c.id) || endOf(c) <= from || c.start >= to) continue
    if (c.start < from && endOf(c) > to) {
      const rest = cut(track, c, from, links)!
      moveHead(rest, to - from)
    } else if (c.start < from) moveTail(c, from - endOf(c))
    else if (endOf(c) > to) {
      moveHead(c, to - c.start)
      c.transition = null
    } else track.clips.splice(track.clips.findIndex((x) => x.id === c.id), 1)
  }
  sort(track)
  refit(track)
}

export function place(track: Track, clip: Clip, links?: Links) {
  clear(track, clip.start, endOf(clip), undefined, links)
  track.clips.push(clip)
  sort(track)
}

/** Opens `by` frames at `at` on every unlocked track, splitting what runs across. */
export function makeRoom(s: Sequence, at: number, by: number, links: Links = new Map()) {
  for (const t of s.tracks) {
    if (t.lock) continue
    for (const c of [...t.clips]) if (c.start < at && endOf(c) > at) cut(t, c, at, links)
    for (const c of t.clips) if (c.start >= at) c.start += by
  }
  for (const m of s.markers) if (m.t >= at) m.t += by
}

/** Splits clips at a frame: the given ones, or all under it on unlocked tracks. */
export function split(s: Sequence, at: number, ids?: string[]): string[] {
  const made: string[] = []
  const links: Links = new Map()
  for (const t of s.tracks) {
    if (t.lock) continue
    for (const c of [...t.clips]) {
      if (ids && !ids.includes(c.id)) continue
      const rest = cut(t, c, at, links)
      if (rest) made.push(rest.id)
    }
  }
  return made
}

export function withLinked(s: Sequence, ids: string[]): string[] {
  const links = new Set(allClips(s).filter((c) => ids.includes(c.id) && c.link).map((c) => c.link))
  return allClips(s).filter((c) => ids.includes(c.id) || (c.link && links.has(c.link))).map((c) => c.id)
}

/** Closes `from` to `to` on each track where nothing is left in it. */
function closeUp(s: Sequence, from: number, to: number) {
  const free = s.tracks.filter((t) => !t.lock && !t.clips.some((c) => c.start < to && endOf(c) > from))
  for (const t of free) for (const c of t.clips) if (c.start >= to) c.start -= to - from
  if (!free.length) return
  for (const m of s.markers) if (m.t >= to) m.t -= to - from
}

export function remove(s: Sequence, ids: string[], ripple: boolean) {
  const gone = allClips(s).filter((c) => ids.includes(c.id) && !trackOf(s, c.id)!.lock).map((c) => [c.start, endOf(c)] as const)
  for (const t of s.tracks) if (!t.lock) t.clips = t.clips.filter((c) => !ids.includes(c.id))
  if (!ripple) return
  // From the last to the first, so that closing one gap does not move another.
  const gaps: [number, number][] = []
  for (const [a, b] of gone.sort((x, y) => x[0] - y[0])) {
    const last = gaps[gaps.length - 1]
    if (last && a <= last[1]) last[1] = Math.max(last[1], b)
    else gaps.push([a, b])
  }
  for (const [a, b] of gaps.reverse()) closeUp(s, a, b)
}

/** Deletes the empty stretch under a frame of a track. */
export function closeGap(s: Sequence, trackId: string, at: number) {
  const t = s.tracks.find((x) => x.id === trackId)
  if (!t || t.clips.some((c) => c.start <= at && endOf(c) > at)) return
  const next = t.clips.find((c) => c.start > at)
  if (!next) return
  const from = t.clips.filter((c) => endOf(c) <= at).reduce((m, c) => Math.max(m, endOf(c)), 0)
  closeUp(s, from, next.start)
}

/** Takes out what is between two frames on every unlocked track, closing it up or leaving it empty. */
export function lift(s: Sequence, from: number, to: number, ripple: boolean) {
  const links: Links = new Map()
  for (const t of s.tracks) if (!t.lock) clear(t, from, to, undefined, links)
  if (ripple) closeUp(s, from, to)
}

export type TrimMode = 'trim' | 'ripple' | 'roll' | 'slip' | 'slide'

const neighbors = (t: Track, c: Clip) => {
  const i = t.clips.findIndex((x) => x.id === c.id)
  return [t.clips[i - 1], t.clips[i + 1]] as const
}

/** How far a trim may go, given the footage there is and the clips beside it. */
export function trimLimits(s: Sequence, media: Media[], id: string, edge: 'head' | 'tail', mode: TrimMode): [number, number] {
  const t = trackOf(s, id)
  const c = findClip(s, id)
  if (!t || !c) return [0, 0]
  const has = (x: Clip) => handles(x, media.find((m) => m.id === x.media), s.fps).map(Math.floor) as [number, number]
  const [head, tail] = has(c)
  const [prev, next] = neighbors(t, c)
  const touching = { prev: prev && endOf(prev) === c.start ? prev : null, next: next && next.start === endOf(c) ? next : null }
  if (mode === 'slip') return c.reverse ? [-head, tail] : [-tail, head]
  if (mode === 'slide') {
    const low = Math.max(prev ? (touching.prev ? 1 - prev.length : endOf(prev) - c.start) : -c.start, touching.next ? -has(touching.next)[0] : -Infinity)
    const high = Math.min(next ? (touching.next ? next.length - 1 : next.start - endOf(c)) : Infinity, touching.prev ? has(touching.prev)[1] : Infinity)
    return [Math.min(low, 0), Math.max(high, 0)]
  }
  if (edge === 'head') {
    if (mode === 'roll' && touching.prev) return [Math.max(1 - touching.prev.length, -head), Math.min(c.length - 1, has(touching.prev)[1])]
    if (mode === 'ripple') return [-head, c.length - 1]
    return [Math.max(-head, prev ? endOf(prev) - c.start : -c.start), c.length - 1]
  }
  if (mode === 'roll' && touching.next) return [Math.max(1 - c.length, -has(touching.next)[0]), Math.min(tail, touching.next.length - 1)]
  if (mode === 'ripple') return [1 - c.length, tail]
  return [1 - c.length, Math.min(tail, next ? next.start - endOf(c) : Infinity)]
}

/** One trim on a clip and those linked to it. The sound of a clip follows its picture as far as both can go. */
export function trim(s: Sequence, media: Media[], id: string, edge: 'head' | 'tail', by: number, mode: TrimMode): number {
  const main = findClip(s, id)
  if (!main) return 0
  const at = edge === 'head' ? main.start : endOf(main)
  const ids = withLinked(s, [id]).filter((x) => {
    const c = findClip(s, x)!
    return !trackOf(s, x)!.lock && (x === id || mode === 'slip' || mode === 'slide' ? c.start === main.start || x === id : (edge === 'head' ? c.start : endOf(c)) === at)
  })
  for (const x of ids) {
    const [low, high] = trimLimits(s, media, x, edge, mode)
    by = Math.min(high, Math.max(low, by))
  }
  if (!by) return 0
  const before = new Map(ids.map((x) => [x, endOf(findClip(s, x)!)]))
  for (const x of ids) {
    const t = trackOf(s, x)!
    const c = findClip(s, x)!
    const [prev, next] = neighbors(t, c)
    if (mode === 'slip') c.in = footageAt(c, c.reverse ? by : -by)
    else if (mode === 'slide') {
      if (prev && endOf(prev) === c.start) moveTail(prev, by)
      if (next && next.start === endOf(c)) moveHead(next, by)
      c.start += by
    } else if (edge === 'head') {
      if (mode === 'roll' && prev && endOf(prev) === c.start) moveTail(prev, by)
      moveHead(c, by)
      if (mode === 'ripple') c.start -= by
    } else {
      if (mode === 'roll' && next && next.start === endOf(c)) moveHead(next, by)
      moveTail(c, by)
    }
  }
  if (mode === 'ripple') {
    const shift = edge === 'head' ? -by : by
    const from = Math.min(...before.values())
    for (const t of s.tracks) {
      if (t.lock) continue
      const crossed = !t.clips.some((c) => ids.includes(c.id)) && t.clips.some((c) => c.start < from && endOf(c) > from)
      if (!crossed) for (const c of t.clips) if (!ids.includes(c.id) && c.start >= from) c.start += shift
    }
    for (const m of s.markers) if (m.t >= from) m.t += shift
  }
  for (const t of s.tracks) { sort(t); refit(t) }
  return by
}

/** Moves clips in time and across tracks of their kind, over whatever they land on. */
export function move(s: Sequence, ids: string[], by: number, up: number) {
  const moving = ids.filter((id) => trackOf(s, id) && !trackOf(s, id)!.lock)
  const clips = moving.map((id) => ({ clip: findClip(s, id)!, from: trackOf(s, id)! }))
  if (!clips.length) return
  by = Math.max(by, -Math.min(...clips.map((x) => x.clip.start)))
  const kinds = { video: s.tracks.filter((t) => t.kind === 'video'), audio: s.tracks.filter((t) => t.kind === 'audio') }
  // Tracks move only as far as all of a kind can, so a group keeps its shape. Sound stays put when picture moves up.
  const lead = clips[0].from.kind
  for (const { from } of clips) if (from.kind === lead) {
    const i = kinds[lead].indexOf(from)
    up = Math.max(-i, Math.min(kinds[lead].length - 1 - i, up))
  }
  const targets = clips.map(({ from }) => (from.kind === lead ? kinds[lead][kinds[lead].indexOf(from) + up] : from))
  if (targets.some((t) => t.lock)) return
  for (const t of s.tracks) t.clips = t.clips.filter((c) => !moving.includes(c.id))
  const plain = clips.map(({ clip }) => clip)
  plain.forEach((c) => (c.start = Math.round(c.start + by)))
  const links: Links = new Map()
  plain.forEach((c, i) => clear(targets[i], c.start, endOf(c), new Set(moving), links))
  plain.forEach((c, i) => { targets[i].clips.push(c); sort(targets[i]) })
}

/** Changes how fast clips go. They go on showing the same footage, and so get longer or shorter. */
export function setSpeed(s: Sequence, media: Media[], ids: string[], speed: number | Key[], ripple: boolean) {
  for (const id of ids) {
    const c = findClip(s, id)
    const t = c && trackOf(s, id)
    if (!c || !t || t.lock || c.kind !== 'media' || c.freeze) continue
    const was = endOf(c)
    const all = (media.find((m) => m.id === c.media)?.duration ?? Infinity) * s.fps
    let last = footageAt(c, c.length)
    // Lengths are whole frames. Less than one left over is the rounding of an earlier change, and is given back.
    if (all > last && all - last < speedAt(c, last)) last = all
    if (typeof speed === 'number') c.speed = speed
    else c.ramp = speed
    let length = Math.max(1, Math.round(framesTo(c, last)))
    if (Number.isFinite(all)) length = Math.max(1, Math.min(length, Math.floor(framesTo(c, all) + 0.001)))
    const next = neighbors(t, c)[1]
    if (!ripple && next) length = Math.min(length, next.start - c.start)
    c.length = length
    if (ripple) for (const o of t.clips) if (o.id !== c.id && o.start >= was) o.start += endOf(c) - was
    refit(t)
  }
}

/** The clip a transition at this one's head comes from, when the two touch. */
export function comesFrom(t: Track, c: Clip): Clip | undefined {
  const prev = neighbors(t, c)[0]
  return prev && endOf(prev) === c.start ? prev : undefined
}

/** A transition no longer than what its two clips have, from the cut out. */
export function fitTransition(t: Track, c: Clip, wanted: Transition): Transition {
  const prev = comesFrom(t, c)
  const room = 2 * Math.min(c.length, prev ? prev.length : c.length)
  return { ...wanted, length: Math.max(2, Math.min(wanted.length, room)) }
}

/** Shortens transitions that no longer fit the clips on both sides of them. */
function refit(t: Track) {
  for (const c of t.clips) if (c.transition) {
    const { length } = fitTransition(t, c, c.transition)
    if (length !== c.transition.length) c.transition.length = length
  }
}

/** Another frame rate, with everything staying at the time it was. */
export function setRate(s: Sequence, fps: number) {
  const k = fps / s.fps
  const at = (v: number) => Math.round(v * k)
  const rekey = (keys: Clip['keys']) => { for (const list of Object.values(keys)) for (const x of list) x.t *= k }
  const regrade = (g: Graph) => {
    for (const n of g.nodes) {
      rekey(n.keys)
      for (const w of n.windows) {
        for (const x of w.shapes) x.t *= k
        if (!w.path?.moves.length) continue
        // One place for each frame, so there must be as many of them as there now are frames.
        const { from, moves } = w.path
        const first = at(from)
        const count = Math.max(1, at(from + moves.length - 1) - first + 1)
        w.path = { from: first, at: at(w.path.at), moves: Array.from({ length: count }, (_, i) => [...moves[Math.min(moves.length - 1, Math.max(0, Math.round((first + i) / k) - from))]] as (typeof moves)[number]) }
      }
    }
  }
  for (const t of s.tracks) for (const c of t.clips) {
    const end = at(endOf(c))
    c.start = at(c.start)
    c.length = Math.max(1, end - c.start)
    c.in *= k
    c.fadeIn = at(c.fadeIn)
    c.fadeOut = at(c.fadeOut)
    rekey(c.keys)
    for (const x of c.ramp ?? []) x.t *= k
    if (c.transition) c.transition.length = Math.max(2, at(c.transition.length))
    if (c.title) c.title.motionLength = Math.max(1, at(c.title.motionLength))
    if (c.steady) c.steady.per = (c.steady.per ?? 1) / k
    if (c.marks) c.marks.per = (c.marks.per ?? 1) / k
    for (const v of c.versions) regrade(v.graph)
  }
  if (s.graph) regrade(s.graph)
  for (const m of s.markers) m.t = at(m.t)
  if (s.range) s.range = [at(s.range[0]), Math.max(at(s.range[0]) + 1, at(s.range[1]))]
  s.fps = fps
}

export interface Shown {
  clip: Clip
  track: Track
  /** The clip's own time, for its picture and its keys. */
  local: number
}
export type Layer = Shown & { from?: Shown | null; transition?: Transition; t?: number }

/** What is on screen at a frame, bottom to top. A clip under a transition also names the one it comes from. */
export function layersAt(s: Sequence, frame: number): Layer[] {
  const out: Layer[] = []
  const video = s.tracks.filter((t) => t.kind === 'video')
  const solo = video.some((t) => t.solo)
  for (const track of video) {
    if (!track.on || (solo && !track.solo)) continue
    const shown = (clip: Clip): Shown => ({ clip, track, local: localTime(clip, frame) })
    const i = track.clips.findIndex((c) => frame >= c.start && frame < endOf(c))
    const now = track.clips[i]
    const under = (c: Clip | undefined) => {
      if (!c?.transition) return null
      const from = comesFrom(track, c)
      const { length } = c.transition
      const start = from ? c.start - length / 2 : c.start
      return frame >= start && frame < start + length ? { from, t: (frame - start + 0.5) / length } : null
    }
    const next = track.clips.find((c) => c.start > frame)
    const coming = now ? under(now) ?? null : null
    const going = under(next)
    if (going && next && going.from?.on !== false && next.on) out.push({ ...shown(next), from: going.from ? shown(going.from) : null, transition: next.transition!, t: going.t })
    else if (coming && now.on) out.push({ ...shown(now), from: coming.from?.on ? shown(coming.from) : null, transition: now.transition!, t: coming.t })
    else if (now?.on) out.push(shown(now))
  }
  return out
}

/** Frames an edge would catch on: cuts, markers, the playhead. */
export function snapPoints(s: Sequence, without: string[], playhead: number): number[] {
  const points = new Set<number>([0, playhead, ...s.markers.map((m) => m.t)])
  for (const c of allClips(s)) if (!without.includes(c.id)) points.add(c.start).add(endOf(c))
  if (s.range) s.range.forEach((v) => points.add(v))
  return [...points]
}
export function snap(values: number[], points: number[], reach: number): number {
  let best = Infinity
  for (const v of values) for (const p of points) if (Math.abs(p - v) < Math.abs(best)) best = p - v
  return Math.abs(best) <= reach ? best : 0
}

export function timecode(frame: number, fps: number): string {
  const whole = Math.round(fps)
  const f = Math.max(0, Math.round(frame))
  const two = (v: number) => String(Math.floor(v)).padStart(2, '0')
  const seconds = Math.floor(f / whole)
  return `${two(seconds / 3600)}:${two((seconds / 60) % 60)}:${two(seconds % 60)}:${two(f % whole)}`
}
/** Reads 1:02:03, 2:10 (seconds and frames), or a plain frame number. */
export function readTimecode(text: string, fps: number): number | null {
  const parts = text.trim().split(/[:;.]/).map(Number)
  if (!text.trim() || parts.some((v) => !Number.isFinite(v))) return null
  const [f = 0, s = 0, m = 0, h = 0] = parts.reverse()
  return Math.round(((h * 60 + m) * 60 + s) * Math.round(fps) + f)
}

/** The picture edit as a CMX 3600 list, which other editors read. */
export function edl(s: Sequence, name: string): string {
  const rows = s.tracks.filter((t) => t.kind === 'video' && t.on)[0]?.clips.filter((c) => c.kind === 'media') ?? []
  return [`TITLE: ${name}`, 'FCM: NON-DROP FRAME', '', ...rows.flatMap((c, i) => [
    `${String(i + 1).padStart(3, '0')}  AX       V     C        ${[c.in, footageAt(c, c.length), c.start, endOf(c)].map((v) => timecode(v, s.fps)).join(' ')}`,
    // The list has one speed for a clip: for a ramp, the one that covers the same footage in the same time.
    ...(c.speed !== 1 || c.reverse || c.ramp?.length ? [`M2   AX       ${((c.reverse ? -1 : 1) * ((footageAt(c, c.length) - c.in) / c.length) * s.fps).toFixed(1).padStart(5, '0')}                ${timecode(c.in, s.fps)}`] : []),
    `* FROM CLIP NAME: ${c.name}`, '',
  ])].join('\n')
}

/**
 * When a clip is heard, with the overlaps of its crossfades, and how loud its edges are at a frame. Given the media, two
 * sounds cross only where there is sound of both: one that ends at the cut would leave a hole after it.
 */
export function heard(track: Track, clip: Clip, media?: Media[], fps = 0): { from: number; to: number; edge: (frame: number) => number } {
  const has = (c: Clip) => (media ? handles(c, media.find((m) => m.id === c.media), fps) : [Infinity, Infinity])
  const next = track.clips.find((c) => c.start === endOf(clip) && c.transition)
  const prev = clip.transition ? comesFrom(track, clip) : undefined
  /** From where to where the sounds on both sides of a cut are heard together. */
  const across = (a: Clip, b: Clip) => [b.start - Math.min(b.transition!.length / 2, has(b)[0]), b.start + Math.min(b.transition!.length / 2, has(a)[1])]
  const [from, met] = prev ? across(prev, clip) : [clip.start, clip.start]
  const [parting, to] = next ? across(clip, next) : [endOf(clip), endOf(clip)]
  const fadeIn = prev ? met - from : Math.max(clip.fadeIn, clip.transition?.length ?? 0)
  const fadeOut = next ? to - parting : clip.fadeOut
  // Equal power, so that a crossfade does not dip in the middle.
  const rise = (v: number) => Math.sin((Math.min(1, Math.max(0, v)) * Math.PI) / 2)
  return { from, to, edge: (f) => (fadeIn ? rise((f - from) / fadeIn) : 1) * (fadeOut ? rise((to - f) / fadeOut) : 1) }
}
