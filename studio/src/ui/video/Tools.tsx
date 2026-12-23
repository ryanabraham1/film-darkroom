// The grading tools for the node in hand, one panel at a time.
import { useState, type ReactNode } from 'react'
import { FORMATS, FILMS, family, filmById, mediumName, MEDIA, usualMedium } from '../../state/films'
import { hasTones, mediumOf } from '../../engine/film'
import type { Film, Point } from '../../state/edit'
import { autoColor, balanceTo, followWindow } from '../../video/analysis'
import { useLook } from '../../video/commands'
import { BLENDS, flatCurves, HUES_FLAT, newKeyer, newNode, noEffects, noFilm, ZONES, type GradeNode, type HueCurves, type Window, type WindowKind, type Zone } from '../../video/model'
import { across, around, dropWindow, leaveOut, shapeAt } from '../../video/params'
import { uid } from '../../state/edit'
import { currentClip, currentNode, editNode, gradeTime, keepLuts, put, useNode, useVideo, video, type Panel } from '../../video/store'
import { SPACES } from '../../video/spaces'
import { Icon, Pick, Segments, Slider } from '../bits'
import { CurveBox, NodeSlider, PlainWheel, Warp, Wheel } from './controls'
import { Part } from './Inspector'

const Reset = ({ on, onClick }: { on: boolean; onClick: () => void }) => (on ? <button className="plain small" onClick={onClick}>Reset</button> : null)
const Check = ({ on, children, onSet, title }: { on: boolean; children: ReactNode; onSet: (v: boolean) => void; title?: string }) => <label className="check" title={title}><input type="checkbox" checked={on} onChange={(e) => onSet(e.target.checked)} />{children}</label>
const under = (path: string, keys: string[]) => keys.some((k) => path === k || path.startsWith(`${k}.`))
/** Whether any of these are not as in a new node. What is animated counts, also where it passes through that. */
const differs = (n: GradeNode, keys: (keyof GradeNode)[]) => { const b = newNode(); return keys.some((k) => JSON.stringify(n[k]) !== JSON.stringify(b[k])) || Object.keys(n.keys).some((p) => under(p, keys)) }
const restore = (label: string, keys: (keyof GradeNode)[], paths: string[] = []) => editNode(label, (n) => {
  const b = newNode()
  for (const k of keys) (n as unknown as Record<string, unknown>)[k] = b[k]
  for (const p of Object.keys(n.keys)) if (under(p, [...keys, ...paths])) delete n.keys[p]
})

const WARM = 'linear-gradient(90deg,#4f7fd0,#b9b9b9,#e0a040)'
const TINT = 'linear-gradient(90deg,#58a05c,#b9b9b9,#b45bb0)'

function Wheels() {
  const [log, setLog] = useState(false)
  const light: (keyof GradeNode)[] = ['exposure', 'temp', 'tint', 'contrast', 'pivot', 'shadows', 'highlights', 'whites', 'blacks', 'saturation', 'boost', 'hue']
  const lit = useNode((n) => differs(n, light), false)
  const turned = useNode((n) => differs(n, log ? ['low', 'mid', 'high', 'offset', 'lowEdge', 'highEdge'] : ['lift', 'gamma', 'gain', 'offset']), false)
  return (
    <>
      <Part title="Balance" action={<span style={{ display: 'flex', gap: 10 }}><button className="plain small" title="Evens out black, white and brightness" onClick={autoColor}>Auto</button>
        <button className="plain small" onClick={() => put({ picking: { hint: 'Click something that should be gray', pick: (w) => { put({ picking: null }); balanceTo(w) } } })}>Pick gray</button>
        <Reset on={lit} onClick={() => restore('Reset balance', light)} /></span>}>
        <NodeSlider path="exposure" label="Exposure" min={-6} max={6} step={0.02} places={2} />
        <NodeSlider path="temp" label="Temperature" min={-100} max={100} track={WARM} />
        <NodeSlider path="tint" label="Tint" min={-100} max={100} track={TINT} />
        <NodeSlider path="contrast" label="Contrast" min={-100} max={100} />
        <NodeSlider path="pivot" label="Pivot" min={0.1} max={0.9} step={0.002} places={3} start={0.464} />
        <NodeSlider path="saturation" label="Saturation" min={-100} max={100} />
        <NodeSlider path="boost" label="Weak colors" min={-100} max={100} />
        <NodeSlider path="hue" label="Hue" min={-180} max={180} unit="°" />
        <div className="gap" />
        <NodeSlider path="highlights" label="Highlights" min={-100} max={100} />
        <NodeSlider path="shadows" label="Shadows" min={-100} max={100} />
        <NodeSlider path="whites" label="Whites" min={-100} max={100} />
        <NodeSlider path="blacks" label="Blacks" min={-100} max={100} />
      </Part>
      <Part title="Wheels" action={<Reset on={turned} onClick={() => restore('Reset wheels', log ? ['low', 'mid', 'high', 'offset', 'lowEdge', 'highEdge'] : ['lift', 'gamma', 'gain', 'offset'])} />}>
        <Segments label="Wheels" value={log ? 'log' : 'main'} options={[['main', 'Lift, gamma, gain'], ['log', 'By tone range']]} onPick={(v) => setLog(v === 'log')} />
        {log ? (
          <>
            <div className="wheels"><Wheel path="low" label="Low" title="Only the dark tones" /><Wheel path="mid" label="Middle" /><Wheel path="high" label="High" title="Only the bright tones" /><Wheel path="offset" label="Offset" title="Everything alike" /></div>
            <NodeSlider path="lowEdge" label="Low ends" min={0.05} max={0.6} step={0.005} places={2} start={0.33} />
            <NodeSlider path="highEdge" label="High starts" min={0.4} max={0.95} step={0.005} places={2} start={0.62} />
          </>
        ) : <div className="wheels"><Wheel path="lift" label="Lift" title="Moves black, leaves white" /><Wheel path="gamma" label="Gamma" title="Moves the middle" /><Wheel path="gain" label="Gain" title="Moves white, leaves black" /><Wheel path="offset" label="Offset" title="Everything alike" /></div>}
      </Part>
    </>
  )
}

