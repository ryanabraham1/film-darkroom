// The open project, its history, and what is on screen around it. A project is written to the browser's storage as it
// changes; its footage is never written, only read.
import { produce, setAutoFreeze, type Draft } from 'immer'
import { useSyncExternalStore } from 'react'
import * as db from '../state/db'
import { get } from '../state/edit'
import { notify } from '../state/library'
import { bringIn, closeAllMedia, forget, makePeaks, makeStrip, Offline, openMedia, type Peaks, type Picked, type Strip } from './media'
import {
  activeSequence, atTime, graphOf, localTime, newProject, putKey, revive, type Clip, type GradeNode, type Graph, type Keys, type Media, type Project, type Sequence,
} from './model'
import { findClip, layersAt } from './timeline'
import { parseCube, type Cube } from './lut'

setAutoFreeze(false)

export interface LutFile { id: string; name: string; folder: string; into: string; out: string; cube: Cube; added: number }
export interface Listed { id: string; name: string; changed: number; thumb: Blob | null }
export type Page = 'edit' | 'color' | 'export'
export type Panel = 'wheels' | 'zones' | 'curves' | 'hues' | 'keyer' | 'windows' | 'detail' | 'film' | 'effects'
export type Tool = 'select' | 'blade' | 'slip' | 'slide' | 'roll' | 'ripple'
export type Scope = 'parade' | 'waveform' | 'vector' | 'histogram'
export interface Job { id: string; label: string; done: number; note: string; stop: () => void }

interface State {
  project: Project | null
  projects: Listed[]
  ready: boolean
  past: { label: string; project: Project }[]
  future: { label: string; project: Project }[]
  saveError: string | null
  page: Page
  frame: number
  playing: number
  loop: boolean
  picked: string[]
  /** Which grade is worked on: the clip's own, its group's, or the whole timeline's. */
  level: 'clip' | 'group' | 'timeline'
  node: string | null
  window: string | null
  panel: Panel
  tool: Tool
  snapping: boolean
  linking: boolean
  ripple: boolean
  /** Pixels to a frame. */
  zoom: number
  target: { video: string | null; audio: string | null }
  mediaPicked: string[]
  /** Media looked at by itself, before it is on the timeline, the part of it that is marked, and where the playhead was. */
  source: { id: string; from: number; to: number; back: number } | null
  offline: Record<string, string>
  strips: Record<string, Strip>
  peaks: Record<string, Peaks>
  luts: LutFile[]
  scope: Scope
  scopeOn: boolean
  quality: 1 | 2 | 4
  /** Picking a color off the picture, or placing points on it. */
  picking: null | { hint: string; pick: (work: [number, number, number], u: number, v: number) => void }
  compare: null | { with: 'ungraded' | 'still'; split: number; way: 0 | 1; image: ImageBitmap | null }
  showKey: boolean
  warn: boolean
  guides: boolean
  fit: boolean
  jobs: Job[]
  copied: Clip[] | null
  copiedGrade: Graph | null
  dropped: number
}

let state: State = {
  project: null, projects: [], ready: false, past: [], future: [], saveError: null, page: 'edit', frame: 0, playing: 0, loop: false, picked: [],
  level: 'clip', node: null, window: null, panel: 'wheels', tool: 'select', snapping: true, linking: true, ripple: false, zoom: 4,
  target: { video: null, audio: null }, mediaPicked: [], source: null, offline: {}, strips: {}, peaks: {}, luts: [], scope: 'parade', scopeOn: true,
  quality: 1, picking: null, compare: null, showKey: false, warn: false, guides: false, fit: true, jobs: [], copied: null, copiedGrade: null, dropped: 0,
}
const listeners = new Set<() => void>()
/** The player listens here: something it draws has changed. */
export const redraw = { now: () => {} }
const QUIET = new Set(['saveError', 'projects', 'strips', 'peaks', 'jobs', 'mediaPicked', 'zoom', 'tool', 'snapping', 'linking', 'copied', 'copiedGrade', 'dropped', 'past', 'future', 'picking', 'panel'])
export function put(patch: Partial<State>) {
  state = { ...state, ...patch }
  listeners.forEach((l) => l())
  if (Object.keys(patch).some((k) => !QUIET.has(k))) redraw.now()
}
export const video = () => state
export const useVideo = <T>(select: (s: State) => T): T => useSyncExternalStore((l) => (listeners.add(l), () => listeners.delete(l)), () => select(state))

