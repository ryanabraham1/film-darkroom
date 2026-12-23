// The tracks: clips to drag, trim, cut and join, with their pictures and sound drawn on them.
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as P } from 'react'
import { flushSync } from 'react-dom'
import { addClips, addMarker, addTrack, cutAt, cutHere, deletePicked, dropFiles, editTransition, goToClip, linkPicked, picked as pickedIds, removeTrack, setTrack, setTransition } from '../../video/commands'
import { endOf, TRANSITIONS, type Clip, type Media, type Sequence, type Track, footageAt, speedAt } from '../../video/model'
import { closeSource, levels, seek, stop } from '../../video/player'
import { PEAKS } from '../../video/media'
import { edit, editClips, mediaById, put, useSequence, useVideo, video, type Tool } from '../../video/store'
import { closeGap, comesFrom, findClip, move, sequenceEnd, snap, snapPoints, timecode, trackOf, trim, withLinked, type TrimMode } from '../../video/timeline'
import { Icon } from '../bits'
import { askName, dragging, Drawn, Grip, Menu, Num } from './controls'
import { filesFrom, MEDIA_TYPE } from './Side'

const HEAD = 148
export const heightOf = (t: Track) => (t.kind === 'video' ? 58 : 46)

const urls = new WeakMap<Blob, string>()
export const urlOf = (b: Blob) => { let u = urls.get(b); if (!u) urls.set(b, (u = URL.createObjectURL(b))); return u }

const TOOLS: [Tool, string, string, string][] = [
  ['select', 'Select and trim', 'A', 'M4 2.500 13 8l-4 1-2 4.500z'],
  ['ripple', 'Trim and close up', 'T', 'M3 3v10M3 8h7M7.500 5.500 10 8l-2.500 2.500M13 3v10'],
  ['roll', 'Move a cut', 'R', 'M8 3v10M5.500 5.500 3 8l2.500 2.500M10.500 5.500 13 8l-2.500 2.500'],
  ['slip', 'Slip the footage inside a clip', 'Y', 'M2.500 4v8M13.500 4v8M5 8h6M6.500 6.500 5 8l1.500 1.500M9.500 6.500 11 8 9.500 9.500'],
  ['slide', 'Slide a clip between its neighbors', 'U', 'M5 4h6v8H5zM3 6.500 1.500 8 3 9.500M13 6.500 14.500 8 13 9.500'],
  ['blade', 'Cut', 'B', 'm3 10.500 7-7 3 3-7 7H3zM8 5.500l3 3'],
]

function Bar() {
  const { tool, snapping, linking, zoom, picked } = useVideo((s) => s)
  const s = useSequence((x) => x)
  const range = !!s.range
  return (
    <div className="tlbar" role="toolbar" aria-label="Timeline">
      <span>
        {TOOLS.map(([id, name, key, d]) => <button key={id} className="icon" aria-pressed={tool === id} aria-label={name} title={`${name} (${key})`} onClick={() => put({ tool: id })}><Icon size={16} d={d} /></button>)}
      </span>
      <span>
        <button className="icon" aria-label="Cut at the playhead" title="Cut at the playhead (Ctrl+B)" onClick={cutHere}><Icon size={16} d="M8 1.500v13M3 5h2.500M3 11h2.500M10.500 5H13M10.500 11H13" /></button>
        <button className="icon" aria-label="Delete" title="Delete (Backspace), or delete and close up (Shift+Backspace)" disabled={!picked.length} onClick={(e) => deletePicked(e.shiftKey)}><Icon size={16} d="M3 4.500h10M6 4.500V3h4v1.500M4.500 4.500l.5 9h6l.5-9" /></button>
        <button className="icon" aria-label="Link or unlink" title="Link or unlink picture and sound (Alt+L)" disabled={!picked.length} onClick={linkPicked}><Icon size={16} d="M7 9.500 9.500 7M6.500 5 8 3.500a2.500 2.500 0 0 1 3.500 3.500L10 8.500M9.500 11 8 12.500A2.500 2.500 0 0 1 4.500 9L6 7.500" /></button>
        <button className="icon" aria-label="Marker" title="Marker (M)" onClick={() => addMarker()}><Icon size={16} d="M4.500 2.500h7v8L8 13.500l-3.500-3z" /></button>
      </span>
      <span>
        <button className="chip" aria-pressed={snapping} title="Edges catch on each other (N)" onClick={() => put({ snapping: !snapping })}>Snap</button>
        <button className="chip" aria-pressed={linking} title="Picture and sound move together" onClick={() => put({ linking: !linking })}>Linked</button>
      </span>
      {range && <span className="quiet small">{timecode(s.range![1] - s.range![0], s.fps)} marked <button className="plain" onClick={() => edit('Clear marks', (d) => { d.range = null })}>Clear</button></span>}
      <i style={{ flex: 1 }} />
      <Menu className="soft" label="Add track">{() => <><button onClick={() => addTrack('video')}>Video track</button><button onClick={() => addTrack('audio')}>Sound track</button></>}</Menu>
      <button className="plain" title="Fit the whole timeline (Shift+Z)" onClick={() => fitAll()}>Fit</button>
      <input type="range" aria-label="Zoom" style={{ width: 110 }} min={-3} max={5.5} step={0.05} value={Math.log2(zoom)} onChange={(e) => zoomTo(2 ** Number(e.target.value))} />
    </div>
  )
}

