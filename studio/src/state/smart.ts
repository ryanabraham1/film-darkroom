// Selecting things in the open photo: what lies under the pointer, what is clicked or framed, and people or parts of
// them by name. The models run in a worker of their own. What they have seen of a photo is kept while it is worked on,
// so that pointing costs little: nothing at all over people, and only the last small network over anything else.
import { useSyncExternalStore } from 'react'
import { layerSize } from '../engine/brush'
import { toSource } from '../engine/geometry'
import type { Loaded } from '../engine/renderer'
import { cellAt, type Box, type Group, type Want } from '../engine/smart'
import type { Looked, Ready, Taken, Wanted } from '../video/ai.worker'
import { Brain, NEEDS, type Needs } from '../video/brain'
import { areaOf, bringAreas, keepArea } from './areas'
import { set, starting } from './edit'
import { notify, photoById } from './library'
import { apply, currentEdit, outputSize, placement, renderer, session, setSession } from './session'

/** Whether a click takes the whole of a thing or the part of it that was clicked. */
export const picking = { whole: false }

interface View extends Looked { name: 'whole' | 'close'; box: Box }
/** What the pointer is on: its outline on the photo. */
export interface Hover { rings: number[][]; want: Want; view: View; bounds: Box }

let hover: Hover | null = null
const listeners = new Set<() => void>()
const show = (next: Hover | null) => {
  if (hover === next) return
  hover = next
  listeners.forEach((l) => l())
}
export const useHover = () => useSyncExternalStore((l) => (listeners.add(l), () => listeners.delete(l)), () => hover)

// --- The models ---------------------------------------------------------------------------------------------------

let brain: Brain | null = null
let had = new Set<string>()
/** What each part of the open photo looks like to the models, the closest last. */
let views: View[] = []
let of: Loaded | null = null
let idle = 0
/** The models were let go of only because nobody was selecting. */
let asleep = false

/** Forgets the photo, and with `all` the models as well, which hold a good deal of memory. */
function forget(all = false) {
  views = []
  // Where the pointer is on a photo says nothing about the next.
  if (of) target = null
  of = null
  show(null)
  if (!all) return
  brain?.end()
  brain = null
}

/** The models' work is done one piece at a time, in the order it was asked for. */
let turn: Promise<unknown> = Promise.resolve()
function next<T>(work: (b: Brain, loaded: Loaded) => Promise<T>): Promise<T | undefined> {
  const run = turn.then(async () => {
    const { loaded } = session()
    if (!loaded) return
    if (!brain || brain.over) { brain = new Brain(); had = new Set(); forget() }
    if (of !== loaded) { forget(); of = loaded }
    clearTimeout(idle)
    try {
      return await work(brain, loaded)
    } catch (error) {
      // What belongs to a photo that has been left does not matter any more.
      if (session().loaded !== loaded) return
      const why = error instanceof Error ? error.message : error
      // Without one model the others still work, and the next click tries for it again.
      if (error instanceof Missing && !brain.over) return void notify(`A model for selecting could not be loaded: ${why}`)
      forget(true)
      notify(`Selecting did not work: ${why}`)
    } finally {
      if (session().selecting) setSession({ selecting: null })
      asleep = false
      idle = window.setTimeout(() => { forget(true); asleep = true }, 180_000)
    }
  })
  turn = run
  return run
}

class Missing extends Error {}

async function need(b: Brain, name: 'parts' | 'click' | 'people' | 'fine') {
  if (had.has(name)) return
  const models: Needs = NEEDS[name]
  setSession({ selecting: 'Starting the model' })
  await b.ask({ task: 'load', models }, [], (_, note) => setSession({ selecting: note ?? null })).catch((e) => { throw new Missing(e.message) })
  had.add(name)
}

/** Part of the photo as it was shot, but as bright as it is now, with its longest side at most `long`. */
async function picture(loaded: Loaded, [x0, y0, x1, y1]: Box, long: number): Promise<{ image: ImageBitmap; box: Box }> {
  const r = await renderer()
  const { light, wb } = currentEdit()
  const edit = { ...starting(photoById(loaded.id)?.raw ?? false), light, wb }
  const s = Math.min(1, long / Math.max((x1 - x0) * loaded.width, (y1 - y0) * loaded.height))
  const [W, H] = [Math.round(loaded.width * s), Math.round(loaded.height * s)]
  const [x, y] = [Math.floor(x0 * W), Math.floor(y0 * H)]
  const [w, h] = [Math.max(8, Math.min(W, Math.ceil(x1 * W)) - x), Math.max(8, Math.min(H, Math.ceil(y1 * H)) - y)]
  const bytes = await r.pixels(await r.part('look', loaded, edit, W, H, [x, y, w, h]), 'srgb', false)
  r.drop('look')
  return { image: await createImageBitmap(new ImageData(new Uint8ClampedArray(bytes), w, h)), box: [x / W, y / H, (x + w) / W, (y + h) / H] }
}

