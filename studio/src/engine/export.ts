// Finished photos as files: JPEG and PNG through the browser's encoders, TIFF written here. Color profiles and
// camera details are put in by hand, since a canvas writes neither details nor a profile that every viewer reads.
import type { Edit } from '../state/edit'
import { filmById } from '../state/films'
import type { Photo } from '../state/library'
import { geometry } from './geometry'
import type { Loaded, Renderer } from './renderer'

export interface ExportOptions {
  format: 'jpeg' | 'png' | 'tiff'
  quality: number
  space: 'srgb' | 'display-p3'
  /** Longest side in pixels, or 0 for full size. */
  long: number
  sharpen: 'none' | 'screen' | 'matte' | 'glossy'
  details: 'all' | 'none'
  naming: 'film' | 'name' | 'number'
}

export function fileName(photo: Photo, o: ExportOptions, index: number): string {
  const base = photo.name.replace(/\.[^.]+$/, '')
  const film = filmById(photo.edit.film.id)
  const slug = film ? `-${film.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}` : ''
  const stem = o.naming === 'film' ? base + slug : o.naming === 'number' ? `${base}-${String(index + 1).padStart(3, '0')}` : base
  return `${stem}.${o.format === 'jpeg' ? 'jpg' : o.format === 'tiff' ? 'tif' : 'png'}`
}

export function exportSize(edit: Edit, width: number, height: number, long: number): [number, number] {
  const g = geometry(edit, width, height)
  const s = long ? Math.min(1, long / Math.max(g.width, g.height)) : 1
  return [Math.max(1, Math.round(g.width * s)), Math.max(1, Math.round(g.height * s))]
}

const TILE = 2048

export class Stopped extends Error {}

/** Every pixel of the finished photo, developed and read back a tile at a time. */
async function finished(r: Renderer, loaded: Loaded, edit: Edit, w: number, h: number, space: ExportOptions['space'], deep: boolean, onProgress: (p: number) => void, stopped: () => boolean) {
  const channels = 4
  const all = deep ? new Uint16Array(w * h * 3) : new Uint8ClampedArray(w * h * channels)
  const tiles = Math.ceil(w / TILE) * Math.ceil(h / TILE)
  let done = 0
  for (let y = 0; y < h; y += TILE)
    for (let x = 0; x < w; x += TILE) {
      const [tw, th] = [Math.min(TILE, w - x), Math.min(TILE, h - y)]
      if (stopped()) throw new Stopped()
      const texture = await r.part('export', loaded, edit, w, h, [x, y, tw, th], deep ? 0 : 255)
      const data = await r.pixels(texture, space, deep)
      if (deep) {
        const from = new Uint16Array(data)
        for (let j = 0; j < th; j++)
          for (let i = 0; i < tw; i++) {
            const [a, b] = [(j * tw + i) * 4, ((y + j) * w + x + i) * 3]
            all[b] = from[a]
            all[b + 1] = from[a + 1]
            all[b + 2] = from[a + 2]
          }
      } else {
        const from = new Uint8ClampedArray(data)
        for (let j = 0; j < th; j++) all.set(from.subarray(j * tw * 4, (j + 1) * tw * 4), ((y + j) * w + x) * 4)
      }
      onProgress(++done / tiles)
    }
  r.drop('export')
  return all
}

/** Unsharp masking on brightness, by how much a screen or a paper softens a print. */
function sharpen(px: Uint8ClampedArray | Uint16Array, w: number, h: number, step: number, o: ExportOptions) {
  if (o.sharpen === 'none') return
  const [amount, radius] = { screen: [0.35, 0.6], matte: [0.9, 1.3], glossy: [0.65, 1] }[o.sharpen]
  const light = new Float32Array(w * h)
  for (let i = 0, k = 0; i < light.length; i++, k += step) light[i] = 0.2126 * px[k] + 0.7152 * px[k + 1] + 0.0722 * px[k + 2]
  const reach = Math.ceil(radius * 2.5)
  const kernel = Array.from({ length: reach * 2 + 1 }, (_, i) => Math.exp(-((i - reach) ** 2) / (2 * radius * radius)))
  const total = kernel.reduce((a, b) => a + b, 0)
  const across = new Float32Array(w * h)
  const pass = (from: Float32Array, to: Float32Array, stride: number, length: number, lines: number, next: number) => {
    for (let l = 0; l < lines; l++)
      for (let i = 0; i < length; i++) {
        let sum = 0
        for (let k = -reach; k <= reach; k++) sum += from[l * next + Math.min(length - 1, Math.max(0, i + k)) * stride] * kernel[k + reach]
        to[l * next + i * stride] = sum / total
      }
  }
  pass(light, across, 1, w, h, w)
  const soft = new Float32Array(w * h)
  pass(across, soft, w, h, w, 1)
  const top = px instanceof Uint16Array ? 65535 : 255
  for (let i = 0, k = 0; i < light.length; i++, k += step) {
    const add = (light[i] - soft[i]) * amount
    for (let c = 0; c < 3; c++) px[k + c] = Math.min(top, Math.max(0, px[k + c] + add))
  }
}