let scroller: HTMLDivElement | null = null
export function zoomTo(zoom: number, about?: number) {
  const z = Math.min(48, Math.max(0.02, zoom))
  const { frame, zoom: was } = video()
  const f = about ?? frame
  if (scroller) {
    const x = f * was - scroller.scrollLeft
    // Drawn at once, or there would not yet be as much of it as is scrolled to.
    flushSync(() => put({ zoom: z }))
    scroller.scrollLeft = f * z - x
  } else put({ zoom: z })
}
export function fitAll() {
  const s = video().project!.sequences.find((x) => x.id === video().project!.active)!
  const room = (scroller?.clientWidth ?? 900) - HEAD - 40
  zoomTo(room / Math.max(sequenceEnd(s), s.fps * 5), 0)
  if (scroller) scroller.scrollLeft = 0
}

// --- One clip -----------------------------------------------------------------------------------------------------

function Pictures({ clip, media, fps, zoom, from, to, h }: { clip: Clip; media: Media; fps: number; zoom: number; from: number; to: number; h: number }) {
  const strip = useVideo((s) => s.strips[media.id])
  if (!strip) return null
  const w = (strip.w * h) / strip.h
  const tiles = []
  const wide = clip.length * zoom
  for (let i = Math.max(0, Math.floor(from / w)); i * w < Math.min(to, wide); i++) {
    const f = Math.min(clip.length, (i * w + w / 2) / zoom)
    const local = clip.freeze ? clip.in : footageAt(clip, clip.reverse ? clip.length - f : f)
    const n = Math.min(strip.count - 1, Math.max(0, Math.floor((local / fps / Math.max(media.duration, 0.01)) * strip.count)))
    tiles.push(<i key={i} style={{ left: i * w, width: Math.min(w, wide - i * w), backgroundImage: `url(${urlOf(strip.blob)})`, backgroundSize: `${w * strip.count}px ${h}px`, backgroundPosition: `${-n * w}px 0` }} />)
  }
  return <span className="pics">{tiles}</span>
}

function Wave({ clip, media, fps, zoom, from, to }: { clip: Clip; media: Media; fps: number; zoom: number; from: number; to: number }) {
  const peaks = useVideo((s) => s.peaks[media.id])
  const [a, b] = [Math.max(0, Math.floor(from / 256) * 256), Math.min(clip.length * zoom, Math.ceil(to / 256) * 256)]
  if (!peaks || b <= a) return null
  const loud = 10 ** (clip.gain / 20)
  return (
    <span className="wave" style={{ left: a, width: b - a }}>
      <Drawn on={[peaks, a, b, zoom, clip.in, clip.speed, clip.ramp, clip.reverse, clip.length, clip.gain]} draw={(ctx, w, h) => {
        ctx.fillStyle = '#ffffffa0'
        for (let x = 0; x < w; x++) {
          const at = (px: number) => { const f = (a + px) / zoom; return (footageAt(clip, clip.reverse ? clip.length - f : f) / fps) * PEAKS }
          const [p, q] = [at(x), at(x + 1)].sort((m, n) => m - n)
          let top = 0
          for (let i = Math.floor(p); i <= q; i++) top = Math.max(top, peaks[i] ?? 0)
          // Quiet sound is drawn taller than it is, or speech would be a line.
          const y = Math.min(1, Math.sqrt((top / 255) * loud)) * (h - 2)
          ctx.fillRect(x, h - y, 1, y)
        }
      }} />
    </span>
  )
}