export const sequence = (): Sequence => activeSequence(state.project!)
export const useSequence = <T>(select: (s: Sequence) => T): T => useVideo((s) => select(activeSequence(s.project!)))
export const mediaById = (id: string | null): Media | undefined => state.project?.media.find((m) => m.id === id)

// --- Changing the project -----------------------------------------------------------------------------------------

const LIMIT = 200
/** The project as it was when the control now moving was taken hold of. */
let held: { label: string; project: Project } | null = null

/**
 * Changes the project as one step of its history. While a control is `held`, each call starts over from where it was
 * taken hold of, and the call without `held` makes it one step.
 */
export function change(label: string, recipe: (p: Draft<Project>) => void, hold = false) {
  if (!state.project) return
  if (held && held.label !== label) letGo()
  const base = held?.project ?? state.project
  const project = produce(base, recipe)
  if (hold) {
    held ??= { label, project: state.project }
    put({ project })
  } else {
    held = null
    if (project === base) return void (state.project !== base && put({ project }))
    put({ project, past: [...state.past.slice(-LIMIT + 1), { label, project: base }], future: [] })
  }
  save()
}
/** Ends a hold that was never let go of, as one step. */
export function letGo() {
  if (!held || !state.project) return
  const { label, project } = held
  held = null
  if (project !== state.project) put({ past: [...state.past.slice(-LIMIT + 1), { label, project }], future: [] })
}
export const edit = (label: string, recipe: (s: Draft<Sequence>, p: Draft<Project>) => void, hold = false) =>
  change(label, (p) => recipe(p.sequences.find((s) => s.id === p.active) ?? p.sequences[0], p), hold)

export function undo() {
  letGo()
  const last = state.past[state.past.length - 1]
  if (!last || !state.project) return
  put({ project: last.project, past: state.past.slice(0, -1), future: [{ label: last.label, project: state.project }, ...state.future] })
  tidy()
}
export function redo() {
  letGo()
  const [next, ...rest] = state.future
  if (!next || !state.project) return
  put({ project: next.project, past: [...state.past, { label: next.label, project: state.project }], future: rest })
  tidy()
}
/** Drops what is picked but no longer there. */
function tidy() {
  const s = sequence()
  put({ picked: state.picked.filter((id) => findClip(s, id)) })
  save()
}

// --- Keeping it ---------------------------------------------------------------------------------------------------

let timer = 0
let dirty = false
function save() {
  dirty = true
  clearTimeout(timer)
  timer = window.setTimeout(() => void flush(), 500)
}
export async function flush() {
  clearTimeout(timer)
  const { project } = state
  if (!project || !dirty) return
  dirty = false
  try {
    const listed = state.projects.map((p) => (p.id === project.id ? { ...p, name: project.name, changed: Date.now() } : p))
    await db.write('settings', `video:project:${project.id}`, project)
    await db.write('settings', 'video:projects', listed)
    put({ projects: listed, ...(state.saveError ? { saveError: null } : {}) })
  } catch (error) {
    dirty = true
    put({ saveError: error instanceof Error ? error.message : String(error) })
    timer = window.setTimeout(() => void flush(), 4000)
  }
}