async function look(b: Brain, loaded: Loaded, name: string, part: Box, long: number): Promise<Looked & { box: Box }> {
  await need(b, 'parts')
  const { image, box } = await picture(loaded, part, long)
  return { ...(await b.ask<Looked>({ task: 'look', view: name, box, image }, [image])), box }
}

const ALL: Box = [0, 0, 1, 1]
async function wholeView(b: Brain, loaded: Loaded): Promise<View> {
  const had = views.find((v) => v.name === 'whole')
  if (had) return had
  if (!session().selecting) setSession({ selecting: 'Looking at the photo' })
  const view: View = { ...(await look(b, loaded, 'whole', ALL, 1536)), name: 'whole' }
  views = [view]
  return view
}

const covers = (a: Box, b: Box) => a[0] <= b[0] + 1e-3 && a[1] <= b[1] + 1e-3 && a[2] >= b[2] - 1e-3 && a[3] >= b[3] - 1e-3
const side = (b: Box) => Math.max(b[2] - b[0], b[3] - b[1])

/** Has the photo looked at before it is pointed at; when zoomed in, also what is in view, for finer things. */
export async function prepare() {
  await next(async (b, loaded) => {
    await wholeView(b, loaded)
    const seen = inView(loaded)
    if (seen && side(seen) < 0.6 && !views.some((v) => v.name === 'close' && covers(v.box, seen) && side(v.box) < side(seen) * 1.6)) {
      views = views.filter((v) => v.name === 'whole')
      views.push({ ...(await look(b, loaded, 'close', padded(seen, 0.05), 1024)), name: 'close' })
    }
  })
  void point()
  // People can be pointed at by now. The rest is larger to download, and must not hold that up.
  await next(async (b) => {
    const fresh = !had.has('click')
    await need(b, 'click')
    if (fresh) setSession({ selecting: 'Looking at the photo' })
    for (const { name } of views) await b.ask({ task: 'see', view: name })
    // The first answer takes far longer than those after it, so it had better be one that nobody waits for.
    if (fresh) await b.ask({ task: 'want', view: 'whole', want: { by: 'point', at: [0.5, 0.5], whole: false } })
  })
  void point()
}

/** The part of the photo on screen. */
function inView(loaded: Loaded): Box | null {
  const p = placement()
  const canvas = document.querySelector('.stage canvas')
  if (!p || !canvas || session().zoom === 'fit') return null
  const g = outputSize(currentEdit(), loaded)
  const left = session().compare === 'split' ? canvas.clientWidth / 2 : 0
  const across = [left, canvas.clientWidth].map((v) => Math.min(1, Math.max(0, (v - p.x) / p.w)))
  const down = [0, canvas.clientHeight].map((v) => Math.min(1, Math.max(0, (v - p.y) / p.h)))
  const corners = across.flatMap((u) => down.map((v) => toSource(g, u, v)))
  const [xs, ys] = [corners.map((c) => c[0]), corners.map((c) => c[1])]
  return clipped([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)])
}
const clipped = (b: Box) => b.map((v) => Math.min(1, Math.max(0, v))) as Box
/** With room around it, by a share of its size. */
const padded = ([x0, y0, x1, y1]: Box, by: number, least = 0): Box => {
  const [w, h] = [Math.max(x1 - x0, least) * (0.5 + by), Math.max(y1 - y0, least) * (0.5 + by)]
  return clipped([(x0 + x1) / 2 - w, (y0 + y1) / 2 - h, (x0 + x1) / 2 + w, (y0 + y1) / 2 + h])
}

// --- Pointing -----------------------------------------------------------------------------------------------------

let target: { at: [number, number]; whole: boolean } | null = null
let pointing = false
/** Outlines of people's parts that have been pointed at, which do not change. */
const outlines = new WeakMap<View, Map<number, Hover>>()