const ClipBox = memo(function ClipBox({ clip, track, fps, zoom, left, right, on, mate }: { clip: Clip; track: Track; fps: number; zoom: number; left: number; right: number; on: boolean; mate: boolean }) {
  const media = mediaById(clip.media)
  const missing = useVideo((s) => !!clip.media && !!s.offline[clip.media])
  const wide = clip.length * zoom
  const h = heightOf(track) - 4
  const [from, to] = [left - clip.start * zoom, right - clip.start * zoom]
  const marks = [clip.ramp?.length ? 'Ramp' : clip.speed !== 1 ? `${Math.round(clip.speed * 100)}%` : '', clip.reverse ? 'Reversed' : '', clip.freeze ? 'Still' : ''].filter(Boolean).join(', ')
  return (
    <div className="clip" data-id={clip.id} data-kind={track.kind === 'audio' ? 'audio' : clip.kind} aria-selected={on} data-mate={mate} data-off={!clip.on} data-missing={missing} style={{ left: clip.start * zoom, width: Math.max(2, wide - 1), height: h, ...(clip.kind === 'solid' ? { background: clip.color } : {}) }}
      title={`${clip.name}, ${timecode(clip.length, fps)}`}>
      {track.kind === 'video' && clip.kind === 'media' && media && <Pictures {...{ clip, media, fps, zoom, from, to, h }} />}
      {track.kind === 'audio' && media && <Wave {...{ clip, media, fps, zoom, from, to }} />}
      {wide > 26 && <span className="name" style={{ marginLeft: Math.max(0, from) }}>{clip.kind === 'title' ? clip.title?.text.split('\n')[0] : clip.name}{marks && <em>{marks}</em>}{missing && <em>Missing</em>}</span>}
      {track.kind === 'audio' && clip.fadeIn > 0 && <svg className="fade" style={{ left: 0, width: clip.fadeIn * zoom }} viewBox="0 0 10 10" preserveAspectRatio="none"><path d="M0 0v10L10 0z" /></svg>}
      {track.kind === 'audio' && clip.fadeOut > 0 && <svg className="fade" style={{ right: 0, width: clip.fadeOut * zoom }} viewBox="0 0 10 10" preserveAspectRatio="none"><path d="M10 0v10L0 0z" /></svg>}
      {track.kind === 'audio' && on && wide > 40 && <><b className="fadegrip" data-fade="in" style={{ left: clip.fadeIn * zoom }} title="Drag to fade in" /><b className="fadegrip" data-fade="out" style={{ right: clip.fadeOut * zoom }} title="Drag to fade out" /></>}
      {track.kind === 'video' && clip.ramp?.length > 0 && wide > 30 && <svg className="pace" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><path d={Array.from({ length: 61 }, (_, i) => { const n = (clip.length * i) / 60; const v = speedAt(clip, footageAt(clip, clip.reverse ? clip.length - n : n)); return `${i ? 'L' : 'M'}${(i / 0.6).toFixed(1)} ${Math.min(96, Math.max(4, 50 - Math.log2(v) * 15)).toFixed(1)}` }).join('')} vectorEffect="non-scaling-stroke" /></svg>}
      <b className="edge" data-edge="head" /><b className="edge" data-edge="tail" />
    </div>
  )
})

