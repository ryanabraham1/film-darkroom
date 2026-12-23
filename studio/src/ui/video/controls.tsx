// The controls grading and editing are made of: sliders that can be animated, color wheels, curves.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type PointerEvent as P } from 'react'
import { get, type Point } from '../../state/edit'
import { across, around } from '../../video/params'
import { curveThrough } from '../../engine/settings'
import { atTime, localTime, WARP_HUES, WARP_RINGS, type Clip, type GradeNode, type Tone } from '../../video/model'
import { currentNode, editClips, editNode, gradeTime, letGo, setNode, setValue, toggleKey, useNode, useVideo, video } from '../../video/store'
import { Dialog, minus, Slider, type SliderProps } from '../bits'

/** Follows a pointer from where it went down. `fine` is held with Shift. */
export function dragging(e: P, move: (dx: number, dy: number, e: PointerEvent) => void, done: (moved: boolean) => void = () => {}) {
  if (e.button !== 0) return
  const el = e.currentTarget as Element
  el.setPointerCapture(e.pointerId)
  let [x, y] = [e.clientX, e.clientY]
  let [dx, dy] = [0, 0]
  let moved = false
  const go = (ev: Event) => {
    const p = ev as PointerEvent
    const k = p.shiftKey ? 0.2 : 1
    dx += (p.clientX - x) * k
    dy += (p.clientY - y) * k
    ;[x, y] = [p.clientX, p.clientY]
    if (!moved && Math.hypot(dx, dy) < 2) return
    moved = true
    move(dx, dy, p)
  }
  const end = () => {
    el.removeEventListener('pointermove', go)
    el.removeEventListener('pointerup', end)
    el.removeEventListener('pointercancel', end)
    done(moved)
  }
  el.addEventListener('pointermove', go)
  el.addEventListener('pointerup', end)
  el.addEventListener('pointercancel', end)
}

export function KeyButton({ state, onClick, label }: { state: 'none' | 'some' | 'here'; onClick: () => void; label: string }) {
  const text = state === 'here' ? `Remove the key of ${label}` : state === 'some' ? `Add a key to ${label}` : `Animate ${label}`
  return (
    <button className="key" data-state={state} aria-label={text} title={text} onClick={onClick}>
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M5 .8 9.200 5 5 9.200.8 5z" fill={state === 'here' ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.200" /></svg>
    </button>
  )
}
const keyState = (keys: { t: number }[] | undefined, t: number) => (!keys?.length ? 'none' : keys.some((k) => Math.abs(k.t - t) < 0.5) ? 'here' : 'some')

type Rest = Partial<SliderProps> & { min: number; max: number }
/** A slider for a number of the node in hand. */
export function NodeSlider({ path, label, still, ...rest }: { path: string; label: string; still?: boolean } & Rest) {
  const value = useNode((n) => get(n, path) as number, 0)
  const state = useVideo((s) => keyState(currentNode(s)?.keys[path], gradeTime(s)))
  return (
    <div className="keyed">
      <Slider {...rest} label={label} value={value} onHold={(v) => setNode(label, path, v, true)} onDone={(v) => setNode(label, path, v)} />
      {!still && <KeyButton state={state} label={label.toLowerCase()} onClick={() => { const t = gradeTime(); editNode(state === 'here' ? 'Remove key' : 'Add key', (n) => toggleKey(n as GradeNode, path, t)) }} />}
    </div>
  )
}
/** A slider for a number of the picked clips. */
export function ClipSlider({ clip, ids, path, label, still, ...rest }: { clip: Clip; ids: string[]; path: string; label: string; still?: boolean } & Rest) {
  const t = useVideo((s) => localTime(clip, s.frame))
  const value = (get(atTime(clip, t), path) as number) ?? 0
  const set = (v: number, hold: boolean) => editClips(label, ids, (c) => setValue(c as Clip, path, v, localTime(c as Clip, video().frame)), hold)
  const state = keyState(clip.keys[path], t)
  return (
    <div className="keyed">
      <Slider {...rest} label={label} value={value} onHold={(v) => set(v, true)} onDone={(v) => set(v, false)} />
      {!still && <KeyButton state={state} label={label.toLowerCase()} onClick={() => editClips(state === 'here' ? 'Remove key' : 'Add key', ids, (c) => toggleKey(c as Clip, path, localTime(c as Clip, video().frame)))} />}
    </div>
  )
}

