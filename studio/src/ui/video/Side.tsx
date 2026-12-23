// The left of the edit: footage, titles and transitions.
import { useMemo, useRef, useState } from 'react'
import { notify } from '../../state/library'
import { addAdjust, addClips, addSolid, addSubtitles, addTitle, removeMedia, setTransition, TITLES } from '../../video/commands'
import { ACCEPT_VIDEO, kindOf, relink, type Picked } from '../../video/media'
import { TRANSITIONS, type Media } from '../../video/model'
import { closeSource, reload, stop } from '../../video/player'
import { SPACES } from '../../video/spaces'
import { addMedia, change, look, put, sequence, useVideo, video } from '../../video/store'
import { timecode } from '../../video/timeline'
import { Icon } from '../bits'
import { askName, Menu } from './controls'
import { urlOf } from './Timeline'

export const MEDIA_TYPE = 'application/x-darkroom-media'

/** Files dropped here, with a way back to each where the browser gives one, and folders opened. */
export async function filesFrom(data: DataTransfer): Promise<Picked[]> {
  const items = [...data.items].filter((i) => i.kind === 'file')
  const got = await Promise.all(items.map(async (i) => {
    const file = i.getAsFile()
    const handle = await (i as unknown as { getAsFileSystemHandle?: () => Promise<FileSystemHandle | null> }).getAsFileSystemHandle?.().catch(() => null)
    if (handle?.kind === 'directory') return walk(handle as FileSystemDirectoryHandle)
    return file ? [{ file, handle: (handle as FileSystemFileHandle) ?? undefined }] : []
  }))
  return got.flat()
}
async function walk(dir: FileSystemDirectoryHandle): Promise<Picked[]> {
  const out: Picked[] = []
  for await (const h of (dir as unknown as { values: () => AsyncIterable<FileSystemHandle> }).values()) {
    if (h.kind === 'directory') out.push(...(await walk(h as FileSystemDirectoryHandle)))
    else { const file = await (h as FileSystemFileHandle).getFile(); if (kindOf(file)) out.push({ file, handle: h as FileSystemFileHandle }) }
  }
  return out.sort((a, b) => a.file.name.localeCompare(b.file.name, undefined, { numeric: true }))
}
/** Asks for files, through the picker that lets the app come back to them where there is one. */
export async function askFiles(many = true): Promise<Picked[]> {
  const picker = (window as unknown as { showOpenFilePicker?: (o: object) => Promise<FileSystemFileHandle[]> }).showOpenFilePicker
  if (picker) {
    const handles = await picker({ multiple: many, id: 'footage' }).catch((e) => { if (e?.name === 'AbortError') return []; throw e })
    return Promise.all(handles.map(async (handle) => ({ handle, file: await handle.getFile() })))
  }
  return new Promise((resolve) => {
    const input = Object.assign(document.createElement('input'), { type: 'file', multiple: many, accept: ACCEPT_VIDEO })
    input.onchange = () => resolve([...(input.files ?? [])].map((file) => ({ file })))
    input.oncancel = () => resolve([])
    input.click()
  })
}

const length = (m: Media) => (m.kind === 'image' ? 'Picture' : timecode(m.duration * 25, 25).slice(0, 8).replace(/^00:/, ''))

function Item({ m, on }: { m: Media; on: boolean }) {
  const strip = useVideo((s) => s.strips[m.id])
  const lost = useVideo((s) => s.offline[m.id])
  const w = 116
  const k = strip ? Math.min(w / strip.w, 65 / strip.h) : 1
  const [at, setAt] = useState(0.15)
  return (
    <button className="media" aria-pressed={on} draggable title={`${m.name}\n${m.width ? `${m.width} × ${m.height}, ${m.fps ? `${m.fps} fps, ` : ''}` : ''}${m.codec}${m.deep ? ', 10-bit' : ''}\nDouble-click to add it at the playhead.`}
      onClick={(e) => {
        const was = video().mediaPicked
        const all = [...document.querySelectorAll<HTMLElement>('.media')].map((x) => x.dataset.id!)
        const next = e.shiftKey && was.length ? all.slice(...[all.indexOf(was[was.length - 1]), all.indexOf(m.id)].sort((a, b) => a - b).map((v, i) => v + i) as [number, number]) : e.ctrlKey || e.metaKey ? (on ? was.filter((x) => x !== m.id) : [...was, m.id]) : [m.id]
        const { source, frame, page } = video()
        // A few are picked to be added together, so nothing is looked at.
        if (next.length !== 1 || lost || page !== 'edit') closeSource()
        else { stop(); put({ source: { id: m.id, from: 0, to: m.duration, back: source?.back ?? frame }, frame: 0 }) }
        put({ mediaPicked: next, picked: [] })
      }}
      onDoubleClick={() => addClips([{ media: m }], 'insert')}
      onDragStart={(e) => {
        if (!on) put({ mediaPicked: [m.id] })
        closeSource()
        e.dataTransfer.setData(MEDIA_TYPE, m.id)
        e.dataTransfer.effectAllowed = 'copy'
      }}
      onPointerMove={(e) => { const b = e.currentTarget.getBoundingClientRect(); setAt((e.clientX - b.left) / b.width) }} onPointerLeave={() => setAt(0.15)} data-id={m.id}>
      <span className="shot">
        {strip && <i style={{ width: strip.w * k, height: strip.h * k, backgroundImage: `url(${urlOf(strip.blob)})`, backgroundSize: `${strip.w * strip.count * k}px ${strip.h * k}px`, backgroundPosition: `${-Math.min(strip.count - 1, Math.floor(at * strip.count)) * strip.w * k}px 0` }} />}
        {m.kind === 'audio' && <Icon size={18} d="M3 7v4M6 4v10M9 6v6M12 3v12M15 7v4" />}
        <em>{lost ? 'Missing' : length(m)}</em>
      </span>
      <b>{m.name}</b>
    </button>
  )
}