function Passage({ clip, track, zoom, on }: { clip: Clip; track: Track; zoom: number; on: boolean }) {
  const t = clip.transition!
  const start = comesFrom(track, clip) ? clip.start - t.length / 2 : clip.start
  return (
    <div className="passage" data-id={clip.id} aria-selected={on} style={{ left: start * zoom, width: t.length * zoom, height: heightOf(track) - 4 }} title={`${TRANSITIONS.find(([id]) => id === t.kind)?.[1]}. Drag an edge to change its length.`}
      onPointerDown={(e) => {
        e.stopPropagation()
        put({ picked: [clip.id] })
        const box = e.currentTarget.getBoundingClientRect()
        const side = e.clientX - box.left < 7 ? -1 : box.right - e.clientX < 7 ? 1 : 0
        if (!side) return
        const k = comesFrom(track, clip) ? 2 : 1
        let length = t.length
        dragging(e, (dx) => editTransition(clip.id, { length: (length = Math.max(2, Math.round(t.length + (side * k * dx) / zoom))) }, true), (moved) => moved && editTransition(clip.id, { length }))
      }}>
      <svg viewBox="0 0 10 10" preserveAspectRatio="none" aria-hidden="true"><path d="M0 0 10 10M0 10 10 0" vectorEffect="non-scaling-stroke" /></svg>
    </div>
  )
}

// --- Tracks -------------------------------------------------------------------------------------------------------

function TrackHead({ track }: { track: Track }) {
  const target = useVideo((s) => s.target[track.kind])
  const first = useSequence((s) => s.tracks.find((t) => t.kind === track.kind)?.id)
  const flip = (label: string, key: 'on' | 'solo' | 'lock') => setTrack(track.id, label, (t) => { t[key] = !t[key] })
  const chosen = (target ?? first) === track.id
  const [naming, setNaming] = useState(false)
  return (
    <div className="trackhead" style={{ height: heightOf(track) }}>
      <span className="row1">
        {naming ? <input autoFocus defaultValue={track.name} aria-label="Track name" onFocus={(e) => e.target.select()} onBlur={(e) => { setNaming(false); const v = e.target.value.trim(); if (v && v !== track.name) setTrack(track.id, 'Name track', (t) => { t.name = v }) }} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />
          : <button className="trackname" data-on={chosen} title="New clips go here. Double-click to rename." onClick={() => put({ target: { ...video().target, [track.kind]: track.id } })} onDoubleClick={() => setNaming(true)}>{track.name}</button>}
        <button aria-pressed={!track.on} title={track.kind === 'video' ? (track.on ? 'Hide track' : 'Show track') : track.on ? 'Mute' : 'Unmute'} aria-label={track.kind === 'video' ? 'Hide' : 'Mute'} onClick={() => flip('Track on or off', 'on')}>{track.kind === 'video' ? <Icon size={12}><path d="M1 6c1.400-2.300 3-3.500 5-3.500S9.600 3.700 11 6C9.600 8.300 8 9.500 6 9.500S2.400 8.300 1 6z" strokeWidth="1.200" />{track.on ? <circle cx="6" cy="6" r="1.400" fill="currentColor" /> : <path d="m2 10.500 8-9" strokeWidth="1.300" />}</Icon> : 'M'}</button>
        <button aria-pressed={track.solo} aria-label="Only this track" title="Only this track" onClick={() => flip('Solo', 'solo')}>S</button>
        <button aria-pressed={track.lock} aria-label="Lock" title={track.lock ? 'Unlock' : 'Lock'} onClick={() => flip('Lock', 'lock')}><Icon size={12} d={track.lock ? 'M3.500 5.500h5v4h-5zM4.500 5.500V4a1.500 1.500 0 0 1 3 0v1.500' : 'M3.500 5.500h5v4h-5zM4.500 5.500V3.500a1.500 1.500 0 0 1 3 0'} /></button>
        <Menu className="" label="⋯" title="Track options">{() => <>
          <button onClick={() => setNaming(true)}>Rename</button>
          <button onClick={() => put({ picked: track.clips.map((c) => c.id) })}>Select all clips</button>
          <button onClick={() => removeTrack(track.id)}>Delete track</button>
        </>}</Menu>
      </span>
      {track.kind === 'audio' && <span className="row2 quiet"><Num label={`${track.name}, volume`} value={track.gain} min={-60} max={12} step={0.1} places={1} unit=" dB" onHold={(v) => setTrack(track.id, 'Track volume', (t) => { t.gain = v }, true)} onDone={(v) => setTrack(track.id, 'Track volume', (t) => { t.gain = v })} /></span>}
    </div>
  )
}