export async function openVideo() {
  if (state.ready) return
  try {
    const [projects, luts, last] = await Promise.all([
      db.read<Listed[]>('settings', 'video:projects'), db.read<LutFile[]>('settings', 'video:luts'), db.read<string>('settings', 'video:last')])
    put({ projects: projects ?? [], luts: luts ?? [], ready: true })
    if (last && projects?.some((p) => p.id === last)) await openProject(last)
  } catch (error) {
    put({ ready: true })
    notify(`Your video projects could not be read: ${error instanceof Error ? error.message : error}`)
  }
}

export async function startProject(name: string) {
  await flush()
  const project = newProject(name)
  const projects = [{ id: project.id, name, changed: Date.now(), thumb: null }, ...state.projects]
  await db.write('settings', `video:project:${project.id}`, project)
  await db.write('settings', 'video:projects', projects)
  put({ projects })
  show(project)
}
export async function openProject(id: string) {
  await flush()
  const kept = await db.read<Project>('settings', `video:project:${id}`)
  if (!kept) return notify('That project is no longer in this browser.')
  const project = revive(kept)
  void forgetAll(project.gone.filter((m) => !project.media.some((x) => x.id === m)), id)
  show({ ...project, gone: [] })
}
const cleanOf = (p: Project) => p.sequences.flatMap((s) => s.tracks.flatMap((t) => t.clips.flatMap((c) => c.clean ?? [])))
/** Lets go of media, but not of what another project uses too: one opened from a file shares its footage. */
async function forgetAll(ids: string[], not: string) {
  if (!ids.length) return
  const others = await Promise.all(state.projects.filter((p) => p.id !== not).map((p) => db.read<Project>('settings', `video:project:${p.id}`)))
  const used = new Set(others.flatMap((p) => (p ? [...p.media.map((m) => m.id), ...cleanOf(p)] : [])))
  for (const m of ids) if (!used.has(m)) await forget(m)
}
function show(project: Project) {
  held = null
  put({
    project, past: [], future: [], frame: 0, playing: 0, picked: [], level: 'clip', node: null, window: null, source: null, mediaPicked: [], compare: null,
    offline: {}, target: { video: null, audio: null }, picking: null,
  })
  void db.write('settings', 'video:last', project.id)
  for (const m of project.media) void look(m)
}
export async function leaveProject() {
  await flush()
  put({ project: null, playing: 0, source: null, compare: null })
  // An export goes on reading while other projects are looked at.
  if (!state.jobs.length) await closeAllMedia()
  void db.erase('settings', 'video:last')
}
export async function deleteProject(id: string) {
  const kept = await db.read<Project>('settings', `video:project:${id}`)
  if (state.project?.id === id) { dirty = false; put({ project: null, playing: 0 }) }
  const projects = state.projects.filter((p) => p.id !== id)
  put({ projects })
  await db.write('settings', 'video:projects', projects)
  await db.erase('settings', `video:project:${id}`)
  if (!kept) return
  await forgetAll([...kept.media.map((x) => x.id), ...(kept.gone ?? []), ...cleanOf(kept)], id)
  // Stills, masks and movements are kept beside it, under ids that are written in it.
  const own = JSON.stringify(kept)
  const rest = JSON.stringify(await Promise.all(projects.map((p) => db.read('settings', `video:project:${p.id}`))))
  for (const key of await db.keys('settings')) {
    const named = /^video:(?:still|mask|shake|marks):(.+)$/.exec(String(key))?.[1]
    if (named && own.includes(`"${named}"`) && !rest.includes(`"${named}"`)) await db.erase('settings', String(key))
  }
}
export async function setCover(thumb: Blob) {
  const { project } = state
  if (!project) return
  const projects = state.projects.map((p) => (p.id === project.id ? { ...p, thumb } : p))
  put({ projects })
  await db.write('settings', 'video:projects', projects)
}

// --- Media --------------------------------------------------------------------------------------------------------

