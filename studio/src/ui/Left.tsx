// The left-hand panel: films as a contact sheet of this photo, presets, snapshots and history; or color grading.
import { useCallback, useEffect, useRef, useState } from 'react'
import { neutral, paste, uid, type Edit, type Wheel } from '../state/edit'
import { FILMS, filmById, type FilmInfo, type FilmKind } from '../state/films'
import { goTo, photoById, savePresets, thumbUrl, update, useLibrary, type Preset } from '../state/library'
import { apply, busy, change, currentEdit, dropHeld, editChanged, resetPaths, session, small, useEdit, useSession } from '../state/session'
import { Chips, EditSlider, Icon } from './bits'

// --- Films --------------------------------------------------------------------------------------------------------

const sheet = new Map<string, { key: string; blob: Blob }>()

/** Draws this photo on each film in view, one at a time, whenever nothing else is being drawn. */
function useSheet(shown: FilmInfo[], visible: React.RefObject<Set<string>>) {
  const [, redraw] = useState(0)
  const turn = useSession((s) => s.sheet)
  const loaded = useSession((s) => s.loaded)
  const run = useRef(0)
  useEffect(() => {
    const mine = ++run.current
    if (!loaded) return
    const edit = currentEdit()
    const plain: Edit = { ...edit, masks: [], spots: [], effects: neutral().effects }
    const key = JSON.stringify([loaded.id, { ...plain, film: null }])
    const failed = new Set<string>()
    void (async () => {
      await new Promise((r) => setTimeout(r, 250))
      for (;;) {
        const next = [null, ...shown].find((f) => visible.current!.has(f?.id ?? 'none') && !failed.has(f?.id ?? 'none') && sheet.get(f?.id ?? 'none')?.key !== key)
        if (next === undefined || run.current !== mine || session().loaded !== loaded) return
        if (busy()) {
          await new Promise((r) => setTimeout(r, 60))
          continue
        }
        // Grain cannot be seen this small, and making it for each film would drop that of the photo's own.
        const film = { ...neutral().film, grain: 0, id: next?.id ?? null, format: next && /^instax/.test(next.id) ? next.format : '35mm' }
        const blob = await small(loaded, { ...plain, film }, 288, 'sheet').catch(() => (failed.add(next?.id ?? 'none'), null))
        if (run.current !== mine) return
        if (blob) {
          sheet.set(next?.id ?? 'none', { key, blob })
          redraw((n) => n + 1)
        }
        await new Promise((r) => setTimeout(r, 12))
      }
    })()
    return () => { run.current++ }
  }, [turn, loaded, shown.map((f) => f.id).join()])
}

function FilmCard({ info, on, watch }: { info: FilmInfo | null; on: boolean; watch: (el: HTMLElement | null) => void }) {
  const loaded = useSession((s) => s.loaded)
  const made = loaded ? sheet.get(info?.id ?? 'none') : undefined
  const pick = () => {
    const edit = currentEdit()
    const film = info ? { ...edit.film, id: info.id, medium: 'auto', push: 0, format: /^instax/.test(info.id) ? info.format : /^instax/.test(edit.film.format) ? '35mm' : edit.film.format } : neutral().film
    apply(info ? info.name : 'No film', { ...edit, film })
  }
  return (
    <button className="film" ref={watch} data-film={info?.id ?? 'none'} aria-pressed={on} onClick={pick}>
      <span className="shot" style={{ backgroundImage: made ? `url(${thumbUrl(made.blob)})` : undefined }} />
      <span style={{ minWidth: 0 }}><b>{info?.name ?? 'No film'}</b><span className="quiet small">{info ? `${info.type}` : 'Digital'}</span></span>
    </button>
  )
}