/** A number that is dragged sideways, or typed. */
export function Num({ value, onHold, onDone, step = 0.005, places = 2, label, min = -Infinity, max = Infinity, rest = 0, ink, unit = '' }: {
  value: number; onHold: (v: number) => void; onDone: (v: number) => void; step?: number; places?: number; label: string; min?: number; max?: number; rest?: number; ink?: string; unit?: string
}) {
  const [text, setText] = useState<string | null>(null)
  const fit = (v: number) => Math.min(max, Math.max(min, v))
  if (text !== null)
    return (
      <input className="num" autoFocus value={text} aria-label={label} onFocus={(e) => e.target.select()} onChange={(e) => setText(e.target.value)}
        onBlur={() => { const v = parseFloat(text.replace('−', '-').replace(',', '.')); if (Number.isFinite(v)) onDone(fit(v)); setText(null) }}
        onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') { setText(null); e.stopPropagation() } }} />
    )
  return (
    <span className="num" role="spinbutton" tabIndex={0} aria-label={label} aria-valuenow={Number(value.toFixed(4))} title={`${label}. Drag sideways, or click to type. Double-click to reset.`} style={ink ? { boxShadow: `inset 0 -1.500px ${ink}` } : undefined}
      onPointerDown={(e) => {
        const from = value
        let last = from
        dragging(e, (dx) => onHold((last = fit(from + dx * step))), (moved) => (moved ? onDone(last) : setText(value.toFixed(places))))
      }}
      onDoubleClick={() => { setText(null); onDone(rest) }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') setText(value.toFixed(places))
        else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { onDone(fit(value + (e.key === 'ArrowUp' ? 1 : -1) * step * 4)); e.preventDefault() }
      }}>{minus(value.toFixed(places))}{unit}</span>
  )
}

// --- Wheels -------------------------------------------------------------------------------------------------------

/** Where a push of red, green and blue is on the wheel, red to the right and green up to the left. */
const spot = ([r, g, b]: ArrayLike<number> & Iterable<number>) => [r - (g + b) / 2, 0.8660254 * (g - b)]
const push = (x: number, y: number) => [(2 / 3) * x, -x / 3 + y * 0.57735, -x / 3 - y * 0.57735]

function Disc({ at, onHold, onDone, onReset, label, reach }: { at: number[]; onHold: (x: number, y: number) => void; onDone: (x: number, y: number) => void; onReset: () => void; label: string; reach: number }) {
  const long = Math.max(1, Math.hypot(at[0], at[1]) / reach)
  const [x, y] = [at[0] / reach / long, at[1] / reach / long]
  return (
    <div className="disc" role="slider" tabIndex={0} aria-label={`${label}, color`} aria-valuenow={Math.round(Math.hypot(at[0], at[1]) * 100)} title="Drag to push the color. Double-click to reset."
      onDoubleClick={onReset}
      onPointerDown={(e) => {
        const r = e.currentTarget.getBoundingClientRect().width / 2
        const from = [...at]
        let last = from
        const k = (reach / r) * 0.45
        dragging(e, (dx, dy) => {
          const next = [from[0] + dx * k, from[1] - dy * k]
          const l = Math.max(1, Math.hypot(next[0], next[1]) / reach)
          last = [next[0] / l, next[1] / l]
          onHold(last[0], last[1])
        }, (moved) => moved && onDone(last[0], last[1]))
      }}
      onKeyDown={(e) => {
        const by = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[e.key]
        if (by) { onDone(at[0] + by[0] * reach * 0.02, at[1] + by[1] * reach * 0.02); e.preventDefault(); e.stopPropagation() }
      }}>
      <svg viewBox="-50 -50 100 100" aria-hidden="true"><path d="M-46 0h92M0-46v92" stroke="#ffffff1c" /><line x2={x * 44} y2={-y * 44} stroke="#ffffff90" /><circle cx={x * 44} cy={-y * 44} r="4" fill="#1b1b1b" stroke="#fff" strokeWidth="1.600" /></svg>
    </div>
  )
}

