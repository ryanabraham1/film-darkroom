// Cutting subjects out, taking out noise, and cleaning voices, with neural models that run on this computer. A model is
// downloaded the first time it is used; no picture or sound ever leaves.
import { BufferTarget, getFirstEncodableVideoCodec, Mp4OutputFormat, Output, Quality, VideoSample, VideoSampleSource, WebMOutputFormat } from 'mediabunny'
import { uid } from '../state/edit'
import { notify } from '../state/library'
import type { DenoiseState } from '@shiguredo/rnnoise-wasm'
import type { Ask, Files, Ready } from './ai.worker'
import { keepMasks, masksOf, pack, showMasks, unpack, type Masks } from './cutouts'
import { cleaned, Reel } from './audio'
import { Cursor, keepMade, keepVoice, openMedia, soundOf, voiceOf } from './media'
import { inmost } from './mattes'
import { localTime, type Clip } from './model'
import { draw, reload } from './player'
import type { Dot } from './rotoscope'
import { editClips, mediaById, sequence, startJob, video } from './store'

export type CutoutModel = 'people' | 'object' | 'fine'
export const MODELS: Record<CutoutModel | 'denoise' | 'voice', { name: string; note: string; for: 'cutout' | 'repair' }> = {
  people: { name: 'People', for: 'cutout', note: 'Finds everyone in the shot, hair included. Quick; 13 MB to download once.' },
  object: { name: 'What I click', for: 'cutout', note: 'Click anything, and it is followed through the clip both ways, also when it is hidden for a while. 69 MB to download once.' },
  fine: { name: 'Main subject, fine edges', for: 'cutout', note: 'Finds whatever stands out, with the cleanest edges. Slow; 115 MB to download once.' },
  denoise: { name: 'Denoise', for: 'repair', note: 'AI denoising makes a clean copy of the clip, which takes seconds for each frame. For a quick fix, use Denoise under Detail in Color. 58 MB to download once.' },
  voice: { name: 'Voices', for: 'repair', note: 'Cleaning up voices takes out hum, wind and room noise. Quick, and nothing to download.' },
}

const at = (repo: string, file: string) => `https://huggingface.co/${repo}/resolve/main/${file}`
const one = (repo: string, name: string): Files => ({ graph: at(repo, `onnx/${name}.onnx`) })
/** These steps cut a picture into 16 or 32 at once, which is more than a GPU can write to in one go. */
const WIDE = Array.from({ length: 50 }, (_, n) => `/decoder/Split${n ? `_${n}` : ''}`)
const birefnet = (name: string): Files => ({ ...one('onnx-community/BiRefNet_lite-ONNX', name), apart: WIDE })
/** EdgeTAM with its memory of earlier frames (Meta, Apache 2.0; exported by jax-image-tools and ClickUp), as it was when it was tested. */
const edge = (file: string): { half: Files; full: Files } => {
  const files = { graph: `https://huggingface.co/clickup/edgetam-video-onnx/resolve/f469adda8846e60f50e030c6860667d38464bbc8/${file}`, table: file.endsWith('.bin') }
  return { half: files, full: files }
}
/** Built by tools/build-denoise-model.py, and served with the app. */
const NAFNET: Files = { graph: new URL('models/nafnet-sidd-32.onnx', document.baseURI).href }
const NEEDS: Record<CutoutModel | 'denoise', Record<string, { half: Files; full: Files }>> = {
  people: { people: { half: one('Xenova/modnet', 'model_fp16'), full: one('Xenova/modnet', 'model') } },
  fine: { fine: { half: birefnet('model_fp16'), full: birefnet('model') } },
  object: {
    see: edge('vision_encoder.onnx'), recall: edge('memory_attention.onnx'), cut: edge('mask_decoder_tokens.onnx'), keep: edge('memory_encoder.onnx'), times: edge('memory_tensors.bin'),
  },
  denoise: { denoise: { half: NAFNET, full: NAFNET } },
}