const ZONE: Record<Zone, [string, string]> = {
  black: ['Black', '5 stops under and darker'], dark: ['Dark', '3 to 5 stops under'], shadow: ['Shadow', '1 to 3 stops under'],
  light: ['Light', 'Around middle gray'], highlight: ['Highlight', '2 to 4 stops over'], specular: ['Specular', '4 stops over and brighter'],
}
function Zones() {
  const zones = useNode((n) => n.zones, null as GradeNode['zones'] | null)
  const changed = useNode((n) => differs(n, ['zones']), false)
  if (!zones) return null
  return (
    <Part title="Zones of exposure" action={<Reset on={changed} onClick={() => restore('Reset zones', ['zones'])} />}>
      <p className="quiet small">Each wheel works on its own stops of light, and fades into the next.</p>
      <div className="wheels">
        {ZONES.map((z) => (
          <PlainWheel key={z} label={ZONE[z][0]} title={ZONE[z][1]} x={zones[z].x} y={zones[z].y} reach={0.4} onSet={(x, y, hold) => editNode(ZONE[z][0], (n) => { n.zones[z].x = x; n.zones[z].y = y }, hold)}>
            <NodeSlider still path={`zones.${z}.ev`} label="Light" min={-4} max={4} step={0.02} places={2} />
            <NodeSlider still path={`zones.${z}.sat`} label="Color" min={-1} max={1} step={0.01} places={2} />
          </PlainWheel>
        ))}
      </div>
    </Part>
  )
}

const CHANNELS = [['y', 'All', '#d8d8d8'], ['r', 'Red', '#d8685f'], ['g', 'Green', '#6fb573'], ['b', 'Blue', '#6d92e0']] as const
function Curves() {
  const [channel, setChannel] = useState<'y' | 'r' | 'g' | 'b'>('y')
  const curves = useNode((n) => n.curves, null as GradeNode['curves'] | null)
  const mixer = useNode((n) => n.mixer, [1, 0, 0, 0, 1, 0, 0, 0, 1])
  const mono = useNode((n) => n.mono, false)
  const keep = useNode((n) => n.keepLuma, false)
  const changed = useNode((n) => differs(n, ['curves', 'softLow', 'softHigh']), false)
  const mixed = useNode((n) => differs(n, ['mixer', 'mono', 'keepLuma']), false)
  const [out, setOut] = useState<'0' | '1' | '2'>('0')
  if (!curves) return null
  const ink = CHANNELS.find(([id]) => id === channel)![2]
  const set = (p: Point[], hold: boolean) => editNode('Curve', (n) => { n.curves[channel] = p }, hold)
  return (
    <>
      <Part title="Curves" action={<Reset on={changed} onClick={() => restore('Reset curves', ['curves', 'softLow', 'softHigh'])} />}>
        <Segments label="Channel" value={channel} options={CHANNELS.map(([id, name]) => [id, name] as const)} onPick={setChannel} />
        <CurveBox kind="tone" tall={250} points={curves[channel]} ink={ink} name="Curve" onSet={set} />
        <p className="quiet small">Click to add a point, double-click to take one away.</p>
        <div style={{ display: 'flex', gap: 6 }}>
          <button className="soft" onClick={() => set([[0, 0], [0.22, 0.16], [0.464, 0.464], [0.72, 0.79], [1, 1]], false)}>S curve</button>
          <button className="soft" onClick={() => set([[0, 0.2], [0.22, 0.28], [0.464, 0.464], [0.867, 0.77], [1, 0.84]], false)}>Faded</button>
          <button className="soft" onClick={() => editNode('Curve', (n) => { n.curves[channel] = flatCurves()[channel] })}>Straight</button>
        </div>
        <div className="gap" />
        <NodeSlider path="softHigh" label="Soft white" min={0} max={100} />
        <NodeSlider path="softLow" label="Soft black" min={0} max={100} />
      </Part>
      <Part title="Channel mixer" action={<Reset on={mixed} onClick={() => restore('Reset mixer', ['mixer', 'mono', 'keepLuma'])} />}>
        <Segments label="Output" value={out} options={[['0', 'Red out'], ['1', 'Green out'], ['2', 'Blue out']]} onPick={setOut} />
        <div className="gap" />
        <div className="keyless">{['Red in', 'Green in', 'Blue in'].map((name, i) => { const at = Number(out) * 3 + i; return <Slider key={name} label={name} min={-2} max={2} step={0.01} places={2} start={i === Number(out) ? 1 : 0} value={mixer[at]} onHold={(v) => editNode('Mixer', (n) => { n.mixer[at] = v }, true)} onDone={(v) => editNode('Mixer', (n) => { n.mixer[at] = v })} /> })}</div>
        <div style={{ display: 'flex', gap: 14, marginTop: 4 }}><Check on={keep} onSet={(v) => editNode('Mixer', (n) => { n.keepLuma = v })}>Keep brightness</Check><Check on={mono} onSet={(v) => editNode('Black and white', (n) => { n.mono = v })}>Black and white</Check></div>
      </Part>
    </>
  )
}