function MediaBin() {
  const media = useVideo((s) => s.project!.media)
  const { mediaPicked, source, offline } = useVideo((s) => s)
  const [text, setText] = useState('')
  const [folder, setFolder] = useState('')
  const folders = useMemo(() => [...new Set(media.map((m) => m.folder).filter(Boolean))].sort(), [media])
  const list = media.filter((m) => m.name.toLowerCase().includes(text.toLowerCase()) && (!folder || m.folder === folder))
  const chosen = mediaPicked.map((id) => media.find((m) => m.id === id)).filter((m) => !!m)
  const lost = media.filter((m) => offline[m.id])
  const add = async () => { const files = await askFiles().catch((e) => { notify(String(e.message ?? e)); return [] }); void addMedia(files) }
  const reconnect = async () => {
    for (const m of lost.filter((x) => offline[x.id] === 'permission')) await look(m, true)
    const gone = lost.filter((m) => video().offline[m.id])
    if (gone.length) {
      const files = await askFiles()
      for (const m of gone) { const f = files.find((x) => x.file.name === m.name) ?? (gone.length === 1 && files.length === 1 ? files[0] : undefined); if (f) { await relink(m.id, f); await look(m) } }
      const still = gone.filter((m) => video().offline[m.id]).length
      if (still) notify(`${still} ${still === 1 ? 'file is' : 'files are'} still missing. Files are matched by name.`)
    }
    reload()
  }
  const f = sequence().fps
  const short = (s: number) => timecode(s * f, f).replace(/^00:/, '')
  const part = source && { from: source.from, to: source.to }
  const use = (how: 'insert' | 'over' | 'end' | 'above') => addClips(chosen.map((m) => ({ media: m, ...(chosen.length === 1 && part ? part : {}) })), how)
  const spaceMixed = new Set(chosen.map((m) => m.space)).size > 1
  return (
    <>
      <div className="pad" style={{ paddingBottom: 6 }}>
        <div style={{ display: 'flex', gap: 6 }}>
          <button className="soft" style={{ flex: 1 }} onClick={add}>Add footage</button>
          <Menu label="⋯" title="More">{() => <>
            <button disabled={!chosen.length} onClick={async () => { const name = await askName('Folder for this footage', chosen[0].folder, true); if (name !== null) change('Move to folder', (p) => { for (const m of p.media) if (mediaPicked.includes(m.id)) m.folder = name }) }}>Move to a folder…</button>
            <button disabled={!chosen.length} onClick={() => removeMedia(mediaPicked)}>Remove from project</button>
            <button disabled={!lost.length} onClick={reconnect}>Reconnect missing files</button>
          </>}</Menu>
        </div>
        <label className="search"><Icon size={14}><circle cx="6" cy="6" r="4.500" /><path d="m9.500 9.500 3.500 3.500" /></Icon><input value={text} placeholder={`Search ${media.length} ${media.length === 1 ? 'file' : 'files'}`} aria-label="Search footage" onChange={(e) => setText(e.target.value)} /></label>
        {folders.length > 0 && <div className="chips"><button className="chip" aria-pressed={!folder} onClick={() => setFolder('')}>All</button>{folders.map((x) => <button key={x} className="chip" aria-pressed={folder === x} onClick={() => setFolder(x)}>{x}</button>)}</div>}
        {lost.length > 0 && <button className="soft" onClick={reconnect}>Reconnect {lost.length} missing {lost.length === 1 ? 'file' : 'files'}</button>}
      </div>
      <div className="scroll">
        {list.length ? <div className="bin">{list.map((m) => <Item key={m.id} m={m} on={mediaPicked.includes(m.id)} />)}</div>
          : <p className="pad quiet">{media.length ? 'No footage matches.' : 'Drop video, sound and pictures here, or a whole folder. MP4, MOV, MKV and WebM work, with H.264, AV1 or VP9 inside, and H.265 where the computer can decode it.'}</p>}
      </div>
      {chosen.length > 0 && (
        <div className="under" style={{ paddingTop: 12, borderTop: '1px solid var(--line)' }}>
          {source && <span className="quiet small" style={{ display: 'block', marginBottom: 6 }} title="Go to a frame and press I or O to move either end">{short(source.from)} to {short(source.to)}, set with I and O</span>}
          <div className="uses">
            <button className="soft" title="Everything after the playhead moves along (,)" onClick={() => use('insert')}>Insert</button>
            <button className="soft" title="Replaces what is there (.)" onClick={() => use('over')}>Overwrite</button>
            <button className="soft" title="On a track of its own above" onClick={() => use('above')}>On top</button>
            <button className="soft" title="After the last clip" onClick={() => use('end')}>At end</button>
          </div>
          {chosen.some((m) => m.kind !== 'audio') && (
            <label className="pick flat" style={{ marginTop: 6 }}>
              <span>Recorded as</span><b>{spaceMixed ? 'Several' : SPACES.find((x) => x.id === chosen[0].space)?.name}</b>
              <select aria-label="Recorded as" value={spaceMixed ? '' : chosen[0].space} onChange={(e) => { change('Color encoding', (p) => { for (const m of p.media) if (mediaPicked.includes(m.id)) m.space = e.target.value }); put({}) }}>
                {spaceMixed && <option value="">Several</option>}
                {(['Display', 'Camera log', 'Exchange'] as const).map((g) => <optgroup key={g} label={g}>{SPACES.filter((x) => x.group === g).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</optgroup>)}
              </select>
            </label>
          )}
        </div>
      )}
    </>
  )
}

function Titles() {
  const file = useRef<HTMLInputElement>(null)
  return (
    <div className="scroll">
      <div className="pad">
        {TITLES.map((t) => <button key={t.name} className="row" onClick={() => addTitle(t.title, t.name, t.length)}><span className="grow">{t.name}</span><span className="quiet">{t.note}</span></button>)}
        <button className="row" onClick={() => file.current!.click()}><span className="grow">Subtitles from a file</span><span className="quiet">SRT, VTT</span></button>
        <input ref={file} type="file" accept=".srt,.vtt" hidden onChange={async (e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) addSubtitles(await f.text()) }} />
      </div>
      <div className="pad" style={{ borderTop: '1px solid var(--line)' }}>
        <button className="row" title="Grades and effects on it change everything below it" onClick={() => addAdjust()}><span className="grow">Adjustment</span><span className="quiet">Changes what is under it</span></button>
        <button className="row" onClick={() => addSolid('#000000')}><span className="grow">Black</span></button>
        <button className="row" onClick={() => addSolid('#808080')}><span className="grow">A color</span></button>
      </div>
    </div>
  )
}

