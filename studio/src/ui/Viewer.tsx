// The photo, and what is drawn and dragged on top of it.
import { useCallback, useEffect, useRef, useState } from 'react'
import { covered, frameSize, fromSource, geometry, toSource, type Geometry } from '../engine/geometry'
import { pathOf } from '../engine/heal'
import { set, type Edit, type Spot, type Stroke } from '../state/edit'
import { follows, healAlong, healing, withSpot } from '../state/heal'
import { hoverAt, picking, prepare, selectAt, selectIn, useHover } from '../state/smart'
import { photoById, thumbUrl, useLibrary } from '../state/library'
import {
  apply, attach, clampCenter, currentEdit, draw, locate, openPhoto, outputSize, placement, preview, session, setSession, useEdit, useSession,
  zoomTo, type Placement, type Zoom,
} from '../state/session'
import { Icon } from './bits'
import { FlagButtons, RatingOf } from './Library'
import { brush, cropRatio, straighten } from './Tools'

type Drag = { move: (e: PointerEvent) => void; end: (e: PointerEvent, moved: boolean) => void }

/**
 * Follows the pointer that `from` pressed until it is let go. Other fingers are ignored, a press without movement is
 * not a move, and if another photo is opened meanwhile the rest is dropped, so that nothing lands on that photo.
 */
function follow(from: { pointerId: number; clientX: number; clientY: number }, drag: Drag) {
  const photo = session().photoId
  let moved = false
  const stop = () => {
    removeEventListener('pointermove', move)
    removeEventListener('pointerup', end)
    removeEventListener('pointercancel', end)
  }
  const move = (e: PointerEvent) => {
    if (e.pointerId !== from.pointerId) return
    if (session().photoId !== photo) return stop()
    if (e.buttons === 0) return end(e)
    moved ||= Math.hypot(e.clientX - from.clientX, e.clientY - from.clientY) >= 2
    if (moved) drag.move(e)
  }
  const end = (e: PointerEvent) => {
    if (e.pointerId !== from.pointerId) return
    stop()
    if (session().photoId === photo) drag.end(e, moved)
  }
  addEventListener('pointermove', move)
  addEventListener('pointerup', end)
  addEventListener('pointercancel', end)
}
const main = (e: React.PointerEvent) => e.button === 0 && e.isPrimary

// --- Crop frame ---------------------------------------------------------------------------------------------------