const HUE: [keyof HueCurves, string, 'hue' | 'level', string][] = [
  ['hueHue', 'Hue by hue', 'hue', 'Turns each hue towards another'], ['hueSat', 'Saturation by hue', 'hue', 'Makes each hue stronger or weaker'], ['hueLum', 'Brightness by hue', 'hue', 'Makes each hue lighter or darker'],
  ['lumSat', 'Saturation by brightness', 'level', 'Dark on the left, bright on the right'], ['satSat', 'Saturation by saturation', 'level', 'Weak colors on the left, strong ones on the right'], ['satLum', 'Brightness by saturation', 'level', 'Weak colors on the left, strong ones on the right'],
]
function Hues() {
  const hues = useNode((n) => n.hues, null as HueCurves | null)
  const [which, setWhich] = useState<keyof HueCurves | 'warp'>('hueSat')
  const changed = useNode((n) => (which === 'warp' ? n.warp.length > 0 : n.hues[which].length > 0), false)
  if (!hues) return null
  const row = HUE.find(([id]) => id === which)
  const pick = () => put({ picking: { hint: 'Click the color to change', pick: (w) => {
    put({ picking: null })
    if (!row || which === 'warp') return
    const [h, s, l] = hcl(w)
    const x = row[2] === 'hue' ? h / 360 : which === 'lumSat' ? l : s
    editNode('Hue curve', (n) => {
      const list = n.hues[which]
      // The color picked, and one to each side that holds its neighbors still. All go where the curve already is.
      const now = (row[2] === 'hue' ? around : across)(list)
      const gap = 0.08
      const near = row[2] === 'hue' ? [((x - gap) % 1 + 1) % 1, x, (x + gap) % 1] : [Math.max(0, x - gap), x, Math.min(1, x + gap)]
      n.hues[which] = [...list, ...near.filter((v) => list.every((p) => Math.abs(p[0] - v) > 0.02)).map((v) => [v, now(v)] as Point)].sort((a, b) => a[0] - b[0])
    })
  } } })
  return (
    <Part title={row?.[1] ?? 'Color warp'} action={<Reset on={changed} onClick={() => editNode('Reset hues', (n) => { if (which === 'warp') n.warp = []; else n.hues[which] = HUES_FLAT()[which] })} />}>
      <div className="chips">{[...HUE.map(([id, name]) => [id, name] as const), ['warp', 'Color warp'] as const].map(([id, name]) => <button key={id} className="chip" aria-pressed={which === id} onClick={() => setWhich(id)}>{name}</button>)}</div>
      {which === 'warp' ? <Warp /> : row && <>
        <CurveBox kind={row[2]} points={hues[which]} ink="#f0f0f0" name={row[1]} onSet={(p, hold) => editNode('Hue curve', (n) => { n.hues[which] = p }, hold)} />
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}><button className="soft" onClick={pick}>Pick from picture</button><span className="quiet small">{row[3]}. Points up raise it.</span></div>
      </>}
    </Part>
  )
}

