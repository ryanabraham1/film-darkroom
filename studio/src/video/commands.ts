// What the buttons, menus and keys do to the timeline and to a grade.
import type { Draft } from 'immer'
import { uid } from '../state/edit'
import { notify } from '../state/library'
import * as db from '../state/db'
import type { Picked } from './media'
import {
  endOf, graphOf, IN, localTime, newClip, newGraph, newNode, newSequence, newTitle, newTrack, OUT, untouched,
  type Clip, type Cutout, type GradeNode, type Graph, type Media, type Sequence, type Title, type Track, type Transition, type TransitionKind,
} from './model'
import { closeSource, hop, play, seek, setPlainClip, snapshotUrl, stop } from './player'
import {
  addMedia, change, currentClip, currentGraph, currentNode, edit, editClips, editGraph, editNode, mediaById, put, sequence, video,
} from './store'
import { comesFrom, findClip, fitTransition, layersAt, lift, makeRoom, move, place, remove, sequenceEnd, split, trackOf, trim, withLinked, type Links, type TrimMode } from './timeline'

export const plainClip = (m: Media, fps: number): Clip => newClip('media', {
  media: m.id, name: m.name.replace(/\.[^.]+$/, ''), length: Math.max(1, Math.round(m.duration * fps)), in: 0,
})
setPlainClip(plainClip)

// --- Onto the timeline --------------------------------------------------------------------------------------------

/** A timeline with nothing on it takes the shape and frame rate of the first footage put there. */
function adopt(s: Draft<Sequence>, m: Media | undefined) {
  if (m?.kind !== 'video' || s.tracks.some((t) => t.clips.length)) return
  s.fps = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60].reduce((a, b) => (Math.abs(b - m.fps) < Math.abs(a - m.fps) ? b : a))
  const big = Math.max(m.width, m.height)
  const k = big > 4096 ? 4096 / big : 1
  s.width = Math.round((m.width * k) / 2) * 2
  s.height = Math.round((m.height * k) / 2) * 2
}

const firstOpen = (s: Sequence, kind: Track['kind'], wanted: string | null) =>
  s.tracks.find((t) => t.id === wanted && t.kind === kind && !t.lock) ?? s.tracks.find((t) => t.kind === kind && !t.lock)

export type How = 'insert' | 'over' | 'end' | 'above'
export interface Spot { track?: string; at?: number }

/** Puts media on the timeline, with its sound on a track of its own. */
export function addClips(list: { media: Media; from?: number; to?: number }[], how: How, spot: Spot = {}) {
  closeSource()
  const made: string[] = []
  let end = 0
  edit(how === 'insert' ? 'Insert' : how === 'end' ? 'Add to the end' : 'Place', (s) => {
    adopt(s, list[0]?.media)
    let at = Math.max(0, spot.at ?? (how === 'end' ? sequenceEnd(s) : Math.round(video().frame)))
    const clips = list.map(({ media, from = 0, to }) => {
      const whole = plainClip(media, s.fps)
      const length = Math.max(1, Math.round((to ?? media.duration) * s.fps) - Math.round(from * s.fps))
      return { media, clip: { ...whole, in: Math.round(from * s.fps), length } }
    })
    const total = clips.reduce((n, c) => n + c.clip.length, 0)
    const links: Links = new Map()
    if (how === 'insert') makeRoom(s, at, total, links)
    const target = spot.track ? s.tracks.find((t) => t.id === spot.track) : undefined
    for (const { media, clip } of clips) {
      clip.start = at
      const link = media.kind === 'video' && media.sound ? uid() : null
      if (media.kind !== 'audio') {
        let track = target?.kind === 'video' ? target : firstOpen(s, 'video', video().target.video)
        if (how === 'above') track = s.tracks.filter((t) => t.kind === 'video' && !t.lock).find((t) => !t.clips.some((c) => c.start < at + clip.length && endOf(c) > at) && s.tracks.filter((o) => o.kind === 'video').indexOf(t) > 0)
          ?? addTrackTo(s, 'video')
        if (!track || track.lock) continue
        place(track, { ...clip, link }, links)
        made.push(track.clips.find((c) => c.start === at)!.id)
      }
      if (media.sound) {
        const video_ = target?.kind === 'video' ? s.tracks.filter((t) => t.kind === 'video').indexOf(target) : 0
        const audio = s.tracks.filter((t) => t.kind === 'audio')
        const track = target?.kind === 'audio' ? target : how === 'above' ? audio.find((t) => !t.lock && !t.clips.some((c) => c.start < at + clip.length && endOf(c) > at)) ?? addTrackTo(s, 'audio')
          : (video_ > 0 && audio[video_] && !audio[video_].lock ? audio[video_] : firstOpen(s, 'audio', video().target.audio))
        if (track && !track.lock) {
          const sound = { ...clip, id: uid(), link }
          place(track, sound, links)
          made.push(sound.id)
        }
      }
      at += clip.length
    }
    end = at
  })
  put({ picked: made })
  if (how !== 'over' && end) seek(how === 'end' ? video().frame : end)
}