function CropFrame({ p, edit }: { p: Placement; edit: Edit }) {
  const loaded = useSession((s) => s.loaded)!
  const { crop } = edit
  const frame = frameSize(edit, loaded.width, loaded.height)
  const [x, y, w, h] = [p.x + crop.x * p.w, p.y + crop.y * p.h, crop.w * p.w, crop.h * p.h]
  const good = (c: Edit['crop']) => covered(geometry({ ...edit, crop: c }, loaded.width, loaded.height))
  // With empty corners already showing (Transform, Lens), the frame may go anywhere.
  const strict = good(crop)
  const start = (e: React.PointerEvent, sx: number, sy: number) => {
    if (!main(e)) return
    e.stopPropagation()
    e.preventDefault()
    const from = { x: e.clientX, y: e.clientY }
    let last = crop
    const ratio = cropRatio(crop.aspect, crop.w, crop.h, frame.width, frame.height)
    follow(e, {
      move: (m) => {
        const [dx, dy] = [(m.clientX - from.x) / p.w, (m.clientY - from.y) / p.h]
        let next = { ...crop }
        if (!sx && !sy) {
          next.x = Math.min(1 - crop.w, Math.max(0, crop.x + dx))
          next.y = Math.min(1 - crop.h, Math.max(0, crop.y + dy))
          // Slide along the photo's edge when only one direction is blocked.
          if (strict && !good(next)) next = good({ ...next, y: last.y }) ? { ...next, y: last.y } : good({ ...next, x: last.x }) ? { ...next, x: last.x } : last
        } else {
          let [l, t, r, b] = [crop.x, crop.y, crop.x + crop.w, crop.y + crop.h]
          const min = 0.03
          if (sx < 0) l = Math.min(r - min, Math.max(0, l + dx))
          if (sx > 0) r = Math.max(l + min, Math.min(1, r + dx))
          if (sy < 0) t = Math.min(b - min, Math.max(0, t + dy))
          if (sy > 0) b = Math.max(t + min, Math.min(1, b + dy))
          if (ratio) {
            let [nw, nh] = [r - l, b - t]
            if (!sy || (sx && nw / nh > ratio)) nh = nw / ratio
            else nw = nh * ratio
            const cx = sx < 0 ? r : l
            const cy = sy < 0 ? b : t
            const mx = sx ? cx : crop.x + crop.w / 2
            const my = sy ? cy : crop.y + crop.h / 2
            const roomX = sx < 0 ? mx : sx > 0 ? 1 - mx : 2 * Math.min(mx, 1 - mx)
            const roomY = sy < 0 ? my : sy > 0 ? 1 - my : 2 * Math.min(my, 1 - my)
            const s = Math.min(1, roomX / nw, roomY / nh)
            ;[nw, nh] = [nw * s, nh * s]
            l = sx < 0 ? mx - nw : sx > 0 ? mx : mx - nw / 2
            t = sy < 0 ? my - nh : sy > 0 ? my : my - nh / 2
            ;[r, b] = [l + nw, t + nh]
          }
          next = { ...crop, x: l, y: t, w: r - l, h: b - t }
          if (strict && !good(next)) next = last
        }
        last = next
        preview({ ...edit, crop: next })
      },
      end: () => last !== crop && apply('Crop', { ...edit, crop: last }),
    })
  }
  const spin = (e: React.PointerEvent) => {
    if (!main(e)) return
    e.preventDefault()
    const box = (e.currentTarget as SVGElement).getBoundingClientRect()
    const [cx, cy] = [box.left + x + w / 2, box.top + y + h / 2]
    const at = (m: { clientX: number; clientY: number }) => Math.atan2(m.clientY - cy, m.clientX - cx)
    const from = at(e)
    const angle = (m: PointerEvent) => {
      let d = ((at(m) - from) * 180) / Math.PI
      d = ((d + 540) % 360) - 180
      return Math.round(Math.min(45, Math.max(-45, crop.angle + d)) * 10) / 10
    }
    follow(e, { move: (m) => straighten(angle(m), true), end: (m, moved) => moved && straighten(angle(m), false) })
  }
  const grips = [[-1, -1], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0]]
  const cursor = (sx: number, sy: number) => (!sx ? 'ns-resize' : !sy ? 'ew-resize' : sx === sy ? 'nwse-resize' : 'nesw-resize')
  return (
    <svg className="over" onPointerDown={spin} style={{ cursor: 'grab' }} aria-label="Crop frame">
      <path fillRule="evenodd" d={`M0 0h9999v9999H0zM${x} ${y}h${w}v${h}h${-w}z`} fill="#141414" opacity="0.72" />
      <rect x={x} y={y} width={w} height={h} fill="transparent" stroke="#f2f2f2" style={{ cursor: 'move' }} onPointerDown={(e) => start(e, 0, 0)} />
      <path d={[1, 2].map((i) => `M${x + (w * i) / 3} ${y}v${h}M${x} ${y + (h * i) / 3}h${w}`).join('')} stroke="#f2f2f2" opacity="0.4" fill="none" pointerEvents="none" />
      {grips.map(([sx, sy]) => {
        const [gx, gy] = [x + ((sx + 1) / 2) * w, y + ((sy + 1) / 2) * h]
        return (
          <g key={`${sx}${sy}`} style={{ cursor: cursor(sx, sy) }} onPointerDown={(e) => start(e, sx, sy)}>
            <rect x={gx - 14} y={gy - 14} width="28" height="28" fill="transparent" />
            {sx && sy ? <path d={`M${gx} ${gy - sy * 18}V${gy}H${gx - sx * 18}`} stroke="#fff" strokeWidth="3" fill="none" />
              : <path d={sx ? `M${gx} ${gy - 11}v22` : `M${gx - 11} ${gy}h22`} stroke="#fff" strokeWidth="3" />}
          </g>
        )
      })}
    </svg>
  )
}

// --- Masks and spots ----------------------------------------------------------------------------------------------

interface Space { p: Placement; g: Geometry; at: (x: number, y: number) => [number, number]; heights: number }

/** Turns places on the decoded photo into places on the canvas. `heights` is one photo height in canvas pixels. */
function space(p: Placement, g: Geometry): Space {
  const at = (x: number, y: number): [number, number] => {
    const [u, v] = fromSource(g, x, y)
    return [p.x + u * p.w, p.y + v * p.h]
  }
  const [mx, my] = toSource(g, 0.5, 0.5)
  const [a, b] = [at(mx, my - 0.05), at(mx, my + 0.05)]
  return { p, g, at, heights: Math.hypot(a[0] - b[0], a[1] - b[1]) * 10 }
}

const Handle = ({ at, onDown, fill = '#1b1b1b', cursor = 'grab', label }: { at: [number, number]; onDown: (e: React.PointerEvent) => void; fill?: string; cursor?: string; label: string }) => (
  <g style={{ cursor }} onPointerDown={(e) => { if (!main(e)) return; e.stopPropagation(); e.preventDefault(); onDown(e) }}>
    <title>{label}</title>
    <circle cx={at[0]} cy={at[1]} r="14" fill="transparent" />
    <circle cx={at[0]} cy={at[1]} r="6" fill={fill} stroke="#fff" strokeWidth="1.5" />
  </g>
)

