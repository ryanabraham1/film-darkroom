// Writing things out: finished video, single frames, LUTs and edit lists.
import { AudioBufferSource, BufferTarget, canEncodeAudio, canEncodeVideo, MovOutputFormat, Mp4OutputFormat, Output, Quality, StreamTarget, VideoSample, VideoSampleColorSpace, VideoSampleSource, WebMOutputFormat, type StreamTargetChunk, type VideoCodec } from 'mediabunny'
import { FILMS } from '../state/films'
import { notify } from '../state/library'
import { hasSound, renderSound } from './audio'
import { writeSubtitles } from './commands'
import { writeCube, zip } from './lut'
import { graphOf, newGraph, type Project, type Sequence } from './model'
import { Projector, snapshot, studio } from './player'
import { spaceById } from './spaces'
import { currentClip, mediaById, sequence, startJob, video } from './store'
import { edl, sequenceEnd } from './timeline'

export function save(blob: Blob, name: string) {
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: name })
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 60000)
}
export const fileName = (text: string) => text.replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'Untitled'

export interface VideoOptions {
  name: string
  format: 'mp4' | 'mov' | 'webm'
  codec: VideoCodec
  width: number
  height: number
  /** Millions of bits each second. */
  rate: number
  range: boolean
  sound: boolean
  separate: boolean
}

const pick = (window as unknown as { showSaveFilePicker?: (o: object) => Promise<FileSystemFileHandle> })
export const canStream = () => !!pick.showSaveFilePicker

/** Which video formats this browser can write at a size. */
export async function codecs(width: number, height: number): Promise<{ id: VideoCodec; name: string }[]> {
  const all: { id: VideoCodec; name: string }[] = [{ id: 'avc', name: 'H.264, plays everywhere' }, { id: 'hevc', name: 'H.265, smaller' }, { id: 'av1', name: 'AV1, smallest' }, { id: 'vp9', name: 'VP9' }]
  const able = await Promise.all(all.map((c) => canEncodeVideo(c.id, { width, height, quality: new Quality({ bitrate: 2e7 }) }).catch(() => false)))
  return all.filter((_, i) => able[i])
}
export const suggestRate = (w: number, h: number, fps: number, codec: VideoCodec) => Math.max(2, Math.round((w * h * fps * (codec === 'avc' ? 0.16 : codec === 'vp9' ? 0.11 : 0.09)) / 1e6))

/** Asks where to put a file while the click that asked for it still counts. */
export async function place(o: VideoOptions): Promise<FileSystemFileHandle | null | undefined> {
  if (!pick.showSaveFilePicker || o.separate) return null
  try {
    return await pick.showSaveFilePicker({ suggestedName: `${fileName(o.name)}.${o.format}`, types: [{ description: 'Video', accept: { [o.format === 'webm' ? 'video/webm' : o.format === 'mov' ? 'video/quicktime' : 'video/mp4']: [`.${o.format}`] } }] })
  } catch (error) {
    if ((error as Error).name === 'AbortError') return undefined
    return null
  }
}

let line: Promise<unknown> = Promise.resolve()
/** Adds an export to the line. The project is written as it is now, whatever is changed while it runs. */
export function exportVideo(o: VideoOptions, handle: FileSystemFileHandle | null) {
  const s = sequence()
  const project = video().project!
  const { luts } = video()
  let begun = false
  // One stopped while it waits its turn goes at once.
  const job = startJob(`Exporting ${o.name}`, () => { if (!begun) { void unplace(handle); job.end() } })
  const run = async () => {
    begun = true
    try {
      if (job.stopped) return
      if (o.separate) {
        const clips = s.tracks.filter((t) => t.kind === 'video' && t.on).flatMap((t) => t.clips).filter((c) => c.on && c.kind === 'media').sort((a, b) => a.start - b.start)
        if (!clips.length) throw new Error('there are no clips on the timeline')
        for (const [i, c] of clips.entries()) {
          if (job.stopped) break
          await write(s, project, luts, o, [c.start, c.start + c.length], null, job, `${o.name} ${String(i + 1).padStart(3, '0')} ${c.name}`, `Clip ${i + 1} of ${clips.length}`)
        }
      } else await write(s, project, luts, o, o.range && s.range ? s.range : [0, sequenceEnd(s)], handle, job, o.name)
      if (!job.stopped) notify(`${o.name} is finished.`)
    } catch (error) {
      if (!job.stopped) notify(`${o.name} could not be exported: ${error instanceof Error ? error.message : error}`)
      console.error(error)
    } finally {
      await unplace(handle)
      job.end()
    }
  }
  line = line.then(run, run)
  return line
}

