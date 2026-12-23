// The sound of a timeline: the same mix for listening and for export.
import { footageAt, localTime, valueAt, type Clip, type Media, type Sequence, type Track } from './model'
import { soundOf, voiceOf, type Piece } from './media'
import { heard } from './timeline'

const db = (v: number) => (v <= -60 ? 0 : 10 ** (v / 20))

/** Browsers' compressors look ahead by this much, and so give everything back that much later. */
const AHEAD = 0.006
/** How much later than it was put in the mix gives sound back: a track's compressor, then the limiter. */
export const LATE = AHEAD * 2
/** They also raise what they give back, by more the harder they work. This takes that off again. */
const unraised = (threshold: number, ratio: number) => 10 ** ((0.6 * (threshold - threshold / ratio)) / 20)

export interface Strip { input: GainNode; meter: AnalyserNode; set: (t: Track, silent: boolean) => void }
export interface Mix { ctx: BaseAudioContext; tracks: Map<string, Strip>; master: GainNode; meters: [AnalyserNode, AnalyserNode] }

function makeStrip(ctx: BaseAudioContext, out: AudioNode): Strip {
  const input = ctx.createGain()
  // Here Q is in decibels: this much is flat down to where it cuts.
  const cut = new BiquadFilterNode(ctx, { type: 'highpass', Q: -3 })
  const low = new BiquadFilterNode(ctx, { type: 'lowshelf', frequency: 140 })
  const mid = new BiquadFilterNode(ctx, { type: 'peaking', Q: 0.9 })
  const high = new BiquadFilterNode(ctx, { type: 'highshelf', frequency: 6500 })
  const squash = new DynamicsCompressorNode(ctx, { knee: 0, attack: 0.005, release: 0.15 })
  const makeup = ctx.createGain()
  const direct = new DelayNode(ctx, { delayTime: AHEAD, maxDelayTime: 1 })
  const past = ctx.createGain()
  const pan = ctx.createStereoPanner()
  const gain = ctx.createGain()
  const meter = new AnalyserNode(ctx, { fftSize: 1024 })
  input.connect(cut).connect(low).connect(mid).connect(high)
  high.connect(squash).connect(makeup).connect(pan)
  high.connect(direct).connect(past).connect(pan)
  pan.connect(gain).connect(meter)
  gain.connect(out)
  let was: Track | null = null
  let wasSilent = false
  return {
    input, meter,
    set(t, silent) {
      if (was === t && wasSilent === silent) return
      // Glides while it plays, so that no control is heard as a click, but starts out where it should be.
      const to = (p: AudioParam, v: number) => void (was ? p.setTargetAtTime(v, ctx.currentTime, 0.01) : (p.value = v))
      to(cut.frequency, Math.max(10, t.eq.cut))
      to(low.gain, t.eq.low)
      to(mid.frequency, t.eq.midHz)
      to(mid.gain, t.eq.mid)
      to(high.gain, t.eq.high)
      squash.threshold.value = t.squash.threshold
      squash.ratio.value = t.squash.ratio
      to(makeup.gain, t.squash.on ? db(t.squash.makeup) * unraised(t.squash.threshold, t.squash.ratio) : 0)
      to(past.gain, t.squash.on ? 0 : 1)
      to(pan.pan, t.pan / 100)
      to(gain.gain, silent ? 0 : db(t.gain))
      was = t
      wasSilent = silent
    },
  }
}

export function makeMix(ctx: BaseAudioContext): Mix {
  const master = ctx.createGain()
  // Nothing leaves louder than full scale.
  const limit = new DynamicsCompressorNode(ctx, { threshold: -1.5, knee: 0, ratio: 20, attack: 0.001, release: 0.08 })
  const level = new GainNode(ctx, { gain: unraised(-1.5, 20), channelCount: 2, channelCountMode: 'explicit' })
  const split = ctx.createChannelSplitter(2)
  const meters: Mix['meters'] = [new AnalyserNode(ctx, { fftSize: 1024 }), new AnalyserNode(ctx, { fftSize: 1024 })]
  // What gets past the limiter before it takes hold stops at full scale.
  const top = new WaveShaperNode(ctx, { curve: new Float32Array([-1, 0, 1]) })
  master.connect(limit).connect(level).connect(top).connect(ctx.destination)
  top.connect(split)
  meters.forEach((m, i) => split.connect(m, i))
  return { ctx, tracks: new Map(), master, meters }
}