/** Where the chosen mask and its chosen shape are. A shape that is gone gives way to the mask's first, as in the panel. */
function chosenPart(edit: Edit, id = session().mask, partId = session().part): [number, number] {
  const m = edit.masks.findIndex((x) => x.id === id)
  const parts = edit.masks[m]?.parts
  return [m, parts?.length ? Math.max(0, parts.findIndex((x) => x.id === partId)) : -1]
}

function MaskShapes({ s, edit }: { s: Space; edit: Edit }) {
  const { mask: id, part: partId } = useSession((x) => x)
  const [m, i] = chosenPart(edit, id, partId)
  const part = edit.masks[m]?.parts[i]
  if (!part || (part.kind !== 'linear' && part.kind !== 'radial')) return null
  const at = `masks.${m}.parts.${i}`
  const path = `${at}.shape`
  const drag = (from: React.PointerEvent, change: (x: number, y: number, e: PointerEvent) => number[]) => {
    let last = part.shape
    follow(from, {
      move: (e) => {
        const to = locate(e.clientX, e.clientY)
        if (!to) return
        last = change(to.x, to.y, e)
        preview(set(edit, path, last))
      },
      end: () => last !== part.shape && apply('Move mask', set(edit, path, last)),
    })
  }
  if (part.kind === 'linear') {
    const [x0, y0, x1, y1] = part.shape
    const [a, b] = [s.at(x0, y0), s.at(x1, y1)]
    const mid: [number, number] = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
    const [dx, dy] = [b[0] - a[0], b[1] - a[1]]
    const n = Math.hypot(dx, dy) || 1
    const line = (c: [number, number]) => `M${c[0] - (dy / n) * 4000} ${c[1] + (dx / n) * 4000}L${c[0] + (dy / n) * 4000} ${c[1] - (dx / n) * 4000}`
    return (
      <g fill="none" stroke="#fff" strokeWidth="1.5">
        <path d={line(a) + line(b)} /><path d={line(mid)} strokeDasharray="6 5" />
        <Handle at={a} label="Full from here" onDown={(from) => drag(from, (x, y) => [x, y, x1, y1])} />
        <Handle at={b} label="None from here" onDown={(from) => drag(from, (x, y) => [x0, y0, x, y])} />
        <Handle at={mid} fill="#e8a33d" label="Move" onDown={(from) => drag(from, (x, y) => {
          const [cx, cy] = [(x0 + x1) / 2, (y0 + y1) / 2]
          return [x0 + x - cx, y0 + y - cy, x1 + x - cx, y1 + y - cy]
        })} />
      </g>
    )
  }
  const [cx, cy, rx, ry, turn] = part.shape
  const { aspect } = s.g
  const rad = (turn * Math.PI) / 180
  const spot = (u: number, v: number) => s.at(cx + (Math.cos(rad) * u * rx - Math.sin(rad) * v * ry) / aspect, cy + Math.sin(rad) * u * rx + Math.cos(rad) * v * ry)
  const ring = (k: number) => Array.from({ length: 73 }, (_, j) => {
    const q = spot(Math.cos((j / 36) * Math.PI) * k, Math.sin((j / 36) * Math.PI) * k)
    return `${j ? 'L' : 'M'}${q[0].toFixed(1)} ${q[1].toFixed(1)}`
  }).join('')
  const reach = (x: number, y: number) => [Math.cos(rad) * (x - cx) * aspect + Math.sin(rad) * (y - cy), Math.cos(rad) * (y - cy) - Math.sin(rad) * (x - cx) * aspect]
  const inner = 1 - part.feather / 100
  // Moves by as much as the hand does, wherever the inner ring was taken hold of.
  const soften = (from: React.PointerEvent) => {
    const far = (e: { clientX: number; clientY: number }) => {
      const to = locate(e.clientX, e.clientY)
      const [a, b] = to ? reach(to.x, to.y) : [0, 0]
      return to && Math.hypot(a / rx, b / ry)
    }
    const start = far(from)
    let last = part.feather
    follow(from, {
      move: (e) => {
        const now = far(e)
        if (start === null || now === null) return
        last = Math.round(Math.min(100, Math.max(0, part.feather - (now - start) * 100)) * 10) / 10
        preview(set(edit, `${at}.feather`, last))
      },
      end: () => last !== part.feather && apply('Mask feather', set(edit, `${at}.feather`, last)),
    })
  }
  const top = spot(0, -1)
  const center = s.at(cx, cy)
  // Its handles are between those of the outer ring, and stay clear of the one in the middle.
  const grips = [[1, 1], [-1, 1], [-1, -1], [1, -1]].map(([u, v]) => {
    const edge = spot(u * Math.SQRT1_2, v * Math.SQRT1_2)
    const [dx, dy] = [edge[0] - center[0], edge[1] - center[1]]
    const k = Math.max(inner, 24 / (Math.hypot(dx, dy) || 1))
    return [center[0] + dx * k, center[1] + dy * k] as [number, number]
  })
  const n = Math.hypot(top[0] - center[0], top[1] - center[1]) || 1
  const knob: [number, number] = [top[0] + ((top[0] - center[0]) / n) * 26, top[1] + ((top[1] - center[1]) / n) * 26]
  return (
    <g fill="none" stroke="#fff" strokeWidth="1.5">
      <path d={ring(1)} /><path d={ring(Math.max(0.02, inner))} strokeDasharray="6 5" opacity="0.7" />
      <path d={ring(Math.max(0.02, inner))} stroke="transparent" strokeWidth="14" style={{ cursor: 'grab' }}
        onPointerDown={(e) => { if (!main(e)) return; e.stopPropagation(); e.preventDefault(); soften(e) }}><title>Full inside here</title></path>
      <path d={`M${top[0]} ${top[1]}L${knob[0]} ${knob[1]}`} />
      {[[1, 0], [-1, 0], [0, 1], [0, -1]].map(([u, v]) => (
        <Handle key={`${u}${v}`} at={spot(u, v)} label="Resize" onDown={(from) => drag(from, (x, y, e) => {
          const [a, b] = reach(x, y)
          const size = u ? Math.max(0.01, Math.abs(a)) : Math.max(0.01, Math.abs(b))
          return u ? [cx, cy, size, e.shiftKey ? (size * ry) / rx : ry, turn] : [cx, cy, e.shiftKey ? (size * rx) / ry : rx, size, turn]
        })} />
      ))}
      {grips.map((q, j) => <Handle key={j} at={q} fill="#9a9a9a" label="Full inside here" onDown={soften} />)}
      <Handle at={knob} label="Turn" onDown={(from) => drag(from, (x, y) => [cx, cy, rx, ry, (Math.atan2(y - cy, (x - cx) * aspect) * 180) / Math.PI + 90])} />
      <Handle at={center} fill="#e8a33d" label="Move" onDown={(from) => drag(from, (x, y) => [x, y, rx, ry, turn])} />
    </g>
  )
}