/** Files dropped on the timeline: added to the project, then placed. */
export async function dropFiles(files: Picked[], how: How, spot: Spot) {
  const media = await addMedia(files)
  if (media.length) addClips(media.map((m) => ({ media: m })), how, spot)
}

export function addTrackTo(s: Draft<Sequence>, kind: Track['kind']): Draft<Track> {
  const n = s.tracks.filter((t) => t.kind === kind).length + 1
  const track = newTrack(kind, `${kind === 'video' ? 'V' : 'A'}${n}`)
  const at = kind === 'video' ? s.tracks.filter((t) => t.kind === 'video').length : s.tracks.length
  s.tracks.splice(at, 0, track)
  return s.tracks[at]
}
export const addTrack = (kind: Track['kind']) => edit(kind === 'video' ? 'Add video track' : 'Add sound track', (s) => void addTrackTo(s, kind))
export const removeTrack = (id: string) => edit('Delete track', (s) => {
  const t = s.tracks.find((x) => x.id === id)
  if (!t || s.tracks.filter((x) => x.kind === t.kind).length < 2) return
  s.tracks = s.tracks.filter((x) => x.id !== id)
  for (const kind of ['video', 'audio'] as const) s.tracks.filter((x) => x.kind === kind).forEach((x, i) => { if (/^[VA]\d+$/.test(x.name)) x.name = `${kind === 'video' ? 'V' : 'A'}${i + 1}` })
})
export const setTrack = (id: string, label: string, recipe: (t: Draft<Track>) => void, hold = false) => edit(label, (s) => { const t = s.tracks.find((x) => x.id === id); if (t) recipe(t) }, hold)

/** Something made here rather than filmed, on the first track with room above the playhead's picture. */
function addMade(clip: Clip, label: string) {
  closeSource()
  edit(label, (s) => {
    const at = Math.round(video().frame)
    clip.start = at
    const tracks = s.tracks.filter((t) => t.kind === 'video')
    const top = tracks.reduce((n, t, i) => (t.clips.some((c) => c.start < at + clip.length && endOf(c) > at) ? i : n), -1)
    const free = tracks.slice(top + 1).find((t) => !t.lock) ?? addTrackTo(s, 'video')
    place(free, clip)
  })
  put({ picked: [clip.id] })
}
const seconds = (n: number) => Math.round(n * sequence().fps)
export const addTitle = (title: Partial<Title>, name = 'Title', length = 5) => addMade(newClip('title', { name, length: seconds(length), title: { ...newTitle(), ...title } }), 'Add title')
export const addSolid = (color: string) => addMade(newClip('solid', { name: 'Color', length: seconds(5), color }), 'Add color')
export const addAdjust = () => addMade(newClip('adjust', { name: 'Adjustment', length: seconds(5) }), 'Add adjustment')

export const TITLES: { name: string; note: string; length: number; title: Partial<Title> }[] = [
  { name: 'Centered title', note: 'Fades', length: 5, title: { text: 'Your title' } },
  { name: 'Lower name', note: 'Rises', length: 5, title: { text: 'First Last\nWhat they do', size: 4.6, align: 'left', x: 20, y: 82, weight: 600, motion: 'rise', shadow: 30 } },
  { name: 'Caption', note: 'With a box', length: 3, title: { text: 'What is being said', size: 4.4, y: 88, weight: 500, box: 65, motion: 'none' } },
  { name: 'Wide opening', note: 'Spreads apart', length: 6, title: { text: 'OPENING', size: 8, spacing: 40, weight: 300, motion: 'track' } },
  { name: 'Typed line', note: 'Letter by letter', length: 5, title: { text: 'Somewhere, early morning', size: 5, align: 'left', x: 32, y: 78, font: '"Courier New", "Liberation Mono", monospace', weight: 400, motion: 'type', motionLength: 48 } },
  { name: 'Rolling credits', note: 'Scrolls up', length: 12, title: { text: 'Directed by\nFirst Last\n\nPhotographed by\nFirst Last\n\nEdited by\nFirst Last', size: 5, leading: 150, weight: 500, motion: 'scroll' } },
]

