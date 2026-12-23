// Footage: bringing files in, keeping hold of them, and getting frames and sound out of them.
import { ALL_FORMATS, AudioBufferSink, BlobSource, Input, VideoSampleSink, type InputAudioTrack, type InputVideoTrack, type VideoSample } from 'mediabunny'
import * as db from '../state/db'
import { uid } from '../state/edit'
import type { Media } from './model'
import type { Planes } from './render'
import { guessSpace } from './spaces'

export const ACCEPT_VIDEO = 'video/*,audio/*,image/jpeg,image/png,image/webp,image/avif,.mov,.mp4,.m4v,.mkv,.webm,.ts,.mts,.m2ts,.mp3,.wav,.aac,.m4a,.flac,.ogg'
const VIDEO = /\.(mov|mp4|m4v|mkv|webm|ts|mts|m2ts)$/i
const SOUND = /\.(mp3|wav|aac|m4a|flac|ogg|oga|opus)$/i
export const kindOf = (f: File): Media['kind'] | null =>
  /^image\/(jpeg|png|webp|avif)$/.test(f.type) ? 'image' : SOUND.test(f.name) || f.type.startsWith('audio/') ? 'audio' : VIDEO.test(f.name) || f.type.startsWith('video/') ? 'video' : null

export interface Strip { blob: Blob; count: number; w: number; h: number }
/** Levels of the sound, a hundred each second. */
export type Peaks = Uint8Array<ArrayBuffer>
export const PEAKS = 100

interface Opened {
  file: Blob
  input: Input | null
  video: InputVideoTrack | null
  audio: InputAudioTrack | null
  first: number
  bitmap: ImageBitmap | null
}

const opened = new Map<string, Promise<Opened>>()

/** The file behind some media: one the browser may read where it is, or the copy kept here. */
async function fileOf(id: string, ask: boolean): Promise<Blob> {
  const handle = await db.read<FileSystemFileHandle>('settings', `video:handle:${id}`)
  if (!handle) return db.openFile(id)
  type Permits = { queryPermission(o: object): Promise<string>; requestPermission(o: object): Promise<string> }
  const permits = handle as unknown as Permits
  let state = await permits.queryPermission({ mode: 'read' })
  if (state !== 'granted' && ask) state = await permits.requestPermission({ mode: 'read' })
  if (state !== 'granted') throw new Offline('The browser needs your permission to read this file again.')
  return handle.getFile()
}
export class Offline extends Error {}

/** Whether a file is a picture, by how it begins: copies kept by the browser have lost their type. */
async function isPicture(file: Blob): Promise<boolean> {
  if (file.type) return file.type.startsWith('image/')
  const head = String.fromCharCode(...new Uint8Array(await file.slice(0, 16).arrayBuffer()))
  return head.startsWith('\x89PNG') || head.startsWith('\xff\xd8\xff') || (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') || /^....ftyp(avif|avis|mif1)/s.test(head)
}

export function openMedia(id: string, ask = false): Promise<Opened> {
  let made = opened.get(id)
  if (!made) {
    made = (async () => {
      const file = await fileOf(id, ask)
      if (await isPicture(file)) return { file, input: null, video: null, audio: null, first: 0, bitmap: await createImageBitmap(file, { imageOrientation: 'from-image', colorSpaceConversion: 'default' }) }
      const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS })
      if (!(await input.canRead())) {
        input.dispose()
        throw new Error('it is damaged, or not a kind of file that can be read')
      }
      const [video, audio] = await Promise.all([input.getPrimaryVideoTrack(), input.getPrimaryAudioTrack()])
      // Time is counted from the first picture. Sound often starts some milliseconds before it, which is not a frame.
      // Before zero is only what an encoder needs to get going, which is not to be heard.
      const first = video ? await video.getFirstTimestamp() : Math.max(0, (await audio?.getFirstTimestamp()) ?? 0)
      return { file, input, video, audio, first, bitmap: null }
    })()
    opened.set(id, made)
    made.catch(() => opened.delete(id))
  }
  return made
}
export async function closeMedia(id: string) {
  const media = await opened.get(id)?.catch(() => null)
  opened.delete(id)
  media?.input?.dispose()
  media?.bitmap?.close()
}

/** Lets go of every file that is open. Each opens again when it is next read. */
export const closeAllMedia = () => Promise.all([...opened.keys()].map(closeMedia))

