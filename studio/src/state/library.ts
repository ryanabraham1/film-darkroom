// The photos in this browser and everything recorded about them, kept in step with storage.
import { useSyncExternalStore } from 'react'
import type { Shot } from '../engine/decode.worker'
import * as db from './db'
import { revive, starting, uid, type Edit } from './edit'

export interface Step { label: string; edit: Edit }
export interface Snapshot { id: string; name: string; edit: Edit }
export type Flag = -1 | 0 | 1
export type Label = '' | 'red' | 'yellow' | 'green' | 'blue' | 'purple'

export interface Photo {
  id: string
  name: string
  type: string
  raw: boolean
  size: number
  added: number
  batch: number
  shot: Shot | null
  /** The camera's preview, then the edited photo once there is one. */
  thumb: Blob | null
  width: number
  height: number
  rating: number
  flag: Flag
  label: Label
  edit: Edit
  history: Step[]
  /** Which step of the history is current. */
  at: number
  snapshots: Snapshot[]
}

export interface Preset { id: string; name: string; edit: Partial<Edit> }

const RAW = /\.(cr2|cr3|crw|nef|nrw|arw|srf|sr2|raf|rw2|orf|pef|dng|3fr|fff|iiq|x3f|srw|rwl|mrw|erf|mef|mos|kdc|dcr|gpr)$/i
export const isRaw = (name: string) => RAW.test(name)
export const ACCEPT = '.cr2,.cr3,.crw,.nef,.nrw,.arw,.raf,.rw2,.orf,.pef,.dng,.3fr,.fff,.iiq,.srw,.rwl,image/jpeg,image/png,image/webp,image/avif'

interface State {
  photos: Photo[]
  presets: Preset[]
  ready: boolean
  importing: { done: number; total: number } | null
  notice: string | null
}

let state: State = { photos: [], presets: [], ready: false, importing: null, notice: null }
const listeners = new Set<() => void>()
const change = (patch: Partial<State>) => {
  state = { ...state, ...patch }
  listeners.forEach((listener) => listener())
}
export const useLibrary = <T>(select: (s: State) => T): T =>
  useSyncExternalStore((l) => (listeners.add(l), () => listeners.delete(l)), () => select(state))
export const library = () => state
export const photoById = (id: string | null) => state.photos.find((p) => p.id === id)

let noticeTimer = 0
export function notify(notice: string | null) {
  change({ notice })
  clearTimeout(noticeTimer)
  if (notice) noticeTimer = window.setTimeout(() => change({ notice: null }), 6000)
}

const saves = new Map<string, number>()
/** Writes a photo a moment from now, once however often it changes in between. */
function save(id: string) {
  clearTimeout(saves.get(id))
  saves.set(id, window.setTimeout(() => {
    saves.delete(id)
    const photo = photoById(id)
    if (photo) db.write('photos', id, photo).catch((error) => notify(`Could not save ${photo.name}: ${error?.message ?? error}`))
  }, 400))
}
export function saveAll() {
  for (const id of [...saves.keys()]) {
    clearTimeout(saves.get(id))
    saves.delete(id)
    const photo = photoById(id)
    if (photo) void db.write('photos', id, photo)
  }
}

export function update(id: string, patch: Partial<Photo> | ((p: Photo) => Partial<Photo>)) {
  change({ photos: state.photos.map((p) => (p.id === id ? { ...p, ...(typeof patch === 'function' ? patch(p) : patch) } : p)) })
  save(id)
}

export async function openLibrary() {
  try {
    const [photos, presets] = await Promise.all([db.all<Photo>('photos'), db.read<Preset[]>('settings', 'presets')])
    photos.sort((a, b) => b.added - a.added || a.name.localeCompare(b.name))
    change({
      photos: photos.map((p) => ({
        ...p, edit: revive(p.edit), history: p.history.map((s) => ({ ...s, edit: revive(s.edit) })),
      })),
      presets: presets ?? [], ready: true,
    })
  } catch (error) {
    change({ ready: true })
    notify(`This browser is not letting the page keep photos: ${error instanceof Error ? error.message : error}`)
  }
}

function ask<T>(worker: Worker, message: object, transfer: Transferable[] = []): Promise<T> {
  return new Promise((resolve, reject) => {
    worker.onmessage = ({ data }) => {
      if (data.error) reject(new Error(data.error))
      else if (data.id) resolve(data as T)
    }
    worker.onerror = (event) => reject(new Error(event.message || 'The decoder stopped.'))
    worker.postMessage(message, transfer)
  })
}

