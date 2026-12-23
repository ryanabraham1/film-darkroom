// The masks of cut-out subjects: one small picture of coverage for each frame of the footage, kept packed.
import * as db from '../state/db'
import type { Studio } from './render'

export interface Masks {
  w: number
  h: number
  /** Masks each second, counted from the start of the footage, and which of them are here. */
  fps: number
  from: number
  frames: (Uint8Array<ArrayBuffer> | null)[]
  /** Where the subject was pointed at, and in which frame of the footage; `on` is false for what is not part of it. */
  dots?: { i: number; x: number; y: number; on: boolean }[]
}

const kept = new Map<string, Promise<Masks | null>>()
export const masksOf = (id: string) => {
  let m = kept.get(id)
  if (!m) kept.set(id, (m = db.read<Masks>('settings', `video:mask:${id}`).then((v) => v ?? null)))
  return m
}
export async function keepMasks(id: string, masks: Masks) {
  kept.set(id, Promise.resolve(masks))
  await db.write('settings', `video:mask:${id}`, masks)
}
/** Shows masks as they are being made, before they are kept. */
export const showMasks = (id: string, masks: Masks) => void kept.set(id, Promise.resolve(masks))

const pump = (data: Uint8Array<ArrayBuffer>, through: CompressionStream | DecompressionStream) =>
  new Response(new Blob([data]).stream().pipeThrough(through as unknown as ReadableWritablePair<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>)).bytes() as Promise<Uint8Array<ArrayBuffer>>
/** Each value less the one before it packs far smaller than the values do. */
export function pack(mask: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const d = new Uint8Array(mask.length)
  for (let i = 0; i < mask.length; i++) d[i] = mask[i] - (i ? mask[i - 1] : 0)
  return pump(d, new CompressionStream('deflate-raw'))
}
export async function unpack(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const d = await pump(data, new DecompressionStream('deflate-raw'))
  for (let i = 1; i < d.length; i++) d[i] += d[i - 1]
  return d
}

const textures = new Map<string, GPUTexture>()
type Drawer = Pick<Studio, 'gpu' | 'alone' | 'flush'>
/** Waits its turn behind the picture being made, and sends what is recorded, so that nothing left to do reads what goes. */
const discard = (s: Drawer, which: () => GPUTexture[]) => s.alone(async () => { s.flush(); which().forEach((t) => t.destroy()) })
/** Gives back the graphics memory of all masks. Those still wanted are made again when they are next drawn. */
export const freeMasks = (s: Drawer) => discard(s, () => { const all = [...textures.values()]; textures.clear(); return all })
/** The mask at a moment of the footage, the nearest there is when that one has not been made. */
export async function maskAt(s: Drawer, id: string, seconds: number): Promise<GPUTexture | null> {
  const masks = await masksOf(id)
  if (!masks?.frames.length) return null
  let i = Math.min(masks.frames.length - 1, Math.max(0, Math.round(seconds * masks.fps) - masks.from))
  for (let d = 0; !masks.frames[i] && d < masks.frames.length; d++) i = masks.frames[i - d] ? i - d : masks.frames[i + d] ? i + d : i
  const frame = masks.frames[i]
  if (!frame) return null
  const key = `${id} ${i} ${frame.length}`
  let texture = textures.get(key)
  if (!texture) {
    const data = await unpack(frame)
    texture = s.gpu.device.createTexture({ size: [masks.w, masks.h], format: 'r8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    s.gpu.device.queue.writeTexture({ texture }, data, { bytesPerRow: masks.w }, [masks.w, masks.h])
    textures.set(key, texture)
    if (textures.size > 40) {
      const [old, gone] = textures.entries().next().value!
      textures.delete(old)
      void discard(s, () => [gone])
    }
  }
  return texture
}
