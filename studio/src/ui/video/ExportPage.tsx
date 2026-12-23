// The last page: what kind of file, how large, and where.
import { useEffect, useState } from 'react'
import type { VideoCodec } from 'mediabunny'
import { codecs, exportEdl, exportFrame, exportProject, exportSubtitles, exportVideo, place, suggestRate, type VideoOptions } from '../../video/export'
import { useSequence, useVideo } from '../../video/store'
import { sequenceEnd, timecode } from '../../video/timeline'
import { Pick, Slider } from '../bits'
import { Part } from './Inspector'

const PRESETS: { name: string; note: string; format: VideoOptions['format']; codec: VideoCodec; tall: number; k: number }[] = [
  { name: 'To share', note: 'H.264, 1080', format: 'mp4', codec: 'avc', tall: 1080, k: 1 },
  { name: 'To upload', note: 'H.264, full size', format: 'mp4', codec: 'avc', tall: 0, k: 1.8 },
  { name: 'To keep', note: 'Highest quality', format: 'mp4', codec: 'avc', tall: 0, k: 5 },
  { name: 'Small file', note: 'AV1, 1080', format: 'mp4', codec: 'av1', tall: 1080, k: 0.7 },
]
/** What was chosen for one timeline is not for another of a different shape. */
export function ExportSettings() {
  const s = useSequence((x) => x)
  return <Settings key={`${s.id} ${s.width} ${s.height} ${s.fps}`} />
}
function Settings() {
  const s = useSequence((x) => x)
  const name = useVideo((v) => v.project!.name)
  const at = (tall: number): [number, number] => { const k = tall ? Math.min(tall, Math.min(s.width, s.height)) / Math.min(s.width, s.height) : 1; return [Math.round((s.width * k) / 2) * 2, Math.round((s.height * k) / 2) * 2] }
  const [o, setO] = useState<VideoOptions>({ name, format: 'mp4', codec: 'avc', width: at(0)[0], height: at(0)[1], rate: suggestRate(s.width, s.height, s.fps, 'avc'), range: false, sound: true, separate: false })
  const [able, setAble] = useState<{ id: VideoCodec; name: string }[]>([])
  useEffect(() => { void codecs(o.width, o.height).then((list) => { setAble(list); if (list.length && !list.some((c) => c.id === o.codec)) setO((x) => ({ ...x, codec: list[0].id })) }) }, [o.width, o.height])
  const set = (patch: Partial<VideoOptions>) => setO((x) => ({ ...x, ...patch }))
  const settings = (p: (typeof PRESETS)[number]) => { const [width, height] = at(p.tall); return { format: p.format, codec: p.codec, width, height, rate: Math.round(suggestRate(width, height, s.fps, p.codec) * p.k) || 1 } }
  const inUse = PRESETS.find((p) => Object.entries(settings(p)).every(([k, v]) => o[k as keyof VideoOptions] === v))
  const sizes = [...new Set([0, 2160, 1440, 1080, 720, 480].filter((t) => t <= Math.min(s.width, s.height)).map((t) => at(t).join('x')))]
  const frames = o.range && s.range ? s.range[1] - s.range[0] : sequenceEnd(s)
  const allowed = able.filter((c) => o.format !== 'webm' || c.id === 'vp9' || c.id === 'av1')
  const go = async () => {
    const handle = await place(o)
    if (handle !== undefined) void exportVideo(o, handle)
  }
  return (
    <aside className="right wide" aria-label="Export settings">
      <div className="col scroll">
        <Part title="Export">
          <div className="picks" style={{ marginBottom: 8 }}>
            {PRESETS.filter((p) => able.some((c) => c.id === p.codec)).map((p) => <button key={p.name} className="pick" aria-pressed={p === inUse} onClick={() => set(settings(p))}><b>{p.name}</b><span>{p.note}</span></button>)}
          </div>
          <label className="field"><span>Name</span><input type="text" value={o.name} onChange={(e) => set({ name: e.target.value })} /></label>
        </Part>
        <Part title="Picture">
          <div className="picks">
            <Pick label="File" value={o.format} options={[{ id: 'mp4', name: 'MP4' }, { id: 'mov', name: 'MOV' }, { id: 'webm', name: 'WebM' }]} onPick={(v) => { const format = v as VideoOptions['format']; set({ format, ...(format === 'webm' && !['vp9', 'av1'].includes(o.codec) ? { codec: able.find((c) => c.id === 'vp9' || c.id === 'av1')?.id ?? 'vp9' } : {}) }) }} />
            <Pick label="Video" value={o.codec} options={allowed.map((c) => ({ id: c.id, name: c.name }))} onPick={(v) => { const codec = v as VideoCodec; set({ codec, rate: suggestRate(o.width, o.height, s.fps, codec) }) }} />
            <Pick label="Size" value={`${o.width}x${o.height}`} options={sizes.map((id) => ({ id, name: id.replace('x', ' × ') }))} onPick={(v) => { const [width, height] = v.split('x').map(Number); set({ width, height, rate: suggestRate(width, height, s.fps, o.codec) }) }} />
          </div>
          <div className="gap" />
          <Slider label="Quality" min={0} max={8} step={0.05} start={0} value={Math.log2(o.rate)} text={`${o.rate} Mb/s`} typed={{ value: o.rate, read: (v) => Math.log2(Math.max(1, v)) }} onHold={(v) => set({ rate: Math.round(2 ** v) })} onDone={(v) => set({ rate: Math.round(2 ** v) })} />
        </Part>
        <Part title="Include">
          <label className="check"><input type="checkbox" checked={o.sound} onChange={(e) => set({ sound: e.target.checked })} />Sound</label>
          <label className="check"><input type="checkbox" checked={o.range && !!s.range} disabled={!s.range} onChange={(e) => set({ range: e.target.checked })} />Only the marked range{!s.range && ' (mark it with I and O)'}</label>
          <label className="check"><input type="checkbox" checked={o.separate} onChange={(e) => set({ separate: e.target.checked })} />Each clip as a file of its own</label>
          <p className="quiet small" style={{ marginTop: 6 }}>{timecode(frames, s.fps)} at {s.fps} fps, about {Math.max(1, Math.round(((o.rate + 0.25) * frames) / s.fps / 8))} MB.</p>
          <button className="solid" style={{ marginTop: 8 }} disabled={!frames || !able.length || !o.name.trim()} onClick={go}>Export video</button>
          {!able.length && <p className="quiet small">This browser cannot encode video at this size.</p>}
        </Part>
        <Part title="Other files">
          <button className="row" onClick={exportFrame}><span className="grow">This frame</span><span className="quiet">PNG</span></button>
          <button className="row" onClick={exportSubtitles}><span className="grow">Titles as subtitles</span><span className="quiet">SRT</span></button>
          <button className="row" title="For other editors. Only the first video track's cuts." onClick={exportEdl}><span className="grow">Cut list</span><span className="quiet">EDL</span></button>
          <button className="row" title="Everything but the footage" onClick={exportProject}><span className="grow">Project</span><span className="quiet">JSON</span></button>
        </Part>
      </div>
    </aside>
  )
}