const viewAt = ([x, y]: [number, number]) => views.findLast((v) => x >= v.box[0] && y >= v.box[1] && x <= v.box[2] && y <= v.box[3])

function wantAt(view: View, at: [number, number], whole: boolean): Want {
  const kind = view.kinds[cellAt(view.box, at)]
  return !whole && kind ? { by: 'part', at, kind } : { by: 'point', at, whole }
}

/** Shows what a click at a place of the photo would select. */
export function hoverAt(at: [number, number] | null, whole = false) {
  target = at && { at, whole }
  if (!at) return show(null)
  if (asleep) { asleep = false; void prepare() }
  void point()
}

async function point() {
  // One question at a time, and always about where the pointer is by then.
  if (pointing) return
  pointing = true
  try {
    for (let last = null; target && target !== last;) {
      const { at, whole } = (last = target)
      const view = viewAt(at)
      if (!view) return
      const want = wantAt(view, at, whole)
      const patch = want.by === 'part' ? view.patches[cellAt(view.box, at)] : 0
      const known = patch && outlines.get(view)?.get(patch)
      if (known) { show(known); continue }
      if (want.by === 'point' && !had.has('click')) { show(null); return }
      const got = await next((b) => (views.includes(view) ? b.ask<Wanted>({ task: 'want', view: view.name, want }) : Promise.resolve(undefined)))
      if (!got || !target || !views.includes(view)) { show(null); continue }
      const found = got.bounds && { rings: got.rings, bounds: got.bounds, want, view }
      if (found && patch) outlines.set(view, (outlines.get(view) ?? new Map()).set(patch, found))
      show(found)
    }
  } finally {
    pointing = false
  }
}

// --- Selecting ----------------------------------------------------------------------------------------------------

/** Where a shape is by now, by its id; without one, the chosen shape. Null if nothing can be selected into it. */
function shape(id?: string) {
  const edit = currentEdit()
  const { mask, part } = session()
  const m = edit.masks.findIndex((x) => (id ? x.parts.some((p) => p.id === id) : x.id === mask))
  const parts = edit.masks[m]?.parts ?? []
  const i = Math.max(0, parts.findIndex((x) => x.id === (id ?? part)))
  return parts[i]?.kind === 'smart' ? { edit, m, part: parts[i], alone: parts.length === 1, path: `masks.${m}.parts.${i}` } : null
}

type Change = (mask: Uint8Array<ArrayBuffer> | null, w: number, h: number) => Promise<Taken | null>

/** Changes what the chosen shape holds. Clicks made in the meantime wait, and then add to it. */
function put(label: string, off: boolean, work: (b: Brain, loaded: Loaded) => Promise<Change>, name?: string) {
  const id = shape()?.part.id
  if (!id) return
  return next(async (b, loaded) => {
    const slow = setTimeout(() => { if (!session().selecting) setSession({ selecting: 'Selecting' }) }, 300)
    try {
      const change = await work(b, loaded)
      const to = shape(id)
      if (!to) return
      const [w, h] = layerSize(loaded)
      await bringAreas(to.edit)
      const before = to.part.area ? areaOf(to.part.area) : undefined
      const got = await change(before?.w === w && before.h === h ? before.mask.slice() : null, w, h)
      const now = shape(id)
      // Undone, cleared or closed while the models were at it.
      if (session().loaded !== loaded || !now || now.part.area !== to.part.area) return
      if (!got?.any) return notify(name ? `Found no ${name.toLowerCase()} in this photo. Click what you want, or drag a box around it.` : 'Nothing stands out there. Drag a box around what you want.')
      const { id: area, kept } = keepArea({ w, h, mask: got.mask, far: got.far })
      kept.catch((error) => notify(`The selection could not be kept: ${error?.message ?? error}`))
      let edit = set(now.edit, `${now.path}.area`, area)
      if (name && !now.part.area && now.alone && /^Selection( \d+)?$/.test(now.edit.masks[now.m].name)) edit = set(edit, `masks.${now.m}.name`, name)
      apply(label, edit)
      // What was just selected should be seen, not the outline over it.
      if (hover && !off) hoverAt(null)
    } finally {
      clearTimeout(slow)
    }
  })
}

