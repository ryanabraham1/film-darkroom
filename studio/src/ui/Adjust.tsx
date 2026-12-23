// The right-hand panel of settings that apply to the whole photo.
import { useRef, useState } from 'react'
import { P3_REC2020, apply as times, describeLight, oklab, srgbDecode } from '../engine/color'
import { hasTones, mediumOf } from '../engine/film'
import { autoLight, curveThrough, regionCurve, whiteForGray, whiteOf } from '../engine/settings'

import { neutral, set, starting, type CurveChannel, type Point, type PointColor, type WhiteBalanceMode } from '../state/edit'
import { FORMATS, MEDIA, family, filmById, mediumName, usualMedium } from '../state/films'
import { photoById } from '../state/library'
import { apply, change, currentEdit, colorBeforePoints, preview, resetPaths, sceneColor, session, setSession, useEdit, useSession } from '../state/session'
import { Chips, EditSlider, Fold, Pick, Slider, signed } from './bits'

function FilmPanel() {
  const film = useEdit((e) => e.film)
  const info = filmById(film.id)
  if (!info)
    return (
      <section className="group">
        <div className="head"><h2>Film</h2></div>
        <p className="quiet">No film. Pick one on the left to develop this photo on it.</p>
      </section>
    )
  const kind = family(info)
  const media = MEDIA.filter((m) => m.for.includes(kind))
  const usual = usualMedium(info)
  const medium = mediumOf(film)
  const [low, high] = [Math.min(-1, ...info.push), Math.max(2, ...info.push)]
  const effective = Math.round(info.iso * 2 ** -film.ev)
  return (
    <section className="group">
      <div className="head"><h2>Film</h2><button className="plain" onClick={() => resetPaths('Reset film', ['film'])}>Remove film</button></div>
      <div className="headline"><span style={{ fontSize: 18, lineHeight: '24px', fontWeight: 600, color: 'var(--strong)' }}>{info.name}</span><span className="quiet">{info.type}</span></div>
      <div className="picks" style={{ marginBottom: 6 }}>
        <Pick label="Format" value={film.format} options={FORMATS} onPick={(v) => change('Format', 'film.format', v)} />
        <Pick label={medium === 'negative' || medium === 'screen' ? 'Seen as' : 'Printed on'} value={film.medium}
          options={[{ id: 'auto', name: mediumName(usual) }, ...media.filter((m) => m.id !== usual)]}
          onPick={(v) => change('Print', 'film.medium', v)} />
        {hasTones(medium) && kind !== 'bw' && <Pick label="Print tones" value={film.tones}
          options={[{ id: 'true', name: 'As the print shows them' }, { id: 'soft', name: 'Softened for screens' }]}
          onPick={(v) => change('Print tones', 'film.tones', v)} />}
      </div>
      <EditSlider path="film.ev" label="Exposed at" name="Film exposure" min={-3} max={3} step={0.1} places={1} unit=" EV" />
      <EditSlider path="film.push" label="Push or pull" min={low} max={high} step={0.5} places={1} />
      <EditSlider path="film.grain" label="Grain" name="Film grain" min={0} max={200} start={100} unit="%" />
      <EditSlider path="film.halation" label="Halation" min={0} max={200} start={100} unit="%" />
      <EditSlider path="film.print" label={medium === 'screen' ? 'Scan light' : 'Print light'} min={-2} max={2} step={0.05} places={2} />
      {medium === 'vc_bw_multigrade' && <EditSlider path="film.contrast" label="Paper contrast" min={-100} max={100} />}
      <details>
        <summary className="plain" style={{ cursor: 'pointer', padding: '6px 0' }}>More film settings</summary>
        <EditSlider path="film.grainSize" label="Grain size" name="Film grain size" min={25} max={400} start={100} unit="%" />
        {kind !== 'bw' && <>
          <EditSlider path="film.couplers" label="Dye couplers" min={0} max={200} start={100} unit="%" />
          <EditSlider path="film.cyan" label="Print cyan" min={-30} max={30} track="linear-gradient(90deg,#c05a4a,#8a8a8a,#46a3a0)" />
          <EditSlider path="film.magenta" label="Print magenta" min={-30} max={30} track="linear-gradient(90deg,#4f9a55,#8a8a8a,#b05aa5)" />
          <EditSlider path="film.yellow" label="Print yellow" min={-30} max={30} track="linear-gradient(90deg,#4d7fc4,#8a8a8a,#c9b23c)" />
          <EditSlider path="film.bleach" label="Bleach bypass" min={0} max={100} />
        </>}
        <EditSlider path="film.flash" label="Pre-flash" min={0} max={100} />
        <EditSlider path="film.expired" label="Years expired" min={0} max={50} />
        <EditSlider path="film.shutter" label="Long exposure" min={0} max={300} unit=" s" />
      </details>
      {film.push !== 0 && Math.abs(film.ev + film.push) > 0.05 && <p className="quiet small">{film.push > 0 ? 'Pushing makes up for giving the film less light' : 'Pulling makes up for giving the film more light'}. <button className="plain" style={{ textDecoration: 'underline' }} onClick={() => change('Film exposure', 'film.ev', -film.push)}>Expose it at {signed(-film.push, 1)} EV</button></p>}
      <p className="quiet small">ISO {info.iso}{film.ev !== 0 && `, shot at ${effective}`}{film.push !== 0 && `, ${film.push > 0 ? 'pushed' : 'pulled'} ${Math.abs(film.push)}`}</p>
    </section>
  )
}