// --- Cutting ------------------------------------------------------------------------------------------------------

export const picked = () => { const s = sequence(); return video().linking ? withLinked(s, video().picked) : video().picked.filter((id) => findClip(s, id)) }

export function cutHere() {
  const s = sequence()
  const at = Math.round(video().frame)
  const ids = picked().filter((id) => { const c = findClip(s, id)!; return c.start < at && endOf(c) > at })
  let made: string[] = []
  edit('Cut', (d) => { made = split(d, at, ids.length ? ids : undefined) })
  if (ids.length) put({ picked: made })
}
export function cutAt(id: string, at: number) {
  edit('Cut', (s) => void split(s, Math.round(at), video().linking ? withLinked(s, [id]) : [id]))
}
export function deletePicked(ripple: boolean) {
  const ids = picked()
  if (!ids.length) return
  edit(ripple ? 'Delete and close up' : 'Delete', (s) => remove(s, ids, ripple))
  put({ picked: [] })
}
/** Trims the picked clip under the playhead, or the top one there, to the playhead, and closes the gap. */
export function trimHere(edge: 'head' | 'tail') {
  const at = Math.round(video().frame)
  const s = sequence()
  const chosen = picked()
  const under = s.tracks.flatMap((t) => (t.lock ? [] : t.clips.filter((c) => c.start < at && endOf(c) > at && (!chosen.length || chosen.includes(c.id)))))
  const c = under.find((x) => x.id === currentClip()?.id) ?? under[0]
  if (!c) return
  edit(edge === 'head' ? 'Trim start to here' : 'Trim end to here', (d) => void trim(d, video().project!.media, c.id, edge, edge === 'head' ? at - c.start : at - endOf(c), 'ripple'))
  if (edge === 'head') seek(c.start)
}
export function nudge(by: number, mode: TrimMode | null = null) {
  const ids = picked()
  if (!ids.length) return
  edit('Nudge', (s) => {
    if (mode) trim(s, video().project!.media, ids[0], 'head', by, mode)
    else move(s, ids, by, 0)
  })
}

export function copyPicked(cut = false) {
  const s = sequence()
  const ids = picked()
  const clips = ids.map((id) => findClip(s, id)!).map((c) => copyOf(c))
  if (!clips.length) return
  // Each remembers its track by kind and place among that kind, which another timeline has too.
  const from = (id: string) => { const t = trackOf(s, id)!; return `${t.kind} ${s.tracks.filter((x) => x.kind === t.kind).indexOf(t)}` }
  put({ copied: clips.map((c) => ({ ...c, mark: from(c.id) })) })
  if (cut) deletePicked(false)
}
export function pasteClips(insert: boolean) {
  const { copied } = video()
  if (!copied?.length) return
  const first = Math.min(...copied.map((c) => c.start))
  const last = Math.max(...copied.map(endOf))
  const at = Math.round(video().frame)
  const links = new Map<string, string>()
  const cuts: Links = new Map()
  const made: string[] = []
  edit('Paste', (s) => {
    if (insert) makeRoom(s, at, last - first, cuts)
    for (const c of copied) {
      const [kind, i] = c.mark.split(' ')
      const own = s.tracks.filter((t) => t.kind === kind)[Number(i)]
      const track = own && !own.lock ? own : s.tracks.find((t) => t.kind === kind && !t.lock)
      if (!track) continue
      if (c.link && !links.has(c.link)) links.set(c.link, uid())
      const clip = { ...copyOf(c), id: uid(), start: at + c.start - first, link: c.link && links.get(c.link)!, mark: '' }
      place(track, clip, cuts)
      made.push(clip.id)
    }
  })
  put({ picked: made })
  seek(at + last - first)
}
export function duplicate() {
  copyPicked()
  const end = Math.max(...picked().map((id) => endOf(findClip(sequence(), id)!)))
  if (!Number.isFinite(end)) return
  seek(end)
  pasteClips(true)
}
export function linkPicked() {
  const s = sequence()
  const ids = picked()
  const linked = ids.some((id) => findClip(s, id)?.link)
  const link = uid()
  editClips(linked ? 'Unlink' : 'Link', ids, (c) => { c.link = linked ? null : link })
}
export function liftRange(ripple: boolean) {
  const { range } = sequence()
  if (!range) return
  edit(ripple ? 'Take out and close up' : 'Take out', (s) => { lift(s, range[0], range[1], ripple); s.range = null })
  if (ripple) seek(range[0])
}
/** A still of the frame at the playhead, held for two seconds. */
export function freezeHere() {
  const at = Math.round(video().frame)
  const clip = currentClip()
  if (!clip || clip.kind !== 'media') return
  const length = seconds(2)
  const id = uid()
  edit('Freeze frame', (s) => {
    const track = trackOf(s, clip.id)!
    if (track.lock) return
    makeRoom(s, at, length)
    const held: Clip = { ...copyOf(clip), id, link: null, transition: null, start: at, length, in: Math.round(localTime(clip, at)), freeze: true, speed: 1, ramp: [], reverse: false, name: `${clip.name}, still` }
    place(track, held)
  })
  put({ picked: [id] })
}