/** A line on the photo as an SVG path on the canvas. One of a single point shows as a dot, given round ends. */
const drawn = (s: Space, points: number[]) => {
  let d = ''
  for (let i = 0; i < points.length; i += 2) {
    const [x, y] = s.at(points[i], points[i + 1])
    d += `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`
  }
  return points.length > 2 ? d : `${d}h0.01`
}

/** What a healing stroke covers, while it is painted and until it is healed. */
const Painted = ({ s, points, radius }: { s: Space; points: number[]; radius: number }) => (
  <path d={drawn(s, points)} fill="none" stroke="#fff" strokeOpacity="0.4" strokeWidth={Math.max(3, radius * 2 * s.heights)} strokeLinecap="round" strokeLinejoin="round" />
)

/** The outline of a stroke: a wide line with a slightly narrower one cut out of it. */
function Edge({ id, d, width, color }: { id: string; d: string; width: number; color: string }) {
  const line = { d, fill: 'none', strokeLinecap: 'round', strokeLinejoin: 'round' } as const
  return (
    <g pointerEvents="none" stroke="none">
      <mask id={id} maskUnits="userSpaceOnUse" x="0" y="0" width="100%" height="100%">
        <path {...line} stroke="#fff" strokeWidth={width + 1.5} /><path {...line} stroke="#000" strokeWidth={Math.max(0, width - 1.5)} />
      </mask>
      <rect width="100%" height="100%" fill={color} mask={`url(#${id})`} />
    </g>
  )
}

// Only the dots can be taken hold of, so that it stays possible to paint right beside what has been healed.
const Pin = ({ at, fill, label, onDown }: { at: [number, number]; fill: string; label: string; onDown: (e: React.PointerEvent) => void }) => (
  <g style={{ cursor: 'grab' }} onPointerDown={onDown}>
    <title>{label}</title>
    <circle cx={at[0]} cy={at[1]} r="9" fill="transparent" stroke="none" />
    <circle cx={at[0]} cy={at[1]} r="4.500" fill={fill} stroke="#fff" strokeWidth="1.5" />
  </g>
)