function LightPanel() {
  const auto = () => {
    const { loaded } = session()
    if (loaded) apply('Auto light', { ...currentEdit(), light: autoLight(loaded) })
  }
  return (
    <section className="group">
      <div className="head"><h2>Light</h2><button className="plain" onClick={auto}>Auto</button></div>
      <EditSlider path="light.exposure" label="Exposure" min={-5} max={5} step={0.05} places={2} />
      <EditSlider path="light.contrast" label="Contrast" min={-100} max={100} />
      <EditSlider path="light.highlights" label="Highlights" min={-100} max={100} />
      <EditSlider path="light.shadows" label="Shadows" min={-100} max={100} />
      <EditSlider path="light.whites" label="Whites" min={-100} max={100} />
      <EditSlider path="light.blacks" label="Blacks" min={-100} max={100} />
    </section>
  )
}

const WHITES: { id: WhiteBalanceMode; name: string }[] = [
  { id: 'asShot', name: 'As shot' }, { id: 'auto', name: 'Auto' }, { id: 'film', name: 'As the film sees it' }, { id: 'daylight', name: 'Daylight' },
  { id: 'cloudy', name: 'Cloudy' }, { id: 'shade', name: 'Shade' }, { id: 'tungsten', name: 'Tungsten' }, { id: 'fluorescent', name: 'Fluorescent' },
  { id: 'flash', name: 'Flash' }, { id: 'custom', name: 'Custom' },
]
const kelvinAt = (t: number) => Math.round(1e6 / (1e6 / 2000 + (t / 100) * (1e6 / 25000 - 1e6 / 2000)) / 10) * 10
const sliderAt = (k: number) => ((1e6 / k - 1e6 / 2000) / (1e6 / 25000 - 1e6 / 2000)) * 100

function pickWhite() {
  setSession({
    picking: {
      hint: 'Click something that should be neutral gray',
      pick: async (u, v) => {
        const { loaded } = session()
        const color = await sceneColor(u, v)
        if (!loaded || !color || !color.every((c) => c > 0)) return
        const { temp, tint } = describeLight(whiteForGray(loaded, color))
        apply('White balance', { ...currentEdit(), wb: { mode: 'custom', temp, tint } })
      },
    },
  })
}

