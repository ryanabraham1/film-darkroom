// The left of Color: films, LUTs and stills, each shown on the frame in hand.
import { useEffect, useMemo, useRef, useState } from 'react'
import * as db from '../../state/db'
import { FILMS, usualMedium, mediumName, type FilmInfo } from '../../state/films'
import { notify } from '../../state/library'
import { matchTo } from '../../video/analysis'
import { giveGrade, grabStill, pickedPictures, useLook } from '../../video/commands'
import { exportFilmLuts, exportLut } from '../../video/export'
import { graphOf, IN, OUT, newNode, type Still, type Version } from '../../video/model'
import { snapshot, studio, survey } from '../../video/player'
import { guessSpace, SPACES } from '../../video/spaces'
import { addLuts, change, currentClip, currentGraph, keepLuts, put, useVideo, video, type LutFile } from '../../video/store'
import { Dialog, Icon, Pick } from '../bits'
import { askName, Menu } from './controls'
import { Scopes } from './Scopes'
import { urlOf } from './Timeline'

/** Draws a list of looks on the current frame, one after another, those on screen first. Newer work replaces older. */
let batch = 0
const drawn = new Map<string, string>()
function useThumbs(ids: string[], make: (id: string) => Version | null, seed: string) {
  const [, again] = useState(0)
  const seen = useRef(new Set<string>())
  const refs = useRef(new Map<string, HTMLElement>())
  useEffect(() => {
    const mine = ++batch
    const watch = new IntersectionObserver((list) => { for (const e of list) { const id = (e.target as HTMLElement).dataset.look!; if (e.isIntersecting) seen.current.add(id); else seen.current.delete(id) } })
    refs.current.forEach((el) => watch.observe(el))
    const timer = setTimeout(async () => {
      const clip = currentClip()
      if (!clip || video().playing) return
      const left = new Set(ids.filter((id) => !drawn.has(`${seed} ${id}`)))
      while (left.size && mine === batch && !(await studio()).gpu.lost) {
        const id = [...left].find((x) => seen.current.has(x))
        if (!id) { await new Promise((r) => setTimeout(r, 200)); continue }
        left.delete(id)
        const version = make(id)
        if (!version) continue
        try {
          // Developed beforehand, a film does not hold up the picture, which waits its turn with every snapshot.
          for (const n of version.graph.nodes) if (n.film.id && n.filmMode === 'lut') await (await studio()).filmCube(n.film)
          if (mine !== batch) return
          const image = await snapshot({ width: 220, clip: clip.id, version })
          if (!image) return
          const c = new OffscreenCanvas(image.width, image.height)
          c.getContext('2d')!.putImageData(image, 0, 0)
          const url = URL.createObjectURL(await c.convertToBlob({ type: 'image/jpeg', quality: 0.85 }))
          drawn.set(`${seed} ${id}`, url)
          if (drawn.size > 400) { const [k, u] = drawn.entries().next().value!; URL.revokeObjectURL(u); drawn.delete(k) }
          again((n) => n + 1)
        } catch (error) { console.warn(error) }
      }
    }, 250)
    return () => { batch++; clearTimeout(timer); watch.disconnect() }
  }, [seed, ids.join()])
  return {
    url: (id: string) => drawn.get(`${seed} ${id}`),
    ref: (id: string) => (el: HTMLElement | null) => { if (el) refs.current.set(id, el); else refs.current.delete(id) },
  }
}
/** The clip's grade with a look standing in for the one it has. */
function withLook(look: { film?: string; lut?: string }): Version | null {
  const clip = currentClip()
  if (!clip) return null
  const g = graphOf(clip)
  const nodes = g.nodes.map((n) => (look.film ? { ...n, film: { ...n.film, id: null } } : { ...n, lut: null }))
  const last = g.edges.find((e) => e.to === OUT && !e.key)?.from ?? IN
  const node = newNode('', look.film ? { film: { ...newNode().film, id: look.film } } : { lut: look.lut })
  return { id: 'look', name: '', graph: { nodes: [...nodes, node], edges: [...g.edges.filter((e) => !(e.to === OUT)), { from: last, to: node.id, slot: 0, key: false }, { from: node.id, to: OUT, slot: 0, key: false }] } }
}
/** Changes when the frame, or what is done to it before a look, does. */
function useSeed(kind: 'film' | 'lut') {
  return useVideo((s) => {
    const clip = currentClip(s)
    if (!clip) return ''
    const g = graphOf(clip)
    return `${kind} ${clip.id} ${Math.floor(s.playing ? -1 : s.frame)} ${hash(JSON.stringify([clip.space, s.project!.media.find((m) => m.id === clip.media)?.space, g.nodes.map(({ id: _i, x: _x, y: _y, name: _n, film, lut, ...n }) => [n, kind === 'film' ? lut : film])]))}`
  })
}
const hash = (t: string) => { let h = 5381; for (let i = 0; i < t.length; i++) h = ((h * 33) ^ t.charCodeAt(i)) >>> 0; return h.toString(36) }