const INKS = ['#c8564e', '#58a05c', '#5b82d6']
export function Wheel({ path, label, title }: { path: string; label: string; title?: string }) {
  const tone = useNode((n) => get(n, path) as Tone, [0, 0, 0, 0] as Tone)
  const state = useVideo((s) => { const n = currentNode(s); return n && [0, 1, 2, 3].some((i) => n.keys[`${path}.${i}`]?.length) ? keyState([0, 1, 2, 3].flatMap((i) => n.keys[`${path}.${i}`] ?? []), gradeTime(s)) : 'none' })
  const set = (v: number[], hold = false) => {
    const t = gradeTime()
    editNode(label, (n) => v.forEach((x, i) => setValue(n as GradeNode, `${path}.${i}`, x, t)), hold)
  }
  const color = (x: number, y: number) => [...push(x, y).map((v) => v + (tone[0] + tone[1] + tone[2]) / 3), tone[3]]
  const changed = tone.some((v) => v !== 0)
  return (
    <div className="wheelset">
      <div className="headline"><h3 title={title}>{label}</h3>
        <span style={{ display: 'flex', gap: 2 }}>
          {changed && <button className="plain small" onClick={() => set([0, 0, 0, 0])}>Reset</button>}
          <KeyButton state={state as 'none'} label={label.toLowerCase()} onClick={() => { const t = gradeTime(); editNode('Key', (n) => [0, 1, 2, 3].forEach((i) => { if ((keyState(n.keys[`${path}.${i}`], t) === 'here') === (state === 'here')) toggleKey(n as GradeNode, `${path}.${i}`, t) })) }} />
        </span>
      </div>
      <Disc label={label} at={spot(tone)} reach={0.6} onHold={(x, y) => set(color(x, y), true)} onDone={(x, y) => set(color(x, y))} onReset={() => set([0, 0, 0, tone[3]])} />
      <input type="range" aria-label={`${label}, brightness`} min={-1} max={1} step={0.002} value={tone[3]} title="Brightness. Double-click to reset."
        style={{ ['--t' as string]: '#4a4a4a' }}
        onChange={(e) => set([tone[0], tone[1], tone[2], Number(e.target.value)], true)} onPointerUp={letGo} onKeyUp={letGo} onBlur={letGo} onDoubleClick={() => set([tone[0], tone[1], tone[2], 0])} />
      <div className="nums">
        {['Brightness', 'Red', 'Green', 'Blue'].map((name, i) => {
          const c = (i + 3) % 4
          const v = (x: number) => tone.map((o, k) => (k === c ? x : o))
          return <Num key={name} label={`${label}, ${name.toLowerCase()}`} value={tone[c]} min={-2} max={2} ink={i ? INKS[i - 1] : '#a8a8a8'} onHold={(x) => set(v(x), true)} onDone={(x) => set(v(x))} />
        })}
      </div>
    </div>
  )
}

/** A wheel whose color is kept as x and y, with a slider of its own beside it. */
export function PlainWheel({ label, title, x, y, onSet, children, reach = 0.6 }: { label: string; title?: string; x: number; y: number; onSet: (x: number, y: number, hold: boolean) => void; children?: ReactNode; reach?: number }) {
  return (
    <div className="wheelset">
      <div className="headline" title={title}><h3>{label}</h3></div>
      <Disc label={label} at={[x, y]} reach={reach} onHold={(a, b) => onSet(a, b, true)} onDone={(a, b) => onSet(a, b, false)} onReset={() => onSet(0, 0, false)} />
      {children}
    </div>
  )
}

