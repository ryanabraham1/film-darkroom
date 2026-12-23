// Attaching a clip to something that moves in a clip under it: a window that was made to follow it, or its cutout.
// The movement is written as keys of the clip's place, so it plays, exports and can be changed as any other keys can.
import type { Point } from '../state/edit'
import { notify } from '../state/library'
import { masksOf, unpack } from './cutouts'
import { atTime, endOf, graphOf, localTime, type Clip, type Sequence, type Window } from './model'
import { windowAt } from './params'
import { placement } from './render'
import { even, middleOf, ride, thin, type Hook } from './ride'
import { steadyAt } from './steady'
import { edit, mediaById, sequence, startJob, video } from './store'
import { findClip, trackOf } from './timeline'

/** From the frame to a clip's own picture, and back. */
export function maps(clip: Clip, local: number, s: Pick<Sequence, 'width' | 'height'> = sequence()) {
  const m = clip.kind === 'media' ? mediaById(clip.media) : undefined
  const c = atTime(clip, local)
  const size: [number, number] = m ? [m.width, m.height] : [s.width, s.height]
  const a = placement(c, size, s.width, s.height, c.steady?.on ? steadyAt(c.steady, local) : null)
  const det = a[0] * a[4] - a[1] * a[3]
  const into = (x: number, y: number): Point => [a[0] * x + a[1] * y + a[2], a[3] * x + a[4] * y + a[5]]
  const out = (u: number, v: number): Point => { const [p, q] = [u - a[2], v - a[5]]; return [(a[4] * p - a[1] * q) / det, (a[0] * q - a[3] * p) / det] }
  return { into, out, ratio: size[0] / size[1] }
}

export interface Target { id: string; name: string; clip: Clip; window: Window | null }
/** The clips under one, and what in them it could be attached to. */
export function targetsFor(s: Sequence, clip: Clip): { under: Clip[]; targets: Target[] } {
  const own = trackOf(s, clip.id)
  const under = s.tracks.slice(0, own ? s.tracks.indexOf(own) : 0).filter((t) => t.kind === 'video').flatMap((t) => t.clips)
    .filter((c) => c.kind === 'media' && c.start < endOf(clip) && endOf(c) > clip.start)
  const targets = under.flatMap((c): Target[] => [
    ...graphOf(c).nodes.flatMap((n) => n.windows).filter((w) => w.path?.moves.length).map((w) => ({ id: `${c.id} ${w.id}`, name: `${w.name} in ${c.name}`, clip: c, window: w })),
    ...(c.cutout ? [{ id: `${c.id} cutout`, name: `Cutout of ${c.name}`, clip: c, window: null }] : []),
  ])
  return { under, targets }
}

/** Ties a clip to something, from where it is at the playhead. */
export async function attachTo(id: string, target: Target, o: { scale: boolean; turn: boolean }) {
  const s = sequence()
  const clip = findClip(s, id)
  const { clip: under, window: w } = target
  if (!clip) return
  if (trackOf(s, id)?.lock) return notify('Its track is locked.')
  if (clip.freeze) return notify('A frozen clip cannot move. Export the frame as a picture and attach that.')
  const now = Math.round(video().frame)
  const [low, high] = [Math.max(clip.start, under.start), Math.min(endOf(clip), endOf(under)) - 1]
  if (now < low || now > high) return notify('Put the playhead where both clips show, and the clip where it should be at that moment.')
  const frames = Array.from({ length: clip.length }, (_, i) => clip.start + i)
  const held = (f: number) => localTime(under, Math.min(high, Math.max(low, f)))
  let spot: (local: number) => { x: number; y: number; scale: number; turn: number } | null
  if (w) {
    const { ratio } = maps(under, held(now), s)
    spot = (local) => { const at = windowAt(w, local, ratio); return { x: at.x / ratio, y: at.y, scale: at.w / w.w, turn: (at.rotate * Math.PI) / 180 } }
  } else {
    const masks = under.cutout && (await masksOf(under.cutout.id))
    if (!masks?.frames.length) return notify('The cutout has no masks yet.')
    const job = startJob('Finding where the cutout goes')
    const found: (Point | null)[] = []
    try {
      for (const [i, m] of masks.frames.entries()) {
        if (job.stopped) return
        found.push(m && middleOf(await unpack(m), masks.w, masks.h))
        if (i % 10 === 0) job.step(i / masks.frames.length)
      }
    } finally { job.end() }
    const path = even(found, masks.fps / 12)
    if (!path) return notify('The cutout is empty.')
    spot = (local) => { const [x, y] = path[Math.min(path.length - 1, Math.max(0, Math.round((local / s.fps) * masks.fps) - masks.from))]; return { x, y, scale: 1, turn: 0 } }
  }
  const hooks = frames.map((f): Hook => {
    const local = held(f)
    const { out, ratio } = maps(under, local, s)
    const p = spot(local)!
    const [a, b] = [out(p.x, p.y), out(p.x + (0.1 * p.scale * Math.cos(p.turn)) / ratio, p.y + 0.1 * p.scale * Math.sin(p.turn))]
    return { x: a[0] * s.width, y: a[1] * s.height, ax: (b[0] - a[0]) * s.width, ay: (b[1] - a[1]) * s.height }
  })
  const rest = atTime(clip, localTime(clip, now))
  const places = ride(rest, hooks[now - clip.start], hooks, s.width, s.height, o)
  edit('Attach', (d) => {
    const c = findClip(d as Sequence, id)
    if (!c) return
    for (const [key, slack] of [['x', 0.01], ['y', 0.01], ['scale', 0.02], ['rotate', 0.02]] as const) {
      c[key] = rest[key]
      const keys = thin(frames.map((f, i): [number, number] => [localTime(clip, f), places[i][key]]).sort((a, b) => a[0] - b[0]), slack)
      if (keys.some((k) => Math.abs(k.v - keys[0].v) > slack)) c.keys[key] = keys
      else delete c.keys[key]
    }
  })
}
