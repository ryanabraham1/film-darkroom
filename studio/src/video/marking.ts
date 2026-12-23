// Finding what to mark in a clip, and putting the marks over it on the timeline.
import { uid } from '../state/edit'
import { notify } from '../state/library'
import { Looker } from './analysis'
import { maps } from './attach'
import { addTrackTo } from './commands'
import { keepFound, levelOf, numbered, patches, strength, type Box, type Find } from './marks'
import { endOf, localTime, newClip, newMarks, type Clip } from './model'
import { edit, mediaById, put, sequence, startJob } from './store'
import { place } from './timeline'

/** `part` is how much of the picture is marked, in hundredths, and `most` how many boxes there may be. */
export async function markClip(clip: Clip, o: { find: Find; part: number; most: number }) {
  const m = mediaById(clip.media)
  if (!m || m.kind !== 'video') return notify('Only a video clip can be marked.')
  const s = sequence()
  const job = startJob('Finding what to mark')
  const look = new Looker(m.id, m.width / m.height, s.fps, 240)
  const id = uid()
  const frames: Box[][] = []
  try {
    const least = o.find === 'moving' ? 0.05 : 0.2
    // One level for the whole clip, or the boxes would come and go with every change of light.
    const some = []
    for (let i = 0; i < 9 && !job.stopped; i++) {
      const f = clip.start + Math.round(((clip.length - 2) * i) / 8)
      const a = o.find === 'moving' ? await look.gray(localTime(clip, Math.max(clip.start, f))) : null
      const b = await look.gray(localTime(clip, Math.max(clip.start, f + (a ? 1 : 0))))
      if (b) some.push(strength(b, a, o.find))
    }
    const level = levelOf(some, o.part / 100, least)
    let last = null
    let before: Box[] = []
    let n = 0
    for (let i = 0; i < clip.length; i++) {
      if (job.stopped) return
      const local = localTime(clip, clip.start + i)
      const now = await look.gray(local)
      if (now) {
        const { out } = maps(clip, local, s)
        const seen = patches(now, strength(now, last, o.find), level, o.most).map(([x0, y0, x1, y1]) => {
          const c = [out(x0, y0), out(x1, y0), out(x1, y1), out(x0, y1)]
          const [xs, ys] = [c.map((p) => p[0]), c.map((p) => p[1])]
          return [Math.max(0, Math.min(...xs)), Math.max(0, Math.min(...ys)), Math.min(1, Math.max(...xs)), Math.min(1, Math.max(...ys))] as [number, number, number, number]
        }).filter(([x0, y0, x1, y1]) => x1 > x0 && y1 > y0)
        before = numbered(seen, before, () => ++n)
        last = now
      }
      frames.push(before.map((b) => b.map((v, k) => (k ? Math.round(v * 1e4) / 1e4 : v)) as Box))
      job.step((i + 1) / clip.length, `Frame ${i + 1} of ${clip.length}`)
      if (i % 8 === 0) await new Promise((r) => setTimeout(r, 0))
    }
  } finally {
    look.close()
    job.end()
  }
  if (!frames.some((f) => f.length)) return notify('Nothing in the clip stands out enough to be marked. Mark more of the picture, or look for something else.')
  await keepFound(id, { frames })
  const made = newClip('marks', { name: 'Tracking marks', start: clip.start, length: clip.length, blend: 'screen', marks: { ...newMarks(), id } })
  edit('Tracking marks', (d) => {
    const tracks = d.tracks.filter((t) => t.kind === 'video')
    const over = tracks.findIndex((t) => t.clips.some((c) => c.id === clip.id))
    if (over < 0) return
    const free = tracks.slice(over + 1).find((t) => !t.lock && !t.clips.some((c) => c.start < endOf(made) && endOf(c) > made.start)) ?? addTrackTo(d, 'video')
    place(free, made)
  })
  put({ picked: [made.id] })
}