export function setMix(mix: Mix, s: Sequence) {
  const tracks = s.tracks.filter((t) => t.kind === 'audio')
  const solo = tracks.some((t) => t.solo)
  for (const t of tracks) {
    let strip = mix.tracks.get(t.id)
    if (!strip) mix.tracks.set(t.id, (strip = makeStrip(mix.ctx, mix.master)))
    strip.set(t, !t.on || (solo && !t.solo))
  }
  mix.master.gain.value = db(s.gain)
}

// --- Reading sound ------------------------------------------------------------------------------------------------

const LOBES = 24
const FINE = 256
/** A windowed sinc: what a sample adds to the places around it. */
const kernel = Float32Array.from({ length: LOBES * FINE + 2 }, (_, i) => {
  const x = i / FINE
  if (x >= LOBES) return 0
  const u = Math.PI * x
  const w = 0.42 + 0.5 * Math.cos(u / LOBES) + 0.08 * Math.cos((2 * u) / LOBES)
  return (x ? Math.sin(u) / u : 1) * w
})
/** How many samples on each side of a place count for it, at a pace of `step`. */
export const reach = (step: number) => Math.ceil(LOBES * Math.max(1, Math.abs(step))) + 1

/** `n` samples read off others from `x` on, `step` apart: another rate, another speed, or backwards. */
export function resample(from: Float32Array, x: number, step: number, n: number): Float32Array<ArrayBuffer> {
  const out = new Float32Array(n)
  if (Math.abs(step) === 1 && Number.isInteger(x)) {
    for (let k = 0; k < n; k++) out[k] = from[x + k * step] ?? 0
    return out
  }
  // Going faster, what would be too high to be heard is left out rather than folded back.
  const keep = Math.min(1, 1 / Math.abs(step))
  const wide = LOBES / keep
  for (let k = 0; k < n; k++) {
    const at = x + k * step
    let sum = 0
    for (let i = Math.max(0, Math.ceil(at - wide)); i <= Math.min(from.length - 1, at + wide); i++) {
      const u = Math.abs(i - at) * keep * FINE
      const j = u | 0
      sum += from[i] * (kernel[j] + (kernel[j + 1] - kernel[j]) * (u - j))
    }
    out[k] = sum * keep
  }
  return out
}

type Heard = Pick<AudioBuffer, 'sampleRate' | 'length' | 'numberOfChannels' | 'getChannelData'>
/** Both sides of a piece of sound. Surround is folded down into them. */
function sidesOf(b: Heard): Float32Array[] {
  const c = Array.from({ length: b.numberOfChannels }, (_, i) => b.getChannelData(i))
  if (c.length < 3) return c
  const mix = (own: number, shared: number | null, behind: number | null, k: number) => c[own].map((v, i) => v + (shared === null ? 0 : c[shared][i] * k) + (behind === null ? 0 : c[behind][i] * k))
  if (c.length === 4) return [mix(0, null, 2, 1).map((v) => v / 2), mix(1, null, 3, 1).map((v) => v / 2)]
  return [mix(0, 2, c.length > 5 ? 4 : null, Math.SQRT1_2), mix(1, 2, c.length > 5 ? 5 : null, Math.SQRT1_2)]
}

/** Sound as one row of samples, however it was packed: pieces joined to the sample, and nothing where there is none. */
export class Reel {
  rate = 0
  sides = 0
  private open: (from: number) => AsyncGenerator<{ buffer: Heard; at: number }>
  private run: AsyncGenerator<{ buffer: Heard; at: number }> | null = null
  private held: { at: number; sides: Float32Array[] }[] = []
  private low = 0
  private next = 0
  private done = false

  constructor(open: (from: number) => AsyncGenerator<{ buffer: Heard; at: number }>) {
    this.open = open
  }

