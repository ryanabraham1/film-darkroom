// What has been selected in photos. A selection never changes: another is kept under a new name, so that every step of
// a photo's history still has its own. Edits hold only the name.
import { pack, unpack } from '../video/cutouts'
import * as db from './db'
import { uid, type Edit } from './edit'

type Bytes = Uint8Array<ArrayBuffer>
/** Coverage, and how far each place lies inside the edge (see `distances`), w by h. */
export interface Area { w: number; h: number; mask: Bytes; far: Bytes }

const PLACE = 'area:'
const here = new Map<string, Area>()
/** A photo uses few, and each is a few megabytes. */
const MOST = 32
const hold = (id: string, area: Area) => {
  here.delete(id)
  here.set(id, area)
  for (const old of here.keys()) if (here.size > MOST && old !== id) here.delete(old); else break
}

/** Keeps a selection and gives its name. It can be used at once; `kept` tells when it is also in storage. */
export function keepArea(area: Area): { id: string; kept: Promise<unknown> } {
  const id = uid() + uid()
  hold(id, area)
  const { w, h } = area
  return { id, kept: Promise.all([pack(area.mask), pack(area.far)]).then(([mask, far]) => db.write('settings', PLACE + id, { w, h, mask, far })) }
}

export const areaOf = (id: string) => here.get(id)

const wanted = (edit: Edit) => edit.masks.flatMap((m) => m.parts.flatMap((p) => p.area || []))

/** Has the selections of an edit ready for `areaOf`. Null when they already are, so that nothing has to wait. */
export function bringAreas(edit: Edit): Promise<unknown> | null {
  const missing = wanted(edit).filter((id) => !here.has(id))
  return missing.length ? Promise.all(missing.map(async (id) => {
    const kept = await db.read<Area>('settings', PLACE + id)
    // One that is gone selects nothing.
    hold(id, kept ? { ...kept, mask: await unpack(kept.mask), far: await unpack(kept.far) } : { w: 1, h: 1, mask: new Uint8Array(1), far: new Uint8Array(1) })
  })) : null
}

/** Lets go of selections in storage that no edit uses any more. */
export async function sweepAreas(edits: Iterable<Partial<Edit>>) {
  const names = (await db.keys('settings')).filter((k): k is string => typeof k === 'string' && k.startsWith(PLACE))
  if (!names.length) return
  const used = new Set<string>()
  for (const e of edits) for (const m of e.masks ?? []) for (const p of m.parts) if (p.area) used.add(PLACE + p.area)
  await Promise.all(names.filter((k) => !used.has(k)).map((k) => db.erase('settings', k)))
}