// --- Curves -------------------------------------------------------------------------------------------------------

const RAINBOW = `linear-gradient(90deg, ${Array.from({ length: 13 }, (_, i) => `hsl(${i * 30} 45% 45%)`).join(',')})`

export function CurveBox({ points, onSet, kind, ink, name, backdrop, tall = 190 }: {
  points: Point[]; onSet: (p: Point[], hold: boolean) => void; kind: 'tone' | 'hue' | 'level'; ink: string; name: string; backdrop?: ReactNode; tall?: number
}) {
  const box = useRef<HTMLDivElement>(null)
  const [hot, setHot] = useState<number | null>(null)
  const f = kind === 'tone' ? curveThrough(points) : kind === 'hue' ? around(points) : across(points)
  const line = Array.from({ length: 101 }, (_, i) => `${i ? 'L' : 'M'}${i} ${(100 - Math.min(1.05, Math.max(-0.05, f(i / 100))) * 100).toFixed(2)}`).join('')
  const place = (e: { clientX: number; clientY: number }): Point => {
    const r = box.current!.getBoundingClientRect()
    return [Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), Math.min(1, Math.max(0, 1 - (e.clientY - r.top) / r.height))]
  }
  const grab = (e: P, i: number, list: Point[]) => {
    const from = list[i]
    const r = box.current!.getBoundingClientRect()
    let last = list
    setHot(i)
    dragging(e, (dx, dy) => {
      const ends = kind === 'tone' && (i === 0 || i === list.length - 1)
      const low = i > 0 ? list[i - 1][0] + 0.01 : 0
      const high = i < list.length - 1 ? list[i + 1][0] - 0.01 : 1
      const x = Math.min(high, Math.max(low, from[0] + dx / r.width))
      const y = Math.min(1, Math.max(0, from[1] - dy / r.height))
      // Dragged well off the box, a point is thrown away.
      const gone = !ends && list.length > (kind === 'tone' ? 2 : 1) && (from[1] - dy / r.height > 1.25 || from[1] - dy / r.height < -0.25)
      last = gone ? list.filter((_, k) => k !== i) : list.map((p, k) => (k === i ? [x, y] : p))
      onSet(last, true)
    }, (moved) => { if (moved || list !== points) onSet(last, false); setHot(null) })
  }
  return (
    <div ref={box} className="curvebox" style={{ height: tall }} role="group" aria-label={name}
      onPointerDown={(e) => {
        if (e.target !== e.currentTarget && !(e.target as Element).closest('svg')) return
        const p = place(e)
        const at = kind === 'tone' ? p : ([p[0], points.length ? f(p[0]) : 0.5] as Point)
        const list = [...points, at].sort((a, b) => a[0] - b[0])
        onSet(list, true)
        grab(e, list.indexOf(at), list)
      }}>
      {kind !== 'tone' && <i className="under" style={{ background: kind === 'hue' ? RAINBOW : 'linear-gradient(90deg,#222,#999)' }} />}
      {backdrop}
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <path d={kind === 'tone' ? 'M25 0v100M50 0v100M75 0v100M0 25h100M0 50h100M0 75h100M0 100 100 0' : 'M0 50h100M25 0v100M50 0v100M75 0v100'} stroke="#ffffff14" vectorEffect="non-scaling-stroke" fill="none" />
        <path d={line} stroke={ink} strokeWidth="1.500" vectorEffect="non-scaling-stroke" fill="none" />
      </svg>
      {points.map((p, i) => (
        <button key={i} className="point" data-hot={hot === i} style={{ left: `${p[0] * 100}%`, top: `${(1 - p[1]) * 100}%`, borderColor: ink }} aria-label={`${name}, point ${i + 1}: ${Math.round(p[0] * 100)}, ${Math.round(p[1] * 100)}`}
          onPointerDown={(e) => { e.stopPropagation(); grab(e, i, points) }}
          onDoubleClick={(e) => { e.stopPropagation(); if (points.length > (kind === 'tone' ? 2 : 0)) onSet(kind === 'tone' && (i === 0 || i === points.length - 1) ? points.map((q, k) => (k === i ? [i ? 1 : 0, i ? 1 : 0] : q)) : points.filter((_, k) => k !== i), false) }}
          onKeyDown={(e) => {
            const by = { ArrowLeft: [-0.01, 0], ArrowRight: [0.01, 0], ArrowUp: [0, 0.01], ArrowDown: [0, -0.01] }[e.key]
            if (by) onSet(points.map((q, k) => (k === i ? [Math.min(points[i + 1] ? points[i + 1][0] - 0.01 : 1, Math.max(i ? points[i - 1][0] + 0.01 : 0, q[0] + by[0])), Math.min(1, Math.max(0, q[1] + by[1]))] : q)), false)
            else if ((e.key === 'Delete' || e.key === 'Backspace') && points.length > (kind === 'tone' ? 2 : 0)) onSet(points.filter((_, k) => k !== i), false)
            else return
            e.preventDefault(); e.stopPropagation()
          }} />
      ))}
    </div>
  )
}

