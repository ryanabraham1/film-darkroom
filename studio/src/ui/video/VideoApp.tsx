// Video in Darkroom: its projects, its three pages, and the keys that work in all of them.
import { useEffect, useState } from 'react'
import * as db from '../../state/db'
import { notify } from '../../state/library'
import { addMarker, addNode, addSequence, copyGrade, copyPicked, cutHere, deletePicked, duplicate, goToClip, grabStill, linkPicked, liftRange, mark, nudge, openSequence, pasteClips, pasteGrade, addClips, removeNode, removeSequence, setTransition, stepClip, trimHere, addVersion } from '../../video/commands'
import { revive, type Project } from '../../video/model'
import { closePlayer, closeSource, hop, lastFrame, seek, shuttle, snapshotUrl, stop, toggle } from '../../video/player'
import { addLuts, change, currentClip, currentNode, deleteProject, editGraph, flush, leaveProject, letGo, mediaById, openProject, openVideo, put, redo, sequence, setCover, startProject, undo, useSequence, useVideo, video, addMedia, type Page } from '../../video/store'
import { guessSpace } from '../../video/spaces'
import { sequenceEnd } from '../../video/timeline'
import { Dialog, Icon } from '../bits'
import { askName, Menu, Naming } from './controls'
import { ExportSettings } from './ExportPage'
import { Inspector } from './Inspector'
import { Looks } from './Looks'
import { Monitor, Transport } from './Monitor'
import { Nodes } from './Nodes'
import { filesFrom, Side } from './Side'
import { fitAll, Timeline, urlOf, zoomTo } from './Timeline'
import { GradeTools } from './Tools'
import './video.css'

function Projects() {
  const { projects, ready } = useVideo((s) => s)
  const [asking, setAsking] = useState<string | null>(null)
  const bring = async (file: File) => {
    try {
      const { project } = JSON.parse(await file.text()) as { project: Project }
      const fresh = { ...revive(project), id: crypto.randomUUID() }
      await db.write('settings', `video:project:${fresh.id}`, fresh)
      const list = [{ id: fresh.id, name: fresh.name, changed: Date.now(), thumb: null }, ...video().projects]
      await db.write('settings', 'video:projects', list)
      put({ projects: list })
      await openProject(fresh.id)
    } catch { notify('That file is not a Darkroom video project.') }
  }
  const gone = projects.find((p) => p.id === asking)
  return (
    <div className="library projects">
      <div className="filters"><h2>Video projects</h2><i style={{ flex: 1 }} />
        <label className="plain" style={{ cursor: 'pointer' }}>Open a project file<input type="file" accept=".json" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void bring(f) }} /></label>
        <button className="soft" onClick={() => void startProject(`Project ${projects.length + 1}`)}>New project</button></div>
      {!ready ? null : !projects.length ? (
        <div className="empty"><div>
          <h2>Edit and grade video</h2>
          <p className="quiet">Cut footage on a timeline, grade it with nodes, wheels and curves, put it on any of the films from Develop, and export it. Everything stays on this computer.</p>
          <button className="solid" onClick={() => void startProject('Project 1')}>Start a project</button>
        </div></div>
      ) : (
        <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))' }}>
          {[...projects].sort((a, b) => b.changed - a.changed).map((p) => (
            <div key={p.id} className="photo">
              <button className="frame" style={{ aspectRatio: '16 / 9' }} onClick={() => void openProject(p.id)} aria-label={`Open ${p.name}`}>{p.thumb ? <img src={urlOf(p.thumb)} alt="" /> : <Icon size={24}><rect x="3" y="6" width="18" height="12" rx="1.500" /><path d="M7 6v12M17 6v12M3 10h4M3 14h4M17 10h4M17 14h4" /></Icon>}</button>
              <div className="meta"><span className="names"><span>{p.name}</span><span className="quiet small">{new Date(p.changed).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })}</span></span><button className="plain" onClick={() => setAsking(p.id)}>Delete</button></div>
            </div>
          ))}
        </div>
      )}
      {gone && (
        <Dialog label="Delete project" onClose={() => setAsking(null)}>
          <div className="box" style={{ width: 400 }}><h2>Delete {gone.name}?</h2><p className="quiet">Its timelines and grades are deleted, and any copies of footage kept in the browser. Your own files are not touched. This cannot be undone.</p>
            <div className="end"><button className="soft" onClick={() => setAsking(null)}>Keep it</button><button className="solid" onClick={() => { setAsking(null); void deleteProject(gone.id) }}>Delete project</button></div></div>
        </Dialog>
      )}
    </div>
  )
}