export async function exportPhoto(r: Renderer, loaded: Loaded, photo: Photo, o: ExportOptions, onProgress: (p: number) => void, stopped = () => false): Promise<Blob> {
  const [w, h] = exportSize(photo.edit, loaded.width, loaded.height, o.long)
  const deep = o.format === 'tiff'
  const px = await finished(r, loaded, photo.edit, w, h, o.space, deep, onProgress, stopped)
  sharpen(px, w, h, deep ? 3 : 4, o)
  const film = filmById(photo.edit.film.id)?.name
  const tags = o.details === 'all' ? describe(photo, film) : null
  const profile = iccProfile(o.space)
  if (deep) return tiff(px as Uint16Array, w, h, profile, tags)
  const canvas = new OffscreenCanvas(w, h)
  const ctx = canvas.getContext('2d', { colorSpace: o.space })!
  ctx.putImageData(new ImageData(px as Uint8ClampedArray<ArrayBuffer>, w, h, { colorSpace: o.space }), 0, 0)
  const blob = await canvas.convertToBlob({ type: `image/${o.format}`, quality: o.quality / 100 })
  if (blob.type !== `image/${o.format}`) throw new Error('This browser could not write that format. The photo may be too large; try a smaller size.')
  const bytes = new Uint8Array(await blob.arrayBuffer())
  return o.format === 'jpeg' ? jpegWith(bytes, profile, tags) : pngWith(bytes, profile, tags)
}

// --- Camera details as EXIF ---------------------------------------------------------------------------------------

type Tag = [number, 2 | 3 | 4 | 5, string | number | [number, number]]

function describe(photo: Photo, film: string | undefined): { main: Tag[]; exif: Tag[] } {
  const s = photo.shot
  const main: Tag[] = [[0x0131, 2, 'Darkroom']]
  const exif: Tag[] = []
  if (film) main.push([0x010e, 2, `Developed on ${film}`])
  if (!s) return { main, exif }
  const ratio = (v: number): [number, number] => (v < 0.3 ? [1, Math.max(1, Math.round(1 / v))] : [Math.round(v * 100), 100])
  if (s.make) main.push([0x010f, 2, s.make])
  if (s.model) main.push([0x0110, 2, s.model])
  if (s.taken > 0) {
    // LibRaw reads the camera's clock as local time, so it is written back the same way.
    const d = new Date(s.taken)
    const two = (n: number) => String(n).padStart(2, '0')
    exif.push([0x9003, 2, `${d.getFullYear()}:${two(d.getMonth() + 1)}:${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`])
  }
  if (s.shutter > 0) exif.push([0x829a, 5, ratio(s.shutter)])
  if (s.aperture > 0) exif.push([0x829d, 5, [Math.round(s.aperture * 10), 10]])
  if (s.iso > 0) exif.push([0x8827, 3, Math.min(65535, Math.round(s.iso))])
  if (s.focal > 0) exif.push([0x920a, 5, [Math.round(s.focal * 10), 10]])
  if (s.lens) exif.push([0xa434, 2, s.lens])
  return { main, exif }
}

const ascii = (text: string) => Uint8Array.from([...text].map((c) => (c.charCodeAt(0) < 128 ? c.charCodeAt(0) : 63)))

/** One TIFF directory at `at`, its long values right after it. */
function directory(tags: Tag[], at: number, next = 0): Uint8Array {
  const sorted = [...tags].sort((a, b) => a[0] - b[0])
  const extra: number[] = []
  const head = new DataView(new ArrayBuffer(2 + sorted.length * 12 + 4))
  head.setUint16(0, sorted.length, true)
  sorted.forEach(([tag, type, value], i) => {
    const p = 2 + i * 12
    const bytes = type === 2 ? [...ascii(value as string), 0] : null
    head.setUint16(p, tag, true)
    head.setUint16(p + 2, type, true)
    head.setUint32(p + 4, bytes ? bytes.length : 1, true)
    if (type === 3) head.setUint16(p + 8, value as number, true)
    else if (type === 4) head.setUint32(p + 8, value as number, true)
    else if (bytes && bytes.length <= 4) bytes.forEach((b, k) => head.setUint8(p + 8 + k, b))
    else {
      head.setUint32(p + 8, at + head.byteLength + extra.length, true)
      if (bytes) extra.push(...bytes, ...(bytes.length % 2 ? [0] : []))
      else for (const n of value as [number, number]) extra.push(n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255)
    }
  })
  head.setUint32(head.byteLength - 4, next, true)
  return join([new Uint8Array(head.buffer), Uint8Array.from(extra)])
}

