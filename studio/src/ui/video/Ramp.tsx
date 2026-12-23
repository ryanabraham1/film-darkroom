// Speed that changes on the way: a line over the footage of a clip, up for faster and down for slower.
import { useRef, useState, type PointerEvent as P } from 'react'
import { footageAt, localTime, putKey, valueAt, type Clip, type Key } from '../../video/model'
import { edit, useVideo, video } from '../../video/store'
import { setSpeed } from '../../video/timeline'
import { Segments, Slider } from '../bits'
import { dragging } from './controls'
import { Part } from './Inspector'

/** From an eighth of the speed to eight times it, each doubling as tall as the last. */
const REACH = 3
const up = (v: number) => 0.5 - Math.log2(v) / (2 * REACH)
const down = (y: number) => 2 ** ((0.5 - Math.min(1, Math.max(0, y))) * 2 * REACH)
const text = (v: number) => (v < 0.995 ? `${Math.round(v * 100)}%` : `${Number(v.toFixed(v < 3 ? 2 : 1))}×`)

/** Places are parts of the footage shown, from its first frame to its last. */
const READY: [string, string, [number, number][]][] = [
  ['Slow middle', 'Fast in, slow for the moment that counts, fast out', [[0, 2.5], [0.34, 2.5], [0.46, 0.35], [0.6, 0.35], [0.72, 2.5], [1, 2.5]]],
  ['Fast middle', 'Rushes through the middle', [[0, 0.8], [0.3, 0.8], [0.42, 4], [0.62, 4], [0.74, 0.8], [1, 0.8]]],
  ['Slow down', 'Arrives fast and settles', [[0, 3], [0.35, 3], [0.6, 0.4], [1, 0.4]]],
  ['Speed up', 'Starts slow and takes off', [[0, 0.4], [0.4, 0.4], [0.65, 3], [1, 3]]],
  ['Pulses', 'Two quick bursts', [[0, 0.7], [0.2, 0.7], [0.28, 4], [0.36, 0.7], [0.62, 0.7], [0.7, 4], [0.78, 0.7], [1, 0.7]]],
]