function Ruler({ s, zoom, left, right }: { s: Sequence; zoom: number; left: number; right: number }) {
  const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600].map((n) => n * s.fps)
  const step = zoom > 14 ? Math.max(1, Math.round(80 / zoom / 5) * 5) : steps.find((n) => n * zoom > 84) ?? steps[steps.length - 1]
  const marks = []
  for (let f = Math.floor(left / zoom / step) * step; f * zoom < right; f += step) marks.push(<span key={f} style={{ left: f * zoom }}>{timecode(f, s.fps)}</span>)
  return (
    <div className="ruler" onPointerDown={(e) => {
      if ((e.target as Element).closest('.marker')) return
      const box = e.currentTarget.getBoundingClientRect()
      const go = (x: number) => seek((x - box.left) / zoom)
      closeSource()
      stop()
      go(e.clientX)
      dragging(e, (_x, _y, ev) => go(ev.clientX))
    }}>
      {marks}
      {s.range && <i className="range" style={{ left: s.range[0] * zoom, width: (s.range[1] - s.range[0]) * zoom }} />}
      {s.markers.map((m) => (
        <button key={m.id} className="marker" style={{ left: m.t * zoom, color: m.color }} aria-label={`Marker ${m.name || timecode(m.t, s.fps)}`} title={m.name || 'Double-click to name'}
          onClick={() => seek(m.t)}
          onDoubleClick={async () => { const name = await askName('Name of the marker', m.name, true); if (name !== null) edit('Name marker', (d) => { const x = d.markers.find((y) => y.id === m.id); if (x) x.name = name }) }}>
          <svg width="11" height="13" viewBox="0 0 11 13"><path d="M.5.500h10v8l-5 4-5-4z" fill="currentColor" /></svg>
        </button>
      ))}
      <Head of="headmark" />
    </div>
  )
}

function Head({ of }: { of: 'playhead' | 'headmark' }) {
  const away = useVideo((s) => !!s.source)
  const frame = useVideo((s) => s.frame)
  const zoom = useVideo((s) => s.zoom)
  // While footage is looked at by itself, the frame counted is one of its own.
  if (away) return null
  return <div className={of} style={{ transform: `translateX(${Math.round(Math.floor(frame) * zoom)}px)` }} />
}