export function setTransition(kind: TransitionKind | null, id?: string) {
  const s = sequence()
  const at = video().frame
  const f = s.fps
  // The cut meant: the nearest to the playhead, among those of the picked clip when there is one.
  const cuts = s.tracks.filter((t) => t.kind === 'video' && !t.lock).flatMap((t) => t.clips.map((c) => ({ t, c })))
  const target = id ? cuts.find((x) => x.c.id === id)
    : cuts.filter((x) => [x.c.id, comesFrom(x.t, x.c)?.id].some((y) => y && video().picked.includes(y))).sort((a, b) => Math.abs(a.c.start - at) - Math.abs(b.c.start - at))[0]
      ?? cuts.filter((x) => comesFrom(x.t, x.c)).sort((a, b) => Math.abs(a.c.start - at) - Math.abs(b.c.start - at))[0]
  if (!target) return notify('Put the playhead near a cut, or pick the clip the transition leads into.')
  edit(kind ? 'Transition' : 'Remove transition', (d) => {
    const t = trackOf(d, target.c.id)!
    const c = findClip(d, target.c.id)!
    const old = c.transition
    c.transition = kind ? fitTransition(t, c, { kind, length: old?.length ?? Math.round(f), angle: old?.angle ?? 0, soft: old?.soft ?? 10 }) : null
    // The sound at the same cut goes over with it.
    for (const other of withLinked(d, [c.id])) {
      const o = findClip(d, other)!
      const ot = trackOf(d, other)!
      if (o.id !== c.id && ot.kind === 'audio' && !ot.lock && o.start === c.start) o.transition = c.transition && fitTransition(ot, o, { ...c.transition, kind: 'dissolve' })
    }
  })
  put({ picked: [target.c.id] })
}
export const editTransition = (id: string, patch: Partial<Transition>, hold = false) => edit('Transition', (s) => {
  const c = findClip(s, id)
  const t = trackOf(s, id)
  if (c?.transition && t && !t.lock) c.transition = fitTransition(t, c, { ...c.transition, ...patch })
}, hold)
export function crossfade() {
  const at = video().frame
  const s = sequence()
  const cuts = s.tracks.filter((t) => t.kind === 'audio' && !t.lock).flatMap((t) => t.clips.filter((c) => comesFrom(t, c)).map((c) => ({ t, c })))
  const near = cuts.sort((a, b) => Math.abs(a.c.start - at) - Math.abs(b.c.start - at))[0]
  if (!near) return notify('There is no cut between two sounds to fade across.')
  edit('Crossfade', (d) => { const c = findClip(d, near.c.id)!; c.transition = fitTransition(trackOf(d, c.id)!, c, { kind: 'dissolve', length: Math.round(s.fps / 2), angle: 0, soft: 0 }) })
}