/** Finds out whether some media can be read, and gets what the timeline draws it with. */
export async function look(m: Media, ask = false) {
  try {
    await openMedia(m.id, ask)
    if (state.offline[m.id]) { const { [m.id]: _gone, ...offline } = state.offline; put({ offline }) }
  } catch (error) {
    put({ offline: { ...state.offline, [m.id]: error instanceof Offline ? 'permission' : 'missing' } })
  }
  const [strip, peaks] = await Promise.all([db.read<Strip>('settings', `video:strip:${m.id}`), db.read<Peaks>('settings', `video:peaks:${m.id}`)])
  if (strip) put({ strips: { ...state.strips, [m.id]: strip } })
  if (peaks) put({ peaks: { ...state.peaks, [m.id]: peaks } })
  if (state.offline[m.id]) return
  if (!strip) queue(async () => { const s = await makeStrip(m); if (s) put({ strips: { ...state.strips, [m.id]: s } }) })
  if (!peaks && m.sound) queue(async () => { const p = await makePeaks(m); if (p) put({ peaks: { ...state.peaks, [m.id]: p } }) })
}
let line: Promise<unknown> = Promise.resolve()
function queue(work: () => Promise<void>) {
  line = line.then(work).catch((error) => console.warn(error))
}

export async function addMedia(picked: Picked[]): Promise<Media[]> {
  if (!state.project || !picked.length) return []
  void navigator.storage?.persist?.()
  const added: Media[] = []
  const failed: string[] = []
  const job = startJob(picked.length === 1 ? `Adding ${picked[0].file.name}` : `Adding ${picked.length} files`)
  for (const [i, one] of picked.entries()) {
    if (job.stopped) break
    try {
      const media = await bringIn(one)
      added.push(media)
      change('Add media', (p) => void p.media.push(media))
      void look(media)
    } catch (error) {
      failed.push(`${one.file.name}: ${error instanceof Error ? error.message : error}`)
    }
    job.step((i + 1) / picked.length)
  }
  job.end()
  if (failed.length) notify(failed.length === 1 ? `Could not add ${failed[0]}.` : `${failed.length} files could not be added. First, ${failed[0]}.`)
  return added
}

export function startJob(label: string, onStop?: () => void) {
  const id = Math.random().toString(36).slice(2)
  const job = {
    stopped: false,
    step(done: number, note = '') { put({ jobs: state.jobs.map((j) => (j.id === id ? { ...j, done, note } : j)) }) },
    end() { put({ jobs: state.jobs.filter((j) => j.id !== id) }) },
  }
  put({ jobs: [...state.jobs, { id, label, done: 0, note: '', stop: () => { job.stopped = true; onStop?.() } }] })
  return job
}

// --- LUTs ---------------------------------------------------------------------------------------------------------

export async function addLuts(files: { file: File; folder: string }[], guess: (name: string) => string | null) {
  const luts: LutFile[] = []
  const failed: string[] = []
  for (const { file, folder } of files) {
    try {
      const cube = parseCube(await file.text())
      const name = file.name.replace(/\.cube$/i, '')
      luts.push({ id: crypto.randomUUID(), name, folder, into: guess(name) ?? 'rec709', out: 'rec709', cube, added: Date.now() })
    } catch (error) {
      failed.push(`${file.name}: ${error instanceof Error ? error.message : error}`)
    }
  }
  if (luts.length) await keepLuts([...state.luts, ...luts])
  if (failed.length) notify(failed.length === 1 ? `Could not add ${failed[0]}` : `${failed.length} LUTs could not be added. First: ${failed[0]}`)
  return luts
}
export async function keepLuts(luts: LutFile[]) {
  put({ luts })
  await db.write('settings', 'video:luts', luts).catch((error) => notify(`The LUTs could not be kept: ${error?.message ?? error}`))
}

// --- What is being worked on --------------------------------------------------------------------------------------