export function Timeline() {
  const s = useSequence((x) => x)
  const { zoom, picked, tool, linking } = useVideo((v) => v)
  const ref = useRef<HTMLDivElement>(null)
  const [seen, setSeen] = useState([0, 2000])
  const [line, setLine] = useState<number | null>(null)
  const [band, setBand] = useState<{ x: number; y: number; w: number; h: number } | null>(null)
  const [drop, setDrop] = useState<{ track: string; at: number; length: number } | null>(null)
  const tracks = useMemo(() => [...s.tracks.filter((t) => t.kind === 'video')].reverse().concat(s.tracks.filter((t) => t.kind === 'audio')), [s.tracks])
  const end = sequenceEnd(s)
  const wide = Math.max((end + s.fps * 60) * zoom, seen[1] - seen[0])
  const look = () => { const el = ref.current; if (el) setSeen([el.scrollLeft - 200, el.scrollLeft + el.clientWidth + 200]) }

  useLayoutEffect(() => { scroller = ref.current; look(); return () => { scroller = null } }, [])
  useEffect(look, [zoom])
  useEffect(() => {
    const el = ref.current!
    const watch = new ResizeObserver(look)
    watch.observe(el)
    const wheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) {
        e.preventDefault()
        const f = (e.clientX - el.getBoundingClientRect().left - HEAD + el.scrollLeft) / video().zoom
        zoomTo(video().zoom * 2 ** (-e.deltaY / 240), f)
      } else if (!e.shiftKey && !e.deltaX && el.scrollHeight <= el.clientHeight + 1) { el.scrollLeft += e.deltaY; e.preventDefault() }
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => { watch.disconnect(); el.removeEventListener('wheel', wheel) }
  }, [])
  // While it plays, the timeline turns a page when the playhead reaches its edge.
  const page = useVideo((v) => (v.playing ? Math.floor(v.frame) : -1))
  useEffect(() => {
    const el = ref.current
    if (page < 0 || !el) return
    const x = page * zoom
    if (x > el.scrollLeft + el.clientWidth - HEAD - 40 || x < el.scrollLeft) el.scrollLeft = x - 40
  }, [page])

  const frameAt = (e: { clientX: number }) => (e.clientX - ref.current!.getBoundingClientRect().left - HEAD + ref.current!.scrollLeft) / zoom
  const rowAt = (e: { clientY: number }) => {
    let y = e.clientY - ref.current!.getBoundingClientRect().top + ref.current!.scrollTop - 28
    for (const t of tracks) { if (y < heightOf(t)) return y < 0 ? null : t; y -= heightOf(t) }
    return null
  }
  const reach = 9 / zoom
  const media = () => video().project!.media

  const down = (e: P<HTMLDivElement>) => {
    const target = e.target as Element
    const el = target.closest<HTMLElement>('.clip')
    if (e.button === 1) return
    if (!el) {
      // On nothing: a box to pick with. A plain click moves the playhead there.
      if (!target.closest('.lanes')) return
      const box = ref.current!.getBoundingClientRect()
      const [x, y] = [e.clientX - box.left + ref.current!.scrollLeft, e.clientY - box.top + ref.current!.scrollTop]
      const add = e.shiftKey || e.ctrlKey || e.metaKey ? video().picked : []
      const at = frameAt(e)
      dragging(e, (dx, dy) => {
        const b = { x: Math.min(x, x + dx), y: Math.min(y, y + dy), w: Math.abs(dx), h: Math.abs(dy) }
        setBand(b)
        let top = 28
        const hit: string[] = []
        for (const t of tracks) {
          if (!t.lock && b.y < top + heightOf(t) && b.y + b.h > top) hit.push(...t.clips.filter((c) => c.start * zoom + HEAD < b.x + b.w && endOf(c) * zoom + HEAD > b.x).map((c) => c.id))
          top += heightOf(t)
        }
        put({ picked: [...new Set([...add, ...hit])] })
      }, (moved) => { setBand(null); if (!moved) { closeSource(); put({ picked: add }); seek(at) } })
      return
    }
    const id = el.dataset.id!
    const track = trackOf(s, id)!
    const clip = findClip(s, id)!
    closeSource()
    if (track.lock) return put({ picked: [id] })
    if (tool === 'blade') {
      const points = video().snapping ? snapPoints(s, [], video().frame) : []
      const f = frameAt(e)
      return cutAt(id, f + snap([f], points, reach))
    }
    const many = e.shiftKey || e.ctrlKey || e.metaKey
    const was = video().picked
    if (many) put({ picked: was.includes(id) ? was.filter((x) => x !== id) : [...was, id] })
    else if (!was.includes(id)) put({ picked: [id] })

    const fade = (target as HTMLElement).dataset.fade as 'in' | 'out' | undefined
    if (fade) {
      const key = fade === 'in' ? 'fadeIn' : 'fadeOut'
      let v = clip[key]
      const set = (hold: boolean) => editClips('Fade', [id], (c) => { c[key] = v }, hold)
      return dragging(e, (dx) => { v = Math.round(Math.min(clip.length, Math.max(0, clip[key] + (fade === 'in' ? dx : -dx) / zoom))); set(true) }, (moved) => moved && set(false))
    }
    const edge = (target as HTMLElement).dataset.edge as 'head' | 'tail' | undefined
    const free = s.tracks.flatMap((t) => t.clips.map((c) => c.id)).filter((x) => x !== id)
    if (edge || tool === 'slip' || tool === 'slide') {
      const mode: TrimMode = tool === 'slip' || tool === 'slide' ? tool : tool === 'ripple' ? 'ripple' : tool === 'roll' ? 'roll' : 'trim'
      const at = edge === 'tail' ? endOf(clip) : clip.start
      const linked = video().linking ? withLinked(s, [id]) : [id]
      const points = video().snapping && mode !== 'slip' ? snapPoints(s, linked, video().frame) : []
      let by = 0
      const go = (hold: boolean) => edit(mode === 'slip' ? 'Slip' : mode === 'slide' ? 'Slide' : 'Trim', (d) => {
        const own = findClip(d, id)
        // With linking off, the clip is trimmed as if it had no partner.
        const link = own?.link
        if (own && !video().linking) own.link = null
        trim(d, media(), id, edge ?? 'head', by, mode)
        const now = findClip(d, id)
        if (now && link) now.link = link
      }, hold)
      const stood = video().frame
      if (video().playing) stop()
      dragging(e, (dx) => {
        const raw = Math.round(dx / zoom)
        const pull = snap(mode === 'slide' ? [clip.start + raw, endOf(clip) + raw] : [at + raw], points, reach)
        by = raw + pull
        setLine(pull || points.includes(at + by) ? at + by : null)
        go(true)
        // The picture shows the frame at the edge being moved.
        if (mode !== 'slip') { const c = findClip(video().project!.sequences.find((x) => x.id === s.id)!, id); if (c) put({ frame: edge === 'tail' ? endOf(c) - 1 : c.start }) }
      }, (moved) => { setLine(null); if (moved) go(false); put({ frame: stood }) })
      return
    }
    const ids = pickedIds().length && video().picked.includes(id) ? pickedIds() : [id]
    const clips = ids.map((x) => findClip(s, x)!).filter(Boolean)
    const points = video().snapping ? snapPoints(s, ids, video().frame).filter((p) => free.length || p >= 0) : []
    const row = tracks.filter((t) => t.kind === track.kind)
    const first = row.indexOf(track)
    let [by, up] = [0, 0]
    dragging(e, (dx, _dy, ev) => {
      const raw = Math.round(dx / zoom)
      const pull = snap(clips.flatMap((c) => [c.start + raw, endOf(c) + raw]), points, reach)
      by = raw + pull
      setLine(pull ? clips.flatMap((c) => [c.start + by, endOf(c) + by]).find((v) => points.includes(v)) ?? null : null)
      const over = rowAt(ev)
      if (over && over.kind === track.kind) up = (first - row.indexOf(over)) * (track.kind === 'video' ? 1 : -1)
      edit('Move', (d) => move(d, ids, by, up), true)
    }, (moved) => {
      setLine(null)
      if (moved) edit('Move', (d) => move(d, ids, by, up))
      else if (!many && was.length > 1) put({ picked: [id] })
    })
  }

  const incoming = (e: React.DragEvent) => {
    const kind = e.dataTransfer.types.includes(MEDIA_TYPE) ? 'media' : e.dataTransfer.types.includes('Files') ? 'files' : e.dataTransfer.types.includes('application/x-passage') ? 'passage' : null
    return kind
  }
  const spot = (e: React.DragEvent) => {
    const t = rowAt(e) ?? tracks.filter((x) => x.kind === 'video').pop()!
    const f = Math.max(0, Math.round(frameAt(e)))
    const list = video().mediaPicked.map(mediaById).filter((m) => !!m)
    const length = Math.max(s.fps, Math.round(list.reduce((n, m) => n + m.duration, 0) * s.fps))
    const pull = video().snapping ? snap([f, f + length], snapPoints(s, [], video().frame), reach) : 0
    return { track: t.id, at: Math.max(0, f + pull), length }
  }
  // What will move along with what is picked.
  const mates = linking ? withLinked(s, picked) : picked
  return (
    <section className="timeline" aria-label="Timeline">
      <Grip name="timeline" label="Height of the timeline" min={170} />
      <Bar />
      <div className="tlrow">
        <div ref={ref} className="tlscroll" data-tool={tool} onScroll={look} onPointerDown={down}
          onDoubleClick={(e) => {
            if ((e.target as Element).closest('.trackhead, .tltop')) return
            // A press is captured by the whole scroller, so what was meant is found by its place.
            const [t, f] = [rowAt(e), Math.floor(frameAt(e))]
            const c = t?.clips.find((x) => f >= x.start && f < endOf(x))
            if (c) { goToClip(c.id); if (t?.kind === 'video' && c.kind !== 'title') put({ page: 'color' }) } else if (t) edit('Close gap', (d) => closeGap(d, t.id, f))
          }}
          onDragOver={(e) => { const kind = incoming(e); if (!kind) return; e.preventDefault(); e.stopPropagation(); if (kind !== 'passage') setDrop(spot(e)) }}
          onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setDrop(null)}
          onDrop={async (e) => {
            const kind = incoming(e)
            if (!kind) return
            e.preventDefault()
            e.stopPropagation()
            const at = spot(e)
            setDrop(null)
            if (kind === 'passage') {
              const t = rowAt(e)
              const f = frameAt(e)
              const near = t?.clips.slice().sort((a, b) => Math.abs(a.start - f) - Math.abs(b.start - f))[0]
              if (near) setTransition(e.dataTransfer.getData('application/x-passage') as 'dissolve', near.id)
            } else if (kind === 'media') addClips(video().mediaPicked.map(mediaById).filter((m) => !!m).map((m) => ({ media: m })), e.ctrlKey || e.metaKey ? 'insert' : 'over', at)
            else await dropFiles(await filesFrom(e.dataTransfer), 'over', at)
          }}>
          <div className="tlcanvas" style={{ width: wide + HEAD }}>
            <div className="tltop"><div className="corner" /><Ruler s={s} zoom={zoom} left={seen[0]} right={seen[1]} /></div>
            {tracks.map((t, i) => (
              <div key={t.id} className="track" data-kind={t.kind} data-first={t.kind === 'audio' && tracks[i - 1]?.kind === 'video'} data-off={!t.on} data-lock={t.lock} style={{ height: heightOf(t) }}>
                <TrackHead track={t} />
                <div className="lanes">
                  {t.clips.filter((c) => endOf(c) * zoom > seen[0] - HEAD && c.start * zoom < seen[1]).map((c) => <ClipBox key={c.id} clip={c} track={t} fps={s.fps} zoom={zoom} left={Math.floor((seen[0] + 200) / 64) * 64} right={Math.ceil(seen[1] / 64) * 64} on={picked.includes(c.id)} mate={mates.includes(c.id)} />)}
                  {t.clips.filter((c) => c.transition && endOf(c) * zoom > seen[0] - HEAD && c.start * zoom < seen[1]).map((c) => <Passage key={c.id} clip={c} track={t} zoom={zoom} on={picked.includes(c.id)} />)}
                  {drop?.track === t.id && <i className="ghost" style={{ left: drop.at * zoom, width: drop.length * zoom }} />}
                </div>
              </div>
            ))}
            <div className="overlay" style={{ left: HEAD }}><Head of="playhead" />{line !== null && <i className="snapline" style={{ left: line * zoom }} />}</div>
            {band && <i className="band" style={{ left: band.x, top: band.y, width: band.w, height: band.h }} />}
          </div>
        </div>
        <Meters />
      </div>
    </section>
  )
}