export function mark(which: 'in' | 'out' | 'none') {
  const f = Math.round(video().frame)
  const { source } = video()
  if (source) {
    const m = mediaById(source.id)
    if (!m) return
    const t = f / sequence().fps
    put({ source: which === 'none' ? { ...source, from: 0, to: m.duration } : which === 'in' ? { ...source, from: t, to: source.to > t ? source.to : m.duration } : { ...source, to: t + 1 / sequence().fps, from: source.from <= t ? source.from : 0 } })
    return
  }
  edit('Mark', (s) => {
    const end = Math.max(sequenceEnd(s), f + 1)
    if (which === 'none') s.range = null
    else if (which === 'in') s.range = [f, s.range && s.range[1] > f ? s.range[1] : end]
    else s.range = [s.range && s.range[0] <= f ? s.range[0] : 0, f + 1]
  })
}
export function addMarker(color = '#e8a33d') {
  const t = Math.round(video().frame)
  edit('Marker', (s) => {
    if (s.markers.some((m) => m.t === t)) s.markers = s.markers.filter((m) => m.t !== t)
    else s.markers.push({ id: uid(), t, name: '', color })
  })
}

export function addSequence(copy: boolean) {
  closeSource()
  const from = sequence()
  const fresh = copy ? { ...copyOf(from), id: uid(), name: `${from.name} copy` } : newSequence(`Timeline ${video().project!.sequences.length + 1}`, { width: from.width, height: from.height, fps: from.fps, out: from.out })
  change(copy ? 'Copy timeline' : 'New timeline', (p) => { p.sequences.push(fresh); p.active = fresh.id })
  put({ frame: 0, picked: [] })
}
export function openSequence(id: string) {
  closeSource()
  stop()
  change('Open timeline', (p) => { p.active = id })
  put({ frame: 0, picked: [] })
}
export function removeSequence() {
  closeSource()
  stop()
  change('Delete timeline', (p) => { if (p.sequences.length > 1) { p.sequences = p.sequences.filter((s) => s.id !== p.active); p.active = p.sequences[0].id } })
  put({ frame: 0, picked: [] })
}
export function removeMedia(ids: string[]) {
  closeSource()
  change('Remove media', (p) => {
    p.media = p.media.filter((m) => !ids.includes(m.id))
    for (const s of p.sequences) for (const t of s.tracks) t.clips = t.clips.filter((c) => !c.media || !ids.includes(c.media))
    p.gone = [...(p.gone ?? []), ...ids]
  })
  put({ mediaPicked: [] })
}

// --- Subtitles ----------------------------------------------------------------------------------------------------

export function readSubtitles(text: string): { from: number; to: number; text: string }[] {
  const time = (t: string) => { const [s, m = 0, h = 0] = t.replace(',', '.').split(':').map(Number).reverse(); return (h * 60 + m) * 60 + s }
  return [...text.replace(/\r/g, '').matchAll(/((?:\d+:)?\d+:\d+[.,]\d+)\s*-->\s*((?:\d+:)?\d+:\d+[.,]\d+)[^\n]*\n([\s\S]*?)(?=\n\s*\n|$(?![\s\S]))/g)]
    .map((m) => ({ from: time(m[1]), to: time(m[2]), text: m[3].replace(/<[^>]+>/g, '').trim() })).filter((r) => r.text && r.to > r.from)
}
export function addSubtitles(text: string) {
  const rows = readSubtitles(text)
  if (!rows.length) return notify('No subtitles were found in that file.')
  edit('Add subtitles', (s) => {
    const track = addTrackTo(s, 'video')
    track.name = 'Subtitles'
    const style = TITLES[2].title
    for (const r of rows) {
      const start = Math.round(r.from * s.fps)
      place(track, newClip('title', { name: r.text.split('\n')[0].slice(0, 40), start, length: Math.max(1, Math.round(r.to * s.fps) - start), title: { ...newTitle(), ...style, text: r.text } }))
    }
  })
  notify(`${rows.length} subtitles added on their own track.`)
}
export function writeSubtitles(s: Sequence): string {
  const time = (f: number) => { const ms = Math.round((f / s.fps) * 1000); const two = (v: number, n = 2) => String(Math.floor(v)).padStart(n, '0'); return `${two(ms / 3600000)}:${two((ms / 60000) % 60)}:${two((ms / 1000) % 60)},${two(ms % 1000, 3)}` }
  const track = s.tracks.find((t) => t.name === 'Subtitles') ?? s.tracks.find((t) => t.kind === 'video' && t.clips.some((c) => c.title))
  return (track?.clips.filter((c) => c.title) ?? []).map((c, i) => `${i + 1}\n${time(c.start)} --> ${time(endOf(c))}\n${c.title!.text}\n`).join('\n')
}

