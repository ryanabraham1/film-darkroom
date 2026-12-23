// The settings of what is picked on the timeline.
import { useState, type ReactNode } from 'react'
import { findCuts, steady } from '../../video/analysis'
import { cutOut, cleanVoice, denoiseClip, MODELS, type CutoutModel } from '../../video/ai'
import { crossfade, editTransition, freezeHere, picked as pickedIds, setCutout, setTrack, setTransition } from '../../video/commands'
import { BLENDS, TRANSITIONS, type Clip, type Marks, type Sequence, type Title } from '../../video/model'
import { reload } from '../../video/player'
import { markClip } from '../../video/marking'
import type { Find } from '../../video/marks'
import { attachTo, targetsFor } from '../../video/attach'
import { isDisplay, SPACES } from '../../video/spaces'
import { edit, editClips, letGo, mediaById, put, useSequence, useVideo, video } from '../../video/store'
import { findClip, sequenceEnd, setRate, setSpeed, timecode, trackOf } from '../../video/timeline'
import { FONTS } from '../../video/titles'
import { Pick, Segments, Slider } from '../bits'
import { ClipSlider } from './controls'
import { onClip } from './Monitor'
import { RampPart } from './Ramp'

export function Part({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return <section className="group"><div className="head"><h2>{title}</h2>{action}</div>{children}</section>
}
const Check = ({ on, children, onSet, title }: { on: boolean; children: ReactNode; onSet: (v: boolean) => void; title?: string }) => <label className="check" title={title}><input type="checkbox" checked={on} onChange={(e) => onSet(e.target.checked)} />{children}</label>
export const Ink = ({ label, value, onSet }: { label: string; value: string; onSet: (v: string, hold: boolean) => void }) => (
  <label className="ink"><span>{label}</span><input type="color" value={value} onChange={(e) => onSet(e.target.value, true)} onBlur={(e) => onSet(e.target.value, false)} /></label>
)

function Speed({ clip, ids }: { clip: Clip; ids: string[] }) {
  const [ripple, setRipple] = useState(true)
  const go = (v: number, hold = false) => edit('Speed', (s) => setSpeed(s, video().project!.media, ids, Math.min(20, Math.max(0.05, v)), ripple), hold)
  return (<>
    <Part title="Speed" action={clip.speed !== 1 && <button className="plain small" onClick={() => go(1)}>Reset</button>}>
      <Slider label="Speed" min={-4} max={4} step={0.01} value={Math.log2(clip.speed)} text={`${Math.round(clip.speed * 100)}%`} typed={{ value: Math.round(clip.speed * 100), read: (v) => Math.log2(Math.max(5, v) / 100) }} onHold={(v) => go(2 ** v, true)} onDone={(v) => go(2 ** v)} />
      <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', marginTop: 4 }}>
        <Check on={clip.reverse} onSet={(v) => editClips('Reverse', ids, (c) => { c.reverse = v })}>Backward</Check>
        <Check on={ripple} onSet={setRipple} title="What follows moves along when the clip gets longer or shorter">Move what follows</Check>
      </div>
    </Part>
    <RampPart key={clip.id} clip={clip} ids={ids} ripple={ripple} />
  </>)
}

function Place({ clip, ids }: { clip: Clip; ids: string[] }) {
  const base = { x: 0, y: 0, scale: 100, stretch: 100, rotate: 0, flipX: false, flipY: false, cropL: 0, cropT: 0, cropR: 0, cropB: 0, cropSoft: 0, opacity: 100 }
  const changed = Object.entries(base).some(([k, v]) => clip[k as 'x'] !== v || clip.keys[k]?.length)
  const c = { clip, ids }
  return (
    <Part title="Picture" action={changed && <button className="plain small" onClick={() => editClips('Reset picture', ids, (x) => { Object.assign(x, base); for (const k of Object.keys(base)) delete x.keys[k] })}>Reset</button>}>
      <ClipSlider {...c} path="opacity" label="Opacity" min={0} max={100} start={100} unit="%" />
      <ClipSlider {...c} path="scale" label="Scale" min={1} max={400} start={100} unit="%" step={0.5} />
      <ClipSlider {...c} path="x" label="Across" min={-100} max={100} step={0.1} places={1} />
      <ClipSlider {...c} path="y" label="Down" min={-100} max={100} step={0.1} places={1} />
      <ClipSlider {...c} path="rotate" label="Turn" min={-180} max={180} step={0.1} places={1} unit="°" />
      <ClipSlider {...c} path="stretch" label="Width" min={25} max={400} start={100} unit="%" />
      <div className="picks" style={{ margin: '6px 0' }}>
        <Pick label="Blend" value={clip.blend} options={BLENDS.map(([id, name]) => ({ id, name }))} onPick={(v) => editClips('Blend', ids, (x) => { x.blend = v as Clip['blend'] })} />
        <Pick label="Size" value={clip.fit} options={[{ id: 'fit', name: 'Fit inside' }, { id: 'fill', name: 'Fill the frame' }]} onPick={(v) => editClips('Size', ids, (x) => { x.fit = v as Clip['fit'] })} />
      </div>
      <div style={{ display: 'flex', gap: 14, marginBottom: 4 }}>
        <Check on={clip.flipX} onSet={(v) => editClips('Flip', ids, (x) => { x.flipX = v })}>Mirror</Check>
        <Check on={clip.flipY} onSet={(v) => editClips('Flip', ids, (x) => { x.flipY = v })}>Upside down</Check>
      </div>
      {(['cropL', 'cropR', 'cropT', 'cropB'] as const).map((k) => <ClipSlider key={k} {...c} path={k} label={{ cropL: 'Crop left', cropR: 'Crop right', cropT: 'Crop top', cropB: 'Crop bottom' }[k]} min={0} max={100} step={0.1} places={1} />)}
      <ClipSlider {...c} path="cropSoft" label="Soft edge" min={0} max={100} />
    </Part>
  )
}

function AttachPart({ clip, s }: { clip: Clip; s: Sequence }) {
  const [picked, pick] = useState('')
  const [scale, setScale] = useState(true)
  const [turn, setTurn] = useState(true)
  const { under, targets } = targetsFor(s, clip)
  if (!under.length) return null
  const target = targets.find((t) => t.id === picked) ?? targets[0]
  return (
    <Part title="Attach to something moving">
      {target ? <>
        <Pick label="Follow" value={target.id} options={targets} onPick={pick} />
        {target.window && <div style={{ display: 'flex', gap: 14, margin: '6px 0' }}><Check on={scale} onSet={setScale}>Grow with it</Check><Check on={turn} onSet={setTurn}>Turn with it</Check></div>}
        <button className="soft" style={{ marginTop: 4 }} onClick={() => attachTo(clip.id, target, { scale, turn })}>Attach</button>
        <p className="quiet small">Place the clip where it should be at this frame first. Attaching replaces its keys for place, scale and turn.</p>
      </> : <p className="quiet small">Make something in the clip below to follow: a window that follows it, in Color, or a cutout.</p>}
    </Part>
  )
}

function MarkPart({ clip }: { clip: Clip }) {
  const [find, setFind] = useState<Find>('bright')
  const [part, setPart] = useState(10)
  const [most, setMost] = useState(24)
  return (
    <Part title="Tracking marks">
      <Segments label="Mark what is" value={find} options={[['bright', 'Bright'], ['dark', 'Dark'], ['moving', 'Moving']]} onPick={setFind} />
      <div className="gap" />
      <Slider label="How much of it" min={1} max={40} start={10} unit="%" value={part} onHold={setPart} onDone={setPart} />
      <Slider label="Most boxes" min={2} max={80} start={24} value={most} onHold={setMost} onDone={setMost} />
      <button className="soft" style={{ marginTop: 4 }} onClick={() => markClip(clip, { find, part, most })}>Add marks</button>
      <p className="quiet small">Boxes, numbers and arcs that hold on to parts of the picture, as a clip of their own above this one.</p>
    </Part>
  )
}
function MarksLook({ clip, ids }: { clip: Clip; ids: string[] }) {
  const m = clip.marks!
  const set = (patch: Partial<Marks>, hold = false) => editClips('Tracking marks', ids, (c) => { if (c.marks) Object.assign(c.marks, patch) }, hold)
  const slide = (key: 'fill' | 'outline' | 'links' | 'text', label: string, max: number, start: number, step = 1, places = 0) => <Slider label={label} min={0} max={max} start={start} step={step} places={places} value={m[key]} onHold={(v) => set({ [key]: v }, true)} onDone={(v) => set({ [key]: v })} />
  return (
    <Part title="Tracking marks">
      <div className="picks" style={{ marginBottom: 6 }}><Ink label="Boxes" value={m.color} onSet={(color, hold) => set({ color }, hold)} /><Ink label="Lines and numbers" value={m.ink} onSet={(ink, hold) => set({ ink }, hold)} /></div>
      {slide('fill', 'Boxes', 100, 50)}{slide('outline', 'Outline', 100, 0)}{slide('links', 'Arcs from each', 4, 1)}{slide('text', 'Numbers', 4, 1.1, 0.1, 1)}
    </Part>
  )
}

function CutoutPart({ clip, ids }: { clip: Clip; ids: string[] }) {
  const [model, setModel] = useState<CutoutModel>('people')
  const c = clip.cutout
  const point = (hint: string, use: (at: [number, number]) => void) => put({ picking: { hint, pick: (_w, u, v) => {
    put({ picking: null })
    const [x, y] = onClip(clip, u, v)
    if (x >= 0 && y >= 0 && x <= 1 && y <= 1) use([x, y])
  } } })
  const start = () => (model === 'object' ? point('Click the subject to cut out', (at) => void cutOut(clip, 'object', at)) : void cutOut(clip, model))
  return (
    <Part title="Cut out the subject" action={c && <button className="plain small" onClick={() => editClips('Remove cutout', ids, (x) => { x.cutout = null })}>Remove</button>}>
      {c && <>
        <div style={{ display: 'flex', gap: 14, marginBottom: 4 }}><Check on={c.on} onSet={(v) => setCutout(ids, { on: v })} title="Off, the masks can still be used by nodes in Color">Hide the rest of the picture</Check></div>
        <Segments label="Keep" value={c.show} options={[['subject', 'Subject'], ['background', 'Background']]} onPick={(v) => setCutout(ids, { show: v })} />
        <div className="gap" />
        <Slider label="Edge" min={-100} max={100} value={c.shrink} onHold={(v) => setCutout(ids, { shrink: v }, true)} onDone={(v) => setCutout(ids, { shrink: v })} />
        <Slider label="Softness" min={0} max={100} value={c.feather} onHold={(v) => setCutout(ids, { feather: v }, true)} onDone={(v) => setCutout(ids, { feather: v })} />
        <div className="trio" role="group" aria-label="Correct the cutout">
          <button className="soft" title="Click something that was left out" onClick={() => point('Click what else belongs to it', (at) => void cutOut(clip, 'object', at, true))}>Add a part</button>
          <button className="soft" title="Click something that should not be in it, from this frame on" onClick={() => point('Click what does not belong to it', (at) => void cutOut(clip, 'object', at, false, { not: true, onward: true }))}>Not this</button>
          <button className="soft" title="Go to where it goes wrong and click the subject. Earlier frames stay as they are." onClick={() => point('Click the subject again', (at) => void cutOut(clip, 'object', at, false, { onward: true }))}>Fix from here</button>
        </div>
      </>}
      <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
        <span style={{ flex: 1, minWidth: 0 }}><Pick label="Find" value={model} options={Object.entries(MODELS).filter(([, m]) => m.for === 'cutout').map(([id, m]) => ({ id, name: m.name }))} onPick={(v) => setModel(v as CutoutModel)} /></span>
        <button className="soft" onClick={start}>{c ? 'Redo' : 'Cut out'}</button>
      </div>
      <p className="quiet small">{MODELS[model].note}</p>
    </Part>
  )
}

function Repair({ clip, ids }: { clip: Clip; ids: string[] }) {
  const s = clip.steady
  const set = (label: string, recipe: (x: NonNullable<Clip['steady']>) => void, hold = false) => editClips(label, ids, (c) => { if (c.steady) recipe(c.steady) }, hold)
  return (
    <Part title="Repair">
      <div className="pair"><button className="soft" onClick={() => steady(clip)}>{s ? 'Steady again' : 'Steady the camera'}</button>
        <button className="soft" title="For footage that was already edited" onClick={() => findCuts(clip)}>Find its cuts</button></div>
      {s && <>
        <div style={{ display: 'flex', gap: 14, margin: '6px 0 2px' }}><Check on={s.on} onSet={(v) => set('Steady', (x) => { x.on = v })}>Steadied</Check><Check on={s.zoom} onSet={(v) => set('Steady', (x) => { x.zoom = v })}>Hide moving edges</Check></div>
        <Slider label="Smoothness" min={0} max={100} value={s.smooth} onHold={(v) => set('Steady', (x) => { x.smooth = v }, true)} onDone={(v) => set('Steady', (x) => { x.smooth = v })} />
      </>}
      <div className="pair" style={{ marginTop: 6 }}>
        {clip.clean ? <button className="soft" onClick={() => { editClips('Use the original', ids, (c) => { c.clean = null }); reload() }}>Use the original</button> : <button className="soft" onClick={() => denoiseClip(clip)}>Denoise with AI</button>}
        <button className="soft" onClick={freezeHere}>Freeze this frame</button>
      </div>
      <p className="quiet small">{clip.clean ? 'A denoised copy is in use.' : MODELS.denoise.note}</p>
    </Part>
  )
}

function TitlePart({ clip, ids }: { clip: Clip; ids: string[] }) {
  const t = clip.title!
  const set = (patch: Partial<Title>, hold = false) => editClips('Title', ids, (c) => { if (c.title) Object.assign(c.title, patch) }, hold)
  const slide = (key: keyof Title, label: string, min: number, max: number, start = 0, step = 1, places = 0) => <Slider label={label} min={min} max={max} start={start} step={step} places={places} value={t[key] as number} onHold={(v) => set({ [key]: v }, true)} onDone={(v) => set({ [key]: v })} />
  return (
    <Part title="Title">
      <textarea aria-label="Text" rows={Math.min(8, t.text.split('\n').length + 1)} value={t.text} onChange={(e) => set({ text: e.target.value }, true)} onBlur={letGo} />
      <div className="picks" style={{ margin: '6px 0' }}>
        <Pick label="Font" value={t.font} options={FONTS.map(([id, name]) => ({ id, name }))} onPick={(font) => set({ font })} />
        <Pick label="Weight" value={String(t.weight)} options={[['300', 'Light'], ['400', 'Regular'], ['500', 'Medium'], ['600', 'Semibold'], ['800', 'Heavy']].map(([id, name]) => ({ id, name }))} onPick={(v) => set({ weight: Number(v) })} />
        <Pick label="Movement" value={t.motion} options={[['none', 'None'], ['fade', 'Fade'], ['rise', 'Rise'], ['type', 'Typed'], ['track', 'Spread apart'], ['scroll', 'Scroll up']].map(([id, name]) => ({ id, name }))} onPick={(v) => set({ motion: v as Title['motion'] })} />
        <Ink label="Color" value={t.color} onSet={(color, hold) => set({ color }, hold)} />
      </div>
      <Segments label="Align" value={t.align} options={[['left', 'Left'], ['center', 'Center'], ['right', 'Right']]} onPick={(align) => set({ align })} />
      <div className="gap" />
      {slide('size', 'Size', 1, 40, 9, 0.1, 1)}{slide('x', 'Across', 0, 100, 50, 0.1, 1)}{slide('y', 'Down', 0, 100, 50, 0.1, 1)}
      {slide('spacing', 'Letter space', -10, 100)}{slide('leading', 'Line space', 70, 250, 120)}{slide('motionLength', 'Move over', 1, 96, 12)}
      {slide('outline', 'Outline', 0, 100)}{t.outline > 0 && <Ink label="Outline color" value={t.outlineColor} onSet={(outlineColor, hold) => set({ outlineColor }, hold)} />}
      {slide('shadow', 'Shadow', 0, 100)}{slide('box', 'Box', 0, 100)}{t.box > 0 && <Ink label="Box color" value={t.boxColor} onSet={(boxColor, hold) => set({ boxColor }, hold)} />}
      <Check on={t.italic} onSet={(italic) => set({ italic })}>Slanted</Check>
    </Part>
  )
}

function PassagePart({ clip, s }: { clip: Clip; s: Sequence }) {
  const t = clip.transition!
  const sound = trackOf(s, clip.id)?.kind === 'audio'
  const aimed = ['wipe', 'slide', 'push', 'whip', 'blinds', 'leak'].includes(t.kind)
  const soft = ['wipe', 'iris', 'clock', 'blinds', 'blocks', 'melt'].includes(t.kind)
  return (
    <Part title={sound ? 'Crossfade' : 'Transition'} action={<button className="plain small" onClick={() => setTransition(null, clip.id)}>Remove</button>}>
      {!sound && <Pick label="Kind" value={t.kind} options={TRANSITIONS.map(([id, name]) => ({ id, name }))} onPick={(v) => setTransition(v as typeof t.kind, clip.id)} />}
      <div className="gap" />
      <Slider label="Length" min={2} max={Math.round(s.fps * 4)} value={t.length} text={`${(t.length / s.fps).toFixed(2)} s`} typed={{ value: Number((t.length / s.fps).toFixed(2)), read: (v) => Math.round(v * s.fps) }} onHold={(v) => editTransition(clip.id, { length: v }, true)} onDone={(v) => editTransition(clip.id, { length: v })} />
      {aimed && !sound && <Slider label="Direction" min={-180} max={180} unit="°" value={t.angle} onHold={(v) => editTransition(clip.id, { angle: v }, true)} onDone={(v) => editTransition(clip.id, { angle: v })} />}
      {soft && !sound && <Slider label="Soft edge" min={0} max={100} value={t.soft} onHold={(v) => editTransition(clip.id, { soft: v }, true)} onDone={(v) => editTransition(clip.id, { soft: v })} />}
    </Part>
  )
}

function Sound({ clip, ids, s }: { clip: Clip; ids: string[]; s: Sequence }) {
  const track = trackOf(s, clip.id)!
  const c = { clip, ids }
  const voice = clip.isolate > 0
  const fade = (key: 'fadeIn' | 'fadeOut', label: string) => <Slider label={label} min={0} max={Math.min(clip.length, Math.round(s.fps * 10))} value={clip[key]} text={`${(clip[key] / s.fps).toFixed(2)} s`} typed={{ value: Number((clip[key] / s.fps).toFixed(2)), read: (v) => Math.round(v * s.fps) }} onHold={(v) => editClips('Fade', ids, (x) => { x[key] = v }, true)} onDone={(v) => editClips('Fade', ids, (x) => { x[key] = v })} />
  const eq = (key: keyof typeof track.eq, label: string, min: number, max: number, unit: string, start = 0, step = 0.5) => <Slider label={label} min={min} max={max} step={step} start={start} unit={unit} value={track.eq[key]} places={step < 1 ? 1 : 0} onHold={(v) => setTrack(track.id, 'Tone of track', (t) => { t.eq[key] = v }, true)} onDone={(v) => setTrack(track.id, 'Tone of track', (t) => { t.eq[key] = v })} />
  const sq = (key: 'threshold' | 'ratio' | 'makeup', label: string, min: number, max: number, unit: string, start: number, step = 0.5) => <Slider label={label} min={min} max={max} step={step} places={1} start={start} unit={unit} value={track.squash[key]} onHold={(v) => setTrack(track.id, 'Compressor', (t) => { t.squash[key] = v }, true)} onDone={(v) => setTrack(track.id, 'Compressor', (t) => { t.squash[key] = v })} />
  return (
    <>
      <Part title="Sound">
        <ClipSlider {...c} path="gain" label="Volume" min={-60} max={24} step={0.1} places={1} />
        <ClipSlider {...c} path="pan" label="Left, right" min={-100} max={100} still />
        {fade('fadeIn', 'Fade in')}{fade('fadeOut', 'Fade out')}
        <div className="pair" style={{ marginTop: 6 }}><button className="soft" onClick={crossfade}>Crossfade at cut</button><button className="soft" onClick={() => cleanVoice(clip)}>{voice ? 'Clean again' : 'Clean up voices'}</button></div>
        {voice && <ClipSlider {...c} path="isolate" label="Noise removed" min={0} max={100} still />}
        <p className="quiet small">{MODELS.voice.note}</p>
      </Part>
      <Part title={`Tone of ${track.name}`}>
        {eq('low', 'Bass', -18, 18, ' dB')}{eq('mid', 'Middle', -18, 18, ' dB')}{eq('midHz', 'Middle at', 200, 6000, ' Hz', 1500, 10)}{eq('high', 'Treble', -18, 18, ' dB')}{eq('cut', 'Cut below', 20, 400, ' Hz', 20, 1)}
      </Part>
      <Part title={`Compressor of ${track.name}`} action={<Check on={track.squash.on} onSet={(v) => setTrack(track.id, 'Compressor', (t) => { t.squash.on = v })}>On</Check>}>
        {track.squash.on ? <>{sq('threshold', 'Over', -60, 0, ' dB', -20)}{sq('ratio', 'Ratio', 1, 20, ':1', 3, 0.1)}{sq('makeup', 'Raise after', 0, 24, ' dB', 0)}</> : <p className="quiet small">Evens out loud and quiet parts of the track.</p>}
      </Part>
    </>
  )
}

const SIZES = [['1920x1080', '1920 × 1080'], ['3840x2160', '3840 × 2160'], ['1080x1920', '1080 × 1920, upright'], ['1080x1080', '1080 × 1080, square'], ['1080x1350', '1080 × 1350, 4:5'], ['4096x1716', '4096 × 1716, 2.39:1'], ['1920x804', '1920 × 804, 2.39:1'], ['1440x1080', '1440 × 1080, 4:3']] as const
export function TimelinePart() {
  const s = useSequence((x) => x)
  const size = `${s.width}x${s.height}`
  return (
    <Part title={s.name}>
      <div className="picks">
        <Pick label="Frame" value={size} options={[...(SIZES.some(([id]) => id === size) ? [] : [{ id: size, name: `${s.width} × ${s.height}` }]), ...SIZES.map(([id, name]) => ({ id, name }))]} onPick={(v) => { const [w, h] = v.split('x').map(Number); edit('Frame size', (d) => { d.width = w; d.height = h }) }} />
        <Pick label="Frames each second" value={String(s.fps)} options={[...new Set([s.fps, 23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60])].map((v) => ({ id: String(v), name: String(v) }))} onPick={(v) => edit('Frame rate', (d) => setRate(d, Number(v)))} />
        <Pick label="Finished as" value={s.out} options={SPACES.filter((x) => isDisplay(x.id)).map((x) => ({ id: x.id, name: x.name }))} onPick={(v) => edit('Finished as', (d) => { d.out = v as Sequence['out'] })} />
      </div>
      <p className="quiet small">{timecode(sequenceEnd(s), s.fps)} long. Pick a clip to see its settings.</p>
    </Part>
  )
}

export function Inspector() {
  const s = useSequence((x) => x)
  const picked = useVideo((v) => v.picked)
  const main = findClip(s, picked[0] ?? null)
  if (!main) return <aside className="right" aria-label="Settings"><div className="col scroll"><TimelinePart /></div></aside>
  const all = pickedIds()
  const pictures = all.filter((id) => trackOf(s, id)?.kind === 'video')
  const sounds = all.filter((id) => trackOf(s, id)?.kind === 'audio')
  const picture = findClip(s, pictures.includes(main.id) ? main.id : pictures[0] ?? null)
  const sound = findClip(s, sounds.includes(main.id) ? main.id : sounds[0] ?? null)
  const media = picture && mediaById(picture.media)
  const video_ = picture?.kind === 'media' && media?.kind === 'video'
  const passage = [picture, sound].find((c) => c?.transition)
  return (
    <aside className="right" aria-label="Settings">
      <div className="col scroll">
        <section className="group" style={{ borderTop: 0 }}>
          <div className="head"><h2 className="grow">{all.length > 2 || pictures.length > 1 ? `${all.length} clips` : main.name || 'Clip'}</h2><Check on={main.on} onSet={(v) => editClips('Clip on or off', all, (c) => { c.on = v })}>On</Check></div>
          <span className="quiet small">{timecode(main.length, s.fps)}{media ? `, ${media.width} × ${media.height}${media.fps ? `, ${media.fps} fps` : ''}` : ''}</span>
          {picture?.kind === 'media' && media && <Pick label="Recorded as" value={picture.space ?? media.space} options={SPACES.map((x) => ({ id: x.id, name: x.name }))} onPick={(v) => editClips('Recorded as', pictures, (c) => { c.space = v })} />}
          {picture?.kind === 'solid' && <Ink label="Color" value={picture.color} onSet={(v, hold) => editClips('Color', pictures, (c) => { c.color = v }, hold)} />}
        </section>
        {passage && <PassagePart clip={passage} s={s} />}
        {picture?.kind === 'title' && <TitlePart clip={picture} ids={pictures} />}
        {picture?.kind === 'marks' && <MarksLook clip={picture} ids={pictures} />}
        {picture && picture.kind !== 'adjust' && <Place clip={picture} ids={pictures} />}
        {picture && picture.kind !== 'adjust' && picture.kind !== 'marks' && <AttachPart key={picture.id} clip={picture} s={s} />}
        {picture?.kind === 'adjust' && <Part title="Adjustment"><ClipSlider clip={picture} ids={pictures} path="opacity" label="Strength" min={0} max={100} start={100} unit="%" /><button className="soft" onClick={() => put({ page: 'color' })}>Grade it in Color</button></Part>}
        {picture?.kind === 'media' && media && <CutoutPart clip={picture} ids={pictures} />}
        {(video_ || (sound && !picture)) && !main.freeze && <Speed clip={picture ?? sound!} ids={all} />}
        {video_ && <MarkPart clip={picture} />}
        {video_ && !picture.freeze && <Repair clip={picture} ids={pictures} />}
        {sound && <Sound clip={sound} ids={sounds} s={s} />}
      </div>
    </aside>
  )
}
