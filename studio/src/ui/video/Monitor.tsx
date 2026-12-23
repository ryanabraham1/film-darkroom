// The picture, what can be moved on it, and the buttons that play it.
import { useEffect, useRef, useState, type PointerEvent as P } from 'react'
import type { Point } from '../../state/edit'
import { atTime, localTime, type Clip, type Window } from '../../video/model'
import { shapeAt, smoothPath, windowAt } from '../../video/params'
import { attach, colorAt, draw, hop, onPlaced, placed, seek, shuttle, stop, studio, toggle } from '../../video/player'
import { maps } from '../../video/attach'
import { currentClip, currentNode, editClips, editNode, flush, gradeTime, mediaById, put, sequence, setValue, useSequence, useVideo, video } from '../../video/store'
import { findClip, layersAt, readTimecode, sequenceEnd, timecode } from '../../video/timeline'
import { Icon } from '../bits'
import { dragging, Menu } from './controls'

/** A place on the frame as a place on a clip's own picture. */
export const onClip = (clip: Clip, x: number, y: number) => maps(clip, localTime(clip, video().frame)).into(x, y)

/** Made out here: one made anew with every drawing would be taken away from under the pointer that drags it. */
const Handle = ({ p, name, on }: { p: Point; name: string; on: (e: P) => void }) => <circle className="handle" cx={p[0]} cy={p[1]} r="5" aria-label={name} onPointerDown={on} />

