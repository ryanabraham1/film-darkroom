import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { GROUPS, paste, starting } from '../state/edit'
import { addFiles, notify, openLibrary, photoById, saveAll, update, useLibrary, type Label } from '../state/library'
import { apply, currentEdit, fillPreviews, openPhoto, renderer, session, setSession, useSession, zoomTo, type Tool } from '../state/session'
import { AdjustPanel } from './Adjust'
import { Dialog, Icon } from './bits'
import { ExportDialog } from './ExportDialog'
import { Grading, Left, redo, undo } from './Left'
import { AddButton, Library } from './Library'
import { brush, CropPanel, HealPanel, MasksPanel, removeSpot } from './Tools'
import { another, healing } from '../state/heal'
import { Filmstrip, ViewBar, Viewer } from './Viewer'

/** Video is loaded only when it is opened: many people come only for photos. */
const VideoApp = lazy(() => import('./video/VideoApp').then((m) => ({ default: m.VideoApp })))

function Histogram() {
  const canvas = useRef<HTMLCanvasElement>(null)
  const { histogram, photoId, clipping } = useSession((s) => s)
  const shot = useLibrary((l) => l.photos.find((p) => p.id === photoId)?.shot)
  const total = histogram ? histogram.subarray(768).reduce((a, b) => a + b, 0) : 0
  const edge = (at: number) => !!histogram && [0, 1, 2].some((c) => histogram[c * 256 + at] > total * 0.001)
  useEffect(() => {
    const c = canvas.current!
    const [w, h] = [c.width, c.height]
    const ctx = c.getContext('2d')!
    ctx.clearRect(0, 0, w, h)
    if (!histogram) return
    const values = Array.from(histogram, (v) => Math.sqrt(v))
    const inner = values.filter((_, i) => i < 768 && i % 256 > 2 && i % 256 < 253).sort((a, b) => b - a)
    const top = inner[6] || 1
    ctx.globalCompositeOperation = 'screen'
    ;['#8a3d38', '#3f7a45', '#3a5c9c'].forEach((ink, row) => {
      ctx.fillStyle = ink
      ctx.beginPath()
      ctx.moveTo(0, h)
      for (let i = 0; i < 256; i++) ctx.lineTo((i / 255) * w, h - Math.min(1, values[row * 256 + i] / top) * (h - 6))
      ctx.lineTo(w, h)
      ctx.fill()
    })
  }, [histogram])
  const time = shot && shot.shutter > 0 ? (shot.shutter < 0.4 ? `1/${Math.round(1 / shot.shutter)} s` : `${Number(shot.shutter.toFixed(1))} s`) : ''
  return (
    <div className="histogram">
      <div className="plot">
        <canvas ref={canvas} width={560} height={152} role="img" aria-label="Histogram" />
        <button className="clip" style={{ left: 4 }} data-hit={edge(0)} aria-pressed={clipping} aria-label="Show clipped shadows" title={edge(0) ? 'Some shadows are fully black' : 'No clipped shadows'} onClick={() => setSession({ clipping: !clipping })}><svg width="8" height="8"><path d="M0 8h8L4 0z" fill="currentColor" /></svg></button>
        <button className="clip" style={{ right: 4 }} data-hit={edge(255)} aria-pressed={clipping} aria-label="Show clipped highlights" title={edge(255) ? 'Some highlights are fully white' : 'No clipped highlights'} onClick={() => setSession({ clipping: !clipping })}><svg width="8" height="8"><path d="M0 8h8L4 0z" fill="currentColor" /></svg></button>
      </div>
      <div className="facts" title={[shot?.model, shot?.lens].filter(Boolean).join(', ')}>
        {shot ? <>{shot.iso > 0 && <span>ISO {Math.round(shot.iso)}</span>}{shot.focal > 0 && <span>{Math.round(shot.focal)} mm</span>}{shot.aperture > 0 && <span>f/{Number(shot.aperture.toFixed(1))}</span>}{time && <span>{time}</span>}</> : <span>No camera details</span>}
      </div>
    </div>
  )
}

const TOOLS: [Tool, string, React.ReactNode][] = [
  ['adjust', 'Adjust', <><path d="M2 5h7M13 5h3M2 13h3M9 13h7" /><circle cx="11" cy="5" r="2" /><circle cx="7" cy="13" r="2" /></>],
  ['crop', 'Crop and straighten (R)', <path d="M5 1v12h12M1 5h12v12" />],
  ['heal', 'Heal and clone (Q)', <><rect x="1" y="6" width="16" height="6" rx="3" transform="rotate(-45 9 9)" /><path d="M7.500 9h.01M9 7.500h.01M10.500 9h.01M9 10.500h.01" strokeLinecap="round" /></>],
  ['masks', 'Masks (M)', <><circle cx="9" cy="9" r="3.500" /><circle cx="9" cy="9" r="7.500" strokeDasharray="2.500 2.200" /></>],
]