/** Hue in degrees, saturation and brightness of a working color, as the shader counts them. */
export function hcl([r, g, b]: number[]): [number, number, number] {
  const x = r - (g + b) / 2
  const y = 0.8660254 * (g - b)
  return [((Math.atan2(y, x) * 180) / Math.PI + 360) % 360, Math.hypot(x, y) * 2.6, r * 0.26 + g * 0.64 + b * 0.1]
}
/** The colors picked for each node's key, so that leaving another out does not cost them. */
const liked = new Map<string, number[][]>()
function Keyer() {
  const k = useNode((n) => n.keyer, newKeyer())
  const subject = useNode((n) => n.subject, 'off' as GradeNode['subject'])
  const invert = useNode((n) => n.invertKey, false)
  const showKey = useVideo((s) => s.showKey)
  const cut = useVideo((s) => !!currentClip(s)?.cutout)
  const pick = (how: 'new' | 'more' | 'less') => put({ showKey: how === 'new' ? false : showKey, picking: { hint: how === 'new' ? 'Click the color to select' : how === 'more' ? 'Click a color to add' : 'Click a color to leave out', pick: (w) => {
    if (how === 'new') put({ picking: null })
    const [h, s, l] = hcl(w)
    const id = currentNode()?.id
    if (id && how !== 'less') liked.set(id, [...(how === 'more' ? liked.get(id) ?? [] : []), [h, s, l]])
    editNode('Color key', (n) => {
      const q = n.keyer
      if (how === 'new' || !q.on) {
        const gray = s < 0.06
        Object.assign(q, { on: true, hue: Math.round(h), hueWidth: gray ? 360 : 34, hueSoft: 18, satLow: gray ? 0 : Math.max(0, Math.round((s - 0.22) * 100)), satHigh: gray ? 14 : Math.min(100, Math.round((s + 0.35) * 100)), satSoft: 10, lumLow: Math.max(0, Math.round((l - 0.28) * 100)), lumHigh: Math.min(100, Math.round((l + 0.28) * 100)), lumSoft: 12 })
        return
      }
      const off = ((h - q.hue + 540) % 360) - 180
      if (how === 'more') {
        const [a, b] = [Math.min(-q.hueWidth / 2, off - 4), Math.max(q.hueWidth / 2, off + 4)]
        q.hue = Math.round((q.hue + (a + b) / 2 + 360) % 360)
        q.hueWidth = Math.min(360, Math.round(b - a))
        q.satLow = Math.min(q.satLow, Math.round(s * 100) - 3); q.satHigh = Math.max(q.satHigh, Math.round(s * 100) + 3)
        q.lumLow = Math.min(q.lumLow, Math.round(l * 100) - 3); q.lumHigh = Math.max(q.lumHigh, Math.round(l * 100) + 3)
        for (const key of ['satLow', 'lumLow', 'satHigh', 'lumHigh'] as const) q[key] = Math.min(100, Math.max(0, q[key]))
      } else {
        const way = leaveOut(q, [h, s, l], liked.get(n.id) ?? [])
        if (way) Object.assign(q, way)
      }
    })
  } } })
  return (
    <>
      <Part title="Color key" action={<span style={{ display: 'flex', gap: 12 }}><Check on={k.on} onSet={(v) => editNode('Color key', (n) => { n.keyer.on = v })}>On</Check><Reset on={k.on} onClick={() => editNode('Reset key', (n) => { n.keyer = newKeyer(); for (const p of Object.keys(n.keys)) if (p.startsWith('keyer.')) delete n.keys[p] })} /></span>}>
        <div style={{ display: 'flex', gap: 6, marginBottom: 6 }}><button className="soft" style={{ flex: 1 }} onClick={() => pick('new')}>Pick color</button><button className="soft" disabled={!k.on} onClick={() => pick('more')}>Add</button><button className="soft" disabled={!k.on} onClick={() => pick('less')}>Leave out</button><button className="soft" aria-pressed={showKey} onClick={() => put({ showKey: !showKey })}>{showKey ? 'Hide' : 'Show'}</button></div>
        <NodeSlider path="keyer.hue" label="Hue" min={0} max={360} unit="°" track="linear-gradient(90deg,hsl(0 60% 50%),hsl(60 60% 50%),hsl(120 60% 50%),hsl(180 60% 50%),hsl(240 60% 50%),hsl(300 60% 50%),hsl(360 60% 50%))" />
        <NodeSlider path="keyer.hueWidth" label="Hue range" min={0} max={360} unit="°" start={60} /><NodeSlider path="keyer.hueSoft" label="Hue softness" min={0} max={90} start={20} />
        <NodeSlider path="keyer.satLow" label="Color from" min={0} max={100} /><NodeSlider path="keyer.satHigh" label="Color to" min={0} max={100} start={100} /><NodeSlider path="keyer.satSoft" label="Color softness" min={0} max={50} start={10} />
        <NodeSlider path="keyer.lumLow" label="Light from" min={0} max={100} /><NodeSlider path="keyer.lumHigh" label="Light to" min={0} max={100} start={100} /><NodeSlider path="keyer.lumSoft" label="Light softness" min={0} max={50} start={10} />
        <div className="gap" />
        <NodeSlider path="keyer.black" label="Clean outside" min={0} max={99} /><NodeSlider path="keyer.white" label="Clean inside" min={1} max={100} start={100} /><NodeSlider path="keyer.blur" label="Blur" min={0} max={100} />
        <NodeSlider path="keyer.spill" label="Remove spill" min={0} max={100} />
        <Check on={k.invert} onSet={(v) => editNode('Invert key', (n) => { n.keyer.invert = v })}>Everything but this color</Check>
      </Part>
      <Part title="The whole selection">
        <Segments label="Cutout" value={subject} options={[['off', 'No cutout'], ['subject', 'Subject'], ['background', 'Background']]} onPick={(v) => editNode('Use cutout', (n) => { n.subject = v })} />
        {subject !== 'off' && !cut && <p className="quiet small">This clip has no cutout yet. Make one in Edit, under Cut out the subject.</p>}
        <div className="gap" />
        <NodeSlider path="mix" label="Strength" min={0} max={100} start={100} unit="%" />
        <Check on={invert} onSet={(v) => editNode('Invert selection', (n) => { n.invertKey = v })}>Work outside the selection</Check>
      </Part>
    </>
  )
}