class Brain {
  private worker = new Worker(new URL('./ai.worker.ts', import.meta.url), { type: 'module' })
  private waiting = new Map<number, { done: (v: never) => void; fail: (e: Error) => void; progress?: (n: number, note?: string) => void }>()
  private n = 0
  constructor() {
    this.worker.onmessage = ({ data }) => {
      const w = this.waiting.get(data.id)
      if (!w) return
      if (data.error) w.fail(new Error(data.error))
      else if (data.done) w.done(data as never)
      else return w.progress?.(data.progress, data.note)
      this.waiting.delete(data.id)
    }
    this.worker.onerror = (e) => this.end(new Error(e.message || 'The model stopped.'))
  }
  ask<T>(message: Ask extends infer A ? (A extends Ask ? Omit<A, 'id'> : never) : never, transfer: Transferable[] = [], progress?: (n: number, note?: string) => void): Promise<T> {
    const id = ++this.n
    return new Promise<T>((done, fail) => {
      this.waiting.set(id, { done, fail, progress })
      this.worker.postMessage({ ...message, id }, transfer)
    })
  }
  end(why = new Error('Stopped')) {
    this.worker.terminate()
    for (const w of this.waiting.values()) w.fail(why)
    this.waiting.clear()
    if (brain === this) brain = null
  }
}
let brain: Brain | null = null
let busy = false

/** Runs one long task, with its progress shown and a way to stop it. */
async function task(label: string, needs: Record<string, { half: Files; full: Files }>, work: (b: Brain, job: ReturnType<typeof startJob>) => Promise<void>) {
  if (busy) return notify('Another AI task is still running. Wait for it, or stop it.')
  busy = true
  const b = (brain ??= new Brain())
  const job = startJob(label, () => b.end())
  try {
    await b.ask({ task: 'load', models: needs }, [], (n, note) => job.step(n, note))
    await work(b, job)
  } catch (error) {
    if (!job.stopped) {
      b.end()
      notify(`${label} did not work: ${error instanceof Error ? error.message : error}`)
    }
  } finally {
    job.end()
    busy = false
  }
}
/** How long is left, going by how long it has taken so far. */
function clock(total: number) {
  const begun = performance.now()
  return (done: number) => {
    const left = ((performance.now() - begun) / 1000 / Math.max(1, done)) * (total - done)
    return `${done} of ${total}${done > 2 ? `, about ${left > 90 ? `${Math.round(left / 60)} min` : `${Math.max(1, Math.round(left))} s`} left` : ''}`
  }
}

/** The frames of the footage a clip shows, as numbers of them from its start. */
function frames(clip: Clip, fps: number): [number, number] {
  const s = sequence()
  const ends = [localTime(clip, clip.start), localTime(clip, clip.start + clip.length - 1)].map((v) => v / s.fps)
  return [Math.max(0, Math.floor(Math.min(...ends) * fps)), Math.ceil(Math.max(...ends) * fps)]
}

/**
 * With `add`, what is found joins what was cut out before. To put right what went wrong from the frame in view:
 * `onward` leaves the frames before it as they are, and `not` says that the point is not part of the subject.
 */
