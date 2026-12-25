// Makes the tables of films away from the page, with an engine and a graphics device of its own: the engine works out
// much about a film before it first develops it, and the page would stand still for that.
import { loadFilms } from '../state/films'
import { bake } from './bake'
import { FilmEngine } from './film'
import { Gpu } from './gpu'

const self_ = self as unknown as DedicatedWorkerGlobalScope
let started: Promise<{ gpu: Gpu; engine: FilmEngine }> | undefined

async function start(base: string) {
  const [gpu] = await Promise.all([Gpu.create(), loadFilms(base)])
  return { gpu, engine: await FilmEngine.create(gpu.device, gpu.name, base) }
}

self_.onmessage = async ({ data: { id, base } }: MessageEvent<{ id: string; base: string }>) => {
  try {
    const { gpu, engine } = await (started ??= start(base))
    const table = await bake(gpu, engine, id)
    self_.postMessage({ table }, [table.buffer])
  } catch (error) {
    self_.postMessage({ error: error instanceof Error ? error.message : String(error) })
  }
}