/** Looks again from closer by at what was found, which gives it a far finer edge. */
async function closer(b: Brain, loaded: Loaded, view: View, want: Want, bounds: Box, off: boolean): Promise<Change> {
  const near = padded(bounds, 0.3, 0.06)
  if (want.by !== 'group') await need(b, want.by === 'part' ? 'parts' : 'click')
  if (side(near) > side(view.box) * 0.7) return (mask, w, h) => b.ask<Taken>({ task: 'take', view: view.name, want, mask, w, h, off })
  await look(b, loaded, 'near', near, 1024)
  // The wide view has everyone's necks, the close one only this person's: those two cannot be held against each other.
  const first = want.by === 'group' ? undefined : { view: view.name, want }
  return (mask, w, h) => b.ask<Taken>({ task: 'take', view: 'near', want: want.by === 'point' ? { by: 'box', box: bounds } : want, first, mask, w, h, off })
}

/** Adds what lies at a place to the selection, or with `off` takes it out. */
export function selectAt(at: [number, number], whole: boolean, off: boolean) {
  const shown = hover
  return put(off ? 'Take out of selection' : 'Select', off, async (b, loaded) => {
    await wholeView(b, loaded)
    const view = viewAt(at)!
    const want = wantAt(view, at, whole)
    if (want.by === 'point') await need(b, 'click')
    // What is outlined is what is meant, if the pointer is still on it.
    const same = shown && shown.view === view && shown.want.by === want.by && 'at' in shown.want && (want.by === 'part'
      ? view.patches[cellAt(view.box, at)] === view.patches[cellAt(view.box, shown.want.at)]
      : 'whole' in shown.want && shown.want.whole === whole && Math.hypot(shown.want.at[0] - at[0], shown.want.at[1] - at[1]) < 0.01)
    const bounds = same ? shown.bounds : (await b.ask<Wanted>({ task: 'want', view: view.name, want })).bounds
    return bounds ? closer(b, loaded, view, same ? shown.want : want, bounds, off) : async () => null
  })
}

/** The same with what a box is drawn around. */
export function selectIn(box: Box, off: boolean) {
  return put(off ? 'Take out of selection' : 'Select', off, async (b, loaded) => {
    await wholeView(b, loaded)
    await need(b, 'click')
    const view = views.findLast((v) => covers(v.box, box)) ?? views[0]
    return closer(b, loaded, view, { by: 'box', box }, box, off)
  })
}

export const NAMED: { id: 'people' | 'fine' | Group; name: string; note: string }[] = [
  { id: 'fine', name: 'Subject', note: 'Whatever stands out, with fine edges. 88 MB to download once.' },
  { id: 'people', name: 'People', note: 'Everyone in the photo, hair included. 13 MB to download once.' },
  { id: 'face', name: 'Face', note: 'Faces, without hair and neck' }, { id: 'neck', name: 'Neck', note: 'Necks, down to the clothes' },
  { id: 'hair', name: 'Hair', note: 'Hair' }, { id: 'skin', name: 'Skin', note: 'All bare skin' }, { id: 'clothes', name: 'Clothes', note: 'Clothes' },
]

/** Selects by name. When zoomed in, parts of people are only looked for in what is on screen. */
export function selectNamed(id: (typeof NAMED)[number]['id']) {
  const { name } = NAMED.find((n) => n.id === id)!
  return put(`Select ${name.toLowerCase()}`, false, async (b, loaded) => {
    if (id === 'people' || id === 'fine') {
      await need(b, id)
      setSession({ selecting: 'Finding the subject' })
      const { image } = await picture(loaded, ALL, 1536)
      const [w, h] = layerSize(loaded)
      await b.ask({ task: 'matte', model: id, image, i: 0, w, h, first: true }, [image])
      const { ready: [{ mask: cover }] } = await b.ask<{ ready: Ready[] }>({ task: 'rest' })
      return (mask, w, h) => b.ask<Taken>({ task: 'lay', cover, mask, w, h, off: false })
    }
    await wholeView(b, loaded)
    const seen = inView(loaded)
    const view = (seen && side(seen) < 0.6 && views.findLast((v) => covers(v.box, seen))) || views[0]
    return async (mask, w, h) => {
      let all: Taken | null = null
      for (const person of view.people.slice(0, 12)) {
        const got: Taken | null = await (await closer(b, loaded, view, { by: 'group', group: id }, person, false))(all?.any ? all.mask : mask?.slice() ?? null, w, h)
        if (got?.any) all = got
        // One look at the whole view has found everyone already.
        if (side(padded(person, 0.3, 0.06)) > side(view.box) * 0.7) break
      }
      return all
    }
  }, name)
}