function join(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) out.set(p, at), (at += p.length)
  return out
}

/** A whole little TIFF holding only the details, as EXIF wants them. */
function exifBlock({ main, exif }: { main: Tag[]; exif: Tag[] }): Uint8Array {
  const start = Uint8Array.from([0x49, 0x49, 42, 0, 8, 0, 0, 0])
  if (!exif.length) return join([start, directory(main, 8)])
  const size = directory([...main, [0x8769, 4, 0]], 8).length
  return join([start, directory([...main, [0x8769, 4, 8 + size]], 8), directory(exif, 8 + size)])
}

const segment = (marker: number, body: Uint8Array) => join([Uint8Array.from([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 255]), body])

function jpegWith(bytes: Uint8Array, profile: Uint8Array, tags: { main: Tag[]; exif: Tag[] } | null): Blob {
  // Keep the encoder's own segments except a profile or details of its own.
  const parts: Uint8Array[] = [bytes.subarray(0, 2)]
  if (tags) parts.push(segment(0xe1, join([ascii('Exif\0\0'), exifBlock(tags)])))
  parts.push(segment(0xe2, join([ascii('ICC_PROFILE\0'), Uint8Array.from([1, 1]), profile])))
  let at = 2
  while (bytes[at] === 0xff && bytes[at + 1] !== 0xda) {
    const size = (bytes[at + 2] << 8) | bytes[at + 3]
    if (bytes[at + 1] !== 0xe2 && bytes[at + 1] !== 0xe1) parts.push(bytes.subarray(at, at + 2 + size))
    at += 2 + size
  }
  parts.push(bytes.subarray(at))
  return new Blob([join(parts)], { type: 'image/jpeg' })
}

let crcs: Uint32Array | null = null
function crc(data: Uint8Array): number {
  crcs ??= Uint32Array.from({ length: 256 }, (_, n) => {
    for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1
    return n
  })
  let c = 0xffffffff
  for (const b of data) c = crcs[(c ^ b) & 255] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const body = join([ascii(type), data])
  const frame = new DataView(new ArrayBuffer(8))
  frame.setUint32(0, data.length)
  frame.setUint32(4, crc(body))
  return join([new Uint8Array(frame.buffer, 0, 4), body, new Uint8Array(frame.buffer, 4, 4)])
}

async function pngWith(bytes: Uint8Array, profile: Uint8Array, tags: { main: Tag[]; exif: Tag[] } | null): Promise<Blob> {
  const packed = new Blob([profile as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream('deflate'))
  const deflated = new Uint8Array(await new Response(packed).arrayBuffer())
  const parts: Uint8Array[] = [bytes.subarray(0, 8 + 25), chunk('iCCP', join([ascii('Darkroom\0\0'), deflated]))]
  if (tags) parts.push(chunk('eXIf', exifBlock(tags)))
  // The rest as the canvas wrote it, less any color marking of its own.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let at = 8 + 25; at < bytes.length; ) {
    const size = view.getUint32(at) + 12
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8))
    if (!['iCCP', 'sRGB', 'gAMA', 'cHRM', 'cICP', 'eXIf'].includes(type)) parts.push(bytes.subarray(at, at + size))
    at += size
  }
  return new Blob([join(parts)], { type: 'image/png' })
}