const KINDS: [WindowKind, string, string][] = [['ellipse', 'Oval', 'M8 3c3.500 0 6 2.200 6 5s-2.500 5-6 5-6-2.200-6-5 2.500-5 6-5z'], ['box', 'Box', 'M2.500 4h11v8h-11z'], ['gradient', 'Gradient', 'M2 5h12M2 8h12M2 11h12'], ['path', 'Drawn', 'M3 11 5 4l6-1 3 6-6 4z']]
function Windows() {
  const windows = useNode((n) => n.windows, [] as Window[])
  const chosen = useVideo((s) => s.window)
  const t = useVideo((s) => gradeTime(s))
  const w = windows.find((x) => x.id === chosen) ?? windows[0]
  const i = w ? windows.indexOf(w) : -1
  const set = (label: string, recipe: (x: Window) => void, hold = false) => editNode(label, (n) => { const x = n.windows.find((y) => y.id === w.id); if (x) recipe(x as Window) }, hold)
  const add = (kind: WindowKind) => {
    const id = uid()
    editNode('Add window', (n) => {
      const same = n.windows.filter((x) => x.kind === kind).length
      n.windows.push({
        id, kind, name: `${KINDS.find(([k]) => k === kind)![1]}${same ? ` ${same + 1}` : ''}`, on: true, op: 'add', invert: false, x: 0.5, y: 0.5, w: kind === 'gradient' ? 1 : 0.22, h: 0.28, rotate: 0, soft: kind === 'gradient' ? 60 : 35, opacity: 100,
        points: kind === 'path' ? [[-0.2, -0.22], [0.2, -0.22], [0.25, 0.05], [0.12, 0.24], [-0.12, 0.24], [-0.25, 0.05]] : [], shapes: [], path: null,
      })
    })
    put({ window: id })
  }
  return (
    <>
      <Part title="Windows">
        <div className="new" style={{ gridTemplateColumns: 'repeat(4, 1fr)' }}>{KINDS.map(([id, name, d]) => <button key={id} onClick={() => add(id)}><Icon size={16} d={d} />{name}</button>)}</div>
        {windows.map((x) => (
          <div key={x.id} className="row item" aria-current={x === w || undefined} onClick={() => put({ window: x.id })}>
            <button className="grow" onClick={() => put({ window: x.id })}>{x.name}{x.path && <span className="quiet small">, following</span>}</button>
            <button className="plain small" aria-pressed={x.on} onClick={(e) => { e.stopPropagation(); editNode('Window on or off', (n) => { const y = n.windows.find((z) => z.id === x.id); if (y) y.on = !y.on }) }}>{x.on ? 'On' : 'Off'}</button>
            <button className="plain" aria-label={`Delete ${x.name}`} onClick={(e) => { e.stopPropagation(); editNode('Delete window', (n) => dropWindow(n as GradeNode, x.id)) }}><Icon size={12} d="m3 3 6 6M9 3 3 9" /></button>
          </div>
        ))}
        {!windows.length && <p className="quiet small">A window limits this node to part of the picture. Move and shape it on the picture itself.</p>}
      </Part>
      {w && (
        <Part title={w.name}>
          {i > 0 && <><Segments label="How it combines" value={w.op} options={[['add', 'Add'], ['subtract', 'Take away'], ['intersect', 'Only within']]} onPick={(v) => set('Window', (x) => { x.op = v })} /><div className="gap" /></>}
          <NodeSlider path={`windows.${i}.soft`} label="Softness" min={0} max={100} start={35} />
          <NodeSlider path={`windows.${i}.opacity`} label="Strength" min={0} max={100} start={100} unit="%" />
          <NodeSlider path={`windows.${i}.x`} label="Across" min={-0.5} max={1.5} step={0.001} places={3} start={0.5} /><NodeSlider path={`windows.${i}.y`} label="Down" min={-0.5} max={1.5} step={0.001} places={3} start={0.5} />
          {w.kind !== 'path' && w.kind !== 'gradient' && <NodeSlider path={`windows.${i}.w`} label="Width" min={0.01} max={1.5} step={0.001} places={3} start={0.22} />}
          {w.kind !== 'path' && w.kind !== 'gradient' && <NodeSlider path={`windows.${i}.h`} label="Height" min={0.01} max={1.5} step={0.001} places={3} start={0.28} />}
          <NodeSlider path={`windows.${i}.rotate`} label="Turn" min={-180} max={180} step={0.5} places={1} unit="°" />
          <div style={{ display: 'flex', gap: 14, margin: '4px 0' }}>
            <Check on={w.invert} onSet={(v) => set('Invert window', (x) => { x.invert = v })}>Outside it</Check>
            {w.kind === 'path' && <Check on={w.shapes.length > 0} title="Draw it again at other frames, and it moves from one to the next" onSet={(v) => set('Animate shape', (x) => { x.points = shapeAt(w, t); x.shapes = v ? [{ t, points: shapeAt(w, t) }] : [] })}>Changes shape over time</Check>}
          </div>
          <div className="gap" />
          <span className="quiet">Follow what is inside</span>
          <div style={{ display: 'flex', gap: 6 }}><button className="soft" onClick={() => followWindow(w.id, 'backward')}>Backward</button><button className="soft" style={{ flex: 1 }} onClick={() => followWindow(w.id, 'both')}>Whole clip</button><button className="soft" onClick={() => followWindow(w.id, 'forward')}>Forward</button></div>
          {w.path && <button className="plain" style={{ alignSelf: 'flex-start' }} onClick={() => set('Stop following', (x) => { x.path = null })}>Stop following</button>}
        </Part>
      )}
    </>
  )
}