// --- A grade ------------------------------------------------------------------------------------------------------

const STEP = 132
/** Follows nodes from the source, so that new ones land where they are looked for. */
export function tidyGraph(g: Draft<Graph> | Graph) {
  const depth = new Map<string, number>([[IN, 0]])
  const measure = (id: string, trail: string[]): number => {
    if (depth.has(id)) return depth.get(id)!
    if (trail.includes(id)) return 0
    const d = 1 + Math.max(0, ...g.edges.filter((e) => e.to === id).map((e) => measure(e.from, [...trail, id])))
    depth.set(id, d)
    return d
  }
  // Each stays on the row of what feeds it where that is free, so that a branch runs straight on.
  const rows = new Map<string, number>()
  const taken = new Set<string>()
  for (const n of [...g.nodes].sort((a, b) => measure(a.id, []) - measure(b.id, []))) {
    const d = measure(n.id, [])
    let row = rows.get(g.edges.filter((e) => e.to === n.id && !e.key).sort((a, b) => a.slot - b.slot)[0]?.from ?? IN) ?? 0
    while (taken.has(`${d} ${row}`)) row++
    taken.add(`${d} ${row}`)
    rows.set(n.id, row)
    n.x = (d - 1) * STEP
    n.y = row * 64
  }
}
const goesTo = (g: Graph, from: string, to: string): boolean => from === to || g.edges.some((e) => e.from === from && goesTo(g, e.to, to))

