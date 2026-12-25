// The films' tables of colors. Each is made once and then kept in this browser until the engine or the films change.
import { bake, SIDE, type Table } from '../engine/bake'
import type { Renderer } from '../engine/renderer'
import * as db from './db'

const tables = new Map<string, Table>()
export const tableOf = (id: string) => tables.get(id)

/** Says which engine and films a table is from. Without it, tables are made anew each time the page opens. */
let version: Promise<string | null> | undefined
const current = () =>
  (version ??= fetch(new URL('data/engine.txt', document.baseURI)).then((r) => r.text()).then((text) => (/^[0-9a-f]{40}$/.test(text) ? `${text} ${SIDE}` : null), () => null))

/** Takes from storage what it has of these films. */
export async function findTables(ids: string[]) {
  const now = await current()
  if (!now) return
  await Promise.all(ids.filter((id) => !tables.has(id)).map(async (id) => {
    const kept = await db.read<{ version: string; table: Table }>('settings', `table ${id}`).catch(() => undefined)
    if (kept?.version === now) tables.set(id, kept.table)
  }))
}

let worker: Worker | null = null
let resting = 0
/** Set once this browser turns out to have no graphics in workers. */
let alone = false

function ask(id: string): Promise<Table> {
  clearTimeout(resting)
  const w = (worker ??= new Worker(new URL('../engine/bake.worker.ts', import.meta.url), { type: 'module' }))
  return new Promise<Table>((resolve, reject) => {
    w.onmessage = ({ data }) => (data.table ? resolve(data.table) : reject(new Error(data.error)))
    w.onerror = (event) => reject(new Error(event.message || 'The worker stopped.'))
    w.postMessage({ id, base: document.baseURI })
  }).finally(() => {
    // An engine takes a lot of memory, and once every film has its table there is nothing left for this one to do.
    resting = window.setTimeout(() => { worker?.terminate(); worker = null }, 4000)
  })
}

let making: Promise<unknown> = Promise.resolve()
/** Makes the table of a film, after those asked for before. */
export function makeTable(r: Renderer, id: string): Promise<void> {
  const made = making.then(async () => {
    if (tables.has(id)) return
    let table: Table | null = alone ? null : await ask(id).catch((error) => (console.warn('Films are drawn on the page instead:', error), null))
    if (!table) {
      alone = true
      table = await bake(r.gpu, await r.film(), id)
    }
    tables.set(id, table)
    const now = await current()
    if (now) await db.write('settings', `table ${id}`, { version: now, table }).catch(() => {})
  })
  making = made.catch(() => {})
  return made
}