function ColorPanel() {
  const edit = useEdit((e) => e)
  const loaded = useSession((s) => s.loaded)
  const now = loaded ? whiteOf(edit.wb, loaded, edit.film.id) : { temp: 5500, tint: 0 }
  const custom = (patch: { temp?: number; tint?: number }, held: boolean) => {
    const wb = { mode: 'custom' as const, temp: now.temp, tint: now.tint, ...patch }
    held ? preview({ ...currentEdit(), wb }) : apply('White balance', { ...currentEdit(), wb })
  }
  return (
    <>
      <div className="picks" style={{ marginBottom: 6 }}>
        <Pick label="White balance" value={edit.wb.mode} options={edit.film.id ? WHITES : WHITES.filter((w) => w.id !== 'film')} onPick={(v) => change('White balance', 'wb', { ...edit.wb, ...now, mode: v, xyz: undefined })} />
        <button className="pick" onClick={pickWhite}><span>Pick white</span><b>From photo</b></button>
      </div>
      <Slider label="Temperature" min={0} max={100} step={0.25} value={sliderAt(Math.min(25000, Math.max(2000, now.temp)))} text={`${now.temp} K`} start={50} typed={{ value: now.temp, read: (k) => sliderAt(Math.min(25000, Math.max(2000, k))) }}
        track="linear-gradient(90deg,#4d7fc4,#8a8a8a,#c9a044)" onHold={(v) => custom({ temp: kelvinAt(v) }, true)} onDone={(v) => custom({ temp: kelvinAt(v) }, false)} />
      <Slider label="Tint" min={-100} max={100} value={Math.min(100, Math.max(-100, now.tint))} track="linear-gradient(90deg,#4f9a55,#8a8a8a,#b05aa5)"
        onHold={(v) => custom({ tint: v }, true)} onDone={(v) => custom({ tint: v }, false)} />
      <div className="gap" />
      <Chips label="Treatment" value={edit.color.treatment} options={[['color', 'Color'], ['bw', 'Black and white']]} onPick={(v) => change('Treatment', 'color.treatment', v)} />
      <EditSlider path="color.vibrance" label="Vibrance" min={-100} max={100} />
      <EditSlider path="color.saturation" label="Saturation" min={-100} max={100} track="linear-gradient(90deg,#6a6a6a,#c05a4a)" />
    </>
  )
}

const CHANNELS: [CurveChannel | 'sliders', string][] = [['sliders', 'Sliders'], ['rgb', 'RGB'], ['red', 'Red'], ['green', 'Green'], ['blue', 'Blue']]
const INK = { rgb: '#f2f2f2', red: '#e0665c', green: '#6fb765', blue: '#6f95e0' }

