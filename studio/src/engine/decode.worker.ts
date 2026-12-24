// Opens one photo. A RAW file goes through LibRaw (web/engine/raw_wasm.cpp); anything the browser can show is
// taken back through the no-film curve, so that both reach the editor as scene light in linear Rec. 2020.
// One worker per photo: ending it is what gives the decoder's memory back.
import { analyse, type Analysis } from './analyse'
import { P3_REC2020, P3_SRGB, cameraColor, inverseBaseCurve, invert, srgbDecode, type CameraColor } from './color'

export interface Decoded {
  width: number
  height: number
  /** RGB, 16 bits a channel; multiply by `scale` for scene light. */
  pixels: Uint16Array
  scale: number
  /** Stops that bring the photo to the brightness of the camera's own JPEG. */
  baseline: number
  camera: CameraColor | null
  analysis: Analysis
}

export interface Shot {
  make: string
  model: string
  lens: string
  iso: number
  focal: number
  aperture: number
  shutter: number
  taken: number
}

interface RawModule {
  HEAPU8: Uint8Array
  HEAPU16: Uint16Array
  UTF8ToString(p: number): string
  _malloc(n: number): number
  _free(p: number): void
  [name: string]: unknown
}

const self_ = self as unknown as DedicatedWorkerGlobalScope
const say = (status: string) => self_.postMessage({ status })

async function rawModule(base: string): Promise<RawModule> {
  const url = new URL('raw/decoder.mjs', base).href
  const factory = (await import(/* @vite-ignore */ url)).default
  return factory({ locateFile: (name: string) => new URL(`raw/${name}`, base).href })
}

const call = (m: RawModule, name: string, ...args: number[]) => (m[`_raw_${name}`] as (...a: number[]) => number)(...args)
const text = (m: RawModule, name: string) => m.UTF8ToString(call(m, name)).trim()
const check = (m: RawModule, status: number) => {
  if (!status) return
  const reason = text(m, 'error')
  throw new Error(/unsupported/i.test(reason) ? 'This camera or file type is not supported by the RAW decoder.'
    : /memory|too big/i.test(reason) ? 'This photo is too large to open here.'
    : `The file is damaged or incomplete, so it could not be read (${reason.toLowerCase() || 'no reason given'}).`)
}

function open(m: RawModule, bytes: ArrayBuffer): number {
  const input = m._malloc(bytes.byteLength)
  if (!input) throw new Error('Not enough memory to open this photo.')
  m.HEAPU8.set(new Uint8Array(bytes), input)
  check(m, call(m, 'open', input, bytes.byteLength))
  return input
}

const shotOf = (m: RawModule): Shot => ({
  make: text(m, 'make'), model: text(m, 'model'), lens: text(m, 'lens_model'), iso: call(m, 'iso'),
  focal: call(m, 'focal_length'), aperture: call(m, 'aperture'), shutter: call(m, 'shutter'), taken: call(m, 'timestamp') * 1000,
})

function preview(m: RawModule): Blob | null {
  if (call(m, 'unpack_thumb') || call(m, 'thumb_format') !== 1) return null
  const at = call(m, 'thumb_data')
  return new Blob([m.HEAPU8.slice(at, at + call(m, 'thumb_length'))], { type: 'image/jpeg' })
}

/** The camera's own JPEG, turned the way the camera was held, at most `long` pixels. */
async function upright(blob: Blob, flip: number | null, long: number): Promise<Blob> {
  // A RAW file says itself how it was held. Some makers' previews say so too, and browsers cannot be told to ignore
  // that, so it is taken out. An ordinary photo is turned by its own details alone.
  const image = await createImageBitmap(flip === null ? blob : await withoutDetails(blob))
  const s = Math.min(1, long / Math.max(image.width, image.height))
  const [w, h] = [Math.round(image.width * s), Math.round(image.height * s)]
  const turned = flip === 5 || flip === 6
  const canvas = new OffscreenCanvas(turned ? h : w, turned ? w : h)
  const ctx = canvas.getContext('2d')!
  ctx.translate(canvas.width / 2, canvas.height / 2)
  ctx.rotate(flip === 3 ? Math.PI : flip === 6 ? Math.PI / 2 : flip === 5 ? -Math.PI / 2 : 0)
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(image, -w / 2, -h / 2, w, h)
  image.close()
  return canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 })
}