  /** Begins to read a little before a moment, for a decoder's first sounds are not yet right. False when nothing follows. */
  async begin(seconds: number): Promise<boolean> {
    await this.close()
    this.done = false
    this.next = -Infinity
    this.run = this.open(seconds - 0.1)
    this.low = -Infinity
    await this.more()
    return this.held.length > 0
  }

  private async more() {
    const step = await this.run!.next()
    if (step.done) return void (this.done = true)
    const { buffer, at } = step.value
    this.rate = buffer.sampleRate
    const sides = sidesOf(buffer)
    this.sides = Math.max(this.sides, sides.length)
    let from = Math.round(at * this.rate)
    // Many files say when a piece begins only to the millisecond. Pieces are all one length, which says it better.
    const even = Math.round(from / buffer.length) * buffer.length
    if (Math.abs(from - this.next) < this.rate * 0.003) from = this.next
    else if (even > 0 && Math.abs(from - even) < this.rate * 0.00075) from = even
    this.held.push({ at: from, sides })
    this.next = from + buffer.length
  }

  /** The samples from one place to another. */
  async take(from: number, to: number): Promise<Float32Array[]> {
    if (from < this.low) await this.begin(from / this.rate)
    while (!this.done && this.next < to) await this.more()
    this.held = this.held.filter((p) => p.at + p.sides[0].length > from)
    this.low = from
    return Array.from({ length: this.sides }, (_, c) => {
      const out = new Float32Array(to - from)
      for (const p of this.held) {
        const [a, b] = [Math.max(from, p.at), Math.min(to, p.at + p.sides[0].length)]
        if (b > a) out.set((p.sides[c] ?? p.sides[0]).subarray(a - p.at, b - p.at), a - from)
      }
      return out
    })
  }

  async close() {
    const { run } = this
    this.run = null
    this.held = []
    await run?.return(undefined)
  }
}

/** What takes noise out of one side of a sound, `size` samples at a time, each given back two frames later. */
export interface Cleaner { processFrame(frame: Float32Array): unknown }
const FRAMES_LATE = 2
/**
 * The first `total` samples of a sound at `rate` with the noise taken out. It is read and folded down just as it is for
 * playing, so that the two can be mixed.
 */
export async function cleaned(reel: Reel, total: number, rate: number, size: number, cleaner: () => Cleaner, step: (done: number) => boolean): Promise<Int16Array<ArrayBuffer>[] | null> {
  if (!(await reel.begin(0))) return []
  const pace = reel.rate / rate
  const sides = Array.from({ length: reel.sides }, () => ({ data: new Int16Array(total), cleaner: cleaner() }))
  const late = FRAMES_LATE * size
  const block = size * 100
  for (let n = 0; n < total + late; n += block) {
    const low = Math.floor(n * pace) - reach(pace)
    const read = await reel.take(low, Math.ceil((n + block) * pace) + reach(pace))
    sides.forEach((side, c) => {
      const all = resample(read[c] ?? read[0], n * pace - low, pace, block).map((v) => v * 32768)
      for (let i = 0; i < block; i += size) {
        const frame = all.subarray(i, i + size)
        side.cleaner.processFrame(frame)
        for (let k = 0; k < size; k++) { const to = n + i + k - late; if (to >= 0 && to < total) side.data[to] = Math.max(-32768, Math.min(32767, frame[k])) }
      }
    })
    if (!step(Math.min(1, n / total))) return null
  }
  return sides.map((side) => side.data)
}

// --- Playing ------------------------------------------------------------------------------------------------------

interface Plan {
  /** Seconds that sound is got ready before it is due. */
  ahead: number
  to?: number
  stopped: () => boolean
  problem?: (c: Clip, e: unknown) => void
  /** Everything set to sound is put in here, so that it can be stopped. */
  live?: Set<AudioScheduledSourceNode>
}