/** A file is there, empty, from when its place is picked. It goes again when nothing came to be written to it. */
async function unplace(handle: FileSystemFileHandle | null) {
  try {
    if (handle && !(await handle.getFile()).size) await (handle as FileSystemFileHandle & { remove?: () => Promise<void> }).remove?.()
  } catch { /* already gone */ }
}

async function write(s: Sequence, project: Project, luts: ReturnType<typeof video>['luts'], o: VideoOptions, [from, to]: [number, number], handle: FileSystemFileHandle | null, job: ReturnType<typeof startJob>, name: string, label = '') {
  if (to <= from) throw new Error('there is nothing on the timeline')
  const st = await studio()
  const src = new Projector(st, (id) => project.media.find((m) => m.id === id) ?? mediaById(id), () => s.fps, 160e6)
  src.groups = project.groups
  src.fixed = { sequence: s, luts }
  const [w, h] = [Math.round(o.width / 2) * 2, Math.round(o.height / 2) * 2]
  if (!(await canEncodeVideo(o.codec, { width: w, height: h, quality: new Quality({ bitrate: o.rate * 1e6 }) }))) throw new Error(`this browser cannot write ${{ avc: 'H.264', hevc: 'H.265', av1: 'AV1', vp9: 'VP9', vp8: 'VP8' }[o.codec as string] ?? o.codec} at ${w} × ${h}`)
  const file = await handle?.createWritable()
  // Closing a file is what puts it in its place, so that is left until it is whole.
  const target = file ? new StreamTarget(new WritableStream<StreamTargetChunk>({ write: (chunk) => file.write(chunk) }), { chunked: true }) : new BufferTarget()
  const format = o.format === 'webm' ? new WebMOutputFormat() : o.format === 'mov' ? new MovOutputFormat({ fastStart: file ? false : 'in-memory' }) : new Mp4OutputFormat({ fastStart: file ? false : 'in-memory' })
  const output = new Output({ format, target })
  const picture = new VideoSampleSource({ codec: o.codec, quality: new Quality({ bitrate: o.rate * 1e6 }), keyFrameInterval: 2 })
  output.addVideoTrack(picture, { frameRate: s.fps })
  try {
    let sound: AudioBufferSource | null = null
    if (o.sound && hasSound(s, from, to)) {
      const able: ('aac' | 'opus')[] = []
      for (const codec of o.format === 'webm' ? (['opus'] as const) : (['aac', 'opus'] as const)) if (await canEncodeAudio(codec, { numberOfChannels: 2, sampleRate: 48000, quality: new Quality({ bitrate: 256e3 }) })) able.push(codec)
      if (!able.length) throw new Error('this browser cannot encode sound')
      if (able[0] === 'opus' && o.format !== 'webm') notify('This browser cannot write AAC sound, so the file has Opus sound. Some players and phones cannot play that in MP4 or MOV.')
      sound = new AudioBufferSource({ codec: able[0], quality: new Quality({ bitrate: 256e3 }) })
      output.addAudioTrack(sound)
    }
    output.setMetadataTags({ title: name })
    await output.start()
    const total = to - from
    const begun = performance.now()
    // Sound goes in beside the picture it belongs to, a second at a time, and is mixed as it is needed.
    const mixed = renderSound(s, project.media, from, to, () => job.stopped)
    let piece: AudioBuffer | null = null
    let given = 0
    let start = 0
    const give = async (upto: number) => {
      while (sound && !job.stopped && given / 48000 < upto) {
        if (!piece || given >= start + piece.length) {
          start = given
          piece = (await mixed.next()).value ?? null
          if (!piece) return
        }
        const n = Math.min(48000, start + piece.length - given)
        const part = new AudioBuffer({ length: n, numberOfChannels: 2, sampleRate: 48000 })
        for (let c = 0; c < 2; c++) part.copyToChannel(piece.getChannelData(c).subarray(given - start, given - start + n), c)
        await sound.add(part)
        given += n
      }
    }
    for (let i = 0; i < total; i++) {
      if (job.stopped) break
      await give(i / s.fps + 0.5)
      const image = await st.alone(async () => {
        const work = await st.compose(s, from + i, w, h, src)
        const done = st.finish(work, s.out, i, 255)
        const px = await st.bytes(done)
        st.give(work)
        st.give(done)
        return px
      })
      const bad = src.problems.entries().next().value
      if (bad) throw new Error(`${project.media.find((m) => m.id === bad[0])?.name ?? 'some footage'} could not be read (${bad[1]})`)
      // Written in video range, from 16 to 235: not every player and television heeds the note that a file goes further.
      const sample = new VideoSample(image, {
        format: 'RGBX', codedWidth: w, codedHeight: h, timestamp: i / s.fps, duration: 1 / s.fps,
        colorSpace: new VideoSampleColorSpace({ primaries: (s.out === 'p3' ? 'smpte432' : 'bt709') as VideoColorPrimaries, transfer: s.out === 'p3' ? 'iec61966-2-1' : 'bt709', matrix: 'rgb', fullRange: false }),
      })
      try { await picture.add(sample) } finally { sample.close() }
      const left = ((performance.now() - begun) / (i + 1)) * (total - i - 1) / 1000
      job.step((i + 1) / total, `${label ? `${label}, frame` : 'Frame'} ${i + 1} of ${total}${i > 5 ? `, ${left > 90 ? `${Math.round(left / 60)} min` : `${Math.ceil(left)} s`} left` : ''}`)
    }
    await give(Infinity)
    if (job.stopped) { await output.cancel(); return }
    await output.finalize()
    if (file) await file.close()
    else save(new Blob([(target as BufferTarget).buffer!], { type: await output.getMimeType() }), `${fileName(name)}.${o.format}`)
  } catch (error) {
    await output.cancel().catch(() => {})
    throw error
  } finally {
    // Does nothing to a file already closed.
    await file?.abort().catch(() => {})
    src.close()
  }
}