async function withoutDetails(jpeg: Blob): Promise<Blob> {
  const bytes = new Uint8Array(await jpeg.arrayBuffer())
  const parts: BlobPart[] = [bytes.slice(0, 2)]
  let at = 2
  while (at + 4 < bytes.length && bytes[at] === 0xff && bytes[at + 1] !== 0xda) {
    const size = 2 + ((bytes[at + 2] << 8) | bytes[at + 3])
    if (bytes[at + 1] !== 0xe1) parts.push(bytes.slice(at, at + size))
    at += size
  }
  parts.push(bytes.slice(at))
  // Joined into one: Firefox tells what an image is from the first part alone, and two bytes are too few.
  return new Blob([await new Blob(parts).arrayBuffer()], { type: 'image/jpeg' })
}

function shrink(pixels: Uint16Array, width: number, height: number, scale: number, long: number) {
  const step = Math.max(1, Math.max(width, height) / long)
  const w = Math.max(1, Math.floor(width / step))
  const h = Math.max(1, Math.floor(height / step))
  const out = new Float32Array(w * h * 3)
  // Up to four by four samples of each cell are plenty for a guide.
  const taps = Math.min(4, Math.ceil(step))
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0
      for (let j = 0; j < taps; j++) {
        const sy = Math.min(height - 1, Math.floor((y + (j + 0.5) / taps) * step))
        for (let i = 0; i < taps; i++) {
          const at = (sy * width + Math.min(width - 1, Math.floor((x + (i + 0.5) / taps) * step))) * 3
          r += pixels[at]
          g += pixels[at + 1]
          b += pixels[at + 2]
        }
      }
      const at = (y * w + x) * 3
      const k = scale / (taps * taps)
      out[at] = r * k
      out[at + 1] = g * k
      out[at + 2] = b * k
    }
  return { rgb: out, w, h }
}

/** How far to brighten the photo so that, through the no-film curve, it is as bright as the camera's JPEG. */
async function matchBrightness(jpeg: Blob | null, tones: number[]): Promise<number> {
  // Without a JPEG to match (HDR shots carry HEIC), bring the middle most of the way to a usual print's, short of
  // pushing the highlights out.
  const usual = Math.min(Math.max(0.8 + 0.75 * (-4 - tones[50]), -1), 2.5, Math.max(1 - tones[98], 0))
  if (!jpeg) return usual
  try {
    const image = await createImageBitmap(jpeg, { resizeWidth: 192, resizeQuality: 'medium' })
    const canvas = new OffscreenCanvas(image.width, image.height)
    const ctx = canvas.getContext('2d')!
    ctx.drawImage(image, 0, 0)
    const { data } = ctx.getImageData(0, 0, image.width, image.height)
    const luma = new Float32Array(data.length / 4)
    for (let i = 0; i < luma.length; i++)
      luma[i] = 0.2126 * srgbDecode(data[i * 4] / 255) + 0.7152 * srgbDecode(data[i * 4 + 1] / 255) + 0.0722 * srgbDecode(data[i * 4 + 2] / 255)
    luma.sort()
    const stops = [30, 40, 50, 60, 70].map((q) => {
      const wanted = luma[Math.round((q / 100) * (luma.length - 1))]
      return Math.log2(Math.max(inverseBaseCurve(Math.min(wanted, 0.92)), 1e-4)) - tones[q]
    }).sort((a, b) => a - b)
    return Math.min(4, Math.max(-2, stops[2]))
  } catch {
    return usual
  }
}

async function decodeRaw(bytes: ArrayBuffer, base: string) {
  say('Loading the RAW decoder')
  const m = await rawModule(base)
  const input = open(m, bytes)
  const shot = shotOf(m)
  const channels = call(m, 'camera_channels')
  const camera = channels === 3
    ? cameraColor([0, 1, 2].map((c) => call(m, 'camera_wb', c)), Array.from({ length: 9 }, (_, i) => call(m, 'camera_to_xyz', i)))
    : null
  const jpeg = preview(m)
  say('Reading the sensor')
  check(m, call(m, 'unpack'))
  say('Developing the RAW file')
  check(m, call(m, 'process'))
  const [width, height, colors] = [call(m, 'width'), call(m, 'height'), call(m, 'colors')]
  const scale = call(m, 'scene_scale') / 65535
  const start = call(m, 'pixels') / 2
  let pixels: Uint16Array
  if (colors === 3) pixels = m.HEAPU16.slice(start, start + width * height * 3)
  else {
    pixels = new Uint16Array(width * height * 3)
    for (let i = 0; i < width * height; i++) pixels.fill(m.HEAPU16[start + i], i * 3, i * 3 + 3)
  }
  call(m, 'close')
  m._free(input)
  return { width, height, pixels, scale, camera, shot, jpeg }
}

