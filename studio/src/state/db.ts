// Where photos live: the original files in the browser's private file system, everything else in IndexedDB.
// Nothing leaves the computer.
const NAME = 'darkroom'

let opened: Promise<IDBDatabase> | undefined
const database = () =>
  (opened ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(NAME, 1)
    request.onupgradeneeded = () => {
      for (const store of ['photos', 'files', 'settings']) request.result.createObjectStore(store)
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  }))

async function transact<T>(store: string, mode: IDBTransactionMode, work: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await database()
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode)
    const request = work(t.objectStore(store))
    t.oncomplete = () => resolve(request.result)
    t.onerror = t.onabort = () => reject(t.error ?? request.error)
  })
}

export const all = <T>(store: string) => transact<T[]>(store, 'readonly', (s) => s.getAll())
export const read = <T>(store: string, key: string) => transact<T | undefined>(store, 'readonly', (s) => s.get(key))
export const write = (store: string, key: string, value: unknown) => transact(store, 'readwrite', (s) => s.put(value, key))
export const erase = (store: string, key: string) => transact(store, 'readwrite', (s) => s.delete(key))

const folder = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('photos', { create: true })

export async function keepFile(id: string, file: Blob) {
  try {
    const handle = await (await folder()).getFileHandle(id, { create: true })
    const stream = await handle.createWritable()
    await stream.write(file)
    await stream.close()
  } catch {
    await write('files', id, file) // no private file system here (some private windows)
  }
}

export async function openFile(id: string): Promise<Blob> {
  try {
    return await (await (await folder()).getFileHandle(id)).getFile()
  } catch {
    const file = await read<Blob>('files', id)
    if (!file) throw new Error('The original file is no longer in this browser. Add the photo again.')
    return file
  }
}

export async function dropFile(id: string) {
  await (await folder().catch(() => null))?.removeEntry(id).catch(() => {})
  await erase('files', id)
}