/** The clip whose picture is graded: the one picked under the playhead, or the top one there. */
export function currentClip(s: State = state): Clip | undefined {
  if (!s.project) return
  const seq = activeSequence(s.project)
  const layers = layersAt(seq, s.frame).filter((l) => l.clip.kind !== 'solid')
  return (layers.find((l) => s.picked.includes(l.clip.id)) ?? layers[layers.length - 1])?.clip
}
export function currentGraph(s: State = state): Graph | undefined {
  if (!s.project) return
  if (s.level === 'timeline') return activeSequence(s.project).graph ?? undefined
  const clip = currentClip(s)
  if (!clip) return
  return s.level === 'group' ? s.project.groups.find((g) => g.id === clip.group)?.graph : graphOf(clip)
}
export function currentNode(s: State = state): GradeNode | undefined {
  const graph = currentGraph(s)
  return graph?.nodes.find((n) => n.id === s.node) ?? graph?.nodes[graph.nodes.length - 1]
}
/** The time a node's keys are counted in, at the playhead. */
export function gradeTime(s: State = state): number {
  const clip = s.level === 'timeline' ? null : currentClip(s)
  return clip ? localTime(clip, s.frame) : s.frame
}
/** The node with its animated values as they are at the playhead. */
export function useNode<T>(select: (n: GradeNode) => T, rest: T): T {
  return useVideo((s) => { const n = currentNode(s); return n ? select(cachedAt(n, gradeTime(s))) : rest })
}
let last: { n: GradeNode; t: number; v: GradeNode } | null = null
function cachedAt(n: GradeNode, t: number) {
  if (last?.n !== n || last.t !== t) last = { n, t, v: atTime(n, t) }
  return last.v
}

/** Changes the graph being worked on. */
export function editGraph(label: string, recipe: (g: Draft<Graph>) => void, hold = false) {
  const clip = currentClip()
  const { level } = state
  edit(label, (s, p) => {
    if (level === 'timeline') { if (s.graph) recipe(s.graph); return }
    const c = clip && s.tracks.flatMap((t) => t.clips).find((x) => x.id === clip.id)
    if (!c) return
    if (level === 'group') { const g = p.groups.find((x) => x.id === c.group); if (g) recipe(g.graph) } else recipe((c.versions[c.version] ?? c.versions[0]).graph)
  }, hold)
}
export function editNode(label: string, recipe: (n: Draft<GradeNode>) => void, hold = false) {
  const id = currentNode()?.id
  if (id) editGraph(label, (g) => { const n = g.nodes.find((x) => x.id === id); if (n) recipe(n) }, hold)
}

/** Sets a number by its path, on a key at the playhead when it is animated. */
export function setValue(thing: { keys: Keys }, path: string, v: unknown, t: number) {
  if (typeof v === 'number' && thing.keys[path]?.length) thing.keys[path] = putKey(thing.keys[path], t, v)
  else {
    const steps = path.split('.')
    let at = thing as unknown as Record<string, unknown>
    for (const s of steps.slice(0, -1)) at = at[s] as Record<string, unknown>
    at[steps[steps.length - 1]] = v
  }
}
export const setNode = (label: string, path: string, v: unknown, hold = false) => { const t = gradeTime(); editNode(label, (n) => setValue(n as GradeNode, path, v, t), hold) }

/** Starts or ends the animation of a value, or adds a key to one that is animated. */
export function toggleKey(thing: { keys: Keys }, path: string, t: number) {
  const keys = thing.keys[path]
  const here = keys?.find((k) => Math.abs(k.t - t) < 0.5)
  if (here) {
    const rest = keys.filter((k) => k !== here)
    if (rest.length) thing.keys[path] = rest
    else { delete thing.keys[path]; setValue(thing, path, here.v, t) }
  } else thing.keys[path] = putKey(keys ?? [], t, keys?.length ? (get(atTime(thing, t), path) as number) : (get(thing, path) as number))
}

export function editClips(label: string, ids: string[], recipe: (c: Draft<Clip>) => void, hold = false) {
  edit(label, (s) => { for (const t of s.tracks) if (!t.lock) for (const c of t.clips) if (ids.includes(c.id)) recipe(c) }, hold)
}