function Detail() {
  const node = useNode((n) => n, null as GradeNode | null)
  const reset = (label: string, keys: (keyof GradeNode)[]) => <Reset on={!!node && differs(node, keys)} onClick={() => restore(`Reset ${label}`, keys)} />
  return (
    <>
      <Part title="Denoise" action={reset('denoise', ['noise'])}>
        <p className="quiet small">Averaging frames works only on a clip's first node, and leaves what moves alone.</p>
        <NodeSlider still path="noise.frames" label="Frames" min={0} max={3} /><NodeSlider path="noise.motion" label="Motion allowed" min={0} max={100} start={50} />
        <NodeSlider path="noise.luma" label="Brightness" min={0} max={100} /><NodeSlider path="noise.color" label="Color" min={0} max={100} />
      </Part>
      <Part title="Sharpness" action={reset('sharpness', ['sharpen', 'sharpenSize', 'detail'])}>
        <NodeSlider path="sharpen" label="Sharpen" min={0} max={100} /><NodeSlider path="sharpenSize" label="Size" min={0} max={100} start={20} /><NodeSlider path="detail" label="Local contrast" min={-100} max={100} />
      </Part>
      <Part title="Softness" action={reset('softness', ['blur', 'mist'])}><NodeSlider path="blur" label="Blur" min={0} max={100} /><NodeSlider path="mist" label="Mist" min={0} max={100} /></Part>
    </>
  )
}

export const mediaFor = (id: string | null) => { const f = filmById(id); return f ? MEDIA.filter((m) => m.for.includes(family(f))) : [] }
function FilmPanel() {
  const film = useNode((n) => n.film, noFilm())
  const mode = useNode((n) => n.filmMode, 'lut' as GradeNode['filmMode'])
  const lut = useNode((n) => n.lut, null as string | null)
  const luts = useVideo((s) => s.luts)
  const info = filmById(film.id)
  const l = luts.find((x) => x.id === lut)
  const slide = (key: keyof Film, label: string, min: number, max: number, start = 0, step = 1, places = 0) => <NodeSlider still={mode === 'lut' && key === 'ev' ? false : undefined} path={`film.${key}`} label={label} min={min} max={max} start={start} step={step} places={places} />
  const spaces = SPACES.map((s) => ({ id: s.id, name: s.name }))
  return (
    <>
      <Part title="Film" action={film.id && <button className="plain small" onClick={() => restore('Remove film', ['film'])}>Remove</button>}>
        {!info ? <p className="quiet small">Pick a film on the left. {FILMS.length} are measured from their makers' data, each with the print or scan it was made for.</p> : <>
          <div className="picks">
            <Pick label="Film" value={film.id!} options={FILMS.map((f) => ({ id: f.id, name: f.name }))} onPick={(v) => useLook({ film: v })} />
            <Pick label="Seen on" value={film.medium} options={[{ id: 'auto', name: `${mediumName(usualMedium(info))}, usual` }, ...mediaFor(film.id).map((m) => ({ id: m.id, name: m.name }))]} onPick={(v) => editNode('Print', (n) => { n.film.medium = v })} />
            {hasTones(mediumOf(film)) && info.kind !== 'bw' && <Pick label="Print tones" value={film.tones} options={[{ id: 'true', name: 'As the print shows them' }, { id: 'soft', name: 'Softened for screens' }]} onPick={(v) => editNode('Print tones', (n) => { n.film.tones = v as Film['tones'] })} />}
          </div>
          <div className="gap" />
          <NodeSlider path="filmMix" label="Strength" min={0} max={100} start={100} unit="%" />
          {slide('ev', 'Exposure', -4, 4, 0, 0.05, 2)}{slide('push', 'Push, pull', -2, 3, 0, 0.5, 1)}{slide('print', 'Print light', -3, 3, 0, 0.05, 2)}
          {/* Only what does something to this kind of film. */}
          {info.kind !== 'bw' && <>{slide('cyan', 'Cyan, red', -60, 60)}{slide('magenta', 'Magenta, green', -60, 60)}{slide('yellow', 'Yellow, blue', -60, 60)}{slide('couplers', 'Color purity', 0, 200, 100)}</>}
          {info.kind !== 'bw' && info.kind !== 'slide' && slide('bleach', 'Bleach bypass', 0, 100)}{slide('expired', 'Years expired', 0, 40)}
          {(film.medium === 'auto' ? usualMedium(info) : film.medium) === 'vc_bw_multigrade' && slide('contrast', 'Paper contrast', -100, 100)}
        </>}
      </Part>
      {info && (
        <Part title="How it is made">
          <Segments label="Method" value={mode} options={[['lut', 'Color only'], ['engine', 'Whole film']]} onPick={(v) => editNode('Film method', (n) => { n.filmMode = v })} />
          <p className="quiet small">{mode === 'lut' ? 'Plays in real time. For texture, add grain and halation under Effects.' : 'Every frame is exposed and developed by itself, with the real grain, halation and sharpness of this film at its size. Slower to play.'}</p>
          {mode === 'engine' && <>
            <Pick label="Film size" value={film.format} options={FORMATS.map((f) => ({ id: f.id, name: f.name }))} onPick={(v) => editNode('Film size', (n) => { n.film.format = v })} />
            <div className="gap" />{slide('grain', 'Grain', 0, 300, 100)}{slide('grainSize', 'Grain size', 25, 400, 100)}{slide('halation', 'Halation', 0, 300, 100)}
          </>}
        </Part>
      )}
      <Part title="LUT" action={l && <button className="plain small" onClick={() => editNode('Remove LUT', (n) => { n.lut = null })}>Remove</button>}>
        {!l ? <p className="quiet small">{lut ? 'This LUT is no longer in this browser. Add it again on the left.' : 'Pick or add .cube files on the left, under LUTs.'}</p> : <>
          <b style={{ fontWeight: 500 }}>{l.name}</b><span className="quiet small">{l.cube.size} points a side</span>
          <NodeSlider path="lutMix" label="Strength" min={0} max={100} start={100} unit="%" />
          <div className="picks">
            <Pick label="Made for" value={l.into} options={spaces} onPick={(v) => void keepLuts(video().luts.map((x) => (x.id === l.id ? { ...x, into: v } : x)))} />
            <Pick label="Gives" value={l.out} options={spaces} onPick={(v) => void keepLuts(video().luts.map((x) => (x.id === l.id ? { ...x, out: v } : x)))} />
          </div>
          <p className="quiet small">The picture is turned into what the LUT was made for first, whatever camera it came from. If the colors look wrong, change Made for.</p>
        </>}
      </Part>
    </>
  )
}

