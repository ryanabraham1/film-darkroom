// Healing the open photo: painted strokes become retouches once a place to copy from has been found for them.
import { findSource, strokeOf } from '../engine/heal'
import type { Loaded } from '../engine/renderer'
import { uid, type Edit, type Spot } from './edit'
import { notify } from './library'
import { apply, currentEdit, renderer, session, setSession } from './session'

export const healing = { mode: 'heal' as Spot['mode'], radius: 0.02, feather: 40, opacity: 100 }

/** Places that were turned down for a retouch, as steps from it. */
const refused = new Map<string, { x: number; y: number }[]>()

/** Searches are made one after another, so that each knows what the ones before it cover. */
let turn: Promise<unknown> = Promise.resolve()
function next(work: (loaded: Loaded) => Promise<void>) {
  const { loaded } = session()
  if (!loaded) return
  turn = turn.then(async () => {
    if (session().loaded === loaded) await work(loaded)
  }).catch((error) => {
    // What belongs to a photo that has been left does not matter any more.
    if (session().loaded === loaded) notify(`Healing did not work: ${error instanceof Error ? error.message : error}`)
  })
}

async function sourced(loaded: Loaded, spot: Spot): Promise<Spot> {
  const r = await renderer()
  const others = currentEdit().spots.filter((s) => s.id !== spot.id && s.opacity > 0)
  const to = await findSource(spot, others, loaded, (level, area) => r.piece(loaded, level, area), refused.get(spot.id))
  return { ...spot, sx: spot.x + to.x, sy: spot.y + to.y, auto: true }
}

/** Heals along a line painted on the photo, or the one place that was clicked. */
export function healAlong(points: number[], how: typeof healing) {
  const { loaded } = session()
  if (!loaded) return
  const line = strokeOf(points, how.radius, loaded.width / loaded.height)
  const spot: Spot = { ...how, id: uid(), ...line, sx: line.x, sy: line.y }
  const shown = { points, radius: how.radius }
  setSession({ mending: [...session().mending, shown] })
  next(async () => {
    try {
      const done = await sourced(loaded, spot)
      if (session().loaded !== loaded) return
      const edit = currentEdit()
      apply(how.mode === 'heal' ? 'Heal' : 'Clone', { ...edit, spots: [...edit.spots, done] })
      setSession({ spot: spot.id })
    } finally {
      setSession({ mending: session().mending.filter((m) => m !== shown) })
    }
  })
}

export const withSpot = (edit: Edit, id: string, patch: Partial<Spot>): Edit =>
  ({ ...edit, spots: edit.spots.map((s) => (s.id === id ? { ...s, ...patch } : s)) })

function search(id: string, label: string, merge: boolean) {
  next(async (loaded) => {
    const spot = currentEdit().spots.find((s) => s.id === id)
    if (!spot) return
    const { sx, sy } = await sourced(loaded, spot)
    const now = currentEdit().spots.find((s) => s.id === id)
    // Undone, or changed again meanwhile.
    if (session().loaded !== loaded || !now || now.x !== spot.x || now.y !== spot.y || now.radius !== spot.radius || now.mode !== spot.mode || now.auto !== spot.auto) return
    apply(label, withSpot(currentEdit(), id, { sx, sy, auto: true }), merge)
  })
}

/** After a retouch has changed: looks again for where to copy from, unless that was chosen by hand. */
export function follows(id: string, label: string) {
  refused.delete(id)
  if (currentEdit().spots.find((s) => s.id === id)?.auto) search(id, label, true)
}

/** Turns down where the chosen retouch copies from, and takes the next best place. */
export function another() {
  const spot = currentEdit().spots.find((s) => s.id === session().spot)
  if (!spot) return
  const had = refused.get(spot.id) ?? []
  // After enough of them, begin again with the best.
  refused.set(spot.id, [...(had.length > 7 ? [] : had), { x: spot.sx - spot.x, y: spot.sy - spot.y }])
  search(spot.id, 'Heal from elsewhere', false)
}