function tiff(px: Uint16Array, w: number, h: number, profile: Uint8Array, tags: { main: Tag[]; exif: Tag[] } | null): Blob {
  // Header, pixels, bit depths, profile, then the directories, so that every offset is known as it is written.
  const pixels = new Uint8Array(px.buffer, px.byteOffset, px.byteLength)
  const pad = pixels.length % 2
  const bitsAt = 8 + pixels.length + pad
  const profileAt = bitsAt + 6
  const mainAt = profileAt + profile.length + (profile.length % 2)
  if (mainAt > 0xfffffff0) throw new Error('This photo is too large for a TIFF file.')
  const base: Tag[] = [
    [0x0100, 4, w], [0x0101, 4, h], [0x0102, 3, 0], [0x0103, 3, 1], [0x0106, 3, 2], [0x0111, 4, 8], [0x0115, 3, 3], [0x0116, 4, h],
    [0x0117, 4, pixels.length], [0x011c, 3, 1], [0x8773, 4, profileAt], ...(tags?.main ?? []),
  ]
  const exifSize = tags?.exif.length ? 1 : 0
  if (exifSize) base.push([0x8769, 4, 0])
  const size = directory(base, mainAt).length
  if (exifSize) base[base.length - 1][2] = mainAt + size
  const main = directory(base, mainAt)
  // Two entries hold more than one value: three bit depths, and the profile's length.
  const view = new DataView(main.buffer, main.byteOffset)
  for (let i = 0; i < view.getUint16(0, true); i++) {
    const p = 2 + i * 12
    const tag = view.getUint16(p, true)
    if (tag === 0x0102) (view.setUint32(p + 4, 3, true), view.setUint32(p + 8, bitsAt, true))
    if (tag === 0x8773) (view.setUint16(p + 2, 7, true), view.setUint32(p + 4, profile.length, true))
  }
  const header = new DataView(new ArrayBuffer(8))
  header.setUint32(0, 0x002a4949, true)
  header.setUint32(4, mainAt, true)
  const parts = [new Uint8Array(header.buffer), pixels, new Uint8Array(pad), new Uint8Array(Uint16Array.from([16, 16, 16]).buffer), profile, new Uint8Array(profile.length % 2), main]
  if (exifSize) parts.push(directory(tags!.exif, mainAt + size))
  return new Blob(parts as Uint8Array<ArrayBuffer>[], { type: 'image/tiff' })
}

/** A small matrix profile (ICC version 2) for sRGB or Display P3, both with the sRGB curve. */
export function iccProfile(space: ExportOptions['space']): Uint8Array {
  const p3 = space === 'display-p3'
  // Primaries adapted to D50.
  const colorants = p3
    ? [[0.51512, 0.2412, -0.00105], [0.29198, 0.69225, 0.04189], [0.1571, 0.06657, 0.78407]]
    : [[0.43607, 0.22249, 0.01392], [0.38515, 0.71687, 0.09708], [0.14307, 0.06061, 0.7141]]
  const s15 = (v: number) => Math.round(v * 65536)
  const block = (type: string, fill: (v: DataView) => void, size: number) => {
    const v = new DataView(new ArrayBuffer(size))
    ascii(type).forEach((b, i) => v.setUint8(i, b))
    fill(v)
    return new Uint8Array(v.buffer)
  }
  const xyz = (c: number[]) => block('XYZ ', (v) => c.forEach((x, i) => v.setInt32(8 + i * 4, s15(x))), 20)
  const text = p3 ? 'Display P3' : 'sRGB'
  const desc = block('desc', (v) => {
    v.setUint32(8, text.length + 1)
    ascii(text).forEach((b, i) => v.setUint8(12 + i, b))
  }, 12 + text.length + 1 + 78 + ((4 - ((12 + text.length + 1 + 78) % 4)) % 4))
  const curve = block('curv', (v) => {
    v.setUint32(8, 1024)
    for (let i = 0; i < 1024; i++) {
      const x = i / 1023
      v.setUint16(12 + i * 2, Math.round((x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4) * 65535))
    }
  }, 12 + 2048)
  const right = block('text', (v) => ascii('Public domain').forEach((b, i) => v.setUint8(8 + i, b)), 24)
  const entries: [string, Uint8Array][] = [
    ['desc', desc], ['cprt', right], ['wtpt', xyz([0.9642, 1, 0.82491])], ['rXYZ', xyz(colorants[0])], ['gXYZ', xyz(colorants[1])], ['bXYZ', xyz(colorants[2])],
    ['rTRC', curve], ['gTRC', curve], ['bTRC', curve],
  ]
  const table = new DataView(new ArrayBuffer(4 + entries.length * 12))
  table.setUint32(0, entries.length)
  let at = 128 + table.byteLength
  const placed = new Map<Uint8Array, number>()
  const bodies: Uint8Array[] = []
  entries.forEach(([name, data], i) => {
    if (!placed.has(data)) {
      placed.set(data, at)
      bodies.push(data)
      at += data.length
    }
    ascii(name).forEach((b, k) => table.setUint8(4 + i * 12 + k, b))
    table.setUint32(8 + i * 12, placed.get(data)!)
    table.setUint32(12 + i * 12, data.length)
  })
  const head = new DataView(new ArrayBuffer(128))
  head.setUint32(0, at)
  head.setUint32(8, 0x02400000)
  ascii('mntrRGB XYZ ').forEach((b, i) => head.setUint8(12 + i, b))
  ;[2026, 1, 1, 0, 0, 0].forEach((v, i) => head.setUint16(24 + i * 2, v))
  ascii('acsp').forEach((b, i) => head.setUint8(36 + i, b))
  ;[0.9642, 1, 0.82491].forEach((v, i) => head.setInt32(68 + i * 4, s15(v)))
  return join([new Uint8Array(head.buffer), new Uint8Array(table.buffer), ...bodies])
}