/** The clips of the timeline in a row, to go from one to the next while grading. */
function ClipRow() {
  const s = useSequence((x) => x)
  const now = useVideo((v) => currentClip(v)?.id)
  const strips = useVideo((v) => v.strips)
  const picked = useVideo((v) => v.picked)
  const [pick, setPick] = useState<string[]>([])
  useEffect(() => { document.querySelector('.cliprow [aria-current]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }) }, [now])
  const clips = s.tracks.filter((t) => t.kind === 'video').flatMap((t) => t.clips.map((c) => ({ c, t }))).filter(({ c }) => c.kind !== 'solid').sort((a, b) => a.c.start - b.c.start)
  // A clip picked together with its own sound is still one clip.
  const several = clips.filter(({ c }) => picked.includes(c.id)).length > 1
  return (
    <div className="cliprow">
      {clips.map(({ c, t }, i) => {
        const strip = c.media ? strips[c.media] : undefined
        const m = mediaById(c.media)
        const n = strip && m ? Math.min(strip.count - 1, Math.max(0, Math.floor(((c.in + c.length / 3) / s.fps / Math.max(m.duration, 0.01)) * strip.count))) : 0
        const graph = c.versions[c.version]?.graph
        return (
          <button key={c.id} aria-current={c.id === now || undefined} data-picked={several && picked.includes(c.id)} title={`${c.name}. Ctrl-click picks several, to paste a grade onto.`} onClick={(e) => {
            if (e.ctrlKey || e.metaKey) { const next = pick.includes(c.id) ? pick.filter((x) => x !== c.id) : [...(pick.length ? pick : now ? [now] : []), c.id]; setPick(next); put({ picked: next }) } else { setPick([]); goToClip(c.id) }
          }}>
            <i style={strip ? { width: strip.w, height: strip.h, backgroundImage: `url(${urlOf(strip.blob)})`, backgroundPosition: `${-n * strip.w}px 0`, backgroundSize: `${strip.w * strip.count}px ${strip.h}px` } : { width: 88, height: 54 }}>{c.kind === 'adjust' ? 'Adjustment' : c.kind === 'title' ? 'Title' : ''}</i>
            <span className="quiet">{i + 1}{t.name !== 'V1' && ` ${t.name}`}{graph && (graph.nodes.length > 1 || graph.nodes.some((x) => x.film.id || x.lut)) && <b className="dot" />}</span>
          </button>
        )
      })}
    </div>
  )
}
/** Where the playhead is within the whole, under the picture. */
function Scrub() {
  const s = useSequence((x) => x)
  const frame = useVideo((v) => v.frame)
  const end = Math.max(1, sequenceEnd(s))
  return (
    <div className="scrub">
      {s.tracks.filter((t) => t.kind === 'video').flatMap((t) => t.clips.map((c) => <i key={c.id} style={{ left: `${(c.start / end) * 100}%`, width: `${(c.length / end) * 100}%` }} />))}
      <input type="range" min={0} max={end - 1} value={Math.min(frame, end - 1)} aria-label="Playhead" onChange={(e) => seek(Number(e.target.value))} />
    </div>
  )
}

function Jobs() {
  const jobs = useVideo((s) => s.jobs)
  if (!jobs.length) return null
  return <div className="jobs" role="status">{jobs.map((j) => <div key={j.id}><span className="grow">{j.label}<span className="quiet small">{j.note || `${Math.round(j.done * 100)}%`}</span></span><span className="progress"><i style={{ width: `${j.done * 100}%` }} /></span><button className="plain" onClick={j.stop}>Stop</button></div>)}</div>
}

const KEYS: [string, [string, string][]][] = [
  ['Playing', [['Play or pause', 'Space'], ['Back, stop, forward', 'J K L'], ['One frame', '← →'], ['One second', 'Shift ← →'], ['Previous or next cut', '↑ ↓'], ['Start, end', 'Home, End'], ['Mark in, out, neither', 'I, O, Alt X']]],
  ['Cutting', [['Select', 'A'], ['Blade', 'B'], ['Cut at playhead', 'Ctrl B'], ['Trim start or end to playhead', 'Q, W'], ['Close up as you trim', 'T'], ['Move a cut', 'R'], ['Slip, slide', 'Y, U'], ['Delete, and close up', 'Del, Shift Del'], ['Insert, overwrite', ', and .'], ['Take out marked range, and close up', "; and '"], ['Transition at the nearest cut', 'D'], ['Nudge', 'Alt ← →'], ['Link picture and sound', 'Alt L'], ['Snap', 'N'], ['Marker', 'M'], ['Zoom, fit', 'Ctrl + −, Shift Z']]],
  ['Color', [['Next or previous clip', 'Shift ↑ ↓'], ['Add node after', 'Alt S'], ['Side by side, layer, outside', 'Alt P, L, O'], ['Node on or off', 'Ctrl D'], ['Before', '\\'], ['Show selection', 'Shift H'], ['Keep a still', 'Alt G'], ['New version', 'Alt V'], ['Delete node', 'Del'], ['Copy or paste grade', 'Ctrl C, V']]],
  ['Everywhere', [['Edit, Color, Export', '1 2 3'], ['Undo, redo', 'Ctrl Z, Shift Z'], ['Copy, cut, paste', 'Ctrl C, X, V'], ['Paste and make room', 'Ctrl Shift V']]],
]
function Help({ onClose }: { onClose: () => void }) {
  return (
    <Dialog label="Video shortcuts" onClose={onClose}>
      <div className="box" style={{ width: 760, maxHeight: 'calc(100vh - 48px)', overflowY: 'auto' }}>
        <h2>Video shortcuts</h2>
        <div style={{ columns: 2, columnGap: 40 }}>{KEYS.map(([group, list]) => <div key={group} style={{ breakInside: 'avoid', marginBottom: 14 }}><b style={{ fontWeight: 600 }}>{group}</b>{list.map(([what, key]) => <span key={what} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '3px 0' }}><span className="quiet">{what}</span><span>{key}</span></span>)}</div>)}</div>
        <div className="end"><button className="solid" autoFocus onClick={onClose}>Close</button></div>
      </div>
    </Dialog>
  )
}

/** What works while footage is looked at by itself. Anything else goes back to the timeline first. */
const LOOKING = new Set([' ', 'j', 'k', 'l', 'arrowleft', 'arrowright', 'arrowup', 'arrowdown', 'home', 'end', 'i', 'o', 'x', ',', '.', 'escape', '?', 'shift', 'control', 'alt', 'meta'])

function keys(e: KeyboardEvent, help: () => void) {
  const el = e.target as HTMLElement
  const typing = (el.tagName === 'INPUT' && !['range', 'checkbox', 'color'].includes((el as HTMLInputElement).type)) || /TEXTAREA|SELECT/.test(el.tagName)
  if (e.defaultPrevented || typing || document.querySelector('dialog[open]') || !video().project) return
  const { shiftKey: shift, altKey: alt } = e
  // Alt with a letter types a sign on a Mac, so there the key itself is read.
  const k = alt && /^Key[A-Z]$/.test(e.code) && !/^[a-z]$/i.test(e.key) ? e.code[3].toLowerCase() : e.key.toLowerCase()
  const command = e.ctrlKey || e.metaKey
  const color = video().page === 'color'
  const cutting = video().page === 'edit'
  if (command && alt) return
  // A button, box or slider that was reached with the keyboard keeps the keys that work it.
  if (k === ' ' && el.matches(':is(button, [role=button], [type=checkbox]):focus-visible')) return
  if (k.startsWith('arrow') && el.tagName === 'INPUT') return
  if (video().source && !LOOKING.has(k)) closeSource()
  const v = video()
  const fps = Math.round(sequence().fps)
  type Acts = Record<string, (() => void) | undefined>
  const everywhere: Acts = command ? { z: shift ? redo : undo, y: redo, l: () => put({ loop: !v.loop }), s: () => void flush() }
    : alt ? { x: () => mark('none') }
    : {
      ' ': toggle, j: () => shuttle(-1), k: stop, l: () => shuttle(1), arrowleft: () => seek(v.frame - (shift ? fps : 1)), arrowright: () => seek(v.frame + (shift ? fps : 1)),
      arrowup: () => (shift ? stepClip(-1) : hop(-1)), arrowdown: () => (shift ? stepClip(1) : hop(1)), home: () => seek(0), end: () => seek(lastFrame()),
      i: () => mark('in'), o: () => mark('out'), m: () => addMarker(), '?': help,
      '\\': () => put({ compare: v.compare ? null : { with: 'ungraded', split: 0.5, way: 0, image: null } }),
      escape: () => (v.picking ? put({ picking: null }) : v.compare ? put({ compare: null }) : v.source ? closeSource() : put({ picked: [], tool: 'select' })),
      '1': () => put({ page: 'edit' }), '2': () => put({ page: 'color' }), '3': () => put({ page: 'export' }),
    }
  const all = () => put({ picked: sequence().tracks.flatMap((t) => t.clips.map((c) => c.id)) })
  const onColor: Acts = command ? { c: copyGrade, v: pasteGrade, a: all, d: () => { const id = currentNode()?.id; editGraph('Node on or off', (g) => { const n = g.nodes.find((x) => x.id === id); if (n) n.on = !n.on }) } }
    : alt ? { s: () => addNode('after'), p: () => addNode('beside'), l: () => addNode('layer'), o: () => addNode('outside'), g: () => void grabStill(), v: addVersion }
    : { h: shift ? () => put({ showKey: !v.showKey }) : undefined, delete: () => removeNode() }
  const onEdit: Acts = command ? {
      b: cutHere, c: () => copyPicked(), x: () => copyPicked(true), v: () => pasteClips(shift), d: duplicate, a: all,
      '=': () => zoomTo(v.zoom * 1.4), '+': () => zoomTo(v.zoom * 1.4), '-': () => zoomTo(v.zoom / 1.4),
    }
    : alt ? { l: linkPicked, arrowleft: () => nudge(shift ? -fps : -1), arrowright: () => nudge(shift ? fps : 1) }
    : {
      a: () => put({ tool: 'select' }), b: () => put({ tool: 'blade' }), t: () => put({ tool: 'ripple' }), r: () => put({ tool: 'roll' }), y: () => put({ tool: 'slip' }), u: () => put({ tool: 'slide' }),
      q: () => trimHere('head'), w: () => trimHere('tail'), d: () => setTransition('dissolve'), n: () => put({ snapping: !v.snapping }), z: shift ? fitAll : undefined,
      ';': () => liftRange(false), "'": () => liftRange(true),
      ',': () => use('insert'), '.': () => use('over'), delete: () => deletePicked(shift), backspace: () => deletePicked(shift),
    }
  const act = (cutting ? onEdit[k] : color ? onColor[k] : undefined) ?? everywhere[k]
  if (!act) return
  act()
  e.preventDefault()
}
function use(how: 'insert' | 'over') {
  const { source, mediaPicked } = video()
  const media = mediaPicked.map(mediaById).filter((m) => !!m)
  if (media.length) addClips(media.map((m) => ({ media: m, ...(source?.id === m.id && media.length === 1 ? { from: source.from, to: source.to } : {}) })), how)
}

export function VideoApp() {
  const project = useVideo((s) => s.project)
  const page = useVideo((s) => s.page)
  const saveError = useVideo((s) => s.saveError)
  const [help, setHelp] = useState(false)
  useEffect(() => {
    void openVideo()
    const away = () => { if (document.visibilityState === 'hidden') void flush() }
    const leave = (e: BeforeUnloadEvent) => { void flush(); if (video().jobs.some((j) => /^(Export|Cut|Denois)/.test(j.label))) e.preventDefault() }
    document.addEventListener('visibilitychange', away)
    addEventListener('beforeunload', leave)
    return () => { document.removeEventListener('visibilitychange', away); removeEventListener('beforeunload', leave); void flush(); closePlayer() }
  }, [])
  useEffect(() => {
    const down = (e: KeyboardEvent) => keys(e, () => setHelp(true))
    addEventListener('keydown', down)
    return () => removeEventListener('keydown', down)
  }, [])
  // A project's picture in the list is what was last on screen in it.
  useEffect(() => {
    if (!project) return
    const timer = setInterval(async () => { if (video().playing || !sequence().tracks.some((t) => t.clips.length)) return; const c = await snapshotUrl({ width: 480 }).catch(() => null); if (c) void setCover(c) }, 45000)
    return () => clearInterval(timer)
  }, [project?.id])
  if (!project) return <><Projects /><Jobs /></>
  const go = (p: Page) => { closeSource(); put({ page: p, picking: null, compare: null, showKey: false }) }
  return (
    <div className="video" data-page={page}
      onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); e.stopPropagation() } }}
      onDrop={async (e) => {
        if (!e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        e.stopPropagation()
        const files = await filesFrom(e.dataTransfer)
        const luts = files.filter((f) => /\.cube$/i.test(f.file.name))
        if (luts.length) void addLuts(luts.map((f) => ({ file: f.file, folder: '' })), guessSpace)
        void addMedia(files.filter((f) => !luts.includes(f)))
      }}>
      <div className="videobar">
        <span>
          <button className="plain" onClick={async () => { stop(); const c = await snapshotUrl({ width: 480 }).catch(() => null); if (c) await setCover(c); void leaveProject() }}>Projects</button>
          <input className="projectname" value={project.name} aria-label="Project name" onChange={(e) => change('Name project', (p) => { p.name = e.target.value }, true)} onBlur={letGo} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />
          <Menu className="chip" label={project.sequences.find((s) => s.id === project.active)?.name} title="Timeline">{() => <>
            {project.sequences.map((s) => <button key={s.id} role="menuitemradio" aria-checked={s.id === project.active} onClick={() => openSequence(s.id)}>{s.name}</button>)}
            <hr /><button onClick={() => addSequence(false)}>New timeline</button><button onClick={() => addSequence(true)}>Copy this timeline</button>
            <button onClick={async () => { const s = sequence(); const name = await askName('Name of the timeline', s.name); if (name) change('Name timeline', (p) => { const x = p.sequences.find((y) => y.id === s.id); if (x) x.name = name }) }}>Rename</button>
            <button disabled={project.sequences.length < 2} onClick={removeSequence}>Delete</button>
          </>}</Menu>
        </span>
        <nav aria-label="Page" className="pages">{([['edit', 'Edit'], ['color', 'Color'], ['export', 'Export']] as const).map(([id, name]) => <button key={id} aria-current={page === id ? 'page' : undefined} onClick={() => go(id)}>{name}</button>)}</nav>
        <span style={{ justifyContent: 'flex-end', gap: 0 }}>
          <History />
          <button className="icon plain" aria-label="Video shortcuts" title="Video shortcuts (?)" onClick={() => setHelp(true)}><Icon size={16}><rect x="1.500" y="4" width="13" height="8.500" rx="1.500" /><path d="M4 7h.01M6.700 7h.01M9.400 7h.01M12 7h.01M5 10h6" strokeLinecap="round" /></Icon></button>
        </span>
      </div>
      <div className="body">
        {page === 'edit' ? <Side /> : page === 'color' ? <Looks /> : null}
        <main className="main"><Monitor />{page !== 'edit' && <Scrub />}<Transport />{page === 'color' && <><ClipRow /><Nodes /></>}</main>
        {page === 'edit' ? <Inspector /> : page === 'color' ? <GradeTools /> : <ExportSettings />}
      </div>
      {page === 'edit' && <Timeline />}
      <Jobs />
      <Naming />
      {saveError && <div className="notice" role="alert" style={{ bottom: 'auto', top: 60 }}>Your latest changes are not saved yet: {saveError} Trying again. Keep this tab open.</div>}
      {help && <Help onClose={() => setHelp(false)} />}
    </div>
  )
}
function History() {
  const past = useVideo((s) => s.past)
  const future = useVideo((s) => s.future)
  return <>
    <button className="icon" aria-label="Undo" title={past.length ? `Undo: ${past[past.length - 1].label} (Ctrl+Z)` : 'Undo'} disabled={!past.length} onClick={undo}><Icon size={16} d="M6 3 3 6l3 3M3 6h6a4 4 0 0 1 0 8H7" /></button>
    <button className="icon" aria-label="Redo" title={future.length ? `Redo: ${future[0].label} (Ctrl+Shift+Z)` : 'Redo'} disabled={!future.length} onClick={redo}><Icon size={16} d="m10 3 3 3-3 3M13 6H7a4 4 0 0 0 0 8h2" /></button>
  </>
}