export type Added = 'after' | 'before' | 'beside' | 'layer' | 'outside'
export function addNode(how: Added = 'after', init: Partial<GradeNode> = {}) {
  const now = currentNode()
  const node = newNode('', init)
  editGraph('Add node', (g) => {
    const at = g.nodes.find((n) => n.id === now?.id)
    g.nodes.push(node)
    const own = g.nodes[g.nodes.length - 1]
    if (!at) {
      const into = g.edges.filter((e) => e.to === OUT && !e.key)
      g.edges = g.edges.filter((e) => !into.includes(e))
      g.edges.push({ from: into[0]?.from ?? IN, to: own.id, slot: 0, key: false }, { from: own.id, to: OUT, slot: 0, key: false })
    } else if (how === 'before') {
      for (const e of g.edges) if (e.to === at.id && !e.key) e.to = own.id
      g.edges.push({ from: own.id, to: at.id, slot: 0, key: false })
    } else if (how === 'beside' || how === 'layer') {
      const kind = how === 'beside' ? 'parallel' : 'layer'
      const feeds = g.edges.find((e) => e.from === at.id && !e.key && g.nodes.find((n) => n.id === e.to)?.kind === kind)
      const inputs = g.edges.filter((e) => e.to === at.id && !e.key)
      const mixer = feeds ? g.nodes.find((n) => n.id === feeds.to)! : null
      if (mixer) g.edges.push({ from: own.id, to: mixer.id, slot: 1 + Math.max(...g.edges.filter((e) => e.to === mixer.id).map((e) => e.slot)), key: false })
      else {
        const mix = newNode(kind === 'parallel' ? 'Side by side' : 'Layers', { kind })
        g.nodes.push(mix)
        for (const e of g.edges) if (e.from === at.id && !e.key) e.from = mix.id
        g.edges.push({ from: at.id, to: mix.id, slot: 0, key: false }, { from: own.id, to: mix.id, slot: 1, key: false })
      }
      for (const e of inputs) g.edges.push({ from: e.from, to: own.id, slot: 0, key: false })
    } else {
      for (const e of g.edges) if (e.from === at.id && !e.key) e.from = own.id
      g.edges.push({ from: at.id, to: own.id, slot: 0, key: false })
      if (how === 'outside') {
        g.edges.push({ from: at.id, to: own.id, slot: 0, key: true })
        own.invertKey = true
        own.name = 'Outside'
      }
    }
    tidyGraph(g)
  })
  put({ node: node.id })
  return node.id
}
export function removeNode(id = currentNode()?.id) {
  const graph = currentGraph()
  if (!id || !graph) return
  if (graph.nodes.length < 2) return resetNode()
  let next: string | undefined
  editGraph('Delete node', (g) => {
    const from = g.edges.find((e) => e.to === id && !e.key)?.from ?? IN
    next = from !== IN ? from : g.edges.find((e) => e.from === id && e.to !== OUT)?.to
    // What it fed is fed by what fed it. A mixer that gets that by another of its inputs loses only this one.
    const spare = (to: string) => g.nodes.find((n) => n.id === to)?.kind !== 'grade' && to !== OUT && (from === IN || g.edges.some((e) => e.from === from && e.to !== id && goesTo(g, e.to, to)))
    const out = g.edges.filter((e) => e.from === id && !e.key && !spare(e.to)).map((e) => ({ ...e, from }))
    g.edges = [...g.edges.filter((e) => e.from !== id && e.to !== id), ...out]
    g.nodes = g.nodes.filter((n) => n.id !== id)
    // A mixer with one thing left to mix is only in the way.
    for (const m of g.nodes.filter((n) => n.kind !== 'grade')) {
      const inputs = g.edges.filter((e) => e.to === m.id)
      const same = inputs.length > 1 && inputs.every((e) => e.from === inputs[0].from)
      if (inputs.length > 1 && !same) continue
      const only = inputs[0]?.from ?? IN
      g.edges = g.edges.filter((e) => e.to !== m.id).map((e) => (e.from === m.id ? { ...e, from: only } : e))
      g.nodes = g.nodes.filter((n) => n.id !== m.id)
    }
    tidyGraph(g)
  })
  put({ node: next ?? null })
}
export function resetNode(id = currentNode()?.id) {
  if (!id) return
  editGraph('Reset node', (g) => {
    const i = g.nodes.findIndex((n) => n.id === id)
    if (i >= 0) g.nodes[i] = { ...newNode(g.nodes[i].name), id, kind: g.nodes[i].kind, x: g.nodes[i].x, y: g.nodes[i].y }
  })
}
export function resetGrade() {
  editGraph('Reset grade', (g) => { const fresh = newGraph(); g.nodes = fresh.nodes; g.edges = fresh.edges })
  put({ node: null })
}
/** Wires one node to another. Returns why not, when it cannot be. */
export function connect(from: string, to: string, key: boolean, slot = 0): string | null {
  const g = currentGraph()
  if (!g) return null
  if (to !== OUT && goesTo(g, to, from)) return 'That would make a loop.'
  editGraph('Connect', (d) => {
    const mixer = d.nodes.find((n) => n.id === to)?.kind
    const many = !key && mixer && mixer !== 'grade'
    if (many) {
      if (d.edges.some((e) => e.from === from && e.to === to && !e.key)) return
      slot = 1 + Math.max(-1, ...d.edges.filter((e) => e.to === to && !e.key).map((e) => e.slot))
    } else d.edges = d.edges.filter((e) => !(e.to === to && e.key === key))
    d.edges.push({ from, to, slot, key })
  })
  return null
}
export const disconnect = (from: string, to: string, key: boolean) => editGraph('Disconnect', (g) => { g.edges = g.edges.filter((e) => !(e.from === from && e.to === to && e.key === key)) })

/** Uses a film or a LUT: on the node in hand if it is empty or holds one already, else on one after it. */
export function useLook(look: { film?: string | null; medium?: string; lut?: string | null }) {
  const node = currentNode()
  if (!node) return notify('Put the playhead on a clip to give it a look.')
  const set = (n: Draft<GradeNode>) => {
    if (look.film !== undefined) n.film = { ...n.film, id: look.film, medium: look.medium ?? 'auto' }
    if (look.lut !== undefined) n.lut = look.lut
  }
  const graph = currentGraph()!
  // Changing films changes the node that has one, wherever it is.
  const has = look.film !== undefined ? (node.film.id ? node : graph.nodes.find((n) => n.film.id)) : node.lut ? node : graph.nodes.find((n) => n.lut)
  if (has) { editGraph('Look', (g) => { const n = g.nodes.find((x) => x.id === has.id); if (n) set(n) }); put({ node: has.id }) } else if (untouched(node) || (node.kind === 'grade' && !look.film && !look.lut)) editNode('Look', set)
  else {
    const last = graph.edges.find((e) => e.to === OUT && !e.key)?.from
    if (last && last !== IN) put({ node: last })
    addNode('after', { name: look.film ? 'Film' : 'LUT', ...(look.film ? { film: { ...newNode().film, id: look.film, medium: look.medium ?? 'auto' } } : { lut: look.lut }) })
  }
}