function EffectsPanel() {
  const fx = useNode((n) => n.fx, noEffects())
  const moving = useNode((n) => n.keys, {} as GradeNode['keys'])
  const s = (key: keyof typeof fx, label: string, min = 0, max = 100, start = 0) => <NodeSlider path={`fx.${key}`} label={label} min={min} max={max} start={start} />
  const reset = (label: string, keys: (keyof typeof fx)[]) => { const b = noEffects(); return <Reset on={keys.some((k) => fx[k] !== b[k] || moving[`fx.${k}`])} onClick={() => editNode(`Reset ${label}`, (n) => { for (const k of keys) { n.fx[k] = b[k]; delete n.keys[`fx.${k}`] } })} /> }
  return (
    <>
      <Part title="Grain" action={reset('grain', ['grain', 'grainSize', 'grainColor'])}>{s('grain', 'Amount')}{s('grainSize', 'Size', 0, 100, 50)}{s('grainColor', 'Color', 0, 100, 40)}</Part>
      <Part title="Halation" action={reset('halation', ['halation', 'halationSize'])}>{s('halation', 'Amount')}{s('halationSize', 'Size', 0, 100, 40)}</Part>
      <Part title="Glow" action={reset('glow', ['glow', 'glowSize', 'glowFrom'])}>{s('glow', 'Amount')}{s('glowSize', 'Size', 0, 100, 40)}{s('glowFrom', 'From brightness', 0, 100, 60)}</Part>
      <Part title="Vignette" action={reset('vignette', ['vignette', 'vignetteMid', 'vignetteRound', 'vignetteFeather'])}>{s('vignette', 'Amount', -100, 100)}{s('vignetteMid', 'Size', 0, 100, 50)}{s('vignetteRound', 'Roundness', -100, 100)}{s('vignetteFeather', 'Softness', 0, 100, 60)}</Part>
      <Part title="Lens" action={reset('lens', ['distort', 'fringe'])}>{s('distort', 'Bend', -100, 100)}{s('fringe', 'Color fringes', -100, 100)}</Part>
      <Part title="Old film" action={reset('old film', ['weave', 'dust', 'scratches', 'flicker'])}>{s('weave', 'Gate weave')}{s('dust', 'Dust')}{s('scratches', 'Scratches')}{s('flicker', 'Flicker')}</Part>
      <Part title="Stylize" action={reset('style', ['pixelate', 'posterize'])}>{s('pixelate', 'Blocks')}{s('posterize', 'Few tones')}</Part>
    </>
  )
}