function Films() {
  const [kind, setKind] = useState<'all' | FilmKind>('all')
  const [find, setFind] = useState('')
  const current = useEdit((e) => e.film.id)
  useSession((s) => s.loaded)
  const words = find.toLowerCase().split(/\s+/).filter(Boolean)
  const films = FILMS.filter((f) => (kind === 'all' || f.kind === kind) && words.every((w) => `${f.name} ${f.maker} ${f.type} ${f.iso}`.toLowerCase().includes(w)))
  const visible = useRef(new Set<string>())
  const watcher = useRef<IntersectionObserver | null>(null)
  const [, seen] = useState(0)
  const box = useRef<HTMLDivElement>(null)
  if (!watcher.current && typeof IntersectionObserver !== 'undefined')
    watcher.current = new IntersectionObserver((entries) => {
      let more = false
      for (const e of entries) {
        const id = (e.target as HTMLElement).dataset.film!
        if (e.isIntersecting) (more ||= !visible.current.has(id)), visible.current.add(id)
        else visible.current.delete(id)
      }
      if (more) seen((n) => n + 1)
    }, { rootMargin: '120px' })
  // Kept the same from one drawing to the next, or every card would be unwatched and watched again each time.
  const watch = useCallback((el: HTMLElement | null) => {
    if (!el) return
    const id = el.dataset.film!
    watcher.current?.observe(el)
    return () => { watcher.current?.unobserve(el); visible.current.delete(id) }
  }, [])
  useSheet([...films].filter((f) => visible.current.has(f.id)), visible)
  return (
    <>
      <div className="pad">
        <label className="search">
          <Icon size={14}><circle cx="6" cy="6" r="4" /><path d="m9 9 4 4" /></Icon>
          <input type="search" aria-label="Search films" placeholder="Search films" value={find} onChange={(e) => setFind(e.target.value)} />
        </label>
        <Chips label="Kind of film" value={kind} options={[['all', 'All'], ['color', 'Color'], ['slide', 'Slide'], ['cine', 'Cine'], ['bw', 'B&W']]} onPick={setKind} />
      </div>
      <div className="scroll" ref={box}>
        <div className="sheet">
          {!words.length && kind === 'all' && <FilmCard info={null} on={!current} watch={watch} />}
          {films.map((f) => <FilmCard key={f.id} info={f} on={f.id === current} watch={watch} />)}
          {!films.length && <p className="quiet" style={{ gridColumn: '1 / -1', padding: 8 }}>No film matches. Try a name, a maker or a speed.</p>}
        </div>
      </div>
    </>
  )
}

// --- Presets ------------------------------------------------------------------------------------------------------

type Deep<T> = { [K in keyof T]?: T[K] extends unknown[] ? T[K] : T[K] extends object ? Deep<T[K]> : T[K] }
const ready = (name: string, patch: Deep<Edit>): Preset => {
  const base = neutral() as unknown as Record<string, object>
  return { id: name, name, edit: Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, { ...base[k], ...(v as object) }])) as Partial<Edit> }
}
const s = (hue: number, saturation: number, luminance = 0): Wheel => ({ hue, saturation, luminance })
const BUILT_IN: Preset[] = [
  ready('Portra, half a stop over', { film: { id: 'portra400', ev: 0.5 } }),
  ready('Portra pushed for night', { film: { id: 'portra800', ev: -1, push: 1 } }),
  ready('Gold on a sunny day', { film: { id: 'gold200', ev: 0.7, yellow: 2 } }),
  ready('Velvia landscape', { film: { id: 'velvia50', ev: -0.3 }, presence: { clarity: 8 } }),
  ready('Tri-X pushed to 1600', { film: { id: 'trix400', ev: -2, push: 2, contrast: 25 } }),
  ready('HP5 on hard paper', { film: { id: 'hp5plus400', contrast: 60 } }),
  ready('Night with CineStill', { film: { id: 'cinestill800t', halation: 130 }, wb: { mode: 'film' } }),
  ready('Vision3 on print film', { film: { id: 'vision500t', format: 'super35' } }),
  ready('Expired by 20 years', { film: { id: 'superia400', expired: 20, ev: 1 } }),
  ready('Bleach bypass', { film: { id: 'vision250d', bleach: 70 } }),
  ready('Clean digital', { light: { contrast: 12, highlights: -25, shadows: 20 }, color: { vibrance: 12 } }),
  ready('Soft matte', { curve: { rgb: [[0, 0.07], [0.25, 0.27], [0.75, 0.76], [1, 0.95]] }, color: { saturation: -10 } }),
  ready('Teal and orange', { grading: { shadows: s(195, 22), highlights: s(35, 18) } }),
  ready('High-contrast black and white', { color: { treatment: 'bw' }, light: { contrast: 35 }, mixer: { bw: [20, 25, 15, 0, -20, -45, 0, 0] } }),
]