const KINDS = [['all', 'All'], ['cine', 'Cinema'], ['color', 'Color'], ['slide', 'Slide'], ['bw', 'B&W']] as const
function Films() {
  const [text, setText] = useState('')
  const [kind, setKind] = useState<(typeof KINDS)[number][0]>('all')
  const [exporting, setExporting] = useState(false)
  const now = useVideo((s) => currentGraph(s)?.nodes.find((n) => n.film.id)?.film.id)
  const has = useVideo((s) => !!currentClip(s))
  const films = useMemo(() => FILMS.filter((f) => (kind === 'all' || f.kind === kind) && `${f.name} ${f.maker}`.toLowerCase().includes(text.toLowerCase())), [text, kind])
  const seed = useSeed('film')
  const { url, ref } = useThumbs(films.map((f) => f.id), (id) => withLook({ film: id }), seed)
  const card = (f: FilmInfo) => (
    <button key={f.id} ref={ref(f.id)} data-look={f.id} className="film" aria-pressed={now === f.id} title={`${f.name}, ISO ${f.iso}, on ${mediumName(usualMedium(f))}`} onClick={() => { useLook({ film: now === f.id ? null : f.id }); put({ panel: 'film' }) }}>
      <span className="shot" style={{ aspectRatio: '16 / 9', backgroundImage: url(f.id) ? `url(${url(f.id)})` : undefined }} />
      <span style={{ minWidth: 0 }}><b>{f.name}</b><span className="quiet small">{f.maker}</span></span>
    </button>
  )
  return (
    <>
      <div className="pad" style={{ paddingBottom: 6 }}>
        <label className="search"><Icon size={14}><circle cx="6" cy="6" r="4.500" /><path d="m9.500 9.500 3.500 3.500" /></Icon><input value={text} placeholder={`Search ${FILMS.length} films`} aria-label="Search films" onChange={(e) => setText(e.target.value)} /></label>
        <div className="chips tight">{KINDS.map(([id, name]) => <button key={id} className="chip" aria-pressed={kind === id} onClick={() => setKind(id)}>{name}</button>)}</div>
      </div>
      <div className="scroll sheet">{has ? films.map(card) : <p className="quiet" style={{ gridColumn: '1 / 3' }}>Put the playhead on a clip to see it on every film.</p>}</div>
      <div className="under" style={{ paddingTop: 10, borderTop: '1px solid var(--line)' }}><button className="soft" onClick={() => setExporting(true)}>Save films as LUTs</button></div>
      {exporting && <FilmLuts onClose={() => setExporting(false)} />}
    </>
  )
}
function FilmLuts({ onClose }: { onClose: () => void }) {
  const [from, setFrom] = useState(currentClip()?.space ?? video().project?.media.find((m) => m.id === currentClip()?.media)?.space ?? 'rec709')
  const [size, setSize] = useState('33')
  return (
    <Dialog label="Save films as LUTs" onClose={onClose}>
      <form className="box" style={{ width: 420 }} onSubmit={(e) => { e.preventDefault(); onClose(); void exportFilmLuts(from, Number(size)) }}>
        <h2>Save films as LUTs</h2>
        <p className="quiet">All {FILMS.length} films on their usual print, as .cube files in one .zip, to use in other editors and on camera monitors. They hold a film's color, not its grain or halation.</p>
        <Pick label="For footage recorded as" value={from} options={SPACES.map((s) => ({ id: s.id, name: s.name }))} onPick={setFrom} />
        <Pick label="Size" value={size} options={[{ id: '17', name: '17 points, for monitors' }, { id: '33', name: '33 points, usual' }, { id: '65', name: '65 points, finest' }]} onPick={setSize} />
        <div className="end"><button type="button" className="soft" onClick={onClose}>Cancel</button><button className="solid" type="submit">Save</button></div>
      </form>
    </Dialog>
  )
}