async function decodeImage(bytes: ArrayBuffer, type: string) {
  const image = await createImageBitmap(new Blob([bytes], { type }), { colorSpaceConversion: 'default' })
  const { width, height } = image
  const canvas = new OffscreenCanvas(width, height)
  const ctx = canvas.getContext('2d', { colorSpace: 'display-p3', willReadFrequently: true })!
  ctx.drawImage(image, 0, 0)
  image.close()
  const { data, colorSpace } = ctx.getImageData(0, 0, width, height, { colorSpace: 'display-p3' })
  const top = inverseBaseCurve(1)
  const scale = top / 65535
  const pixels = new Uint16Array(width * height * 3)
  const m = P3_REC2020.map((v) => v / scale)
  // The no-film curve works on Display P3, so it is undone there. A browser without P3 canvases hands over sRGB.
  const wide = colorSpace === 'display-p3'
  const toP3 = invert(P3_SRGB)!
  const linear = Float32Array.from({ length: 256 }, (_, v) => srgbDecode(v / 255))
  const direct = linear.map(inverseBaseCurve)
  const fine = wide ? direct : Float32Array.from({ length: 4097 }, (_, v) => inverseBaseCurve(v / 4096))
  for (let i = 0, o = 0; i < data.length; i += 4, o += 3) {
    let r = direct[data[i]]
    let g = direct[data[i + 1]]
    let b = direct[data[i + 2]]
    if (!wide) {
      const [x, y, z] = [linear[data[i]], linear[data[i + 1]], linear[data[i + 2]]]
      r = fine[Math.round(Math.max(0, toP3[0] * x + toP3[1] * y + toP3[2] * z) * 4096)]
      g = fine[Math.round(Math.max(0, toP3[3] * x + toP3[4] * y + toP3[5] * z) * 4096)]
      b = fine[Math.round(Math.max(0, toP3[6] * x + toP3[7] * y + toP3[8] * z) * 4096)]
    }
    pixels[o] = Math.min(65535, Math.max(0, m[0] * r + m[1] * g + m[2] * b))
    pixels[o + 1] = Math.min(65535, Math.max(0, m[3] * r + m[4] * g + m[5] * b))
    pixels[o + 2] = Math.min(65535, Math.max(0, m[6] * r + m[7] * g + m[8] * b))
  }
  return { width, height, pixels, scale, camera: null }
}

self_.onmessage = async ({ data }: MessageEvent<{ task: 'decode' | 'preview'; id: number; bytes: ArrayBuffer; raw: boolean; type: string; base: string }>) => {
  const { task, id, bytes, raw, type, base } = data
  try {
    if (task === 'preview') {
      if (!raw) {
        const jpeg = await upright(new Blob([bytes], { type }), null, 1024)
        self_.postMessage({ id, thumb: jpeg, shot: null })
        return
      }
      const m = await rawModule(base)
      const input = open(m, bytes)
      const shot = shotOf(m)
      const jpeg = preview(m)
      // A photo without a preview gets one developed later, so a bad one is no reason to refuse the file.
      const thumb = jpeg && (await upright(jpeg, call(m, 'flip'), 1024).catch(() => null))
      call(m, 'close')
      m._free(input)
      self_.postMessage({ id, thumb, shot })
      return
    }
    const photo = raw ? await decodeRaw(bytes, base) : await decodeImage(bytes, type)
    say('Measuring the photo')
    const small = shrink(photo.pixels, photo.width, photo.height, photo.scale, 1024)
    const analysis = analyse(small.rgb, small.w, small.h)
    const baseline = 'jpeg' in photo ? await matchBrightness(photo.jpeg as Blob | null, analysis.tones) : 0
    const decoded: Decoded = {
      width: photo.width, height: photo.height, pixels: photo.pixels, scale: photo.scale, baseline, camera: photo.camera, analysis,
    }
    self_.postMessage({ id, decoded }, [photo.pixels.buffer, analysis.tone.buffer, analysis.haze.buffer])
  } catch (error) {
    const plain = error instanceof DOMException || !(error instanceof Error)
    self_.postMessage({ id, error: plain ? 'The file is damaged, or not a kind of photo this browser can read.' : error.message })
  }
}