function Spots({ s, edit }: { s: Space; edit: Edit }) {
  const chosen = useSession((x) => x.spot)
  const drag = (spot: Spot, source: boolean) => (e: React.PointerEvent) => {
    if (!main(e)) return
    e.stopPropagation()
    e.preventDefault()
    const from = locate(e.clientX, e.clientY)
    setSession({ spot: spot.id })
    let to: Partial<Spot> | null = null
    follow(e, {
      move: (m) => {
        const now = locate(m.clientX, m.clientY)
        if (!now || !from) return
        const [dx, dy] = [now.x - from.x, now.y - from.y]
        to = { sx: spot.sx + dx, sy: spot.sy + dy, ...(source ? { auto: false } : { x: spot.x + dx, y: spot.y + dy }) }
        preview(withSpot(currentEdit(), spot.id, to))
      },
      end: () => {
        if (!to) return
        apply('Move spot', withSpot(currentEdit(), spot.id, to))
        if (!source) follows(spot.id, 'Move spot')
      },
    })
  }
  return (
    <g>
      {edit.spots.map((spot) => {
        const a = s.at(spot.x, spot.y)
        const on = spot.id === chosen
        const label = spot.mode === 'heal' ? 'Healed here' : 'Cloned here'
        if (!on) return <g key={spot.id} opacity="0.7"><Pin at={a} fill="#8a8a8a" label={label} onDown={drag(spot, false)} /></g>
        const b = s.at(spot.sx, spot.sy)
        const width = Math.max(8, spot.radius * 2 * s.heights)
        return (
          <g key={spot.id}>
            <Edge id={`to-${spot.id}`} d={drawn(s, pathOf(spot))} width={width} color="#e8a33d" />
            <Edge id={`from-${spot.id}`} d={drawn(s, pathOf({ ...spot, x: spot.sx, y: spot.sy }))} width={width} color="#fff" />
            <path d={`M${b[0]} ${b[1]}L${a[0]} ${a[1]}`} stroke="#fff" strokeWidth="1.25" strokeDasharray="4 4" opacity="0.8" pointerEvents="none" />
            <Pin at={b} fill="#1b1b1b" label="Copied from here" onDown={drag(spot, true)} />
            <Pin at={a} fill="#e8a33d" label={label} onDown={drag(spot, false)} />
          </g>
        )
      })}
    </g>
  )
}

function paintStroke(press: React.PointerEvent, first: { x: number; y: number }, erase: boolean, heights: number) {
  const edit = currentEdit()
  const [m, i] = chosenPart(edit)
  const part = edit.masks[m]?.parts[i]
  if (part?.kind !== 'brush') return
  const stroke: Stroke = { size: brush.size / 2, feather: brush.feather, flow: brush.flow, erase, points: [first.x, first.y] }
  const next = () => set(edit, `masks.${m}.parts.${i}.strokes`, [...part.strokes, { ...stroke, points: [...stroke.points] }])
  preview(next())
  follow(press, {
    move: (e) => {
      const to = locate(e.clientX, e.clientY)
      if (!to) return
      const n = stroke.points.length
      const far = Math.hypot((to.x - stroke.points[n - 2]) * 1.5, to.y - stroke.points[n - 1]) * heights
      if (far < 3) return
      stroke.points.push(Math.round(to.x * 1e4) / 1e4, Math.round(to.y * 1e4) / 1e4)
      preview(next())
    },
    end: () => apply(erase ? 'Erase mask' : 'Paint mask', next()),
  })
}

/** Outlines what a click would select, or take away. */
function Outline({ s, off }: { s: Space; off: boolean }) {
  const hover = useHover()
  if (!hover) return null
  const d = hover.rings.map((ring) => {
    let path = ''
    for (let i = 0; i < ring.length; i += 2) {
      const [x, y] = s.at(ring[i], ring[i + 1])
      path += `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`
    }
    return `${path}Z`
  }).join('')
  return (
    <g fillRule="evenodd" strokeLinejoin="round" pointerEvents="none">
      <path d={d} fill={off ? '#5aa0e8' : '#e8a33d'} fillOpacity="0.2" stroke="#000" strokeOpacity="0.55" strokeWidth="3" />
      <path d={d} fill="none" stroke={off ? '#9cc8f5' : '#ffd9a0'} strokeWidth="1.5" />
    </g>
  )
}

// --- The view -----------------------------------------------------------------------------------------------------