export async function addFiles(files: File[]): Promise<Photo[]> {
  const wanted = files.filter((f) => isRaw(f.name) || /^image\/(jpeg|png|webp|avif)$/.test(f.type))
  if (!wanted.length) {
    if (files.length) notify('None of those files are photos this app can open.')
    return []
  }
  void navigator.storage?.persist?.()
  const batch = Date.now()
  const added: Photo[] = []
  const failed: string[] = []
  change({ importing: { done: 0, total: wanted.length } })
  let worker = new Worker(new URL('../engine/decode.worker.ts', import.meta.url), { type: 'module' })
  for (const [i, file] of wanted.entries()) {
    const id = uid() + uid()
    const raw = isRaw(file.name)
    try {
      const bytes = await file.arrayBuffer()
      const found = await ask<{ thumb: Blob | null; shot: Shot | null }>(
        worker, { task: 'preview', id: 1, bytes, raw, type: file.type, base: document.baseURI }, [bytes])
      await db.keepFile(id, file)
      const edit = starting(raw)
      const photo: Photo = {
        id, name: file.name, type: file.type, raw, size: file.size, added: batch - i, batch, shot: found.shot, thumb: found.thumb,
        width: 0, height: 0, rating: 0, flag: 0, label: '', edit, history: [{ label: 'Opened', edit }], at: 0, snapshots: [],
      }
      await db.write('photos', id, photo)
      added.push(photo)
      change({ photos: [...state.photos, photo].sort((a, b) => b.added - a.added) })
    } catch (error) {
      failed.push(`${file.name}: ${error instanceof Error ? error.message : error}`)
      worker.terminate()
      worker = new Worker(new URL('../engine/decode.worker.ts', import.meta.url), { type: 'module' })
    }
    change({ importing: { done: i + 1, total: wanted.length } })
  }
  worker.terminate()
  change({ importing: null })
  if (failed.length) notify(failed.length === 1 ? `Could not add ${failed[0]}` : `${failed.length} files could not be added. First: ${failed[0]}`)
  return added
}

export async function remove(ids: string[]) {
  change({ photos: state.photos.filter((p) => !ids.includes(p.id)) })
  await Promise.all(ids.map(async (id) => {
    clearTimeout(saves.get(id))
    saves.delete(id)
    await Promise.all([db.erase('photos', id), db.dropFile(id)])
  }))
}

/** A second version of a photo, with its own edit and its own copy of the file. */
export async function duplicate(id: string): Promise<Photo | undefined> {
  const photo = photoById(id)
  if (!photo) return
  const copy: Photo = { ...photo, id: uid() + uid(), added: photo.added - 0.001, history: [{ label: 'Copied', edit: photo.edit }], at: 0, snapshots: [] }
  await db.keepFile(copy.id, await db.openFile(id))
  await db.write('photos', copy.id, copy)
  change({ photos: [...state.photos, copy].sort((a, b) => b.added - a.added) })
  return copy
}

export function savePresets(presets: Preset[]) {
  change({ presets })
  void db.write('settings', 'presets', presets)
}

const LIMIT = 100

/** Makes `edit` the photo's edit, as a new step or, while the same control is moving, as part of the last one. */
export function commit(id: string, label: string, edit: Edit, merge = false) {
  update(id, (p) => {
    const history = p.history.slice(0, p.at + 1)
    if (merge && history.length > 1 && history[history.length - 1].label === label) history[history.length - 1] = { label, edit }
    else history.push({ label, edit })
    const kept = history.length > LIMIT ? [history[0], ...history.slice(history.length - LIMIT + 1)] : history
    return { edit, history: kept, at: kept.length - 1 }
  })
}

export function goTo(id: string, at: number) {
  update(id, (p) => {
    const i = Math.min(p.history.length - 1, Math.max(0, at))
    return { at: i, edit: p.history[i].edit }
  })
}

const urls = new WeakMap<Blob, string>()
export function thumbUrl(blob: Blob | null): string | undefined {
  if (!blob) return
  let url = urls.get(blob)
  if (!url) urls.set(blob, (url = URL.createObjectURL(blob)))
  return url
}