function Luts() {
  const luts = useVideo((s) => s.luts)
  const [text, setText] = useState('')
  const [folder, setFolder] = useState('')
  const [open, setOpen] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const now = useVideo((s) => currentGraph(s)?.nodes.find((n) => n.lut)?.lut)
  const folders = useMemo(() => [...new Set(luts.map((l) => l.folder).filter(Boolean))].sort(), [luts])
  const list = luts.filter((l) => l.name.toLowerCase().includes(text.toLowerCase()) && (!folder || l.folder === folder))
  const seed = useSeed('lut') + luts.map((l) => l.into + l.out).join('')
  const { url, ref } = useThumbs(list.map((l) => l.id), (id) => withLook({ lut: id }), seed)
  const add = async (files: File[]) => {
    const cubes = files.filter((f) => /\.cube$/i.test(f.name))
    const made = await addLuts(cubes.map((file) => ({ file, folder: file.webkitRelativePath.split('/').slice(-2, -1)[0] ?? '' })), guessSpace)
    // What is wrong with a file has been said already, and is not to be written over.
    if (made.length < cubes.length) return
    if (made.length) { const spaces = new Set(made.map((l) => l.into)); notify(`${made.length} ${made.length === 1 ? 'LUT' : 'LUTs'} added${spaces.size === 1 ? `, made for ${SPACES.find((s) => s.id === made[0].into)?.name}` : ''}. That is read from the name; change it under Film and LUT if it is wrong.`) } else if (files.length) notify('No .cube files were found.')
  }
  const chosen = luts.find((l) => l.id === now)
  return (
    <>
      <div className="pad" style={{ paddingBottom: 6 }}>
        <div style={{ display: 'flex', gap: 6 }}>
          <button className="soft" style={{ flex: 1 }} onClick={() => { input.current!.webkitdirectory = false; input.current!.click() }}>Add LUTs</button>
          <Menu label="⋯" title="More">{() => <>
            <button onClick={() => { input.current!.webkitdirectory = true; input.current!.click() }}>Add a folder of LUTs…</button>
            <button disabled={!currentClip()} onClick={() => setOpen(true)}>Save this grade as a LUT…</button>
            <button disabled={!chosen} onClick={() => chosen && void keepLuts(luts.filter((l) => l !== chosen))}>Remove {chosen?.name ?? 'LUT'}</button>
          </>}</Menu>
          <input ref={input} type="file" multiple hidden accept=".cube" onChange={(e) => { const files = [...(e.target.files ?? [])]; e.target.value = ''; void add(files) }} />
        </div>
        {luts.length > 0 && <label className="search"><Icon size={14}><circle cx="6" cy="6" r="4.500" /><path d="m9.500 9.500 3.500 3.500" /></Icon><input value={text} placeholder={`Search ${luts.length} LUTs`} aria-label="Search LUTs" onChange={(e) => setText(e.target.value)} /></label>}
        {folders.length > 0 && <div className="chips"><button className="chip" aria-pressed={!folder} onClick={() => setFolder('')}>All</button>{folders.map((f) => <button key={f} className="chip" aria-pressed={folder === f} onClick={() => setFolder(f)}>{f}</button>)}</div>}
      </div>
      <div className="scroll sheet">
        {!luts.length && <p className="quiet" style={{ gridColumn: '1 / 3' }}>Any .cube LUT works, whatever it was made for. Your footage is turned into what each LUT expects before it is used.</p>}
        {list.map((l: LutFile) => (
          <button key={l.id} ref={ref(l.id)} data-look={l.id} className="film" aria-pressed={now === l.id} title={`${l.name}, for ${SPACES.find((s) => s.id === l.into)?.name}`} onClick={() => { useLook({ lut: now === l.id ? null : l.id }); put({ panel: 'film' }) }}>
            <span className="shot" style={{ aspectRatio: '16 / 9', backgroundImage: url(l.id) ? `url(${url(l.id)})` : undefined }} />
            <span style={{ minWidth: 0 }}><b>{l.name}</b></span>
          </button>
        ))}
      </div>
      {open && <SaveLut onClose={() => setOpen(false)} />}
    </>
  )
}
function SaveLut({ onClose }: { onClose: () => void }) {
  const clip = currentClip()
  const [name, setName] = useState(clip?.name ?? 'Grade')
  const [from, setFrom] = useState(clip?.space ?? video().project?.media.find((m) => m.id === clip?.media)?.space ?? 'rec709')
  const [to, setTo] = useState('rec709')
  const [size, setSize] = useState('33')
  const spaces = SPACES.map((s) => ({ id: s.id, name: s.name }))
  return (
    <Dialog label="Save this grade as a LUT" onClose={onClose}>
      <form className="box" style={{ width: 420 }} onSubmit={(e) => { e.preventDefault(); onClose(); void exportLut({ name, from, to, size: Number(size) }) }}>
        <h2>Save this grade as a LUT</h2>
        <input type="text" value={name} aria-label="Name" onChange={(e) => setName(e.target.value)} />
        <Pick label="From footage recorded as" value={from} options={spaces} onPick={setFrom} />
        <Pick label="To" value={to} options={spaces} onPick={setTo} />
        <Pick label="Size" value={size} options={[{ id: '17', name: '17 points, for monitors' }, { id: '33', name: '33 points, usual' }, { id: '65', name: '65 points, finest' }]} onPick={setSize} />
        <p className="quiet small">A LUT holds color only. Windows, blurs, grain and other effects are left out.</p>
        <div className="end"><button type="button" className="soft" onClick={onClose}>Cancel</button><button className="solid" type="submit" disabled={!name.trim()}>Save</button></div>
      </form>
    </Dialog>
  )
}