function Windows() {
  const node = useVideo((s) => currentNode(s))
  const chosen = useVideo((s) => s.window)
  const local = useVideo((s) => gradeTime(s))
  const level = useVideo((s) => s.level)
  const clip = useVideo((s) => currentClip(s))
  useVideo((s) => s.project)
  const w = node?.windows.find((x) => x.id === chosen) ?? node?.windows[0]
  if (!node || !w?.on) return null
  const s = sequence()
  const map = level === 'timeline' || !clip ? { into: (x: number, y: number): Point => [x, y], out: (u: number, v: number): Point => [u, v], ratio: s.width / s.height } : maps(clip, local)
  const { ratio } = map
  const at = windowAt(w, local, ratio)
  const angle = (at.rotate * Math.PI) / 180
  /** From the window's own axes to the viewer. */
  const view = (x: number, y: number): Point => {
    const [px, py] = [at.x + x * Math.cos(angle) - y * Math.sin(angle), at.y + x * Math.sin(angle) + y * Math.cos(angle)]
    const [u, v] = map.out(px / ratio, py)
    return [placed.x + u * placed.w, placed.y + v * placed.h]
  }
  const back = (e: PointerEvent | P): Point => {
    const box = (e.target as Element).closest('.monitor')!.getBoundingClientRect()
    const [u, v] = map.into((e.clientX - box.left - placed.x) / placed.w, (e.clientY - box.top - placed.y) / placed.h)
    return [u * ratio, v]
  }
  const set = (recipe: (x: Window) => void, hold: boolean) => editNode('Window', (n) => { const x = n.windows.find((y) => y.id === w.id); if (x) recipe(x as Window) }, hold)
  /** What the window itself must be for it to appear at `x`, `y` once what it follows is added. */
  const move = (e: P) => {
    const from = back(e)
    const own = { ...w }
    let last = [w.x, w.y]
    const turned = windowAt({ ...own, x: w.x + 0.01 / ratio, y: w.y }, local, ratio)
    const [ax, ay] = [(turned.x - at.x) / 0.01, (turned.y - at.y) / 0.01]
    const k = ax * ax + ay * ay || 1
    dragging(e, (_x, _y, ev) => {
      const to = back(ev)
      const [dx, dy] = [to[0] - from[0], to[1] - from[1]]
      last = [own.x + (dx * ax + dy * ay) / k / ratio, own.y + (dy * ax - dx * ay) / k]
      set((x) => { x.x = last[0]; x.y = last[1] }, true)
    }, (moved) => moved && set((x) => { x.x = last[0]; x.y = last[1] }, false))
  }
  const size = (e: P, which: 'w' | 'h' | 'both' | 'turn' | 'soft') => {
    e.stopPropagation()
    const grow = at.w / w.w
    let last: Partial<Window> = {}
    dragging(e, (_x, _y, ev) => {
      const to = back(ev)
      const [dx, dy] = [to[0] - at.x, to[1] - at.y]
      const [u, v] = [dx * Math.cos(angle) + dy * Math.sin(angle), -dx * Math.sin(angle) + dy * Math.cos(angle)]
      if (which === 'turn') last = { rotate: w.rotate + ((Math.atan2(dy, dx) + Math.PI / 2 - angle) * 180) / Math.PI }
      else if (which === 'soft') last = { soft: Math.min(100, Math.max(0, w.kind === 'gradient' ? (Math.abs(v) / at.h) * 100 : (1 - Math.abs(u) / at.w) * 100)) }
      else last = { ...(which !== 'h' ? { w: Math.max(0.01, Math.abs(u) / grow) } : {}), ...(which !== 'w' ? { h: Math.max(0.01, Math.abs(v) / grow) } : {}) }
      set((x) => Object.assign(x, last), true)
    }, (moved) => moved && set((x) => Object.assign(x, last), false))
  }
  const line = (points: Point[], close = true) => `${points.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join('')}${close ? 'z' : ''}`
  const ring = (k: number) => Array.from({ length: 64 }, (_, i) => { const a = (i / 64) * Math.PI * 2; return view(Math.cos(a) * at.w * k, Math.sin(a) * at.h * k) })
  if (w.kind === 'path') {
    const points = shapeAt(w, local)
    const k = at.w / w.w
    const own = (p: Point): Point => {
      const [dx, dy] = [p[0] - at.x, p[1] - at.y]
      return [(dx * Math.cos(angle) + dy * Math.sin(angle)) / k, (-dx * Math.sin(angle) + dy * Math.cos(angle)) / k]
    }
    const write = (list: Point[], hold: boolean) => set((x) => {
      if (x.shapes.length) x.shapes = [...x.shapes.filter((y) => Math.abs(y.t - local) > 0.5), { t: local, points: list }].sort((a, b) => a.t - b.t)
      else x.points = list
    }, hold)
    return (
      <g>
        <path className="shape" d={line(smoothPath(points).map(([x, y]) => view(x * k, y * k)))} onPointerDown={move}
          onDoubleClick={(e) => {
            // A new point goes where the line was double-clicked, between its two neighbors.
            const p = own(back(e as unknown as P))
            let best = 0
            let near = Infinity
            points.forEach((a, i) => { const b = points[(i + 1) % points.length]; const d = Math.hypot(a[0] - p[0], a[1] - p[1]) + Math.hypot(b[0] - p[0], b[1] - p[1]) - Math.hypot(a[0] - b[0], a[1] - b[1]); if (d < near) { near = d; best = i + 1 } })
            // Every moment of an animated path needs the same points.
            set((x) => {
              const add = (l: Point[]) => { const [a, b] = [l[best - 1], l[best % l.length]]; return [...l.slice(0, best), l === points ? p : ([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] as Point), ...l.slice(best)] }
              x.points = add(x.points)
              x.shapes = x.shapes.map((y) => ({ ...y, points: add(y.points) }))
            }, false)
          }} />
        {points.map((p, i) => (
          <circle key={i} className="handle" cx={view(p[0] * k, p[1] * k)[0]} cy={view(p[0] * k, p[1] * k)[1]} r="4.500" aria-label={`Point ${i + 1}`}
            onDoubleClick={() => points.length > 3 && set((x) => { x.points = x.points.filter((_, j) => j !== i); x.shapes = x.shapes.map((y) => ({ ...y, points: y.points.filter((_, j) => j !== i) })) }, false)}
            onPointerDown={(e) => {
              e.stopPropagation()
              let last = points
              dragging(e, (_x, _y, ev) => { last = points.map((q, j) => (j === i ? own(back(ev)) : q)); write(last, true) }, (moved) => moved && write(last, false))
            }} />
        ))}
      </g>
    )
  }
  if (w.kind === 'gradient') {
    const soft = Math.max(0.01, w.soft / 100)
    return (
      <g>
        {[-soft, 0, soft].map((k) => <path key={k} className={k ? 'faint' : 'shape'} d={line([view(-9, k * at.h), view(9, k * at.h)], false)} onPointerDown={k ? undefined : move} />)}
        <Handle p={view(0, 0)} name="Move" on={move} />
        <Handle p={view(0, soft * at.h)} name="Softness" on={(e) => size(e, 'soft')} />
        <Handle p={view(0, -Math.max(0.12, soft * at.h * 1.3))} name="Turn" on={(e) => size(e, 'turn')} />
      </g>
    )
  }
  const box = (k: number): Point[] => [view(-at.w * k, -at.h * k), view(at.w * k, -at.h * k), view(at.w * k, at.h * k), view(-at.w * k, at.h * k)]
  const outline = w.kind === 'ellipse' ? ring : box
  return (
    <g>
      <path className="faint" d={line(outline(1 - w.soft / 100))} />
      <path className="shape" d={line(outline(1))} onPointerDown={move} />
      <path className="faint" d={line([view(0, -at.h), view(0, -at.h - 0.05)], false)} />
      <Handle p={view(0, -at.h - 0.05)} name="Turn" on={(e) => size(e, 'turn')} />
      <Handle p={view(at.w, 0)} name="Width" on={(e) => size(e, 'w')} />
      <Handle p={view(0, at.h)} name="Height" on={(e) => size(e, 'h')} />
      <Handle p={w.kind === 'box' ? view(at.w, at.h) : view(at.w * 0.7071, at.h * 0.7071)} name="Size" on={(e) => {
        e.stopPropagation()
        const from = back(e)
        const far = Math.hypot(from[0] - at.x, from[1] - at.y)
        let k = 1
        dragging(e, (_x, _y, ev) => { const p = back(ev); k = Math.max(0.02, Math.hypot(p[0] - at.x, p[1] - at.y) / far); set((x) => { x.w = w.w * k; x.h = w.h * k }, true) }, (moved) => moved && set((x) => { x.w = w.w * k; x.h = w.h * k }, false))
      }} />
      <Handle p={view(-at.w * (1 - w.soft / 100), 0)} name="Softness" on={(e) => size(e, 'soft')} />
    </g>
  )
}