function Presets() {
  const own = useLibrary((l) => l.presets)
  const [name, setName] = useState('')
  const use = (p: Preset) => apply(p.name, paste(currentEdit(), p.edit, ['film', 'light', 'wb', 'color', 'presence', 'curve', 'detail', 'effects']))
  const save = () => {
    const { crop, masks, spots, transform, ...edit } = currentEdit()
    savePresets([...own, { id: uid(), name: name.trim() || `Preset ${own.length + 1}`, edit }])
    setName('')
  }
  return (
    <div className="scroll">
      <form className="pad" onSubmit={(e) => { e.preventDefault(); save() }}>
        <label className="search"><input aria-label="Name for a new preset" placeholder="Name these settings" value={name} onChange={(e) => setName(e.target.value)} /></label>
        <button className="soft" type="submit">Save as a preset</button>
      </form>
      <div style={{ padding: '0 6px 16px' }}>
        {own.map((p) => (
          <div className="row item" key={p.id}><button className="grow" onClick={() => use(p)}>{p.name}</button>
            <button className="icon plain" style={{ padding: 2 }} aria-label={`Delete preset ${p.name}`} onClick={() => savePresets(own.filter((x) => x !== p))}><Icon size={16} d="m5 5 6 6M11 5l-6 6" /></button></div>
        ))}
        {own.length > 0 && <div className="gap" />}
        {BUILT_IN.map((p) => <button className="row" key={p.id} onClick={() => use(p)}><span className="grow">{p.name}</span></button>)}
      </div>
    </div>
  )
}

// --- Snapshots and history ----------------------------------------------------------------------------------------

function Snapshots({ id }: { id: string }) {
  const list = useLibrary((l) => l.photos.find((p) => p.id === id)?.snapshots) ?? []
  const [name, setName] = useState('')
  const take = () => {
    update(id, (p) => ({ snapshots: [{ id: uid(), name: name.trim() || `Snapshot ${p.snapshots.length + 1}`, edit: p.edit }, ...p.snapshots] }))
    setName('')
  }
  return (
    <div className="scroll">
      <form className="pad" onSubmit={(e) => { e.preventDefault(); take() }}>
        <label className="search"><input aria-label="Name for a new snapshot" placeholder="Name this version" value={name} onChange={(e) => setName(e.target.value)} /></label>
        <button className="soft" type="submit">Take a snapshot</button>
      </form>
      <div style={{ padding: '0 6px 16px' }}>
        {list.map((x) => (
          <div className="row item" key={x.id}>
            <button className="grow" onClick={() => apply(x.name, x.edit)}>{x.name}<br /><span className="quiet small">{filmById(x.edit.film.id)?.name ?? 'No film'}</span></button>
            <button className="icon plain" style={{ padding: 2 }} aria-label={`Delete ${x.name}`} onClick={() => update(id, (p) => ({ snapshots: p.snapshots.filter((y) => y.id !== x.id) }))}><Icon size={16} d="m5 5 6 6M11 5l-6 6" /></button>
          </div>
        ))}
      </div>
    </div>
  )
}

function History({ id }: { id: string }) {
  const photo = useLibrary((l) => l.photos.find((p) => p.id === id))
  if (!photo) return null
  return (
    <div className="scroll" style={{ padding: '8px 6px' }}>
      {photo.history.map((step, i) => (
        <button className="row" key={i} style={{ padding: '6px 10px', opacity: i > photo.at ? 0.45 : 1 }} aria-current={i === photo.at || undefined} onClick={() => step_(id, i)}>
          <span className="grow">{step.label}</span>
        </button>
      )).reverse()}
    </div>
  )
}

export function step_(id: string, at: number) {
  dropHeld()
  goTo(id, at)
  editChanged()
}
export const undo = () => { const p = photoById(session().photoId); if (p) step_(p.id, p.at - 1) }
export const redo = () => { const p = photoById(session().photoId); if (p) step_(p.id, p.at + 1) }

// --- Color grading ------------------------------------------------------------------------------------------------

const RANGES = [['shadows', 'Shadows'], ['midtones', 'Midtones'], ['highlights', 'Highlights'], ['global', 'Everything']] as const