/** Colors laid out by hue and strength, each of which can be pulled towards another. */
export function Warp() {
  const warp = useNode((n) => n.warp, [] as [number, number, number][])
  const [hot, setHot] = useState<number | null>(null)
  const svg = useRef<SVGSVGElement>(null)
  const at = (i: number) => warp[i] ?? [0, 0, 0]
  const place = (i: number) => {
    const [ring, h] = [Math.floor(i / WARP_HUES) + 1, i % WARP_HUES]
    const [dh, ds] = at(i)
    const r = (ring / WARP_RINGS) * 88 * Math.max(0, 1 + ds)
    const a = ((h * 30 + dh) * Math.PI) / 180
    return [Math.cos(a) * r, -Math.sin(a) * r]
  }
  const count = WARP_HUES * WARP_RINGS
  const set = (i: number, v: [number, number, number], hold: boolean) => editNode('Color warp', (n) => {
    const next = Array.from({ length: count }, (_, k) => n.warp[k] ?? [0, 0, 0]) as [number, number, number][]
    next[i] = v
    n.warp = next.some((x) => x.some((y) => y)) ? next : []
  }, hold)
  const spoke = (h: number) => Array.from({ length: WARP_RINGS }, (_, r) => place(r * WARP_HUES + h))
  return (
    <div>
      <svg ref={svg} className="warp" viewBox="-100 -100 200 200" role="group" aria-label="Color warp">
        <foreignObject x="-88" y="-88" width="176" height="176"><i className="hues" /></foreignObject>
        {Array.from({ length: WARP_HUES }, (_, h) => <polyline key={h} points={[[0, 0], ...spoke(h)].map((p) => p.join()).join(' ')} />)}
        {Array.from({ length: WARP_RINGS }, (_, r) => <polygon key={r} points={Array.from({ length: WARP_HUES }, (_, h) => place(r * WARP_HUES + h).join()).join(' ')} />)}
        {Array.from({ length: count }, (_, i) => {
          const [x, y] = place(i)
          return <circle key={i} cx={x} cy={y} r={hot === i ? 5 : 3.2} data-on={at(i).some((v) => v)} fill={`hsl(${(i % WARP_HUES) * 30} 60% 55%)`}
            onDoubleClick={() => set(i, [0, 0, 0], false)}
            onPointerDown={(e) => {
              const k = 200 / svg.current!.getBoundingClientRect().width
              const from = at(i)
              const [ring, h] = [Math.floor(i / WARP_HUES) + 1, i % WARP_HUES]
              let last = from
              setHot(i)
              dragging(e, (dx, dy) => {
                const [px, py] = [x + dx * k, -(y + dy * k)]
                let turn = (Math.atan2(py, px) * 180) / Math.PI - h * 30
                turn = ((turn + 540) % 360) - 180
                last = [Math.min(90, Math.max(-90, turn)), Math.min(2, Math.max(-1, Math.hypot(px, py) / ((ring / WARP_RINGS) * 88) - 1)), from[2]]
                set(i, last as [number, number, number], true)
              }, (moved) => { if (moved) set(i, last as [number, number, number], false) })
            }} />
        })}
      </svg>
      {hot !== null && (
        <Slider label="Brightness" min={-100} max={100} value={Math.round(at(hot)[2] * 100)} onHold={(v) => set(hot, [at(hot)[0], at(hot)[1], v / 100], true)} onDone={(v) => set(hot, [at(hot)[0], at(hot)[1], v / 100], false)} />
      )}
      <p className="quiet small">{hot === null ? 'Drag a color towards another, or in and out for its strength. The last one touched also gets a brightness slider.' : `Hue ${Math.round(at(hot)[0])}°, strength ${Math.round((1 + at(hot)[1]) * 100)}%.`}</p>
    </div>
  )
}

