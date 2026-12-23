import { useEffect, useMemo, useRef, useState } from 'react'
import { filmById } from '../state/films'
import { ACCEPT, addFiles, remove, thumbUrl, update, useLibrary, type Label, type Photo } from '../state/library'
import { closePhotos, openPhoto } from '../state/session'
import { Dialog, Icon, Stars } from './bits'

export const LABELS: [Label, string, string][] = [['red', 'Red', '#c8473f'], ['yellow', 'Yellow', '#c9b23c'], ['green', 'Green', '#5a9e4b'], ['blue', 'Blue', '#4a74c8'], ['purple', 'Purple', '#8059c0']]

export function RatingOf({ id }: { id: string }) {
  const photo = useLibrary((l) => l.photos.find((p) => p.id === id))
  return photo ? <Stars value={photo.rating} name={photo.name} onRate={(rating) => update(id, { rating })} /> : null
}

export function FlagButtons({ id }: { id: string }) {
  const flag = useLibrary((l) => l.photos.find((p) => p.id === id)?.flag)
  return (
    <span style={{ display: 'flex' }}>
      <button aria-pressed={flag === 1} aria-label="Pick" title="Pick (P)" style={{ padding: 4 }} onClick={() => update(id, { flag: flag === 1 ? 0 : 1 })}><Icon size={16} d="M4 14V2.500h8l-2 3 2 3H4" /></button>
      <button aria-pressed={flag === -1} aria-label="Reject" title="Reject (X)" style={{ padding: 4 }} onClick={() => update(id, { flag: flag === -1 ? 0 : -1 })}><Icon size={16} d="m4 4 8 8M12 4l-8 8" /></button>
    </span>
  )
}

export function AddButton({ className = 'solid', children = 'Add photos' }: { className?: string; children?: React.ReactNode }) {
  const input = useRef<HTMLInputElement>(null)
  return (
    <>
      <button className={className} onClick={() => input.current?.click()}>{children}</button>
      <input ref={input} className="hidden" type="file" multiple accept={ACCEPT} tabIndex={-1} aria-label="Photos to add"
        onChange={(e) => { const files = [...(e.target.files ?? [])]; e.target.value = ''; void addFiles(files) }} />
    </>
  )
}

const SORTS = { newest: 'Newest first', oldest: 'Oldest first', taken: 'Date taken', name: 'Name', rating: 'Rating' }
type Place = 'all' | 'last' | 'picks' | 'rejected'