function CurvePanel() {
  const curve = useEdit((e) => e.curve)
  const histogram = useSession((s) => s.histogram)
  const [tab, setTab] = useState<CurveChannel | 'sliders'>('rgb')
  const [chosen, setChosen] = useState<number | null>(null)
  const box = useRef<HTMLDivElement>(null)
  const drag = useRef<{ points: Point[]; at: number } | null>(null)
  const points = tab === 'sliders' ? [] : curve[tab]
  const region = regionCurve(curve)
  const f = tab === 'sliders' ? region : curveThrough(points)
  const path = Array.from({ length: 97 }, (_, i) => `${i ? 'L' : 'M'}${(i * 2.5).toFixed(1)} ${(240 - Math.min(1, Math.max(0, f(i / 96))) * 240).toFixed(1)}`).join('')
  const row = tab === 'red' ? 0 : tab === 'green' ? 1 : tab === 'blue' ? 2 : 3
  let bars = ''
  if (histogram) {
    const values = Array.from(histogram.subarray(row * 256, row * 256 + 256), Math.sqrt)
    const top = [...values.slice(2, 254)].sort((a, b) => b - a)[4] || 1
    bars = `M0 240${values.map((v, i) => `L${((i / 255) * 240).toFixed(1)} ${(240 - Math.min(1, v / top) * 170).toFixed(1)}`).join('')}L240 240z`
  }
  const at = (e: React.PointerEvent): Point => {
    const r = box.current!.getBoundingClientRect()
    return [Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), Math.min(1, Math.max(0, 1 - (e.clientY - r.top) / r.height))]
  }
  const put = (held: boolean) => {
    if (tab === 'sliders' || !drag.current) return
    const list = drag.current.points.map((p) => p.map((v) => Math.round(v * 1000) / 1000) as Point)
    change('Tone curve', `curve.${tab}`, list, held)
  }
  const down = (e: React.PointerEvent) => {
    if (tab === 'sliders' || e.button !== 0) return
    e.currentTarget.setPointerCapture(e.pointerId)
    const p = at(e)
    const list = points.map((q) => [...q] as Point)
    let i = list.findIndex((q) => Math.hypot(q[0] - p[0], q[1] - p[1]) < 0.05)
    if (i < 0) {
      if (list.length >= 16) return
      list.push([p[0], p[1]])
      list.sort((a, b) => a[0] - b[0])
      i = list.findIndex((q) => q[0] === p[0] && q[1] === p[1])
    }
    drag.current = { points: list, at: i }
    setChosen(i)
    put(true)
  }
  const go = (e: React.PointerEvent) => {
    const d = drag.current
    if (!d) return
    const p = at(e)
    const [lo, hi] = [d.at ? d.points[d.at - 1][0] + 0.01 : 0, d.at < d.points.length - 1 ? d.points[d.at + 1][0] - 0.01 : 1]
    d.points[d.at] = [Math.min(hi, Math.max(lo, p[0])), p[1]]
    put(true)
  }
  const up = () => {
    if (!drag.current) return
    put(false)
    drag.current = null
  }
  const drop = (i: number | null) => {
    if (tab === 'sliders' || i === null || i <= 0 || i >= points.length - 1) return
    change('Tone curve', `curve.${tab}`, points.filter((_, k) => k !== i))
    setChosen(null)
  }
  const mark = chosen !== null ? points[chosen] : undefined
  return (
    <>
      <Chips tight label="Curve" value={tab} options={CHANNELS} onPick={(v) => { setTab(v); setChosen(null) }} />
      <div className="gap" />
      <div className="curve" ref={box} onPointerDown={down} onPointerMove={go} onPointerUp={up} onPointerCancel={up}
        tabIndex={0} role="application" aria-label="Tone curve. Click to add a point, drag to move it, Delete to remove it."
        onKeyDown={(e) => { if (e.key === 'Delete' || e.key === 'Backspace') { drop(chosen); e.preventDefault(); e.stopPropagation() } }}>
        <svg viewBox="0 0 240 240" fill="none">
          <path d="M60 0v240M120 0v240M180 0v240M0 60h240M0 120h240M0 180h240" stroke="#303030" />
          <path d={bars} fill="#303030" />
          <path d="M0 240 240 0" stroke="#4a4a4a" />
          <path d={path} stroke={tab === 'sliders' ? INK.rgb : INK[tab]} strokeWidth="1.75" />
          {points.map((p, i) => (
            <circle key={i} cx={p[0] * 240} cy={240 - p[1] * 240} r="4" strokeWidth="1.5" stroke="#f2f2f2" fill={i === chosen ? '#e8a33d' : '#1b1b1b'} onDoubleClick={() => drop(i)} />
          ))}
        </svg>
      </div>
      {tab === 'sliders' ? (
        <>
          <div className="gap" />
          <EditSlider path="curve.highlights" label="Highlights" name="Curve highlights" min={-100} max={100} />
          <EditSlider path="curve.lights" label="Lights" name="Curve lights" min={-100} max={100} />
          <EditSlider path="curve.darks" label="Darks" name="Curve darks" min={-100} max={100} />
          <EditSlider path="curve.shadows" label="Shadows" name="Curve shadows" min={-100} max={100} />
        </>
      ) : (
        <div className="headline quiet" style={{ margin: '4px 0 0' }}>
          <span>Input {mark ? Math.round(mark[0] * 255) : '–'}</span><span>Output {mark ? Math.round(mark[1] * 255) : '–'}</span>
          <button className="plain" disabled={chosen === null || chosen === 0 || chosen === points.length - 1} onClick={() => drop(chosen)}>Remove point</button>
        </div>
      )}
    </>
  )
}

export const HUES = [['Red', '#c8473f'], ['Orange', '#d0803a'], ['Yellow', '#c9b23c'], ['Green', '#5a9e4b'], ['Aqua', '#46a3a0'], ['Blue', '#4a74c8'], ['Purple', '#8059c0'], ['Magenta', '#bd4f9c']] as const

function pickPoint() {
  setSession({
    picking: {
      hint: 'Click a color in the photo to change',
      pick: async (u, v) => {
        const c = await colorBeforePoints(u, v)
        if (!c) return
        const lab = oklab(times(P3_REC2020, c.map(srgbDecode)))
        const point: PointColor = { l: lab[0], c: Math.hypot(lab[1], lab[2]), h: Math.atan2(lab[2], lab[1]), hue: 0, saturation: 0, luminance: 0, range: 40 }
        const edit = currentEdit()
        apply('Point color', set(edit, 'mixer.points', [...edit.mixer.points, point].slice(-8)))
      },
    },
  })
}