function Meters() {
  const ref = useRef<HTMLCanvasElement>(null)
  const playing = useVideo((s) => s.playing)
  const gain = useSequence((s) => s.gain)
  useEffect(() => {
    const c = ref.current!
    const ctx = c.getContext('2d')!
    const hold = [-80, -80]
    let on = true
    const paint = () => {
      const now = levels()
      const box = c.getBoundingClientRect()
      if (c.height !== Math.round(box.height)) c.height = Math.max(1, Math.round(box.height))
      ctx.clearRect(0, 0, c.width, c.height)
      const y = (v: number) => c.height * (1 - Math.max(0, Math.min(1, (v + 60) / 60)))
      ;[0, 1].forEach((i) => {
        const v = now?.master[i] ?? -80
        hold[i] = Math.max(v, hold[i] - 0.5)
        ctx.fillStyle = '#2f2f2f'
        ctx.fillRect(i * 9, 0, 7, c.height)
        for (const [from, to, ink] of [[-60, -18, '#6f9a6b'], [-18, -6, '#c9a24a'], [-6, 0, '#c8564e']] as const) {
          if (v <= from) break
          ctx.fillStyle = ink
          ctx.fillRect(i * 9, y(Math.min(v, to)), 7, y(from) - y(Math.min(v, to)))
        }
        if (hold[i] > -60) { ctx.fillStyle = '#ddd'; ctx.fillRect(i * 9, y(hold[i]), 7, 1) }
      })
      if (on && (playing || hold.some((h) => h > -60))) requestAnimationFrame(paint)
    }
    paint()
    return () => { on = false }
  }, [playing])
  return (
    <div className="meters" title="Loudness of the whole timeline, from −60 to 0 dB">
      <canvas ref={ref} width={16} />
      <Num label="Volume of the timeline" value={gain} min={-60} max={12} step={0.1} places={1} onHold={(v) => edit('Volume', (s) => { s.gain = v }, true)} onDone={(v) => edit('Volume', (s) => { s.gain = v })} />
    </div>
  )
}
