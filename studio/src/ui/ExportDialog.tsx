import { useEffect, useRef, useState } from 'react'
import { exportPhoto, exportSize, fileName, Stopped, type ExportOptions } from '../engine/export'
import { photoById, thumbUrl, type Photo } from '../state/library'
import { draw, load, renderer, session } from '../state/session'
import { Dialog, Segments, Slider } from './bits'

const usual: ExportOptions = { format: 'jpeg', quality: 92, space: 'srgb', long: 0, sharpen: 'none', details: 'all', naming: 'film' }
const kept = (): ExportOptions => {
  try { return { ...usual, ...JSON.parse(localStorage.getItem('export') ?? '{}') } } catch { return usual }
}
const SIZES = [[0, 'Full size'], [6000, '6000 px long side'], [4096, '4096 px long side'], [3000, '3000 px long side'], [2048, '2048 px long side'], [1080, '1080 px long side']] as const
const KIND = { jpeg: 'JPEG', png: 'PNG', tiff: 'TIFF' }

function save(blob: Blob, name: string) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 60000)
}

export function ExportDialog({ ids, onClose }: { ids: string[]; onClose: () => void }) {
  const [o, setO] = useState(kept)
  const [work, setWork] = useState<{ index: number; part: number } | null>(null)
  const [failed, setFailed] = useState<string[]>([])
  const [custom, setCustom] = useState(() => !SIZES.some(([v]) => v === kept().long))
  const stopped = useRef(false)
  useEffect(() => () => { stopped.current = true }, [])
  const photos = ids.map((id) => photoById(id)).filter((p): p is Photo => !!p)
  const first = photos[0]
  const change = (patch: Partial<ExportOptions>) => {
    const next = { ...o, ...patch }
    setO(next)
    localStorage.setItem('export', JSON.stringify(next))
  }
  const [w, h] = first?.width ? exportSize(first.edit, first.width, first.height, o.long) : [0, 0]

  const run = async () => {
    setFailed([])
    const problems: string[] = []
    let folder: FileSystemDirectoryHandle | null = null
    if (photos.length > 1 && 'showDirectoryPicker' in window) {
      try {
        folder = await (window as unknown as { showDirectoryPicker: (o: object) => Promise<FileSystemDirectoryHandle> }).showDirectoryPicker({ mode: 'readwrite', id: 'export' })
      } catch (error) {
        if ((error as Error).name === 'AbortError') return
      }
    }
    const r = await renderer()
    const names = new Set<string>()
    for (const [index, photo] of photos.entries()) {
      if (stopped.current) return
      setWork({ index, part: 0 })
      try {
        const open = session().loaded
        const loaded = open?.id === photo.id ? open : await load(photo.id)
        try {
          const blob = await exportPhoto(r, loaded, photoById(photo.id) ?? photo, o, (part) => setWork({ index, part }), () => stopped.current)
          if (stopped.current) throw new Stopped()
          let name = fileName(photo, o, index)
          // Never in place of a file that is there already: it may be the original.
          const taken = async (x: string) => names.has(x.toLowerCase()) || (!!folder && (await folder.getFileHandle(x).then(() => true, (e) => (e as Error).name !== 'NotFoundError')))
          for (let n = 2; await taken(name); n++) name = fileName(photo, o, index).replace(/(\.[^.]+)$/, `-${n}$1`)
          names.add(name.toLowerCase())
          if (folder) {
            const stream = await (await folder.getFileHandle(name, { create: true })).createWritable()
            await stream.write(blob)
            await stream.close()
          } else save(blob, name)
        } finally {
          if (loaded !== open) r.unload(loaded)
        }
      } catch (error) {
        if (error instanceof Stopped) return draw()
        problems.push(`${photo.name}: ${error instanceof Error ? error.message : error}`)
      }
    }
    draw()
    setWork(null)
    if (problems.length) setFailed(problems)
    else onClose()
  }

  if (!first) return null
  const count = photos.length
  return (
    <Dialog label="Export" onClose={onClose}>
      <div className="export">
        <div className="look">
          {first.thumb && <img src={thumbUrl(first.thumb)} alt={first.name} />}
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }} className="quiet"><span className="grow">{count > 1 ? `${fileName(first, o, 0)} and ${count - 1} more` : fileName(first, o, 0)}</span>{w > 0 && count === 1 && <span>{w} × {h}</span>}</div>
        </div>
        <form onSubmit={(e) => { e.preventDefault(); void run() }}>
          <h2>Export {count} {count === 1 ? 'photo' : 'photos'}</h2>
          <div className="field"><span>Format</span><Segments label="Format" value={o.format} options={[['jpeg', 'JPEG'], ['png', 'PNG'], ['tiff', 'TIFF 16-bit']]} onPick={(format) => change({ format })} /></div>
          {o.format === 'jpeg' && <div className="field quality"><span>Quality</span><Slider label="Quality" value={o.quality} min={1} max={100} start={1} text={String(o.quality)} onHold={(quality) => change({ quality })} onDone={(quality) => change({ quality })} /></div>}
          <div className="field"><span>Color space</span><Segments label="Color space" value={o.space} options={[['srgb', 'sRGB'], ['display-p3', 'Display P3']]} onPick={(space) => change({ space })} /></div>
          <label className="field"><span>Size</span><select value={custom ? 'custom' : o.long} onChange={(e) => { setCustom(e.target.value === 'custom'); change({ long: e.target.value === 'custom' ? o.long || 2400 : Number(e.target.value) }) }}>{SIZES.map(([v, name]) => <option key={v} value={v}>{name}</option>)}<option value="custom">Custom long side</option></select></label>
          {custom && <label className="field"><span>Long side, px</span><input type="number" min={64} max={16384} value={o.long} onChange={(e) => change({ long: Math.max(0, Math.min(16384, Number(e.target.value))) })} /></label>}
          <div className="field"><span>Sharpen for</span><Segments label="Sharpen for" value={o.sharpen} options={[['none', 'None'], ['screen', 'Screen'], ['matte', 'Matte'], ['glossy', 'Glossy']]} onPick={(sharpen) => change({ sharpen })} /></div>
          <label className="field"><span>Metadata</span><select value={o.details} onChange={(e) => change({ details: e.target.value as ExportOptions['details'] })}><option value="all">Camera details, no location</option><option value="none">None</option></select></label>
          <label className="field"><span>File name</span><select value={o.naming} onChange={(e) => change({ naming: e.target.value as ExportOptions['naming'] })}><option value="film">Name, film</option><option value="name">Name</option><option value="number">Name, number</option></select></label>
          {failed.length > 0 && <p role="alert" style={{ color: '#f0a59c' }}>Not exported: {failed.join(' ')}</p>}
          <div className="end">
            {work && <span role="status" className="quiet" style={{ alignSelf: 'center', marginRight: 'auto' }}>{count > 1 ? `${work.index + 1} of ${count}` : 'Developing'} <span className="progress" style={{ display: 'inline-block', width: 90, verticalAlign: 'middle', marginLeft: 6 }}><i style={{ width: `${work.part * 100}%` }} /></span></span>}
            <button type="button" className="soft" onClick={onClose}>Cancel</button>
            <button type="submit" className="solid" disabled={!!work || (o.long > 0 && o.long < 64)}>{work ? 'Exporting' : `Export ${KIND[o.format]}`}</button>
          </div>
        </form>
      </div>
    </Dialog>
  )
}
