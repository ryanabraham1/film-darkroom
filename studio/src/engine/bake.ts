// A film at its usual settings as a table of colors: all that a picture the size of a card shows of it, at a small
// part of the work of developing one.
import { neutral } from '../state/edit'
import { usualMedium, type FilmInfo } from '../state/films'
import { lattice, latticeSize, unlattice } from '../video/lut'
import { fromWork } from '../video/spaces'
import type { FilmEngine } from './film'
import { fromHalf, halves, type Gpu } from './gpu'

/** Colors a side. */
export const SIDE = 25
/** Half floats, four to a color, red changing fastest: the cube root of the light the film gives back, in Display P3. */
export type Table = Uint16Array<ArrayBuffer>

export const usually = (id: string | null) => ({ ...neutral().film, grain: 0, id })

/** Seen on a screen, a negative is exposed layer by layer for what is in the picture, which no table can hold. */
export const hasTable = (film: FilmInfo) => film.kind === 'slide' || usualMedium(film) !== 'screen'

export async function bake(gpu: Gpu, engine: FilmEngine, id: string): Promise<Table> {
  const [w, h] = latticeSize(SIDE)
  const { device } = gpu
  const light = gpu.upload(lattice(SIDE, (r, g, b) => [fromWork(r), fromWork(g), fromWork(b)]), w, h)
  const row = Math.ceil((w * 8) / 256) * 256
  const buffer = device.createBuffer({ size: row * h, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
  await engine.exclusive(async () => {
    const seen = await engine.develop({
      film: { ...usually(id), halation: 0, format: '4x5' }, width: w, height: h, content: 0x3ffffffe, sensor: null, headroom: 1, steady: true, metered: false,
      fill: (target) => {
        const encoder = device.createCommandEncoder()
        encoder.copyTextureToTexture({ texture: light }, { texture: target }, [w, h])
        device.queue.submit([encoder.finish()])
      },
    })
    const encoder = device.createCommandEncoder()
    encoder.copyTextureToBuffer({ texture: seen }, { buffer, bytesPerRow: row }, [w, h])
    device.queue.submit([encoder.finish()])
  })
  await buffer.mapAsync(GPUMapMode.READ)
  const colors = unlattice(SIDE, Float32Array.from(new Uint16Array(buffer.getMappedRange()), fromHalf), row / 2)
  light.destroy()
  buffer.destroy()
  return halves(Float32Array.from({ length: SIDE ** 3 * 4 }, (_, i) => (i % 4 === 3 ? 1 : Math.cbrt(Math.max(0, colors[Math.floor(i / 4) * 3 + (i % 4)])))))
}