function Mixer() {
  const kind = useNode((n) => n.kind, 'grade' as GradeNode['kind'])
  const blend = useNode((n) => n.blend, 'normal' as GradeNode['blend'])
  if (kind === 'parallel') return <Part title="Side by side"><p className="quiet small">Mixes the nodes wired into it. Where only one of them selects something, that one is used alone.</p></Part>
  return (
    <Part title="Layers">
      <Pick label="Blend" value={blend} options={BLENDS.map(([id, name]) => ({ id, name }))} onPick={(v) => editNode('Blend', (n) => { n.blend = v as GradeNode['blend'] })} />
      <div className="gap" /><NodeSlider path="mix" label="Strength" min={0} max={100} start={100} unit="%" />
      <p className="quiet small">The lowest input is on top. Each covers only what its node selects.</p>
    </Part>
  )
}

const PANELS: [Panel, string, ReactNode][] = [
  ['wheels', 'Balance and wheels', <><circle cx="9" cy="9" r="6.500" /><path d="M9 9 12 5.500" /><circle cx="9" cy="9" r="1" fill="currentColor" /></>],
  ['zones', 'Zones of exposure', <path d="M2.500 14.500V11h2.500v3.500M6.500 14.500V8.500H9v6M10.500 14.500V6H13v8.500M14.500 14.500v-11H17v11" transform="translate(-.8)" />],
  ['curves', 'Curves and mixer', <><path d="M2.500 2.500v13h13" /><path d="M3 15C8 14.500 8.500 4 15 3.500" /></>],
  ['hues', 'Hue curves and color warp', <><path d="M2 9c2-6 5-6 7 0s5 6 7 0" /><path d="M2 14.500h14" strokeDasharray="2 2" /></>],
  ['keyer', 'Color key and selection', <path d="m10.500 4.500 3 3M3 15l1-3.500 7.500-7.500a1.800 1.800 0 0 1 2.500 2.500L6.500 14z" />],
  ['windows', 'Windows and following', <><ellipse cx="9" cy="9" rx="6.500" ry="5" /><circle cx="9" cy="9" r="1.200" fill="currentColor" /></>],
  ['detail', 'Denoise and sharpness', <path d="M9 2.500 15 14H3zM9 2.500V14" />],
  ['film', 'Film and LUT', <><rect x="2.500" y="4" width="13" height="10" rx="1" /><path d="M5 4v10M13 4v10M2.500 7.500H5M2.500 10.500H5M13 7.500h2.500M13 10.500h2.500" /></>],
  ['effects', 'Effects', <path d="M9 2v4M9 12v4M2 9h4M12 9h4M4.500 4.500 6.500 6.500M11.500 11.500l2 2M13.500 4.500l-2 2M6.500 11.500l-2 2" />],
]
/** Whether a panel has something of this node's in it. */
const USED: Record<Panel, (n: GradeNode) => boolean> = {
  wheels: (n) => differs(n, ['exposure', 'temp', 'tint', 'contrast', 'pivot', 'shadows', 'highlights', 'whites', 'blacks', 'saturation', 'boost', 'hue', 'lift', 'gamma', 'gain', 'offset', 'low', 'mid', 'high']),
  zones: (n) => differs(n, ['zones']), curves: (n) => differs(n, ['curves', 'mixer', 'mono', 'softLow', 'softHigh']), hues: (n) => differs(n, ['hues', 'warp']),
  keyer: (n) => n.keyer.on || n.subject !== 'off' || n.mix !== 100, windows: (n) => n.windows.length > 0, detail: (n) => differs(n, ['noise', 'sharpen', 'detail', 'blur', 'mist']),
  film: (n) => !!n.film.id || !!n.lut, effects: (n) => differs(n, ['fx']),
}

export function GradeTools() {
  const panel = useVideo((s) => s.panel)
  const node = useVideo((s) => currentNode(s))
  const kind = node?.kind ?? 'grade'
  return (
    <aside className="right wide" aria-label="Grading">
      <div className="col scroll" key={panel}>
        {!node ? <p className="pad quiet">Put the playhead on a clip to grade it.</p> : kind !== 'grade' ? <Mixer />
          : panel === 'wheels' ? <Wheels /> : panel === 'zones' ? <Zones /> : panel === 'curves' ? <Curves /> : panel === 'hues' ? <Hues /> : panel === 'keyer' ? <Keyer />
          : panel === 'windows' ? <Windows /> : panel === 'detail' ? <Detail /> : panel === 'film' ? <FilmPanel /> : <EffectsPanel />}
      </div>
      <div className="rail" role="toolbar" aria-label="Grading tools" aria-orientation="vertical">
        {PANELS.map(([id, name, icon]) => <button key={id} aria-label={name} title={name} aria-pressed={panel === id} disabled={!node || kind !== 'grade'} data-used={!!node && USED[id](node)} onClick={() => put({ panel: id, picking: null })}><Icon>{icon}</Icon></button>)}
      </div>
    </aside>
  )
}