function Stills() {
  const stills = useVideo((s) => s.project!.stills)
  const compare = useVideo((s) => s.compare)
  const [shots, setShots] = useState<Record<string, Blob>>({})
  const [on, setOn] = useState<string | null>(null)
  useEffect(() => { void Promise.all(stills.filter((s) => !shots[s.id]).map(async (s) => [s.id, await db.read<Blob>('settings', `video:still:${s.id}`)] as const)).then((list) => list.length && setShots((x) => ({ ...x, ...(Object.fromEntries(list.filter((l) => l[1])) as Record<string, Blob>) }))) }, [stills])
  const show = async (s: Still) => {
    if (on === s.id && compare?.with === 'still') { put({ compare: null }); return setOn(null) }
    const blob = shots[s.id]
    if (blob) { put({ compare: { with: 'still', split: 0.5, way: 0, image: await createImageBitmap(blob) } }); setOn(s.id) }
  }
  const match = async () => {
    // The clip under the playhead takes on the color of the one chosen to match.
    const s = video().project!.sequences.find((x) => x.id === video().project!.active)!
    const now = currentClip()
    const clips = s.tracks.filter((t) => t.kind === 'video').flatMap((t) => t.clips).filter((c) => c.kind === 'media').sort((a, b) => a.start - b.start)
    const i = clips.findIndex((c) => c.id === now?.id)
    const other = clips[i - 1] ?? clips[i + 1]
    if (!other) return notify('There is no other clip to match.')
    const v = await survey(other, other.start + Math.floor(other.length / 2), true)
    if (v) await matchTo(v)
  }
  return (
    <>
      <div className="pad" style={{ paddingBottom: 6 }}>
        <button className="soft" title="Keeps this frame and its grade (Alt+G)" onClick={grabStill}>Keep a still</button>
        <button className="soft" title="Gives this clip the color of the clip before it" onClick={match}>Match the clip before</button>
      </div>
      <div className="scroll sheet">
        {!stills.length && <p className="quiet" style={{ gridColumn: '1 / 3' }}>A still keeps a frame together with its grade, to compare with and to use on other clips.</p>}
        {stills.map((s) => (
          <div key={s.id} className="film still" aria-pressed={on === s.id && compare?.with === 'still'}>
            <button className="shot" style={{ aspectRatio: '16 / 9', backgroundImage: shots[s.id] ? `url(${urlOf(shots[s.id])})` : undefined }} aria-label={`Compare with ${s.name}`} title="Compare with it" onClick={() => show(s)} />
            <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}><b className="grow">{s.name}</b>
              <Menu className="plain" label="⋯" title={`Options for ${s.name}`}>{() => <>
                <button onClick={() => giveGrade(pickedPictures(), s.graph, 'Use still')}>Use its grade</button>
                <button onClick={async () => { const name = await askName('Name of the still', s.name); if (name) change('Name still', (p) => { const x = p.stills.find((y) => y.id === s.id); if (x) x.name = name }) }}>Rename</button>
                <button onClick={() => { change('Delete still', (p) => { p.stills = p.stills.filter((x) => x.id !== s.id) }); if (on === s.id) put({ compare: null }) }}>Delete</button>
              </>}</Menu></span>
          </div>
        ))}
      </div>
    </>
  )
}

export function Looks() {
  const [tab, setTab] = useState<'films' | 'luts' | 'stills'>('films')
  return (
    <aside className="left" aria-label="Looks">
      <div className="tabs" role="tablist">{([['films', 'Films'], ['luts', 'LUTs'], ['stills', 'Stills']] as const).map(([id, name]) => <button key={id} role="tab" aria-selected={tab === id} onClick={() => setTab(id)}>{name}</button>)}</div>
      {tab === 'films' ? <Films /> : tab === 'luts' ? <Luts /> : <Stills />}
      <Scopes />
    </aside>
  )
}