/** Reads what a file is, without decoding more of it than needed. Throws, in plain words, if it cannot be used. */
async function inspect(id: string, file: File, kind: Media['kind']): Promise<Media> {
  const base: Media = {
    id, name: file.name, kind, duration: 0, width: 0, height: 0, fps: 0, sound: false, codec: '', deep: false, space: 'rec709',
    size: file.size, added: Date.now(), folder: '',
  }
  if (kind === 'image') {
    const { bitmap } = await openMedia(id)
    return { ...base, width: bitmap!.width, height: bitmap!.height, duration: 5, codec: file.type.slice(6).toUpperCase() }
  }
  const { input, video, audio, first } = await openMedia(id)
  if (!input) throw new Error('this kind of file cannot be read')
  const sound = !!audio && (await audio.canDecode())
  const duration = (await input.computeDuration()) - first
  if (kind === 'audio' || !video) {
    if (!sound) throw new Error('its sound is in a format this browser cannot decode')
    return { ...base, kind: 'audio', duration, sound, codec: (await audio!.getCodec()) ?? '' }
  }
  const codec = (await video.getCodec()) ?? (await video.getInternalCodecId())?.toString() ?? 'unknown'
  if (!(await video.canDecode())) throw new Error(`this browser cannot decode ${codec === 'avc' ? 'this kind of H.264' : codec === 'hevc' ? 'HEVC (H.265)' : codec === 'prores' ? 'ProRes' : codec} video. Convert it to ${codec === 'avc' ? 'ordinary eight-bit H.264 (4:2:0)' : 'H.264'} or AV1 first`)
  const [width, height, metrics, color, config] = await Promise.all([
    video.getDisplayWidth(), video.getDisplayHeight(), video.computeFrameRateMetrics(), video.getColorSpace(), video.getCodecParameterString()])
  const transfer = color.transfer as string | null | undefined
  const space = transfer === 'hlg' ? 'hlg' : transfer === 'pq' ? 'pq' : guessSpace(file.name) ?? 'rec709'
  const deep = /^(avc1\.6E|avc1\.7A|avc1\.F4|hvc1\.2|hev1\.2|hvc1\.4|hev1\.4|vp09\.0[23]|av01\.\d\.\w+\.1[02])/i.test(config ?? '')
  return { ...base, duration, width, height, fps: Math.round(metrics.bestGuessFrameRate * 1000) / 1000, sound, codec, deep, space }
}

export type Picked = { file: File; handle?: FileSystemFileHandle }

/** Large files stay where they are when the browser can come back to them; otherwise they are copied in. */
export async function bringIn({ file, handle }: Picked): Promise<Media> {
  const kind = kindOf(file)
  if (!kind) throw new Error('it is not video, sound or a picture')
  if (!file.size) throw new Error('the file is empty')
  const id = uid() + uid()
  if (handle) await db.write('settings', `video:handle:${id}`, handle)
  else await db.keepFile(id, file)
  try {
    return await inspect(id, file, kind)
  } catch (error) {
    await forget(id)
    throw error
  }
}

/** Points media at a file again, after it was moved or the browser lost sight of it. */
export async function relink(id: string, { file, handle }: Picked) {
  await closeMedia(id)
  if (handle) await db.write('settings', `video:handle:${id}`, handle)
  else {
    await db.erase('settings', `video:handle:${id}`)
    await db.keepFile(id, file)
  }
}

/** Keeps something made here, a denoised copy say, as footage. */
export async function keepMade(id: string, file: Blob) {
  await closeMedia(id)
  await db.keepFile(id, file)
}

export async function forget(id: string) {
  await closeMedia(id)
  voices.delete(id)
  await Promise.all([db.dropFile(id).catch(() => {}), ...['handle', 'strip', 'peaks', 'voice', 'voice2'].map((k) => db.erase('settings', `video:${k}:${id}`))])
}

// --- What the timeline draws clips with ---------------------------------------------------------------------------

const STRIP_H = 54
export async function makeStrip(m: Media): Promise<Strip | null> {
  if (m.kind === 'audio') return null
  const { video, bitmap, first } = await openMedia(m.id)
  const w = Math.max(24, Math.min(160, Math.round((STRIP_H * m.width) / m.height)))
  const count = bitmap ? 1 : Math.max(1, Math.min(48, Math.round(m.duration * 1.5)))
  const canvas = new OffscreenCanvas(w * count, STRIP_H)
  const ctx = canvas.getContext('2d')!
  if (bitmap) ctx.drawImage(bitmap, 0, 0, w, STRIP_H)
  else if (video) {
    const sink = new VideoSampleSink(video)
    let i = 0
    let last = 0
    for await (const sample of sink.samplesAtTimestamps(Array.from({ length: count }, (_, k) => first + ((k + 0.3) * m.duration) / count))) {
      sample?.draw(ctx, i * w, 0, w, STRIP_H)
      sample?.close()
      i++
      // Everything else the app is doing comes first.
      if (performance.now() - last > 30) await new Promise((r) => setTimeout(r, 0))
      last = performance.now()
    }
  }
  const strip = { blob: await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 }), count, w, h: STRIP_H }
  await db.write('settings', `video:strip:${m.id}`, strip)
  return strip
}

export async function makePeaks(m: Media): Promise<Peaks | null> {
  if (!m.sound) return null
  const { audio, first } = await openMedia(m.id)
  if (!audio) return null
  const peaks = new Uint8Array(Math.ceil(m.duration * PEAKS) + 1)
  for await (const { buffer, timestamp } of new AudioBufferSink(audio).buffers()) {
    const step = buffer.sampleRate / PEAKS
    for (let c = 0; c < Math.min(2, buffer.numberOfChannels); c++) {
      const data = buffer.getChannelData(c)
      for (let i = 0; i < data.length; i += 4) {
        const at = Math.floor((timestamp - first) * PEAKS + i / step)
        if (at < 0) continue
        const v = Math.min(255, Math.abs(data[i]) * 255)
        if (v > peaks[at]) peaks[at] = v
      }
    }
  }
  await db.write('settings', `video:peaks:${m.id}`, peaks)
  return peaks
}