const pickTool = (tool: Tool) => setSession({ tool: session().tool === tool ? 'adjust' : tool, picking: null, ...(tool === 'crop' ? { zoom: 'fit' as const } : {}) })

function Rail({ onCopy }: { onCopy: () => void }) {
  const { tool, copied, loaded } = useSession((s) => s)
  const reset = () => {
    const photo = photoById(session().photoId)
    if (photo) apply('Reset', starting(photo.raw))
  }
  return (
    <div className="rail" role="toolbar" aria-label="Tools" aria-orientation="vertical">
      {TOOLS.map(([id, name, icon]) => <button key={id} aria-label={name} title={name} aria-pressed={tool === id} disabled={!loaded} onClick={() => pickTool(id)}><Icon>{icon}</Icon></button>)}
      <div style={{ flex: 1 }} />
      <button aria-label="Copy settings" title="Copy settings (Ctrl+Shift+C)" onClick={onCopy}><Icon><rect x="6" y="6" width="10" height="10" rx="1.500" /><path d="M12 3H3.500A1.500 1.500 0 0 0 2 4.500V12" /></Icon></button>
      <button aria-label="Paste settings" title="Paste settings (Ctrl+Shift+V)" disabled={!copied} onClick={pasteHere}><Icon><rect x="3" y="3" width="12" height="13" rx="1.500" /><path d="M6.500 3V1.500h5V3M6 8h6M6 11.500h4" /></Icon></button>
      <button aria-label="Reset" title="Reset everything" disabled={!loaded} onClick={reset}><Icon d="M3 9a6 6 0 1 0 2-4.500M5 1v3.500h3.500" /></button>
    </div>
  )
}

function pasteHere() {
  const { copied, photoId } = session()
  if (copied && photoId) apply('Paste settings', paste(currentEdit(), copied.edit, copied.groups))
}

/** Pastes onto photos in the library, which are not on screen. */
function pasteOnto(ids: string[]) {
  const { copied, photoId } = session()
  if (!copied) return
  for (const id of ids) {
    if (id === photoId) apply('Paste settings', paste(currentEdit(), copied.edit, copied.groups))
    else update(id, (p) => {
      const edit = paste(p.edit, copied.edit, copied.groups)
      const history = [...p.history.slice(0, p.at + 1), { label: 'Paste settings', edit }]
      return { edit, history, at: history.length - 1, stale: true }
    })
  }
}

function CopyDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const [groups, setGroups] = useState(() => session().copied?.groups ?? GROUPS.filter((g) => !g.off).map((g) => g.id))
  const photo = photoById(id)
  if (!photo) return null
  return (
    <Dialog label="Copy settings" onClose={onClose}>
      <form className="box" style={{ width: 380 }} onSubmit={(e) => { e.preventDefault(); setSession({ copied: { edit: photo.edit, groups } }); onClose() }}>
        <h2>Copy settings</h2>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          {GROUPS.map((g) => <label key={g.id} className="check" style={{ color: 'var(--text)' }}><input type="checkbox" checked={groups.includes(g.id)} onChange={(e) => setGroups(e.target.checked ? [...groups, g.id] : groups.filter((x) => x !== g.id))} />{g.label}</label>)}
        </div>
        <div className="end"><button type="button" className="soft" onClick={onClose}>Cancel</button><button className="solid" type="submit" disabled={!groups.length}>Copy</button></div>
      </form>
    </Dialog>
  )
}

const KEYS = [['Library, Develop', 'G, D'], ['Previous or next photo', '← →'], ['Fit or 100%', 'Z, click'], ['Before', '\\'], ['Side by side', 'Y'], ['Crop', 'R'], ['Heal', 'Q'], ['Heal from elsewhere', '/'], ['Masks', 'M'], ['Mask overlay', 'O'], ['Brush size', '[ ]'],
  ['Clipping', 'J'], ['Rate', '1 to 5, 0'], ['Pick, reject, neither', 'P, X, U'], ['Color label', '6 to 9'], ['Undo, redo', 'Ctrl Z, Ctrl Shift Z'], ['Copy, paste settings', 'Ctrl Shift C, V'], ['Export', 'Ctrl E'], ['Move the photo', 'Space and drag'], ['Black and white', 'V']]