function PointColors() {
  const points = useEdit((e) => e.mixer.points)
  const [at, setAt] = useState(0)
  const i = Math.min(at, points.length - 1)
  const swatch = (p: PointColor) => `oklch(${p.l.toFixed(3)} ${p.c.toFixed(3)} ${((p.h * 180) / Math.PI).toFixed(1)})`
  return (
    <>
      <div className="chips" style={{ alignItems: 'center', margin: '6px 0' }}>
        {points.map((p, k) => <button key={k} aria-label={`Color ${k + 1}`} aria-pressed={k === i} onClick={() => setAt(k)} style={{ width: 24, height: 24, borderRadius: 5, background: swatch(p), outline: k === i ? '2px solid #f2f2f2' : undefined, outlineOffset: 1 }} />)}
        <button className="soft" disabled={points.length >= 8} onClick={() => { pickPoint(); setAt(points.length) }}>Pick from photo</button>
      </div>
      {i >= 0 && <>
        <EditSlider key={`h${i}`} path={`mixer.points.${i}.hue`} label="Hue" name="Point color" min={-100} max={100} />
        <EditSlider key={`s${i}`} path={`mixer.points.${i}.saturation`} label="Saturation" name="Point color" min={-100} max={100} />
        <EditSlider key={`l${i}`} path={`mixer.points.${i}.luminance`} label="Luminance" name="Point color" min={-100} max={100} />
        <EditSlider key={`r${i}`} path={`mixer.points.${i}.range`} label="Range" name="Point color" min={0} max={100} start={40} />
        <button className="plain" style={{ alignSelf: 'flex-end' }} onClick={() => apply('Point color', set(currentEdit(), 'mixer.points', points.filter((_, k) => k !== i)))}>Remove this color</button>
      </>}
    </>
  )
}

function MixerPanel() {
  const mono = useEdit((e) => e.color.treatment === 'bw')
  const [tab, setTab] = useState<'hue' | 'saturation' | 'luminance' | 'points'>('saturation')
  if (mono)
    return <>{HUES.map(([name, ink], i) => <EditSlider key={name} path={`mixer.bw.${i}`} label={name} name={`${name} in black and white`} min={-100} max={100} track={`linear-gradient(90deg,#141414,${ink},#f2f2f2)`} />)}</>
  const track = (i: number) => {
    const ink = HUES[i][1]
    if (tab === 'saturation') return `linear-gradient(90deg,#5a5a5a,${ink})`
    if (tab === 'luminance') return `linear-gradient(90deg,#1a1a1a,${ink},#f2f2f2)`
    return `linear-gradient(90deg,${HUES[(i + 7) % 8][1]},${ink},${HUES[(i + 1) % 8][1]})`
  }
  return (
    <>
      <Chips tight label="Mixer" value={tab} options={[['hue', 'Hue'], ['saturation', 'Saturation'], ['luminance', 'Luminance'], ['points', 'Point']]} onPick={setTab} />
      <div className="gap" />
      {tab === 'points' ? <PointColors /> : HUES.map(([name], i) => <EditSlider key={tab + name} path={`mixer.${tab}.${i}`} label={name} name={`${name} ${tab}`} min={-100} max={100} track={track(i)} />)}
    </>
  )
}