/** Plays every clip from a frame on, `at` being when that frame is due. Ends early when told to stop. */
export async function playInto(mix: Mix, s: Sequence, media: Media[], from: number, at: number, o: Plan) {
  await Promise.all(s.tracks.filter((t) => t.kind === 'audio').flatMap((track) => track.clips.map(async (clip) => {
    const strip = mix.tracks.get(track.id)
    const m = media.find((x) => x.id === clip.media)
    if (!strip || !clip.on || clip.kind !== 'media' || clip.freeze || !m?.sound) return
    try {
      await playClip(mix, strip, s, media, track, clip, from, at, o)
    } catch (error) {
      if (!o.stopped()) o.problem?.(clip, error)
    }
  })))
}

/** Samples that a ramped sound keeps one pace for. */
const PACE = 64

async function playClip({ ctx }: Mix, strip: Strip, s: Sequence, media: Media[], track: Track, clip: Clip, from: number, at: number, o: Plan) {
  const span = heard(track, clip, media, s.fps)
  const first = Math.max(from, span.from)
  const last = Math.min(span.to, o.to ?? Infinity)
  if (first >= last) return
  // Everything is counted in whole samples, so that where one clip ends the next begins.
  const { sampleRate } = ctx
  const sample = (frame: number) => Math.round((at + (frame - from) / s.fps) * sampleRate)
  const frameAt = (n: number) => from + (n / sampleRate - at) * s.fps
  const [begin, end] = [sample(first), sample(last)]
  const wait = async (n: number) => {
    while (!o.stopped() && n / sampleRate - ctx.currentTime > o.ahead) await new Promise((r) => setTimeout(r, 100))
    return !o.stopped()
  }
  if (!(await wait(begin))) return

  // Loudness over time: its keys, its fades, and the crossfades at its cuts.
  const level = (f: number) => db(clip.keys.gain?.length ? valueAt(clip.keys.gain, localTime(clip, f)) : clip.gain) * span.edge(f)
  const place = (f: number) => footageAt(clip, clip.reverse ? clip.length - (f - clip.start) : f - clip.start) / s.fps
  const ramped = !!clip.ramp?.length
  const wet = clip.isolate > 0 && (await voiceOf(clip.media!)) ? clip.isolate / 100 : 0
  const reels = ([[false, 1 - wet], [true, wet]] as const).filter(([, amount]) => amount > 0)
    .map(([clean, amount]) => ({ amount, reel: new Reel((t): AsyncGenerator<Piece> => soundOf(clip.media!, t, Infinity, clean)) }))
  const pan = ctx.createStereoPanner()
  pan.pan.value = clip.pan / 100
  pan.connect(strip.input)
  try {
    const ready = await Promise.all(reels.map(({ reel }) => reel.begin(Math.min(place(first), place(last)))))
    const playing = reels.filter((_, i) => ready[i])
    const block = Math.round(sampleRate / 2)
    for (let n = begin; n < end && playing.length; n += block) {
      if (!(await wait(n))) return
      const count = Math.min(block, end - n)
      const sides = Math.max(...playing.map((p) => p.reel.sides))
      const buffer = new AudioBuffer({ length: count, numberOfChannels: sides, sampleRate })
      for (const { reel, amount } of playing) {
        if (ramped) {
          // The pace changes all the time: a new one every few samples, each going on from where the last one got to.
          const at_ = Array.from({ length: Math.ceil(count / PACE) + 1 }, (_, i) => place(frameAt(n + Math.min(count, i * PACE))) * reel.rate)
          const paces = at_.slice(1).map((x, i) => (x - at_[i]) / Math.min(PACE, count - i * PACE))
          const wide = reach(Math.max(1, ...paces.map(Math.abs)))
          const low = Math.floor(Math.min(at_[0], at_[at_.length - 1])) - wide
          const read = await reel.take(low, Math.ceil(Math.max(at_[0], at_[at_.length - 1])) + wide)
          for (let c = 0; c < sides; c++) {
            const to = buffer.getChannelData(c)
            paces.forEach((step, i) => {
              const data = resample(read[c] ?? read[0], at_[i] - low, step, Math.min(PACE, count - i * PACE))
              for (let k = 0; k < data.length; k++) to[i * PACE + k] += data[k] * amount
            })
          }
          continue
        }
        const step = ((clip.reverse ? -1 : 1) * clip.speed * reel.rate) / sampleRate
        let x = place(frameAt(n)) * reel.rate - (clip.reverse ? 1 : 0)
        // At its own pace, sound is taken over sample by sample. Halves go one way, so that both sides of a cut agree.
        if (Math.abs(step) === 1) x = Math.round(x + 1e-3)
        const [a, b] = [x, x + (count - 1) * step].sort((p, q) => p - q)
        const low = Math.floor(a) - reach(step)
        const read = await reel.take(low, Math.ceil(b) + reach(step))
        for (let c = 0; c < sides; c++) {
          const data = resample(read[c] ?? read[0], x - low, step, count)
          const to = buffer.getChannelData(c)
          for (let i = 0; i < count; i++) to[i] += data[i] * amount
        }
      }
      if (o.stopped()) return
      for (let i = 0; i < count; i += 32) {
        const long = Math.min(32, count - i)
        const [a, b] = [level(frameAt(n + i)), level(frameAt(n + i + long))]
        if (a === 1 && b === 1) continue
        for (let c = 0; c < sides; c++) { const d = buffer.getChannelData(c); for (let k = 0; k < long; k++) d[i + k] *= a + ((b - a) * k) / long }
      }
      // One side alone comes out of the middle as loud as it went in.
      const source = new AudioBufferSourceNode(ctx, { buffer })
      const own = new GainNode(ctx, { gain: sides === 1 ? Math.SQRT2 : 1 })
      source.connect(own).connect(pan)
      // What was not ready in time is joined where it should have got to.
      const late = Math.max(0, Math.ceil(ctx.currentTime * sampleRate) - n)
      if (late >= count) continue
      source.start((n + late) / sampleRate, late / sampleRate)
      o.live?.add(source)
      source.onended = () => { o.live?.delete(source); own.disconnect() }
    }
  } finally {
    await Promise.all(reels.map(({ reel }) => reel.close()))
  }
}