export function cutOut(clip: Clip, model: CutoutModel, point?: [number, number], add = false, fix: { onward?: boolean; not?: boolean } = {}) {
  const m = mediaById(clip.media)
  if (!m || m.kind === 'audio') return
  return task(`Cutting out ${model === 'people' ? 'people' : 'the subject'}`, NEEDS[model], async (b, job) => {
    const long = 640
    const [w, h] = m.width >= m.height ? [long, Math.max(16, Math.round((long * m.height) / m.width))] : [Math.max(16, Math.round((long * m.width) / m.height)), long]
    const still = m.kind === 'image'
    const fps = still ? 1 : Math.min(m.fps || 25, 60)
    const [low, high] = still ? [0, 0] : frames(clip, fps)
    const here = still ? 0 : Math.min(high, Math.max(low, Math.round((localTime(clip, video().frame) / sequence().fps) * fps)))
    const id = uid()
    const masks: Masks = { w, h, fps, from: low, frames: Array(high - low + 1).fill(null) }
    // What was found for other parts of the same footage goes on being used.
    const old = clip.cutout ? await masksOf(clip.cutout.id) : null
    const same = !!old && old.w === w && old.h === h && old.fps === fps
    const dots: Dot[] = [[...(point ?? [0.5, 0.5]), !fix.not] as Dot]
    if (fix.not && same) {
      // What was pointed at in this frame still counts. Without that, the middle of what was found here is taken as right.
      dots.unshift(...(old.dots ?? []).filter((d) => d.i === here).map((d): Dot => [d.x, d.y, d.on]))
      const had = old.frames[here - old.from]
      const middle = had && !dots.some((d) => d[2]) ? inmost(await unpack(had), w, h, point) : null
      if (middle) dots.unshift([...middle, true])
    }
    if (model === 'object') masks.dots = dots.map(([x, y, on]) => ({ i: here, x, y, on }))
    const up = Array.from({ length: high - here + 1 }, (_, k) => here + k)
    const down = Array.from({ length: here - low }, (_, k) => here - 1 - k)
    // Of a clip that plays backward, what comes later is earlier in the footage.
    const turned = localTime(clip, clip.start) > localTime(clip, clip.start + clip.length - 1)
    const onward = !!fix.onward && same && model === 'object'
    const order = !onward ? [up, down] : turned ? [[here, ...down]] : [up]
    if (onward) for (let i = low; i <= high; i++) masks.frames[i - low] = old.frames[i - old.from] ?? null
    const cursor = still ? null : new Cursor(m.id)
    const picture = async (i: number): Promise<ImageBitmap | null> => {
      if (still) { const { file } = await openMedia(m.id); return createImageBitmap(file, { imageOrientation: 'from-image' }) }
      const sample = await cursor!.at((i + 0.25) / fps)
      if (!sample) return null
      const k = Math.min(1, 1280 / Math.max(sample.displayWidth, sample.displayHeight))
      const c = new OffscreenCanvas(Math.round(sample.displayWidth * k), Math.round(sample.displayHeight * k))
      sample.draw(c.getContext('2d')!, 0, 0, c.width, c.height)
      return c.transferToImageBitmap()
    }
    /** Going back, a few frames at a time are read forward, since a video can only be read that way. */
    const pictures = async function* (list: number[]) {
      for (let k = 0; k < list.length; k += 8) {
        const some = list.slice(k, k + 8)
        if (some.length < 2 || some[1] > some[0]) for (const i of some) yield [i, await picture(i)] as const
        else {
          const held: [number, ImageBitmap | null][] = []
          for (const i of some.toReversed()) held.unshift([i, await picture(i)])
          yield* held
        }
      }
    }
    editClips('Cut out', [clip.id], (c) => { c.cutout = { shrink: 0, feather: 10, show: 'subject', on: true, ...c.cutout, id } })
    showMasks(id, masks)
    const total = order.reduce((n, list) => n + list.length, 0)
    const note = clock(total)
    let done = 0
    let kept = 0
    const put = async (i: number, mask: Uint8Array) => {
      const had = add && same ? old!.frames[i - old!.from] : null
      if (had) { const before = await unpack(had); mask = mask.map((v, k) => Math.max(v, before[k])) }
      masks.frames[i - low] = await pack(mask)
      job.step(++done / total, `Frame ${note(done)}`)
      if (performance.now() - kept > 1500) { kept = performance.now(); draw() }
    }
    try {
      const store = async (got: { ready: Ready[] }) => { for (const { i, mask } of got.ready) await put(i, mask) }
      const lists = model === 'object' ? order : [[...down.toReversed(), ...up]]
      for (const [side, list] of lists.entries()) {
        for await (const [i, image] of pictures(list)) {
          if (!image) break
          const begin = i === list[0]
          await store(model === 'object'
            ? await b.ask({ task: 'object', image, i, w, h, dots: begin && !side ? dots : [], back: begin && !!side }, [image])
            : await b.ask({ task: 'matte', model, image, i, w, h, first: begin }, [image]))
        }
        await store(await b.ask({ task: 'rest' }))
      }
    } finally {
      cursor?.close()
      if (old && same) {
        const from = Math.min(low, old.from)
        const to = Math.max(high, old.from + old.frames.length - 1)
        const all = Array.from({ length: to - from + 1 }, (_, i) => masks.frames[from + i - low] ?? old.frames[from + i - old.from] ?? null)
        Object.assign(masks, { from, frames: all })
      }
      await keepMasks(id, masks)
      draw()
    }
  })
}