export function AdjustPanel({ onGrade }: { onGrade: () => void }) {
  const raw = useSession((s) => photoById(s.photoId)?.raw ?? false)
  const zoomed = useSession((s) => s.zoom !== 'fit')
  const base = starting(raw)
  const grading = useEdit((e) => JSON.stringify(e.grading) !== JSON.stringify(neutral().grading))
  return (
    <div className="scroll">
      <FilmPanel />
      <LightPanel />
      <Fold title="Color" paths={['wb', 'color']} base={base}><ColorPanel /></Fold>
      <Fold title="Presence" paths={['presence']} base={base}>
        <EditSlider path="presence.texture" label="Texture" min={-100} max={100} />
        <EditSlider path="presence.clarity" label="Clarity" min={-100} max={100} />
        <EditSlider path="presence.dehaze" label="Dehaze" min={-100} max={100} />
      </Fold>
      <Fold title="Tone curve" paths={['curve']} base={base}><CurvePanel /></Fold>
      <Fold title="Color mixer" paths={['mixer']} base={base}><MixerPanel /></Fold>
      <button className="fold" onClick={onGrade}>
        <span>Color grading{grading && <i className="dot" title="Changed" />}</span>
        <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M8 2 4 6l4 4" /></svg>
      </button>
      <Fold title="Detail" paths={['detail']} base={base}>
        {!zoomed && <p className="quiet small" style={{ marginBottom: 6 }}>Zoom to 100% to judge these.</p>}
        <EditSlider path="detail.sharpen" label="Sharpening" min={0} max={150} start={base.detail.sharpen} />
        <EditSlider path="detail.radius" label="Radius" name="Sharpening radius" min={0.5} max={3} step={0.1} places={1} start={1} />
        <EditSlider path="detail.detail" label="Fine detail" name="Sharpening detail" min={0} max={100} start={25} />
        <EditSlider path="detail.masking" label="Only edges" name="Sharpening edges" min={0} max={100} />
        <div className="gap" />
        <EditSlider path="detail.luminance" label="Noise" name="Noise reduction" min={0} max={100} />
        <EditSlider path="detail.luminanceDetail" label="Keep detail" name="Noise detail" min={0} max={100} start={50} />
        <EditSlider path="detail.color" label="Color noise" name="Color noise reduction" min={0} max={100} start={base.detail.color} />
        <EditSlider path="detail.colorDetail" label="Keep color" name="Color noise detail" min={0} max={100} start={50} />
      </Fold>
      <Fold title="Lens" paths={['lens']} base={base}>
        <EditSlider path="lens.distortion" label="Distortion" min={-100} max={100} />
        <EditSlider path="lens.vignette" label="Vignetting" name="Lens vignetting" min={-100} max={100} />
        <EditSlider path="lens.midpoint" label="Midpoint" name="Vignetting midpoint" min={0} max={100} start={50} />
        <EditSlider path="lens.red" label="Red and cyan" name="Color fringing" min={-100} max={100} />
        <EditSlider path="lens.blue" label="Blue and yellow" name="Color fringing" min={-100} max={100} />
        <EditSlider path="lens.purple" label="Purple edges" min={0} max={100} />
        <EditSlider path="lens.green" label="Green edges" min={0} max={100} />
      </Fold>
      <Fold title="Transform" paths={['transform']} base={base}>
        <EditSlider path="transform.vertical" label="Vertical" min={-100} max={100} />
        <EditSlider path="transform.horizontal" label="Horizontal" min={-100} max={100} />
        <EditSlider path="transform.rotate" label="Rotate" min={-10} max={10} step={0.1} places={1} />
        <EditSlider path="transform.aspect" label="Aspect" min={-100} max={100} />
        <EditSlider path="transform.scale" label="Scale" min={50} max={150} start={100} />
        <EditSlider path="transform.x" label="Move across" min={-100} max={100} step={0.1} places={1} />
        <EditSlider path="transform.y" label="Move up" min={-100} max={100} step={0.1} places={1} />
      </Fold>
      <Fold title="Effects" paths={['effects']} base={base}>
        <EditSlider path="effects.vignette" label="Vignette" min={-100} max={100} />
        <EditSlider path="effects.midpoint" label="Midpoint" name="Vignette midpoint" min={0} max={100} start={50} />
        <EditSlider path="effects.roundness" label="Roundness" name="Vignette roundness" min={-100} max={100} />
        <EditSlider path="effects.feather" label="Feather" name="Vignette feather" min={0} max={100} start={50} />
        <EditSlider path="effects.highlights" label="Highlights" name="Vignette highlights" min={0} max={100} />
        <div className="gap" />
        <EditSlider path="effects.grain" label="Added grain" min={0} max={100} />
        <EditSlider path="effects.grainSize" label="Size" name="Added grain size" min={0} max={100} start={25} />
        <EditSlider path="effects.grainRoughness" label="Roughness" name="Added grain roughness" min={0} max={100} start={50} />
      </Fold>
      <Fold title="Calibration" paths={['calibration']} base={base}>
        <EditSlider path="calibration.shadowTint" label="Shadow tint" min={-100} max={100} track="linear-gradient(90deg,#4f9a55,#8a8a8a,#b05aa5)" />
        {(['red', 'green', 'blue'] as const).map((c) => {
          const name = c[0].toUpperCase() + c.slice(1)
          return [
            <EditSlider key={`${c}h`} path={`calibration.${c}Hue`} label={`${name} hue`} name={`${name} primary`} min={-100} max={100} />,
            <EditSlider key={`${c}s`} path={`calibration.${c}Saturation`} label={`${name} sat.`} name={`${name} primary`} min={-100} max={100} />,
          ]
        })}
      </Fold>
      <div className="gap" />
    </div>
  )
}