/** The outline of the picked clip, to move, scale and turn it by. */
function Frame() {
  const frame = useVideo((s) => s.frame)
  const picked = useVideo((s) => s.picked)
  const s = useSequence((x) => x)
  const layer = layersAt(s, frame).find((l) => picked.includes(l.clip.id) && l.clip.kind !== 'adjust')
  if (!layer) return null
  const { clip, local } = layer
  const { out } = maps(clip, local)
  const p = (u: number, v: number): Point => { const [x, y] = out(u, v); return [placed.x + x * placed.w, placed.y + y * placed.h] }
  const now = atTime(clip, local)
  const corners = [p(0, 0), p(1, 0), p(1, 1), p(0, 1)]
  const middle = p(0.5, 0.5)
  const set = (values: Record<string, number>, hold: boolean) => editClips('Place on frame', [clip.id], (c) => { for (const [k, v] of Object.entries(values)) setValue(c as Clip, k, v, local) }, hold)
  const title = clip.kind === 'title'
  const start = (e: P, make: (dx: number, dy: number, ev: PointerEvent) => Record<string, number>) => {
    e.stopPropagation()
    let last: Record<string, number> = {}
    dragging(e, (dx, dy, ev) => set((last = make(dx, dy, ev)), true), (moved) => moved && set(last, false))
  }
  const box = (e: PointerEvent) => (e.target as Element).closest('.monitor')!.getBoundingClientRect()
  const top = p(0.5, 0)
  const up = [top[0] - middle[0], top[1] - middle[1]]
  const long = Math.hypot(up[0], up[1]) || 1
  const from = (d: number): Point => [top[0] + (up[0] / long) * d, top[1] + (up[1] / long) * d]
  const inside = ([x, y]: Point) => x > 6 && y > 6 && x < placed.x * 2 + placed.w - 6 && y < placed.y * 2 + placed.h - 6
  // Outside the clip, unless that is out of the viewer, as it is for a clip that fills the frame.
  const knob = inside(from(22)) ? from(22) : from(-22)
  return (
    <g>
      <path className="shape" d={`M${corners.map((q) => q.join(' ')).join('L')}z`} onPointerDown={(e) => {
        if (title) {
          const t = clip.title!
          let last = [t.x, t.y]
          dragging(e, (dx, dy) => { last = [t.x + (dx / placed.w) * 100, t.y + (dy / placed.h) * 100]; editClips('Move title', [clip.id], (c) => { c.title!.x = last[0]; c.title!.y = last[1] }, true) },
            (moved) => moved && editClips('Move title', [clip.id], (c) => { c.title!.x = last[0]; c.title!.y = last[1] }))
        } else start(e, (dx, dy) => {
          let [x, y] = [now.x + (dx / placed.w) * 100, now.y + (dy / placed.h) * 100]
          // Catches the middle of the frame.
          if (Math.abs(x) < 0.8) x = 0
          if (Math.abs(y) < 0.8) y = 0
          return { x, y }
        })
      }} />
      {!title && corners.map((q, i) => <circle key={i} className="handle" cx={q[0]} cy={q[1]} r="5" onPointerDown={(e) => {
        const far = Math.hypot(q[0] - middle[0], q[1] - middle[1])
        start(e, (_x, _y, ev) => { const b = box(ev); return { scale: Math.max(1, (now.scale * Math.hypot(ev.clientX - b.left - middle[0], ev.clientY - b.top - middle[1])) / far) } })
      }} />)}
      {!title && <circle className="handle" cx={knob[0]} cy={knob[1]} r="5" onPointerDown={(e) => {
        const first = Math.atan2(knob[1] - middle[1], knob[0] - middle[0])
        start(e, (_x, _y, ev) => {
          const b = box(ev)
          const a = now.rotate + ((Math.atan2(ev.clientY - b.top - middle[1], ev.clientX - b.left - middle[0]) - first) * 180) / Math.PI
          return { rotate: Math.abs(a - Math.round(a / 90) * 90) < 1.5 ? Math.round(a / 90) * 90 : a }
        })
      }} />}
    </g>
  )
}