/** Something on a canvas that draws itself again when `on` changes, at the size it is shown. */
export function Drawn({ draw, on, className, label }: { draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void; on: unknown[]; className?: string; label?: string }) {
  const ref = useRef<HTMLCanvasElement>(null)
  const [size, setSize] = useState(0)
  useEffect(() => {
    const watch = new ResizeObserver(() => setSize((n) => n + 1))
    watch.observe(ref.current!)
    return () => watch.disconnect()
  }, [])
  useEffect(() => {
    const c = ref.current!
    const box = c.getBoundingClientRect()
    const k = Math.min(2, devicePixelRatio)
    const [w, h] = [Math.max(1, Math.round(box.width * k)), Math.max(1, Math.round(box.height * k))]
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h }
    const ctx = c.getContext('2d')!
    ctx.setTransform(k, 0, 0, k, 0, 0)
    ctx.clearRect(0, 0, box.width, box.height)
    draw(ctx, box.width, box.height)
  }, [size, ...on])
  return <canvas ref={ref} className={className} aria-label={label} role={label ? 'img' : undefined} />
}

/** A button that opens a list of things to do. */
export function Menu({ label, children, className = 'soft', title }: { label: ReactNode; children: (close: () => void) => ReactNode; className?: string; title?: string }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLSpanElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const close = () => { ref.current?.querySelector('button')?.focus(); setOpen(false) }
  useLayoutEffect(() => {
    const el = list.current
    if (!open || !el) return
    // Over everything, so that no neighbor covers or clips it, and on whichever side of its button there is room.
    el.showPopover()
    const b = ref.current!.getBoundingClientRect()
    const [w, h] = [el.offsetWidth, el.scrollHeight]
    const [over, under] = [b.top - 12, innerHeight - b.bottom - 12]
    const up = h > under && over > under
    el.style.maxHeight = `${up ? over : under}px`
    el.style.left = `${Math.max(8, Math.min(innerWidth - w - 8, b.left + b.width / 2 < innerWidth / 2 ? b.left : b.right - w))}px`
    el.style.top = `${up ? b.top - 4 - Math.min(h, over) : b.bottom + 4}px`
    el.querySelectorAll('button:not([role])').forEach((x) => x.setAttribute('role', 'menuitem'))
    el.querySelector<HTMLElement>('button:not(:disabled)')?.focus()
    const away = (e: Event) => { if (!ref.current?.contains(e.target as Node)) setOpen(false) }
    const shut = () => setOpen(false)
    addEventListener('pointerdown', away, true)
    addEventListener('resize', shut)
    return () => { removeEventListener('pointerdown', away, true); removeEventListener('resize', shut) }
  }, [open])
  return (
    // The app takes the focus off what was clicked, which here would be off the list that has just opened.
    <span className="menu" ref={ref} onClick={(e) => e.stopPropagation()}>
      <button type="button" className={className} title={title} aria-label={title && typeof label === 'string' && label !== '⋯' ? `${title}: ${label}` : title} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        {label}{label !== '⋯' && <svg className="caret" aria-hidden="true" width="8" height="8" viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth="1.400"><path d="m1 2.500 3 3 3-3" /></svg>}
      </button>
      {open && (
        <div ref={list} popover="manual" role="menu" aria-label={title} onClick={(e) => (e.target as Element).closest('button') && close()}
          onPointerDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            // The keys of the page behind it rest while it is open.
            e.stopPropagation()
            const all = [...e.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled)')]
            const now = all.indexOf(document.activeElement as HTMLElement)
            const to = { ArrowDown: (now + 1) % all.length, ArrowUp: (now - 1 + all.length) % all.length, Home: 0, End: all.length - 1 }[e.key]
            if (to !== undefined) { all[to]?.focus(); e.preventDefault() } else if (e.key === 'Escape') { close(); e.preventDefault() } else if (e.key === 'Tab') setOpen(false)
          }}>{children(close)}</div>
      )}
    </span>
  )
}