export function Library({ chosen, onChoose }: { chosen: string[]; onChoose: (ids: string[]) => void }) {
  const photos = useLibrary((l) => l.photos)
  const { importing, ready } = useLibrary((l) => l)
  const [place, setPlace] = useState<Place>('all')
  const [sort, setSort] = useState<keyof typeof SORTS>('newest')
  const [stars, setStars] = useState(0)
  const [flag, setFlag] = useState('any')
  const [label, setLabel] = useState('any')
  const [film, setFilm] = useState('any')
  const [find, setFind] = useState('')
  const [size, setSize] = useState(Number(localStorage.getItem('size') ?? 3))
  const [asking, setAsking] = useState(false)
  const last = Math.max(0, ...photos.map((p) => p.batch))
  const places: [Place, string, (p: Photo) => boolean][] = [
    ['all', 'All photos', () => true], ['last', 'Last import', (p) => p.batch === last], ['picks', 'Picks', (p) => p.flag === 1], ['rejected', 'Rejected', (p) => p.flag === -1],
  ]
  const shown = useMemo(() => {
    const test = places.find((x) => x[0] === place)![2]
    const word = find.trim().toLowerCase()
    const list = photos.filter((p) => test(p) && p.rating >= stars && (flag === 'any' || String(p.flag) === flag) && (label === 'any' || p.label === label)
      && (film === 'any' || (p.edit.film.id ?? 'none') === film) && (!word || `${p.name} ${p.shot?.model ?? ''} ${p.shot?.lens ?? ''}`.toLowerCase().includes(word)))
    const by: Record<string, (a: Photo, b: Photo) => number> = {
      newest: (a, b) => b.added - a.added, oldest: (a, b) => a.added - b.added, taken: (a, b) => (b.shot?.taken ?? 0) - (a.shot?.taken ?? 0),
      name: (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }), rating: (a, b) => b.rating - a.rating,
    }
    return list.sort(by[sort])
  }, [photos, place, sort, stars, flag, label, film, find])
  const films = [...new Set(photos.map((p) => p.edit.film.id ?? 'none'))]
  // What a filter hides must not stay selected, or Delete would act on photos nobody can see.
  useEffect(() => {
    const seen = chosen.filter((id) => shown.some((p) => p.id === id))
    if (seen.length !== chosen.length) onChoose(seen)
  }, [shown, chosen])
  const filtered = stars > 0 || flag !== 'any' || label !== 'any' || film !== 'any' || find !== ''

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement
      if (/INPUT|SELECT|TEXTAREA/.test(target.tagName) || document.querySelector('dialog[open]')) return
      const tile = target.closest<HTMLElement>('.photo')?.id.slice(6)
      if (e.key === 'Enter' && !/BUTTON|A/.test(target.tagName) && (tile || chosen.length)) return void openPhoto(tile ?? chosen[chosen.length - 1])
      if (e.key === ' ' && tile && target.classList.contains('photo')) {
        e.preventDefault()
        return onChoose(chosen.includes(tile) ? chosen.filter((x) => x !== tile) : [...chosen, tile])
      }
      const i = shown.findIndex((p) => p.id === chosen[chosen.length - 1])
      const columns = getComputedStyle(document.querySelector('.grid') ?? document.body).gridTemplateColumns.split(' ').length
      const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[e.key]
      if (step && shown.length) {
        const next = shown[Math.min(shown.length - 1, Math.max(0, i < 0 ? 0 : i + step))]
        onChoose(e.shiftKey ? [...new Set([...chosen, next.id])] : [next.id])
        const el = document.getElementById(`photo-${next.id}`)
        el?.focus({ preventScroll: true })
        el?.scrollIntoView({ block: 'nearest' })
        e.preventDefault()
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && chosen.length) setAsking(true)
      else if ((e.metaKey || e.ctrlKey) && e.key === 'a') {
        onChoose(shown.map((p) => p.id))
        e.preventDefault()
      }
    }
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  })

  const click = (e: React.MouseEvent, id: string) => {
    if (e.shiftKey && chosen.length) {
      const [a, b] = [shown.findIndex((p) => p.id === chosen[chosen.length - 1]), shown.findIndex((p) => p.id === id)]
      onChoose([...new Set([...chosen, ...shown.slice(Math.min(a, b), Math.max(a, b) + 1).map((p) => p.id)])])
    } else if (e.metaKey || e.ctrlKey) onChoose(chosen.includes(id) ? chosen.filter((x) => x !== id) : [...chosen, id])
    else onChoose([id])
  }

  return (
    <div className="body">
      <aside className="side" aria-label="Collections">
        <AddButton />
        <div className="gap" />
        {places.map(([id, name, test]) => (
          <button key={id} className="row" style={{ justifyContent: 'space-between' }} aria-current={place === id || undefined} onClick={() => setPlace(id)}>
            <span>{name}</span><span className="quiet">{id === 'last' && !photos.length ? 0 : photos.filter(test).length}</span>
          </button>
        ))}
        <div style={{ flex: 1 }} />
        {chosen.length > 0 && <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: '0 0 8px' }}>
          <button className="soft" onClick={() => void openPhoto(chosen[chosen.length - 1])}>Develop</button>
          <button className="soft" onClick={() => setAsking(true)}>Remove {chosen.length === 1 ? 'photo' : `${chosen.length} photos`}</button>
        </div>}
        <p className="quiet" style={{ padding: 10, textWrap: 'pretty' }}>Photos stay in this browser. Nothing is uploaded.</p>
      </aside>
      <main className="library">
        {photos.length > 0 && (
          <div className="filters">
            <select aria-label="Sort by" value={sort} data-set="true" onChange={(e) => setSort(e.target.value as keyof typeof SORTS)}>{Object.entries(SORTS).map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select>
            <select aria-label="Rating" value={stars} data-set={stars > 0} onChange={(e) => setStars(Number(e.target.value))}><option value={0}>Any rating</option>{[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n === 5 ? '5 stars' : `${n} ${n === 1 ? 'star' : 'stars'} and up`}</option>)}</select>
            <select aria-label="Flag" value={flag} data-set={flag !== 'any'} onChange={(e) => setFlag(e.target.value)}><option value="any">Any flag</option><option value="1">Picked</option><option value="0">Not flagged</option><option value="-1">Rejected</option></select>
            <select aria-label="Label" value={label} data-set={label !== 'any'} onChange={(e) => setLabel(e.target.value)}><option value="any">Any label</option>{LABELS.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select>
            <select aria-label="Film" value={film} data-set={film !== 'any'} onChange={(e) => setFilm(e.target.value)}><option value="any">Any film</option>{films.map((id) => <option key={id} value={id}>{filmById(id)?.name ?? 'No film'}</option>)}</select>
            <label className="search" style={{ width: 170, height: 28 }}><input type="search" aria-label="Search photos" placeholder="Name, camera or lens" value={find} onChange={(e) => setFind(e.target.value)} /></label>
            <div style={{ flex: 1 }} />
            <label style={{ display: 'flex', alignItems: 'center', gap: 10, width: 180 }}>Size<input type="range" aria-label="Thumbnail size" min={1} max={5} step={0.5} value={size} onChange={(e) => { setSize(Number(e.target.value)); localStorage.setItem('size', e.target.value) }} /></label>
          </div>
        )}
        {importing && <div className="pad" role="status" style={{ padding: '4px 20px 12px' }}>Adding {importing.done} of {importing.total}<div className="progress"><i style={{ width: `${(importing.done / importing.total) * 100}%` }} /></div></div>}
        {ready && !photos.length && !importing && (
          <div className="empty"><div>
            <h2>Add some photos to start</h2>
            <p className="quiet">Canon CR2 and CR3 files, other makers' RAW files, and JPEGs. Drop them anywhere on this page, or choose them.</p>
            <AddButton />
          </div></div>
        )}
        {photos.length > 0 && !shown.length && (
          <div className="empty"><div><h2>Nothing matches</h2><p className="quiet">{filtered ? 'No photo here passes these filters.' : 'There is nothing here yet.'}</p>
            {filtered && <button className="soft" onClick={() => { setStars(0); setFlag('any'); setLabel('any'); setFilm('any'); setFind('') }}>Clear filters</button>}</div></div>
        )}
        {shown.length > 0 && (
          <div className="grid" role="listbox" aria-label="Photos" aria-multiselectable="true" style={{ gridTemplateColumns: `repeat(auto-fill, minmax(${100 + size * 44}px, 1fr))` }} onClick={(e) => e.target === e.currentTarget && onChoose([])}>
            {shown.map((p) => (
              <div key={p.id} id={`photo-${p.id}`} className="photo" role="option" aria-selected={chosen.includes(p.id)} aria-label={p.name} tabIndex={0} style={{ opacity: p.flag === -1 && place !== 'rejected' ? 0.4 : 1 }}
                onClick={(e) => click(e, p.id)} onDoubleClick={() => void openPhoto(p.id)}>
                <span className="frame">{p.thumb ? <img src={thumbUrl(p.thumb)} alt="" loading="lazy" draggable={false} /> : <span className="quiet">No preview</span>}</span>
                <span className="tag">
                  {p.label && <i className="swatch" title={`${p.label} label`} style={{ background: LABELS.find((l) => l[0] === p.label)?.[2] }} />}
                  {p.flag === 1 && <i style={{ color: '#fff', filter: 'drop-shadow(0 0 2px #000)' }} title="Picked"><Icon size={14} d="M3 12V2h7l-2 2.500L10 7H3" /></i>}
                </span>
                <span className="meta">
                  <span className="names"><span style={{ color: 'var(--strong)' }}>{p.name}</span><span className="quiet small">{filmById(p.edit.film.id)?.name ?? (p.history.length > 1 ? 'Edited' : p.shot?.model || 'Original')}</span></span>
                  <Stars value={p.rating} name={p.name} onRate={(rating) => update(p.id, { rating })} />
                </span>
              </div>
            ))}
          </div>
        )}
      </main>
      {asking && (
        <Dialog label="Remove photos" onClose={() => setAsking(false)}>
          <div className="box" style={{ width: 420 }}>
            <h2>Remove {chosen.length === 1 ? photos.find((p) => p.id === chosen[0])?.name ?? 'this photo' : `${chosen.length} photos`}?</h2>
            <p className="quiet">This deletes the copy in this browser and its edits, and can't be undone. The file you added it from is not touched.</p>
            <div className="end"><button className="soft" autoFocus onClick={() => setAsking(false)}>Keep</button>
              <button className="solid" onClick={() => { void remove(chosen); onChoose([]); setAsking(false); void closePhotos(chosen) }}>Remove</button></div>
          </div>
        </Dialog>
      )}
    </div>
  )
}