function About({ onClose }: { onClose: () => void }) {
  return (
    <Dialog label="Shortcuts and about" onClose={onClose}>
      <div className="box" style={{ width: 620, maxHeight: 'calc(100vh - 48px)', overflowY: 'auto' }}>
        <h2>Shortcuts</h2>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px 32px' }}>{KEYS.map(([what, key]) => <span key={what} style={{ display: 'flex', justifyContent: 'space-between' }}><span className="quiet">{what}</span><span>{key}</span></span>)}</div>
        <h2 style={{ marginTop: 14 }}>About</h2>
        <p className="quiet">Film is simulated by the open-source engine of <a href="https://fotufilm.com" target="_blank" rel="noreferrer">Fotufilm</a> (MUAStudio Inc., Apache-2.0), changed for this app. Its film profiles, and the ones added here from the makers' data sheets, are <a href="https://creativecommons.org/licenses/by-sa/4.0/" target="_blank" rel="noreferrer">CC BY-SA 4.0</a>; Velvia 100 also uses data from <a href="https://github.com/andreavolpato/spektrafilm" target="_blank" rel="noreferrer">spektrafilm</a> by Andrea Volpato. RAW files are read by LibRaw, and video by Mediabunny. The AI tools use MediaPipe, MODNet, EdgeTAM, NAFNet, RNNoise and RMBG-1.4 by BRIA AI, which is for non-commercial use only, all on this computer. This app is not affiliated with Fotufilm, Kodak, Fujifilm, Ilford, Canon or any other maker named here.</p>
        <p><a href="https://github.com/ryanabraham1/film-darkroom" target="_blank" rel="noreferrer">Source code</a> · <a href="licenses/index.html" target="_blank">Licenses</a></p>
        <div className="end"><button className="solid" autoFocus onClick={onClose}>Close</button></div>
      </div>
    </Dialog>
  )
}

function Welcome() {
  return <div className="stage"><div className="center"><div><h2 style={{ fontSize: 18, lineHeight: '24px', color: 'var(--strong)' }}>No photo is open</h2><p className="quiet">Open one from the library, or add a new one.</p><AddButton /></div></div></div>
}