function Guides() {
  const { x, y, w, h } = placed
  return <g className="guides">{[0.9, 0.8].map((k) => <rect key={k} x={x + (w * (1 - k)) / 2} y={y + (h * (1 - k)) / 2} width={w * k} height={h * k} />)}<path d={`M${x + w / 3} ${y}v${h}M${x + (w * 2) / 3} ${y}v${h}M${x} ${y + h / 3}h${w}M${x} ${y + (h * 2) / 3}h${w}`} /></g>
}

export function Monitor() {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [, again] = useState(0)
  const [gone, setGone] = useState(false)
  const { page, panel, picking, compare, source, guides, playing, offline } = useVideo((s) => s)
  const empty = useSequence((s) => !s.tracks.some((t) => t.clips.length))
  const frame = useVideo((s) => s.frame)
  const lost = useVideo((s) => { const c = currentClip(s); return c?.media ? s.offline[c.media] : undefined })
  useEffect(() => {
    attach(canvas.current)
    const watch = new ResizeObserver(() => draw())
    watch.observe(canvas.current!)
    const off = onPlaced(() => again((n) => n + 1))
    // One plain message when the graphics device is lost: nothing can be drawn until the page is loaded again.
    void studio().then((s) => s.gpu.device.lost).then((why) => why.reason !== 'destroyed' && setGone(true), () => {})
    return () => { watch.disconnect(); off(); attach(null) }
  }, [])
  const spotOf = (e: { clientX: number; clientY: number; currentTarget: Element }) => {
    const b = e.currentTarget.getBoundingClientRect()
    return [(e.clientX - b.left - placed.x) / placed.w, (e.clientY - b.top - placed.y) / placed.h]
  }
  const cross = compare ? (compare.way ? placed.y + placed.h * compare.split : placed.x + placed.w * compare.split) : 0
  return (
    <div className="monitor stage" data-picking={!!picking} onPointerDown={async (e) => {
      if (!picking) return
      const [u, v] = spotOf(e)
      if (u < 0 || v < 0 || u > 1 || v > 1) return
      const { pick } = picking
      const node = currentNode()
      // Only grading asks what color is there; in Edit it is the place that counts, and it need not wait for the GPU.
      const color = page === 'color' ? await colorAt(u, v, node?.id ?? null) : null
      pick(color ?? [0, 0, 0], u, v)
    }}>
      <canvas ref={canvas} />
      <svg className="over" style={{ pointerEvents: playing || picking ? 'none' : undefined }}>
        {guides && <Guides />}
        {/* Out of the way while a place is being picked: they would take the click for themselves. */}
        {!playing && !source && !picking && page === 'color' && panel === 'windows' && <Windows />}
        {!playing && !source && !picking && page === 'edit' && <Frame />}
        {compare && <path className="split" d={compare.way ? `M${placed.x} ${cross}h${placed.w}` : `M${cross} ${placed.y}v${placed.h}`} style={{ cursor: compare.way ? 'ns-resize' : 'ew-resize' }}
          onPointerDown={(e) => { const from = compare.split; dragging(e, (dx, dy) => put({ compare: { ...video().compare!, split: Math.min(1, Math.max(0, from + (compare.way ? dy / placed.h : dx / placed.w))) } })) }} />}
      </svg>
      {picking && <span className="badge">{picking.hint}</span>}
      {source && <span className="badge">{mediaById(source.id)?.name}</span>}
      {empty && !source && <div className="center"><div><p className="quiet">Add footage on the left, then double-click it or drag it onto the timeline.</p></div></div>}
      {!empty && lost && !source && <div className="center"><div><p className="quiet">{lost === 'permission' ? 'The browser needs your permission to read this footage again.' : 'This footage cannot be found.'} Use Reconnect in the footage list.</p></div></div>}
      {gone && <div className="center" role="alert"><div><p className="quiet">The graphics device stopped responding, so the picture cannot be drawn. Reload the page to go on.</p><button className="solid" onClick={() => void flush().finally(() => location.reload())}>Reload</button></div></div>}
      <span hidden>{frame}{Object.keys(offline).length}</span>
    </div>
  )
}