/** A copy of the footage a clip uses, with every frame denoised, that the clip then shows. */
export function denoiseClip(clip: Clip) {
  const m = mediaById(clip.media)
  if (m?.kind !== 'video') return
  return task('Denoising', NEEDS.denoise, async (b, job) => {
    const fps = m.fps || 25
    const [low, high] = frames(clip, fps)
    const k = Math.min(1, 1920 / Math.max(m.width, m.height))
    const [w, h] = [m.width, m.height].map((v) => Math.round((v * k) / 2) * 2)
    const codec = await getFirstEncodableVideoCodec(['avc', 'vp9', 'av1'], { width: w, height: h })
    if (!codec) throw new Error('this browser cannot encode video')
    const target = new BufferTarget()
    const output = new Output({ format: codec === 'avc' ? new Mp4OutputFormat() : new WebMOutputFormat(), target })
    // Near lossless: it will be graded and encoded again.
    const source = new VideoSampleSource({ codec, quality: new Quality({ bitrate: Math.round(w * h * fps * 0.35) }), keyFrameInterval: 0.5 })
    output.addVideoTrack(source, { frameRate: fps })
    await output.start()
    const cursor = new Cursor(m.id)
    const total = high - low + 1
    const note = clock(total)
    try {
      // Times stay those of the footage, so nothing else about the clip changes. Before the part, one frame stands in.
      for (let i = low; i <= high; i++) {
        const sample = await cursor.at((i + 0.25) / fps)
        if (!sample) break
        const c = new OffscreenCanvas(w, h)
        sample.draw(c.getContext('2d')!, 0, 0, w, h)
        const image = c.transferToImageBitmap()
        const got: { image: ImageBitmap } = await b.ask({ task: 'denoise', image, amount: 1 }, [image], (n) => job.step((i - low + n) / total, `Frame ${note(i - low)}`))
        const canvas = new OffscreenCanvas(w, h)
        canvas.getContext('2d')!.drawImage(got.image, 0, 0)
        got.image.close()
        if (i === low && low > 0) { const lead = new VideoSample(canvas, { timestamp: 0, duration: low / fps }); await source.add(lead); lead.close() }
        const clean = new VideoSample(canvas, { timestamp: i / fps, duration: 1 / fps })
        await source.add(clean)
        clean.close()
        job.step((i - low + 1) / total, `Frame ${note(i - low + 1)}`)
      }
      await output.finalize()
    } catch (error) {
      await output.cancel().catch(() => {})
      throw error
    } finally {
      cursor.close()
    }
    const id = `clean-${uid()}${uid()}`
    await keepMade(id, new Blob([target.buffer!], { type: codec === 'avc' ? 'video/mp4' : 'video/webm' }))
    editClips('Denoise', [clip.id], (c) => { c.clean = id })
    reload()
  })
}

/** Takes what is not a voice out of the sound of some footage. The clip then mixes the clean sound in by its slider. */
export async function cleanVoice(clip: Clip) {
  const m = mediaById(clip.media)
  if (!m?.sound) return notify('This clip has no sound to clean up.')
  const apply = () => editClips('Clean up voices', [clip.id, ...sequence().tracks.flatMap((t) => (t.kind === 'audio' ? t.clips.filter((c) => c.link && c.link === clip.link).map((c) => c.id) : []))], (c) => { c.isolate = c.isolate || 90 })
  if (await voiceOf(m.id)) return apply()
  const job = startJob('Cleaning up voices')
  try {
    const { Rnnoise } = await import('@shiguredo/rnnoise-wasm')
    const denoiser = await Rnnoise.load()
    const rate = 48000
    const states: DenoiseState[] = []
    const reel = new Reel((t) => soundOf(m.id, t, Infinity))
    const data = await cleaned(reel, Math.ceil(m.duration * rate), rate, denoiser.frameSize, () => states[states.push(denoiser.createDenoiseState()) - 1], (done) => { job.step(done); return !job.stopped })
      .finally(() => { states.forEach((s) => s.destroy()); return reel.close() })
    if (!data?.length) return
    await keepVoice(m.id, { rate, data })
    apply()
  } catch (error) {
    notify(`The voices could not be cleaned up: ${error instanceof Error ? error.message : error}`)
  } finally {
    job.end()
  }
}