export function App() {
  const { view, photoId, tool, loaded } = useSession((s) => s)
  const notice = useLibrary((l) => l.notice)
  const photo = useLibrary((l) => l.photos.find((p) => p.id === photoId))
  const [chosen, setChosen] = useState<string[]>([])
  const [grading, setGrading] = useState(false)
  const [open, setOpen] = useState<'export' | 'copy' | 'about' | null>(null)
  const [dropping, setDropping] = useState(false)
  const [blocked, setBlocked] = useState<string | null>(null)
  const targets = view === 'library' ? chosen : photoId ? [photoId] : []

  useEffect(() => {
    void openLibrary()
    // The film engine is 7 MB: fetch it while the first photo is being chosen, not when the first film is.
    renderer().then((r) => void r.film().catch((error) => notify(`${error.message} Films will be tried again when one is picked.`)),
      (error) => setBlocked(error.message === 'no-webgpu' ? '' : error.message))
    const loose = (e: Event) => {
      // After a mouse has used them, menus and buttons give the keyboard back to the shortcuts.
      const el = e.target as HTMLElement
      const used = e.type === 'change' ? (el.tagName === 'SELECT' ? el : null) : (e as MouseEvent).detail > 0 ? el.closest<HTMLElement>('button') : null
      // Only from the control itself: a menu or a field it has just opened keeps the keyboard.
      if (used && document.activeElement === used) used.blur()
    }
    addEventListener('change', loose)
    addEventListener('click', loose)
    const away = () => document.visibilityState === 'hidden' && saveAll()
    addEventListener('pagehide', saveAll)
    document.addEventListener('visibilitychange', away)
    return () => {
      removeEventListener('pagehide', saveAll)
      removeEventListener('change', loose)
      removeEventListener('click', loose)
      document.removeEventListener('visibilitychange', away)
    }
  }, [])

  // Coming back from Develop, the photo that was open is the one selected.
  useEffect(() => { if (view === 'library' && photoId && !chosen.includes(photoId)) setChosen([photoId]) }, [view])

  const { saveError, elsewhere } = useLibrary((l) => l)
  const missing = useLibrary((l) => !l.importing && l.photos.some((p) => !p.thumb || (p.stale && p.id !== session().photoId)))
  useEffect(() => { if (missing && view === 'library') void fillPreviews() }, [missing, view])

  useEffect(() => {
    const over = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes('Files')) return
      e.preventDefault()
      setDropping(session().view !== 'video')
    }
    const leave = (e: DragEvent) => !e.relatedTarget && setDropping(false)
    const drop = (e: DragEvent) => {
      if (!e.dataTransfer?.files.length) return
      e.preventDefault()
      setDropping(false)
      if (session().view === 'video') return
      setSession({ view: 'library' })
      void addFiles([...e.dataTransfer.files])
    }
    addEventListener('dragover', over)
    addEventListener('dragleave', leave)
    addEventListener('drop', drop)
    return () => {
      removeEventListener('dragover', over)
      removeEventListener('dragleave', leave)
      removeEventListener('drop', drop)
    }
  }, [])

  useEffect(() => {
    const step = (by: number) => {
      const list = [...document.querySelectorAll<HTMLElement>('.strip button')]
      const i = list.findIndex((b) => b.hasAttribute('aria-current'))
      list[i + by]?.click()
    }
    const key = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement
      const typing = (el.tagName === 'INPUT' && (el as HTMLInputElement).type !== 'range' && (el as HTMLInputElement).type !== 'checkbox') || /TEXTAREA|SELECT/.test(el.tagName)
      if (typing || document.querySelector('dialog[open]')) return
      // Video has keys of its own.
      if (session().view === 'video') return
      const command = e.ctrlKey || e.metaKey
      const k = e.key.toLowerCase()
      const develop = session().view === 'develop'
      const done = () => e.preventDefault()
      if (command) {
        if (k === 'z' && develop) (e.shiftKey ? redo() : undo()), done()
        else if (k === 'y' && develop) redo(), done()
        else if (k === 'c' && e.shiftKey && targets.length) setOpen('copy'), done()
        else if (k === 'v' && e.shiftKey) (develop ? pasteHere() : pasteOnto(targets)), done()
        else if (k === 'e' && targets.length) setOpen('export'), done()
        return
      }
      if (e.altKey) return
      const mark = (patch: Parameters<typeof update>[1]) => targets.forEach((id) => update(id, patch))
      if (/^[0-5]$/.test(k)) mark({ rating: Number(k) })
      else if (/^[6-9]$/.test(k)) mark((p) => { const label = (['red', 'yellow', 'green', 'blue'] as Label[])[Number(k) - 6]; return { label: p.label === label ? '' : label } })
      else if (k === 'p') mark({ flag: 1 })
      else if (k === 'x') mark({ flag: -1 })
      else if (k === 'u') mark({ flag: 0 })
      else if (k === 'g') setSession({ view: 'library' })
      else if (k === 'd') targets.length ? void openPhoto(targets[targets.length - 1]) : setSession({ view: 'develop' })
      else if (k === '?') setOpen('about')
      else if (develop && session().loaded) {
        const s = session()
        if (k === '\\') setSession({ compare: s.compare === 'before' ? 'off' : 'before' })
        else if (k === 'y') setSession({ compare: s.compare === 'split' ? 'off' : 'split' })
        else if (k === 'z') zoomTo(s.zoom === 'fit' ? 1 : 'fit')
        else if (k === 'r') pickTool('crop')
        else if (k === 'q') pickTool('heal')
        else if (k === 'm') pickTool('masks')
        else if (k === 'o') setSession({ overlay: !s.overlay })
        else if (k === 'j') setSession({ clipping: !s.clipping })
        else if (k === 'v') apply('Treatment', { ...currentEdit(), color: { ...currentEdit().color, treatment: currentEdit().color.treatment === 'bw' ? 'color' : 'bw' } })
        else if (k === '[' || k === ']') {
          const by = k === ']' ? 1.15 : 1 / 1.15
          if (s.tool === 'heal') healing.radius = Math.min(0.15, Math.max(0.002, healing.radius * by))
          else brush.size = Math.min(0.4, Math.max(0.002, brush.size * by))
          setSession({ part: s.part })
        } else if (k === 'escape') s.picking ? setSession({ picking: null }) : setSession({ tool: 'adjust' })
        else if (k === 'enter' && s.tool === 'crop' && el.tagName !== 'BUTTON') setSession({ tool: 'adjust' })
        else if (k === '/' && s.tool === 'heal') another()
        else if ((k === 'delete' || k === 'backspace') && s.tool === 'heal') removeSpot()
        else if ((k === 'arrowleft' || k === 'arrowright') && el.tagName !== 'INPUT') step(k === 'arrowleft' ? -1 : 1)
        else return
      } else if (develop && (k === 'arrowleft' || k === 'arrowright')) step(k === 'arrowleft' ? -1 : 1)
      else return
      done()
    }
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  })

  if (elsewhere)
    return (
      <div className="app"><div className="empty"><div role="alert">
        <h2>Darkroom is open in another tab</h2>
        <p className="quiet">Two tabs would overwrite each other's edits, so only one can be used at a time. Your work there is saved first.</p>
        <button className="solid" onClick={() => void openLibrary(true)}>Use it here</button>
      </div></div></div>
    )
  if (blocked !== null)
    return (
      <div className="app"><div className="empty"><div role="alert">
        <h2>{blocked ? 'The graphics device could not be started' : 'This browser has no WebGPU'}</h2>
        <p className="quiet">{blocked || 'Film is simulated on the graphics card, through WebGPU. Use a current Chrome or Edge on Windows, macOS or Linux, or Safari 26 on macOS. On Linux, Chrome may need chrome://flags/#enable-unsafe-webgpu turned on.'}</p>
      </div></div></div>
    )
  const edited = photo && photo.history.length > 1 && photo.at > 0
  return (
    <div className="app">
      <header className="top">
        <h1>Darkroom</h1>
        <nav aria-label="Workspace">
          <button className="tab" aria-current={view === 'library' ? 'page' : undefined} onClick={() => setSession({ view: 'library' })}>Library</button>
          <button className="tab" aria-current={view === 'develop' ? 'page' : undefined} onClick={() => (chosen.length && !photoId ? void openPhoto(chosen[chosen.length - 1]) : setSession({ view: 'develop' }))}>Develop</button>
          <button className="tab" aria-current={view === 'video' ? 'page' : undefined} onClick={() => setSession({ view: 'video' })}>Video</button>
        </nav>
        <div className="file">{view === 'develop' && photo && <><b>{photo.name}</b>{edited && <span>Edited</span>}</>}</div>
        <button className="icon plain" aria-label="Shortcuts and about" title="Shortcuts and about (?)" onClick={() => setOpen('about')}><Icon size={16}><circle cx="8" cy="8" r="6.500" /><path d="M6 6.300a2 2 0 1 1 2.900 1.800c-.6.3-.9.700-.9 1.400M8 11.400v.1" /></Icon></button>
        {view === 'develop' && <span style={{ display: 'flex' }}>
          <button className="icon" aria-label="Undo" disabled={!photo || photo.at === 0} onClick={undo}><Icon size={16} d="M6 3 3 6l3 3M3 6h6a4 4 0 0 1 0 8H7" /></button>
          <button className="icon" aria-label="Redo" disabled={!photo || photo.at >= photo.history.length - 1} onClick={redo}><Icon size={16} d="m10 3 3 3-3 3M13 6H7a4 4 0 0 0 0 8h2" /></button>
        </span>}
        {view !== 'video' && <button className="solid" disabled={!targets.length} onClick={() => setOpen('export')}>Export</button>}
      </header>
      {view === 'video' ? <Suspense fallback={<div className="empty"><p className="quiet">Opening video…</p></div>}><VideoApp /></Suspense> : view === 'library' ? <Library chosen={chosen} onChoose={setChosen} /> : (
        <div className="body">
          {tool === 'adjust' && (grading ? <Grading onClose={() => setGrading(false)} /> : <Left />)}
          <main className="main">
            {photoId ? <Viewer /> : <Welcome />}
            <ViewBar />
            <Filmstrip />
          </main>
          <aside className="right" aria-label="Adjustments">
            <div className="col">
              <Histogram />
              {!loaded ? <div className="pad quiet">{photoId ? 'The settings appear once the photo is open.' : ''}</div>
                : tool === 'crop' ? <CropPanel /> : tool === 'heal' ? <HealPanel /> : tool === 'masks' ? <MasksPanel /> : <AdjustPanel onGrade={() => setGrading(!grading)} />}
            </div>
            <Rail onCopy={() => photoId && setOpen('copy')} />
          </aside>
        </div>
      )}
      {open === 'export' && <ExportDialog ids={targets} onClose={() => setOpen(null)} />}
      {open === 'copy' && targets.length > 0 && <CopyDialog id={targets[targets.length - 1]} onClose={() => setOpen(null)} />}
      {open === 'about' && <About onClose={() => setOpen(null)} />}
      {saveError && <div className="notice" role="alert" style={{ bottom: 'auto', top: 60 }}>Your latest changes are not saved yet: {saveError} Trying again. Keep this tab open.</div>}
      {notice && <div className="notice" role="status">{notice}</div>}
      {dropping && <div className="drop">Drop to add photos</div>}
    </div>
  )
}