export function Transport() {
  const { frame, playing, loop, quality, compare, warn, guides, dropped, source, page, showKey } = useVideo((s) => s)
  const s = useSequence((x) => x)
  const [typing, setTyping] = useState<string | null>(null)
  const go = (text: string) => { const f = readTimecode(text, s.fps); if (f !== null) seek(f); setTyping(null) }
  const m = source && mediaById(source.id)
  return (
    <div className="transport">
      <span className="time">
        {/* The click goes no further, or the app would take the focus from the field it opens. */}
        {typing === null ? <button className="timecode" title="Click to go to a time" onClick={(e) => { e.stopPropagation(); stop(); setTyping(timecode(frame, s.fps)) }}>{timecode(frame, s.fps)}</button>
          : <input className="timecode" autoFocus value={typing} aria-label="Go to" onFocus={(e) => e.target.select()} onChange={(e) => setTyping(e.target.value)} onBlur={() => setTyping(null)} onKeyDown={(e) => { if (e.key === 'Enter') go(typing); if (e.key === 'Escape') setTyping(null) }} />}
        <span className="quiet">{timecode(m ? m.duration * s.fps : sequenceEnd(s), s.fps)}</span>
        {playing !== 0 && playing !== 1 && <span>{playing}×</span>}
        {dropped > 8 && <span className="quiet" title="The computer is not keeping up. Lower the preview quality, or let it play once.">{dropped} skipped</span>}
      </span>
      <span className="play">
        <button className="icon" aria-label="Previous cut" title="Previous cut (↑)" onClick={() => hop(-1)}><Icon size={16} d="M4 3v10M13 3 6.500 8l6.500 5z" /></button>
        <button className="icon" aria-label="Play backward" title="Play backward (J)" onClick={() => shuttle(-1)}><Icon size={16} d="M12 3 4 8l8 5z" /></button>
        <button className="icon big" aria-label={playing ? 'Pause' : 'Play'} title={`${playing ? 'Pause' : 'Play'} (Space)`} onClick={toggle}>{playing ? <Icon size={18}><path d="M6 4v10M12 4v10" strokeWidth="2.500" /></Icon> : <Icon size={18}><path d="m5 3 10 6-10 6z" fill="currentColor" /></Icon>}</button>
        <button className="icon" aria-label="Next cut" title="Next cut (↓)" onClick={() => hop(1)}><Icon size={16} d="M12 3v10M3 3l6.500 5L3 13z" /></button>
        <button className="icon" aria-label="Loop" title="Loop the marked range, or all of it (Ctrl+L)" aria-pressed={loop} onClick={() => put({ loop: !loop })}><Icon size={16} d="M4 6.500A3 3 0 0 1 6.500 4H13M10.500 1.500 13 4l-2.500 2.500M12 9.500A3 3 0 0 1 9.500 12H3M5.500 14.500 3 12l2.500-2.500" /></button>
      </span>
      <span className="opts">
        {page === 'color' && <button className="chip" aria-pressed={showKey} title="Show only what this node works on (Shift+H)" onClick={() => put({ showKey: !showKey })}>Selection</button>}
        {page === 'color' && <button className="chip" aria-pressed={compare?.with === 'ungraded'} title="Compare with the picture before grading (\)" onClick={() => put({ compare: compare?.with === 'ungraded' ? null : { with: 'ungraded', split: 0.5, way: 0, image: null } })}>Before</button>}
        <Menu className="chip" label={quality === 1 ? 'Full' : quality === 2 ? 'Half' : 'Quarter'} title="Preview quality">{() => <>
          {([[1, 'Full'], [2, 'Half'], [4, 'Quarter']] as const).map(([q, n]) => <button key={q} role="menuitemradio" aria-checked={quality === q} onClick={() => put({ quality: q })}>{n} quality</button>)}
          <hr />
          <button role="menuitemcheckbox" aria-checked={guides} onClick={() => put({ guides: !guides })}>Guides and safe areas</button>
          <button role="menuitemcheckbox" aria-checked={warn} onClick={() => put({ warn: !warn })}>Clipping warnings</button>
        </>}</Menu>
      </span>
    </div>
  )
}
export { findClip, localTime }