// --- Frames -------------------------------------------------------------------------------------------------------

export type Raw = { planes: Planes } | { frame: VideoFrame }

/** A sample's numbers, as the decoder has them where it will say, and through the browser where it will not. */
export async function rawOf(sample: VideoSample): Promise<Raw> {
  if (sample.format && !sample.format.startsWith('RGB') && !sample.format.startsWith('BGR')) {
    const data = new Uint8Array(Math.ceil(sample.allocationSize() / 4) * 4)
    const layout = await sample.copyTo(data)
    const { x: _x, y: _y, width, height } = { x: 0, y: 0, ...sample.visibleRect }
    return {
      planes: {
        data, format: sample.format.replace(/^(I4\d\d)A/, '$1'), width, height, layout, matrix: sample.colorSpace.matrix, full: !!sample.colorSpace.fullRange,
        turn: sample.rotation, flip: sample.flip,
      },
    }
  }
  return { frame: sample.toVideoFrame() }
}

/** Walks through one video, forward by preference: the next frame is nearly free, any other means decoding up to it. */
export class Cursor {
  private walk: AsyncGenerator<VideoSample, void, unknown> | null = null
  private now: VideoSample | null = null
  private next: VideoSample | null = null
  private done = false
  private busy: Promise<unknown> = Promise.resolve()
  private id: string
  private closed = false
  used = 0

  constructor(id: string) {
    this.id = id
  }

  /** The frame showing at `t` seconds. It stays the cursor's, and is good until the next call. */
  at(t: number): Promise<VideoSample | null> {
    const run = this.busy.then(() => this.find(t), () => this.find(t))
    this.busy = run.catch(() => {})
    return run
  }

  private async find(t: number): Promise<VideoSample | null> {
    if (this.closed) return null
    const { video, first } = await openMedia(this.id)
    if (!video) return null
    t = Math.max(t + first, first)
    const far = this.now && (t < this.now.timestamp - 1e-4 || t > this.now.timestamp + 1.5)
    if (!this.walk || far) {
      await this.reset()
      this.walk = new VideoSampleSink(video).samples(t)
      this.now = (await this.walk.next()).value ?? null
      // Past its last frame a video stays on it.
      if (!this.now) return (this.now = await new VideoSampleSink(video).getSample(Infinity))
    }
    while (this.now && !this.done) {
      if (!this.next) {
        const step = await this.walk.next()
        if (step.done) { this.done = true; break }
        this.next = step.value
      }
      if (this.next.timestamp > t + 1e-4) break
      this.now.close()
      this.now = this.next
      this.next = null
    }
    return this.now
  }

  private async reset() {
    this.now?.close()
    this.next?.close()
    this.now = this.next = null
    this.done = false
    const walk = this.walk
    this.walk = null
    await walk?.return()
  }

  close() {
    this.closed = true
    this.busy = this.busy.then(() => this.reset(), () => this.reset())
  }
}

// --- Sound --------------------------------------------------------------------------------------------------------

export interface Voice { rate: number; data: Int16Array<ArrayBuffer>[] }
// The 2 is for how it is made: those kept before it were a little late.
const voices = new Map<string, Voice | null>()
export async function voiceOf(id: string): Promise<Voice | null> {
  if (!voices.has(id)) voices.set(id, (await db.read<Voice>('settings', `video:voice2:${id}`)) ?? null)
  return voices.get(id)!
}
export async function keepVoice(id: string, voice: Voice) {
  voices.set(id, voice)
  await db.write('settings', `video:voice2:${id}`, voice)
}

export interface Piece { buffer: AudioBuffer; at: number }
/** The sound of some media from one second to another, in pieces as they are decoded. */
export async function* soundOf(id: string, from: number, to: number, clean = false): AsyncGenerator<Piece> {
  if (clean) {
    const voice = await voiceOf(id)
    if (!voice) return
    const step = voice.rate
    for (let i = Math.max(0, Math.floor(from * voice.rate)); i < Math.min(voice.data[0].length, to * voice.rate); i += step) {
      const n = Math.min(step, voice.data[0].length - i)
      const buffer = new AudioBuffer({ length: n, numberOfChannels: voice.data.length, sampleRate: voice.rate })
      voice.data.forEach((d, c) => buffer.copyToChannel(Float32Array.from(d.subarray(i, i + n), (v) => v / 32768), c))
      yield { buffer, at: i / voice.rate }
    }
    return
  }
  const { audio, first } = await openMedia(id)
  if (!audio) return
  for await (const { buffer, timestamp } of new AudioBufferSink(audio).buffers(from + first, to + first)) yield { buffer, at: timestamp - first }
}