export function Viewer() {
  const box = useRef<HTMLDivElement>(null)
  const s = useSession((x) => x)
  const edit = useEdit((e) => e)
  const [size, setSize] = useState([0, 0])
  const [pointer, setPointer] = useState<{ x: number; y: number; alt: boolean } | null>(null)
  const [space_, setSpace] = useState(false)
  const thumb = useLibrary((l) => l.photos.find((p) => p.id === s.photoId)?.thumb ?? null)
  const canvas = useCallback((c: HTMLCanvasElement | null) => attach(c), [])

  useEffect(() => {
    const watch = new ResizeObserver(([entry]) => {
      setSize([entry.contentRect.width, entry.contentRect.height])
      draw()
    })
    watch.observe(box.current!)
    const key = (e: KeyboardEvent) => {
      if (e.code === 'Space' && !/INPUT|TEXTAREA|SELECT|BUTTON/.test((e.target as HTMLElement).tagName)) {
        setSpace(e.type === 'keydown')
        e.preventDefault()
      }
      if (e.key === 'Alt') setPointer((p) => p && { ...p, alt: e.type === 'keydown' })
    }
    addEventListener('keydown', key)
    addEventListener('keyup', key)
    return () => {
      watch.disconnect()
      removeEventListener('keydown', key)
      removeEventListener('keyup', key)
    }
  }, [])

  useEffect(() => {
    const el = box.current!
    const wheel = (e: WheelEvent) => {
      e.preventDefault()
      const now = session()
      if (!now.loaded || now.tool === 'crop') return
      const p = placement()!
      if (e.ctrlKey || e.metaKey || !e.shiftKey && now.zoom === 'fit') {
        const steps: number[] = [0.25, 0.33, 0.5, 0.67, 1, 1.5, 2, 3, 4]
        const current = now.zoom === 'fit' ? p.scale * devicePixelRatio : now.zoom
        const fit = fitScale()
        const next = e.deltaY < 0 ? steps.find((z) => z > current * 1.02 && z > fit) ?? 4 : [...steps].reverse().find((z) => z < current * 0.98 && z > fit) ?? 'fit'
        zoomTo(next as Zoom, e.clientX, e.clientY)
      } else pan(e.shiftKey ? -e.deltaY : -e.deltaX, e.shiftKey ? 0 : -e.deltaY)
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  }, [])

  const p = s.loaded && size[0] > 80 ? placement() : null
  const view = p && s.loaded ? space(p, outputSize(edit, s.loaded)) : null
  const [maskAt, partAt] = chosenPart(edit, s.mask, s.part)
  const part = edit.masks[maskAt]?.parts[partAt]
  const brushing = s.tool === 'masks' && part?.kind === 'brush'
  const selecting = s.tool === 'masks' && part?.kind === 'smart'
  const [frame, setFrame] = useState<{ from: [number, number]; to: [number, number] } | null>(null)
  const hand = space_ || (s.zoom !== 'fit' && s.tool === 'adjust')

  // The models look at the photo as soon as something may be selected, and again at what is in view when zoomed in.
  useEffect(() => {
    if (!selecting || !s.loaded) return
    const wait = setTimeout(() => void prepare(), 250)
    return () => clearTimeout(wait)
  }, [selecting, s.loaded, s.zoom, s.center, s.compare])
  useEffect(() => () => hoverAt(null), [selecting, s.loaded])
  const point = (e: React.PointerEvent) => {
    const at = selecting && !s.picking && !hand && !e.buttons ? locate(e.clientX, e.clientY) : null
    hoverAt(at?.inside ? [at.x, at.y] : null, picking.whole !== e.shiftKey)
  }
  /** A click takes what lies there, and a drag what is inside the box. */
  const pickOut = (press: React.PointerEvent, from: { x: number; y: number; inside: boolean }) => {
    const whole = picking.whole !== press.shiftKey
    const box = canvasBox()
    const start: [number, number] = [press.clientX - box.left, press.clientY - box.top]
    let to = from
    follow(press, {
      move: (e) => {
        to = locate(e.clientX, e.clientY) ?? to
        hoverAt(null)
        setFrame({ from: start, to: [e.clientX - box.left, e.clientY - box.top] })
      },
      end: (e, moved) => {
        setFrame(null)
        const off = press.altKey || e.altKey
        if (!moved) return void (from.inside && selectAt([from.x, from.y], whole, off))
        const sides = [Math.min(from.x, to.x), Math.min(from.y, to.y), Math.max(from.x, to.x), Math.max(from.y, to.y)].map((v) => Math.min(1, Math.max(0, v)))
        if (sides[2] - sides[0] > 0.004 && sides[3] - sides[1] > 0.004) void selectIn(sides as [number, number, number, number], off)
      },
    })
  }
  const [mend, setMend] = useState<{ points: number[]; radius: number } | null>(null)
  const healStroke = (press: React.PointerEvent, from: { x: number; y: number }) => {
    const how = { ...healing }
    const aspect = s.loaded!.width / s.loaded!.height
    let points = [from.x, from.y]
    setMend({ points, radius: how.radius })
    follow(press, {
      move: (e) => {
        const to = locate(e.clientX, e.clientY)
        const n = points.length
        if (!to || Math.hypot((to.x - points[n - 2]) * aspect, to.y - points[n - 1]) * view!.heights < 3) return
        points = [...points, to.x, to.y]
        setMend({ points, radius: how.radius })
      },
      end: () => {
        setMend(null)
        healAlong(points, how)
      },
    })
  }
  useEffect(() => setMend(null), [s.photoId])
  const canvasBox = () => box.current!.getBoundingClientRect()

  const down = (e: React.PointerEvent) => {
    if (e.button > 1 || !e.isPrimary || !p || !s.loaded) return
    ;(document.activeElement as HTMLElement | null)?.blur?.()
    const at = locate(e.clientX, e.clientY)
    if (!at) return
    if (s.picking && e.button === 0) {
      const { pick } = s.picking
      setSession({ picking: null })
      if (at.inside) pick(at.u, at.v)
      return
    }
    if (!hand && e.button === 0) {
      if (s.tool === 'heal') {
        if (at.inside) healStroke(e, at)
        return
      }
      if (selecting) return pickOut(e, at)
      if (brushing) return paintStroke(e, at, brush.erase !== e.altKey, view!.heights)
      if (s.tool === 'masks' && part && (part.kind === 'linear' || part.kind === 'radial')) return place(e, at, part.kind)
    }
    const from = { x: e.clientX, y: e.clientY, center: s.center }
    let moved = false
    follow(e, {
      move: (m) => {
        const [dx, dy] = [m.clientX - from.x, m.clientY - from.y]
        if (!moved && Math.hypot(dx, dy) < 4) return
        moved = true
        const now = placement()
        if (now && session().zoom !== 'fit') setSession({ center: settle(from.center, dx, dy, now) })
      },
      end: (m) => {
        if (!moved && s.tool === 'adjust' && e.button === 0) zoomTo(session().zoom === 'fit' ? 1 : 'fit', m.clientX, m.clientY)
      },
    })
  }

  const place = (press: React.PointerEvent, at: { x: number; y: number }, kind: 'linear' | 'radial') => {
    const start = currentEdit()
    const [m, i] = chosenPart(start, s.mask, s.part)
    const a = s.loaded!.width / s.loaded!.height
    let last: Edit | null = null
    follow(press, {
      move: (e) => {
        const to = locate(e.clientX, e.clientY)
        if (!to) return
        let [x, y] = [to.x, to.y]
        if (kind === 'linear' && e.shiftKey) Math.abs((x - at.x) * a) > Math.abs(y - at.y) ? (y = at.y) : (x = at.x)
        const shape = kind === 'linear' ? [at.x, at.y, x, y] : [at.x, at.y, Math.max(0.01, Math.abs(x - at.x) * a), Math.max(0.01, e.shiftKey ? Math.abs(x - at.x) * a : Math.abs(y - at.y)), 0]
        if (Math.hypot((x - at.x) * a, y - at.y) < 0.01) return
        preview((last = set(start, `masks.${m}.parts.${i}.shape`, shape)))
      },
      end: () => last && apply('Place mask', last),
    })
  }

  const cursor = s.picking ? 'crosshair' : hand ? 'grab' : brushing || s.tool === 'heal' ? 'none' : s.tool === 'masks' && part ? 'crosshair' : s.zoom === 'fit' ? 'zoom-in' : 'default'
  const ring = pointer && !hand && !s.picking && view && (brushing || s.tool === 'heal')
    ? { r: Math.max(2, (brushing ? brush.size / 2 : healing.radius) * view.heights), soft: brushing ? brush.feather : healing.feather } : null

  return (
    <div className="stage" ref={box} style={{ cursor }} onPointerDown={down}
      onPointerMove={(e) => { const r = box.current!.getBoundingClientRect(); setPointer({ x: e.clientX - r.left, y: e.clientY - r.top, alt: e.altKey }); if (selecting) point(e) }}
      onPointerLeave={() => { setPointer(null); if (selecting) hoverAt(null) }}>
      <canvas ref={canvas} role="img" aria-label={photoById(s.photoId)?.name ?? 'Photo'} style={{ visibility: s.loaded && !s.status ? 'visible' : 'hidden' }} />
      {p && s.tool === 'crop' && <CropFrame p={p} edit={edit} />}
      {view && s.tool === 'masks' && !s.picking && <svg className="over" pointerEvents="none"><g pointerEvents="auto"><MaskShapes s={view} edit={edit} /></g></svg>}
      {view && selecting && !s.picking && <svg className="over" pointerEvents="none">
        <Outline s={view} off={pointer?.alt ?? false} />
        {frame && <rect x={Math.min(frame.from[0], frame.to[0])} y={Math.min(frame.from[1], frame.to[1])} width={Math.abs(frame.to[0] - frame.from[0])} height={Math.abs(frame.to[1] - frame.from[1])}
          fill={pointer?.alt ? '#5aa0e8' : '#e8a33d'} fillOpacity="0.12" stroke="#fff" strokeWidth="1.25" strokeDasharray="5 4" />}
      </svg>}
      {selecting && s.selecting && <span className="badge" role="status" style={{ left: '50%', transform: 'translateX(-50%)' }}>{s.selecting}</span>}
      {view && s.tool === 'heal' && <svg className="over" pointerEvents="none">
        {[...s.mending, ...(mend ? [mend] : [])].map((m, i) => <Painted key={i} s={view} {...m} />)}
        <g pointerEvents={mend ? 'none' : 'auto'}><Spots s={view} edit={edit} /></g>
      </svg>}
      {ring && pointer && (
        <svg className="over" pointerEvents="none" fill="none" stroke="#fff" strokeWidth="1.25">
          <circle cx={pointer.x} cy={pointer.y} r={ring.r} style={{ filter: 'drop-shadow(0 0 1px #000)' }} />
          <circle cx={pointer.x} cy={pointer.y} r={ring.r * (1 - ring.soft / 100)} strokeDasharray="3 3" opacity="0.6" />
          <path d={`M${pointer.x - 4} ${pointer.y}h8${brushing && brush.erase !== pointer.alt ? '' : `M${pointer.x} ${pointer.y - 4}v8`}`} />
        </svg>
      )}
      {s.compare === 'split' && s.loaded && s.tool !== 'crop' && <><span className="badge" style={{ left: 12 }}>Before</span><span className="badge" style={{ right: 12 }}>After</span></>}
      {s.compare === 'before' && s.loaded && s.tool !== 'crop' && <span className="badge" style={{ left: 12 }}>Before</span>}
      {s.picking && <span className="badge" style={{ left: '50%', transform: 'translateX(-50%)' }}>{s.picking.hint}. Esc to cancel</span>}
      {(!s.loaded || s.status) && (
        <div className="center">
          {s.status && thumb && <img src={thumbUrl(thumb)} alt="" style={{ position: 'absolute', inset: 24, width: 'calc(100% - 48px)', height: 'calc(100% - 48px)', objectFit: 'contain', pointerEvents: 'none' }} />}
          {s.status && <span className="badge" role="status" style={{ left: '50%', transform: 'translateX(-50%)' }}>{s.status}</span>}
          {!s.loaded && s.error && <div role="alert"><h2 style={{ color: 'var(--strong)' }}>This photo could not be opened</h2><p className="quiet">{s.error}</p>
            <button className="soft" onClick={() => { const id = s.photoId!; setSession({ photoId: null, error: null }); void openPhoto(id) }}>Try again</button></div>}
        </div>
      )}
      {s.loaded && s.error && <span className="badge" role="alert" style={{ left: 12, bottom: 12, top: 'auto' }}>{s.error}</span>}
    </div>
  )
}

const settle = (from: [number, number], dx: number, dy: number, p: Placement) => clampCenter([from[0] - dx / p.w, from[1] - dy / p.h])

function pan(dx: number, dy: number) {
  const p = placement()
  if (p) setSession({ center: settle(session().center, dx, dy, p) })
}

/** Device pixels to a photo pixel when the whole photo is shown. */
function fitScale() {
  const { zoom } = session()
  if (zoom === 'fit') return (placement()?.scale ?? 1) * devicePixelRatio
  const { loaded } = session()
  const canvas = document.querySelector('.stage canvas')
  if (!loaded || !canvas) return 0
  const g = outputSize(currentEdit(), loaded)
  return Math.min((canvas.clientWidth - 48) / g.width, (canvas.clientHeight - 48) / g.height) * devicePixelRatio
}

export function ViewBar() {
  const { zoom, compare, clipping, photoId } = useSession((s) => s)
  const photo = useLibrary((l) => l.photos.find((p) => p.id === photoId))
  const custom = zoom !== 'fit' && zoom !== 1 && zoom !== 2
  return (
    <div className="viewbar">
      <button aria-pressed={compare === 'before'} title="Before (\\)" onClick={() => setSession({ compare: compare === 'before' ? 'off' : 'before' })}>Before</button>
      <button aria-pressed={compare === 'split'} title="Side by side (Y)" onClick={() => setSession({ compare: compare === 'split' ? 'off' : 'split' })}>Side by side</button>
      <span className="bar" />
      <button aria-pressed={zoom === 'fit'} onClick={() => zoomTo('fit')}>Fit</button>
      <button aria-pressed={zoom === 1} onClick={() => zoomTo(1)}>100%</button>
      <button aria-pressed={zoom === 2} onClick={() => zoomTo(2)}>200%</button>
      {custom && <button aria-pressed="true">{Math.round((zoom as number) * 100)}%</button>}
      <span className="bar" />
      <button aria-pressed={clipping} title="Show clipped highlights and shadows (J)" onClick={() => setSession({ clipping: !clipping })}>Clipping</button>
      {photo && <div className="marks"><Marks id={photo.id} /></div>}
    </div>
  )
}

const Marks = ({ id }: { id: string }) => <><FlagButtons id={id} /><RatingOf id={id} /></>

export function Filmstrip() {
  const photos = useLibrary((l) => l.photos)
  const current = useSession((s) => s.photoId)
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => { box.current?.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }) }, [current])
  return (
    <div className="strip" aria-label="Filmstrip" ref={box}>
      {photos.map((p) => (
        <button key={p.id} aria-current={p.id === current || undefined} aria-label={p.name} title={p.name} onClick={() => void openPhoto(p.id)}>
          {p.thumb ? <img src={thumbUrl(p.thumb)} alt="" loading="lazy" /> : <Icon size={18} d="M2 3h14v12H2z" />}
        </button>
      ))}
    </div>
  )
}