export function RampPart({ clip, ids, ripple }: { clip: Clip; ids: string[]; ripple: boolean }) {
  const box = useRef<HTMLDivElement>(null)
  const [hot, setHot] = useState<number | null>(null)
  const here = useVideo((s) => localTime(clip, s.frame))
  const ramp = clip.ramp ?? []
  const [low, high] = [clip.in, footageAt(clip, clip.length)]
  const span = Math.max(1, high - low)
  const set = (next: Key[], hold = false) => edit('Speed ramp', (s) => setSpeed(s, video().project!.media, ids, next, ripple), hold)
  const speed = (x: number) => (ramp.length ? valueAt(ramp, x) : 1)
  const shown = ramp.map((k, i) => ({ k, i })).filter(({ k }) => k.t >= low - 0.5 && k.t <= high + 0.5)
  const chosen = hot === null ? undefined : ramp.find((k) => Math.abs(k.t - hot) < 0.01)
  const line = Array.from({ length: 161 }, (_, i) => `${i ? 'L' : 'M'}${(i / 1.6).toFixed(2)} ${(up(speed(low + (span * i) / 160)) * 100).toFixed(2)}`).join('')
  const at = (e: { clientX: number; clientY: number }) => { const r = box.current!.getBoundingClientRect(); return [low + Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * span, (e.clientY - r.top) / r.height] as const }

  const grab = (e: P, i: number, list: Key[]) => {
    const r = box.current!.getBoundingClientRect()
    const from = list[i]
    let last = list
    setHot(from.t)
    dragging(e, (dx, dy) => {
      const [a, b] = [list[i - 1]?.t ?? -Infinity, list[i + 1]?.t ?? Infinity]
      // Points keep their order, and those in the clip stay in it.
      const t = Math.min(Math.min(high, b - 1), Math.max(Math.max(low, a + 1), from.t + (dx / r.width) * span))
      let v = down(up(from.v) + dy / r.height)
      // Its own speed is easy to find again.
      if (Math.abs(Math.log2(v)) < 0.07) v = 1
      last = list.map((k, n) => (n === i ? { ...k, t, v } : k))
      setHot(t)
      set(last, true)
    }, (moved) => { if (moved || list !== ramp) set(last) })
  }
  const without = (i: number) => { const rest = ramp.filter((_, n) => n !== i); setHot(null); set(rest) }
  const patch = (p: Partial<Key>, hold = false) => chosen && set(ramp.map((k) => (k === chosen || k.t === chosen.t ? { ...k, ...p } : k)), hold)
  return (
    <Part title="Speed ramp" action={ramp.length > 0 && <button className="plain small" onClick={() => { setHot(null); set([]) }}>Remove</button>}>
      <div className="chips">{READY.map(([name, note, keys]) => <button key={name} className="chip" title={note} onClick={() => { setHot(null); set(keys.map(([x, v]) => ({ t: low + x * span, v, ease: 'smooth' }))) }}>{name}</button>)}</div>
      <div ref={box} className="curvebox ramp" style={{ height: 132 }} role="group" aria-label="Speed over the footage"
        onPointerDown={(e) => {
          if ((e.target as Element).closest('.point')) return
          const [t, y] = at(e)
          // The first point needs one at each end, or the whole clip would take its speed.
          const base: Key[] = ramp.length ? ramp : [{ t: low, v: 1, ease: 'smooth' }, { t: high, v: 1, ease: 'smooth' }]
          const list = putKey(base, t, down(y))
          set(list, true)
          grab(e, list.findIndex((k) => Math.abs(k.t - t) < 0.5), list)
        }}>
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          {[4, 2, 0.5, 0.25].map((v) => <path key={v} d={`M0 ${up(v) * 100}H100`} stroke="#ffffff12" vectorEffect="non-scaling-stroke" />)}
          <path d="M0 50H100" stroke="#ffffff38" vectorEffect="non-scaling-stroke" />
          {here >= low && here <= high && <path d={`M${((here - low) / span) * 100} 0V100`} stroke="#ffffff80" vectorEffect="non-scaling-stroke" />}
          <path d={line} stroke="var(--accent)" strokeWidth="1.600" fill="none" vectorEffect="non-scaling-stroke" />
        </svg>
        <span className="scale" aria-hidden="true">{[4, 1, 0.25].map((v) => <i key={v} style={{ top: `${up(v) * 100}%` }}>{text(v)}</i>)}</span>
        {shown.map(({ k, i }) => (
          <button key={i} className="point" data-hot={k === chosen} style={{ left: `${((k.t - low) / span) * 100}%`, top: `${up(k.v) * 100}%`, borderColor: 'var(--accent)' }} aria-label={`Speed point ${i + 1}, ${text(k.v)}`} title={`${text(k.v)}. Double-click to take it away.`}
            onPointerDown={(e) => { e.stopPropagation(); grab(e, i, ramp) }} onDoubleClick={(e) => { e.stopPropagation(); without(i) }}
            onKeyDown={(e) => {
              const by = { ArrowUp: 1, ArrowDown: -1 }[e.key]
              if (by) set(ramp.map((x, n) => (n === i ? { ...x, v: Math.min(8, Math.max(0.125, x.v * 2 ** (by / 12))) } : x)))
              else if (e.key === 'Delete' || e.key === 'Backspace') without(i)
              else return
              e.preventDefault(); e.stopPropagation()
            }} />
        ))}
      </div>
      {chosen ? <>
        <Slider label="Speed here" min={-REACH} max={REACH} step={0.01} value={Math.log2(chosen.v)} text={text(chosen.v)} typed={{ value: Math.round(chosen.v * 100), read: (v) => Math.log2(Math.min(800, Math.max(12.5, v)) / 100) }} onHold={(v) => patch({ v: 2 ** v }, true)} onDone={(v) => patch({ v: 2 ** v })} />
        <Segments label="To the next point" value={chosen.ease} options={[['smooth', 'Smooth'], ['linear', 'Straight'], ['hold', 'Jump']]} onPick={(ease) => patch({ ease })} />
      </> : <button className="soft" disabled={here < low || here > high} onClick={() => {
        const base: Key[] = ramp.length ? ramp : [{ t: low, v: 1, ease: 'smooth' }, { t: high, v: 1, ease: 'smooth' }]
        set(putKey(base, here, speed(here)))
        setHot(here)
      }}>Add a point at the playhead</button>}
      <p className="quiet small">Click the line to add a point, and drag it up for faster or down for slower. The clip gets longer or shorter to fit, and its sound goes along.</p>
    </Part>
  )
}