export async function exportFrame() {
  const s = sequence()
  const image = await snapshot({ width: s.width, dither: true })
  if (!image) return
  const colorSpace = s.out === 'p3' ? 'display-p3' : 'srgb'
  const c = new OffscreenCanvas(image.width, image.height)
  c.getContext('2d', { colorSpace })!.putImageData(new ImageData(image.data, image.width, image.height, { colorSpace }), 0, 0)
  save(await c.convertToBlob({ type: 'image/png' }), `${fileName(video().project!.name)} ${Math.round(video().frame)}.png`)
}

export async function exportLut(o: { name: string; from: string; to: string; size: number }) {
  const clip = currentClip()
  if (!clip) return
  const st = await studio()
  const group = video().project!.groups.find((g) => g.id === clip.group)
  const cube = await st.measure([graphOf(clip), group?.graph, sequence().graph], (id) => video().luts.find((l) => l.id === id) ?? null, { ...o, title: o.name })
  save(new Blob([writeCube(cube, [`${spaceById(o.from).name} to ${spaceById(o.to).name}`, 'Made with Darkroom'])], { type: 'text/plain' }), `${fileName(o.name)}.cube`)
}

export async function exportFilmLuts(from: string, size: number) {
  const st = await studio()
  const job = startJob('Saving films as LUTs')
  const files: { name: string; data: Uint8Array }[] = []
  try {
    for (const [i, f] of FILMS.entries()) {
      if (job.stopped) return
      const graph = newGraph()
      graph.nodes[0].film = { ...graph.nodes[0].film, id: f.id }
      const cube = await st.measure([graph], () => null, { size, from, to: 'rec709', title: f.name })
      files.push({ name: `${fileName(`${f.maker} ${f.name}`)} (${fileName(spaceById(from).name)}).cube`, data: new TextEncoder().encode(writeCube(cube, [`${spaceById(from).name} to Rec. 709`, 'Made with Darkroom from the film profiles listed in its licenses (CC BY-SA 4.0)'])) })
      job.step((i + 1) / FILMS.length, f.name)
      await new Promise((r) => setTimeout(r, 0))
    }
    save(zip(files), `Film LUTs for ${fileName(spaceById(from).name)}.zip`)
  } catch (error) {
    notify(`The LUTs could not be saved: ${error instanceof Error ? error.message : error}`)
  } finally {
    job.end()
  }
}

export const exportEdl = () => save(new Blob([edl(sequence(), video().project!.name)], { type: 'text/plain' }), `${fileName(video().project!.name)}.edl`)
export const exportSubtitles = () => { const text = writeSubtitles(sequence()); if (text) save(new Blob([text], { type: 'text/plain' }), `${fileName(video().project!.name)}.srt`); else notify('There are no titles to save as subtitles.') }
/** The project without its footage, to keep or to open in another browser. */
export const exportProject = () => save(new Blob([JSON.stringify({ darkroom: 'video', version: 1, project: video().project })], { type: 'application/json' }), `${fileName(video().project!.name)}.darkroom.json`)