/** A deep copy, of plain data or of a draft of it. */
const copyOf = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T
const withIds = (g: Graph): Graph => {
  const ids = new Map(g.nodes.map((n) => [n.id, uid()]))
  const to = (id: string) => ids.get(id) ?? id
  return { nodes: g.nodes.map((n) => ({ ...copyOf(n), id: to(n.id) })), edges: g.edges.map((e) => ({ ...e, from: to(e.from), to: to(e.to) })) }
}
export function giveGrade(ids: string[], graph: Graph, label = 'Paste grade') {
  edit(label, (s) => {
    for (const t of s.tracks) if (!t.lock && t.kind === 'video') for (const c of t.clips) if (ids.includes(c.id)) c.versions[c.version].graph = withIds(graph)
  })
  put({ node: null })
}
/** Several clips picked are marked in the row of clips. One alone may be left over from Edit, out of sight: then it is the clip on screen. */
export const pickedPictures = () => {
  const s = sequence()
  const ids = video().picked.filter((id) => trackOf(s, id)?.kind === 'video')
  const now = currentClip()
  return ids.length > 1 || !now ? ids : [now.id]
}
export const copyGrade = () => { const g = currentGraph(); if (g) put({ copiedGrade: copyOf(g) }) }
export const pasteGrade = () => { const g = video().copiedGrade; if (g) giveGrade(pickedPictures(), g) }

export async function grabStill() {
  const clip = currentClip()
  if (!clip) return
  const graph = copyOf(graphOf(clip))
  const id = uid()
  const image = await snapshotUrl({ width: 960 })
  if (!image) return
  await db.write('settings', `video:still:${id}`, image)
  change('Grab still', (p) => { p.stills.unshift({ id, name: clip.name, graph, added: Date.now() }) })
}

export function addVersion() {
  const clip = currentClip()
  if (!clip) return
  editClips('New version', [clip.id], (c) => {
    c.versions.push({ id: uid(), name: `Grade ${1 + Math.max(c.versions.length, ...c.versions.map((v) => Number(/^Grade (\d+)$/.exec(v.name)?.[1] ?? 0)))}`, graph: withIds(c.versions[c.version].graph) })
    c.version = c.versions.length - 1
  })
  put({ node: null })
}
export const pickVersion = (i: number) => { const clip = currentClip(); if (clip) editClips('Pick version', [clip.id], (c) => { c.version = i }); put({ node: null }) }
export function dropVersion() {
  const clip = currentClip()
  if (clip && clip.versions.length > 1) editClips('Delete version', [clip.id], (c) => { c.versions.splice(c.version, 1); c.version = Math.max(0, c.version - 1) })
}

export function groupPicked(name: string) {
  const ids = pickedPictures()
  const id = uid()
  change('Group clips', (p) => {
    p.groups.push({ id, name, graph: newGraph() })
    for (const s of p.sequences) for (const t of s.tracks) for (const c of t.clips) if (ids.includes(c.id)) c.group = id
  })
  put({ level: 'group', node: null })
}
export const setGroup = (id: string | null) => editClips('Group', pickedPictures(), (c) => { c.group = id })

export function setLevel(level: 'clip' | 'group' | 'timeline') {
  if (level === 'timeline' && !sequence().graph) edit('Timeline grade', (s) => { s.graph = newGraph() })
  put({ level, node: null })
}

export const setCutout = (ids: string[], patch: Partial<Cutout>, hold = false) => editClips('Cutout', ids, (c) => { if (c.cutout) Object.assign(c.cutout, patch) }, hold)

/** Goes to a clip in the strip of clips under the grade. */
export function goToClip(id: string) {
  const c = findClip(sequence(), id)
  if (!c) return
  put({ picked: [id], node: null, window: null })
  const f = video().frame
  if (f < c.start || f >= endOf(c)) seek(c.start + Math.min(c.length - 1, Math.floor(c.length / 3)))
}
export function stepClip(way: 1 | -1) {
  const s = sequence()
  const clips = s.tracks.filter((t) => t.kind === 'video').flatMap((t) => t.clips).filter((c) => c.kind === 'media' || c.kind === 'adjust').sort((a, b) => a.start - b.start)
  const now = clips.findIndex((c) => c.id === currentClip()?.id)
  const next = clips[Math.min(clips.length - 1, Math.max(0, now + way))]
  if (next) goToClip(next.id)
}
export { hop, layersAt, play, seek }