function ColorWheel({ range, name }: { range: (typeof RANGES)[number][0]; name: string }) {
  const wheel = useEdit((e) => e.grading[range])
  const rad = (wheel.hue * Math.PI) / 180
  const at = (e: React.PointerEvent): Wheel => {
    const r = e.currentTarget.getBoundingClientRect()
    const [x, y] = [((e.clientX - r.left) / r.width) * 2 - 1, 1 - ((e.clientY - r.top) / r.height) * 2]
    return { ...wheel, hue: Math.round(((Math.atan2(y, x) * 180) / Math.PI + 360) % 360), saturation: Math.round(Math.min(1, Math.hypot(x, y)) * 100) }
  }
  const held = useRef(false)
  const put = (v: Wheel, hold: boolean) => change(`${name} color`, `grading.${range}`, v, hold)
  return (
    <div className="wheelbox">
      <span style={{ color: 'var(--strong)', fontWeight: 500 }}>{name}</span>
      <div className="wheel" tabIndex={0} role="slider" aria-label={`${name} color`} aria-valuenow={wheel.saturation} aria-valuetext={`Hue ${wheel.hue}, saturation ${wheel.saturation}`}
        onDoubleClick={() => put({ ...wheel, hue: 0, saturation: 0 }, false)}
        onPointerDown={(e) => { if (e.button || !e.isPrimary) return; e.currentTarget.setPointerCapture(e.pointerId); held.current = true; put(at(e), true) }}
        onPointerMove={(e) => held.current && put(at(e), true)}
        onPointerUp={(e) => { if (held.current) { held.current = false; put(at(e), false) } }}
        onLostPointerCapture={() => { if (held.current) { held.current = false; put(currentEdit().grading[range], false) } }}
        onKeyDown={(e) => {
          const d = { ArrowUp: [0, 5], ArrowDown: [0, -5], ArrowLeft: [5, 0], ArrowRight: [-5, 0] }[e.key]
          if (!d) return
          e.preventDefault()
          e.stopPropagation()
          put({ ...wheel, hue: (wheel.hue + d[0] + 360) % 360, saturation: Math.min(100, Math.max(0, wheel.saturation + d[1])) }, false)
        }}>
        <i style={{ left: `${50 + Math.cos(rad) * wheel.saturation * 0.5}%`, top: `${50 - Math.sin(rad) * wheel.saturation * 0.5}%` }} />
      </div>
      <div style={{ width: '100%' }}><EditSlider path={`grading.${range}.luminance`} label="Brightness" name={`${name} brightness`} min={-100} max={100} /></div>
    </div>
  )
}

export function Grading({ onClose }: { onClose: () => void }) {
  return (
    <aside className="left" aria-label="Color grading">
      <div className="scroll" style={{ padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 16 }}>
        <div className="headline" style={{ margin: 0 }}><h2>Color grading</h2>
          <span style={{ display: 'flex', gap: 8 }}><button className="plain" onClick={() => resetPaths('Reset color grading', ['grading'])}>Reset</button>
            <button className="plain" aria-label="Close color grading" onClick={onClose}><Icon size={16} d="m4 4 8 8M12 4l-8 8" /></button></span>
        </div>
        {RANGES.map(([range, name]) => <ColorWheel key={range} range={range} name={name} />)}
        <div>
          <EditSlider path="grading.blending" label="Blending" min={0} max={100} start={50} />
          <EditSlider path="grading.balance" label="Balance" min={-100} max={100} />
        </div>
      </div>
    </aside>
  )
}

const TABS = [['films', 'Films'], ['presets', 'Presets'], ['snapshots', 'Snapshots'], ['history', 'History']] as const

export function Left() {
  const [tab, setTab] = useState<(typeof TABS)[number][0]>('films')
  const id = useSession((x) => x.photoId)
  return (
    <aside className="left" aria-label={TABS.find((t) => t[0] === tab)![1]}>
      <div className="tabs" role="tablist" aria-label="Left panel">
        {TABS.map(([key, name]) => <button key={key} role="tab" aria-selected={tab === key} onClick={() => setTab(key)}>{name}</button>)}
      </div>
      {tab === 'films' ? <Films /> : tab === 'presets' ? <Presets /> : id && (tab === 'snapshots' ? <Snapshots id={id} /> : <History id={id} />)}
    </aside>
  )
}