interface Question { title: string; value: string; empty: boolean; done: (name: string | null) => void }
let ask: (q: Question) => void = () => {}
/** Asks for a name. Gives null when it is called off; `empty` lets it be left blank. */
export const askName = (title: string, value = '', empty = false) => new Promise<string | null>((done) => ask({ title, value, empty, done }))
/** Where `askName` asks. */
export function Naming() {
  const [q, setQ] = useState<Question | null>(null)
  const field = useRef<HTMLInputElement>(null)
  useEffect(() => { ask = setQ; return () => { ask = () => {} } }, [])
  // Once the click that asked is over, or the app would take the focus away again.
  useEffect(() => { if (q) requestAnimationFrame(() => field.current?.select()) }, [!q])
  if (!q) return null
  const end = (name: string | null) => { setQ(null); q.done(name) }
  return (
    <Dialog label={q.title} onClose={() => end(null)}>
      <form className="box" style={{ width: 340 }} onSubmit={(e) => { e.preventDefault(); end(q.value.trim()) }}>
        <h2>{q.title}</h2>
        <input ref={field} type="text" aria-label={q.title} value={q.value} onChange={(e) => setQ({ ...q, value: e.target.value })} />
        <div className="end"><button type="button" className="soft" onClick={() => end(null)}>Cancel</button><button className="solid" disabled={!q.empty && !q.value.trim()}>Save</button></div>
      </form>
    </Dialog>
  )
}

/** The top edge of a panel, dragged or moved with the arrows to make the panel taller. Its height is remembered. */
export function Grip({ name, label, min }: { name: string; label: string; min: number }) {
  const ref = useRef<HTMLDivElement>(null)
  const [tall, setTall] = useState(() => Number(localStorage.getItem(`video ${name}`)) || 0)
  const now = () => ref.current!.parentElement!.offsetHeight
  const set = (v: number) => { const next = v && Math.round(Math.max(min, v)); setTall(next); localStorage.setItem(`video ${name}`, String(next)) }
  useLayoutEffect(() => { ref.current!.parentElement!.style.height = tall ? `${tall}px` : '' }, [tall])
  return (
    <div ref={ref} className="grip" role="separator" aria-orientation="horizontal" aria-label={label} aria-valuenow={tall || undefined} tabIndex={0} title={`${label}. Drag to change it, double-click to reset.`}
      onPointerDown={(e) => { e.stopPropagation(); const from = now(); dragging(e, (_x, dy) => set(from - dy), (moved) => moved && set(now())) }}
      onDoubleClick={(e) => { e.stopPropagation(); set(0) }}
      onKeyDown={(e) => { const by = { ArrowUp: 16, ArrowDown: -16 }[e.key]; if (by) { set(now() + by); e.preventDefault() } }} />
  )
}