/** How loud a meter is just now, in decibels under full scale. */
const block = new Float32Array(1024)
export function levelOf(meter: AnalyserNode): number {
  meter.getFloatTimeDomainData(block)
  let top = 0
  for (const v of block) top = Math.max(top, Math.abs(v))
  return top > 1e-4 ? 20 * Math.log10(top) : -80
}

/**
 * Seconds of sound made in one go, those before it that let the tone controls and compressors settle, and what these look
 * ahead to. A compressor that has only just begun would fade the first sounds in.
 */
const LENGTH = 30
const RUN_UP = 2
const BEYOND = 0.1
/** The mix of a stretch of the timeline, as fast as it can be made, in pieces so that a long one need not fit in memory. */
export async function* renderSound(s: Sequence, media: Media[], from: number, to: number, stopped: () => boolean): AsyncGenerator<AudioBuffer> {
  const rate = 48000
  const total = Math.max(1, Math.round(((to - from) / s.fps) * rate))
  for (let n = 0; n < total && !stopped(); n += LENGTH * rate) {
    const length = Math.min(LENGTH * rate, total - n)
    const before = RUN_UP * rate
    const skip = before + Math.round(LATE * rate)
    const ctx = new OfflineAudioContext({ numberOfChannels: 2, sampleRate: rate, length: skip + length })
    const mix = makeMix(ctx)
    setMix(mix, s)
    let problem: unknown
    await playInto(mix, s, media, from + ((n - before) / rate) * s.fps, 0, { ahead: Infinity, to: from + ((n + length) / rate + BEYOND) * s.fps, stopped, problem: (c, e) => (problem ??= new Error(`the sound of ${c.name} could not be read (${e instanceof Error ? e.message : e})`)) })
    if (problem) throw problem
    if (stopped()) return
    const made = await ctx.startRendering()
    const part = new AudioBuffer({ length, numberOfChannels: 2, sampleRate: rate })
    for (let c = 0; c < 2; c++) part.copyToChannel(made.getChannelData(c).subarray(skip), c)
    yield part
  }
}
export const hasSound = (s: Sequence, from: number, to: number) => s.tracks.some((t) => t.kind === 'audio' && t.clips.some((c) => c.on && c.start < to && c.start + c.length > from))