function Transitions() {
  const used = useVideo((s) => { const c = s.project!.sequences.find((x) => x.id === s.project!.active)!.tracks.flatMap((t) => t.clips).find((x) => s.picked.includes(x.id) && x.transition); return c?.transition?.kind })
  return (
    <div className="scroll">
      <p className="pad quiet" style={{ paddingBottom: 0 }}>Click one to put it on the cut nearest the playhead, or drag it onto a cut.</p>
      {[...new Set(TRANSITIONS.map(([, , g]) => g))].map((g) => (
        <div key={g} className="pad" style={{ gap: 6, paddingBottom: 4 }}>
          <span className="quiet small">{g}</span>
          <div className="passages">
            {TRANSITIONS.filter(([, , x]) => x === g).map(([id, name]) => (
              <button key={id} aria-pressed={used === id} draggable onDragStart={(e) => { e.dataTransfer.setData('application/x-passage', id); e.dataTransfer.effectAllowed = 'copy' }} onClick={() => { closeSource(); setTransition(id) }}>
                <i className={`pv pv-${id}`} aria-hidden="true"><s /><u /></i>{name}
              </button>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

export function Side() {
  const [tab, setTab] = useState<'media' | 'titles' | 'passages'>('media')
  return (
    <aside className="left" aria-label="Footage, titles and transitions">
      <div className="tabs" role="tablist">
        {([['media', 'Footage'], ['titles', 'Titles'], ['passages', 'Transitions']] as const).map(([id, name]) => <button key={id} role="tab" aria-selected={tab === id} onClick={() => setTab(id)}>{name}</button>)}
      </div>
      {tab === 'media' ? <MediaBin /> : tab === 'titles' ? <Titles /> : <Transitions />}
    </aside>
  )
}
