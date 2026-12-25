// The panels of the crop, healing and mask tools.
import { apply as times, oklab } from '../engine/color'
import { fitCrop, frameSize } from '../engine/geometry'
import { whiteMatrix } from '../engine/settings'
import { newMaskAdjust, newPart, set, uid, type Mask, type MaskAdjust, type MaskKind, type MaskOp, type MaskPart } from '../state/edit'
import { another, follows, healing } from '../state/heal'
import { photoById } from '../state/library'
import { NAMED, picking, selectNamed } from '../state/smart'
import { apply, change, currentEdit, dropHeld, preview, resetPaths, sceneColor, session, setSession, useEdit, useSession } from '../state/session'
import { Chips, EditSlider, Icon, Pick, Slider } from './bits'

// --- Crop ---------------------------------------------------------------------------------------------------------

const RATIOS = [['free', 'Free'], ['original', 'Original'], ['1', '1 × 1'], ['1.25', '4 × 5'], ['1.4', '5 × 7'], ['1.5', '2 × 3'], ['1.3333', '3 × 4'], ['1.7778', '16 × 9'], ['2.35', '2.35 × 1'], ['2.7', '65 × 24']]

/** Width over height, in frame fractions, that a crop of this shape has; null when any will do. */
export function cropRatio(aspect: string, w: number, h: number, frameW: number, frameH: number): number | null {
  if (aspect === 'free') return null
  const frame = frameW / frameH
  // A square has no direction of its own: it goes the way the photo does.
  const lean = Math.log((w * frameW) / (h * frameH))
  const wide = Math.abs(lean) < 0.02 ? frame >= 1 : lean > 0
  const long = aspect === 'original' ? Math.max(frame, 1 / frame) : Number(aspect)
  return (wide ? long : 1 / long) / frame
}

export function shapeCrop(aspect: string, tall?: boolean) {
  const { loaded } = session()
  const edit = currentEdit()
  if (!loaded) return
  const frame = frameSize(edit, loaded.width, loaded.height)
  let { x, y, w, h } = edit.crop
  if (tall !== undefined) [w, h] = [(h * frame.height) / frame.width, (w * frame.width) / frame.height]
  const ratio = cropRatio(aspect, w, h, frame.width, frame.height)
  const [cx, cy] = [edit.crop.x + edit.crop.w / 2, edit.crop.y + edit.crop.h / 2]
  if (ratio) {
    const area = Math.sqrt((w * h) / ratio)
    ;[w, h] = [area * ratio, area]
  }
  const s = Math.min(1, 1 / w, 1 / h)
  ;[w, h] = [w * s, h * s]
  x = Math.min(1 - w, Math.max(0, cx - w / 2))
  y = Math.min(1 - h, Math.max(0, cy - h / 2))
  apply('Crop', fitCrop({ ...edit, crop: { ...edit.crop, aspect, x, y, w, h } }, loaded.width, loaded.height))
}

export function straighten(angle: number, held: boolean) {
  const { loaded } = session()
  if (!loaded) return
  // From the crop as it was when the slider was taken up, or every step out would shrink it for good.
  const from = photoById(session().photoId)?.edit ?? currentEdit()
  const edit = { ...from, crop: { ...from.crop, angle } }
  const fitted = fitCrop(edit, loaded.width, loaded.height)
  held ? preview(fitted) : apply('Straighten', fitted)
}

function turn(by: number) {
  const edit = currentEdit()
  const { x, y, w, h } = edit.crop
  const crop = by > 0 ? { x: 1 - y - h, y: x, w: h, h: w } : { x: y, y: 1 - x - w, w: h, h: w }
  // Transform settings name directions, so they turn with the photo.
  const { loaded } = session()
  const t = edit.transform
  const frame = loaded ? frameSize(edit, loaded.width, loaded.height) : { width: 1, height: 1 }
  const a = frame.width / frame.height
  const transform = by > 0
    ? { ...t, horizontal: -t.vertical * a, vertical: t.horizontal * a, x: t.y, y: -t.x, aspect: -t.aspect }
    : { ...t, horizontal: t.vertical * a, vertical: -t.horizontal * a, x: -t.y, y: t.x, aspect: -t.aspect }
  apply('Rotate', { ...edit, transform, crop: { ...edit.crop, ...crop, turns: (edit.crop.turns + by + 4) % 4 } })
}

function flip(across: boolean) {
  const edit = currentEdit()
  const { crop, transform: t } = edit
  apply('Flip', across
    ? { ...edit, crop: { ...crop, x: 1 - crop.x - crop.w, flipX: !crop.flipX, angle: -crop.angle }, transform: { ...t, rotate: -t.rotate, horizontal: -t.horizontal, x: -t.x } }
    : { ...edit, crop: { ...crop, y: 1 - crop.y - crop.h, flipY: !crop.flipY, angle: -crop.angle }, transform: { ...t, rotate: -t.rotate, vertical: -t.vertical, y: -t.y } })
}

export function CropPanel() {
  const crop = useEdit((e) => e.crop)
  const loaded = useSession((s) => s.loaded)
  const frame = loaded ? frameSize({ crop }, loaded.width, loaded.height) : { width: 0, height: 0 }
  return (
    <div className="scroll">
      <section className="group">
        <div className="head"><h2>Crop and straighten</h2><button className="plain" onClick={() => resetPaths('Reset crop', ['crop'])}>Reset</button></div>
        <div className="picks" style={{ marginBottom: 6 }}>
          <Pick label="Shape" value={crop.aspect} options={RATIOS.map(([id, name]) => ({ id, name }))} onPick={(v) => shapeCrop(v)} />
          <button className="pick" onClick={() => shapeCrop(crop.aspect, true)}><span>Orientation</span><b>Swap sides</b></button>
        </div>
        <Slider label="Angle" value={crop.angle} min={-45} max={45} step={0.1} places={1} unit="°" onHold={(v) => straighten(v, true)} onDone={(v) => straighten(v, false)} />
        <div className="gap" />
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
          <button className="soft" onClick={() => turn(-1)}>Rotate left</button>
          <button className="soft" onClick={() => turn(1)}>Rotate right</button>
          <button className="soft" aria-pressed={crop.flipX} onClick={() => flip(true)}>Flip across</button>
          <button className="soft" aria-pressed={crop.flipY} onClick={() => flip(false)}>Flip down</button>
        </div>
        <p className="quiet" style={{ marginTop: 10 }}>{Math.round(crop.w * frame.width)} × {Math.round(crop.h * frame.height)} px. Drag outside the frame to turn the photo.</p>
        <button className="solid" style={{ marginTop: 10 }} onClick={() => setSession({ tool: 'adjust' })}>Done</button>
      </section>
    </div>
  )
}

// --- Healing ------------------------------------------------------------------------------------------------------

export function HealPanel() {
  const spots = useEdit((e) => e.spots)
  const { spot: chosen } = useSession((s) => s)
  const i = spots.findIndex((s) => s.id === chosen)
  const spot = spots[i]
  const now = spot ?? healing
  const put = (key: 'radius' | 'feather' | 'opacity', v: number, held: boolean) => {
    Object.assign(healing, { [key]: v })
    if (!spot) return setSession({ spot: null })
    change('Healing', `spots.${i}.${key}`, v, held)
    if (key === 'radius' && !held) follows(spot.id, 'Healing')
  }
  return (
    <div className="scroll">
      <section className="group">
        <div className="head"><h2>Healing</h2><button className="plain" disabled={!spots.length} onClick={() => resetPaths('Reset healing', ['spots'])}>Remove all</button></div>
        <Chips label="Kind" value={now.mode} options={[['heal', 'Heal'], ['clone', 'Clone']]} onPick={(v) => {
          healing.mode = v
          if (!spot) return setSession({ spot: null })
          change('Healing', `spots.${i}.mode`, v)
          follows(spot.id, 'Healing')
        }} />
        <div className="gap" />
        <Slider label="Size" value={now.radius * 1000} min={2} max={150} start={20} onHold={(v) => put('radius', v / 1000, true)} onDone={(v) => put('radius', v / 1000, false)} />
        <Slider label="Feather" value={now.feather} min={0} max={100} start={40} onHold={(v) => put('feather', v, true)} onDone={(v) => put('feather', v, false)} />
        <Slider label="Opacity" value={now.opacity} min={0} max={100} start={100} onHold={(v) => put('opacity', v, true)} onDone={(v) => put('opacity', v, false)} />
        <p className="quiet" style={{ marginTop: 8 }}>
          {spot ? 'Not right? Press / to copy from somewhere else, or drag the dark dot to choose where. Delete removes it.' : 'Click a spot or paint over what should go. Use [ and ] to change the size.'}
        </p>
        {spot && <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
          <button className="soft" title="Copy from another place (/)" onClick={() => another()}>Try another place</button>
          <button className="soft" onClick={() => removeSpot()}>Remove</button>
        </div>}
        {spots.length > 0 && <p className="quiet small" style={{ marginTop: 6 }}>{spots.length} {spots.length === 1 ? 'retouch' : 'retouches'}</p>}
      </section>
    </div>
  )
}

export function removeSpot() {
  const id = session().spot
  const edit = currentEdit()
  if (!id || !edit.spots.some((s) => s.id === id)) return
  setSession({ spot: null })
  apply('Remove spot', { ...edit, spots: edit.spots.filter((s) => s.id !== id) })
}

// --- Masks --------------------------------------------------------------------------------------------------------

export const brush = { size: 0.06, feather: 60, flow: 100, erase: false }

const KINDS: { kind: MaskKind; name: string; label: string; icon: React.ReactNode }[] = [
  { kind: 'smart', name: 'Select', label: 'New selection mask', icon: <><path d="M3 6V3h3M10 3h3v3M3 10v3h3" strokeDasharray="none" /><path d="m8 7 6 2.500-2.700 1L10.200 13z" fill="currentColor" /></> },
  { kind: 'brush', name: 'Brush', label: 'New brush mask', icon: <path d="M13 2 6 9M6 9c-2 0-3 1-3 3 0 1-1 1.500-1 1.500C5 15 8 14 8 11z" /> },
  { kind: 'linear', name: 'Linear', label: 'New linear gradient mask', icon: <><path d="M2 3h12M2 8h12" /><path d="M2 13h12" strokeDasharray="2 2" /></> },
  { kind: 'radial', name: 'Radial', label: 'New radial gradient mask', icon: <ellipse cx="8" cy="8" rx="6.500" ry="4.500" /> },
  { kind: 'tone', name: 'Tones', label: 'New tone range mask', icon: <><circle cx="8" cy="8" r="6" /><path d="M8 2v12a6 6 0 0 0 0-12z" fill="currentColor" /></> },
  { kind: 'color', name: 'Color', label: 'New color range mask', icon: <path d="M8 2s5 5 5 8a5 5 0 0 1-10 0c0-3 5-8 5-8z" /> },
]
const NAMES: Record<MaskKind, string> = { brush: 'Brush', linear: 'Linear gradient', radial: 'Radial gradient', tone: 'Tone range', color: 'Color range', smart: 'Selection' }

/** Where a part of this kind starts before anyone has placed it. */
function fresh(kind: MaskKind, op: MaskOp): MaskPart {
  const part = newPart(kind, op)
  if (kind === 'tone') part.tones = [0.5, 0.7, 1, 1]
  return part
}

export function pickMaskColor(maskId: string, partId: string) {
  setSession({
    picking: {
      hint: 'Click the color to select',
      pick: async (u, v) => {
        const { loaded } = session()
        const c = await sceneColor(u, v)
        const edit = currentEdit()
        const m = edit.masks.findIndex((x) => x.id === maskId)
        const p = edit.masks[m]?.parts.findIndex((x) => x.id === partId) ?? -1
        if (!loaded || !c || p < 0) return
        const lab = oklab(times(whiteMatrix(edit, loaded), c).map((x) => Math.max(0, x) * 2 ** loaded.baseline))
        apply('Color range', set(edit, `masks.${m}.parts.${p}.colors`, [...edit.masks[m].parts[p].colors, lab].slice(-5)))
      },
    },
  })
}

function addMask(kind: MaskKind) {
  const edit = currentEdit()
  const part = fresh(kind, 'add')
  const same = edit.masks.filter((m) => m.name.startsWith(NAMES[kind])).length
  const mask: Mask = { id: uid(), name: same ? `${NAMES[kind]} ${same + 1}` : NAMES[kind], visible: true, invert: false, amount: 100, parts: [part], adjust: newMaskAdjust() }
  apply(`New ${NAMES[kind].toLowerCase()}`, { ...edit, masks: [...edit.masks, mask] })
  setSession({ mask: mask.id, part: part.id, overlay: true })
  if (kind === 'color') pickMaskColor(mask.id, part.id)
}

export function removeMask(id: string) {
  const edit = currentEdit()
  setSession({ mask: null, part: null })
  apply('Remove mask', { ...edit, masks: edit.masks.filter((m) => m.id !== id) })
}

const KEYS: [keyof MaskAdjust, string, number, number, string?][] = [
  ['exposure', 'Exposure', 0.05, 2], ['contrast', 'Contrast', 1, 0], ['highlights', 'Highlights', 1, 0], ['shadows', 'Shadows', 1, 0],
  ['whites', 'Whites', 1, 0], ['blacks', 'Blacks', 1, 0], ['temp', 'Temperature', 1, 0, 'linear-gradient(90deg,#4d7fc4,#8a8a8a,#c9a044)'],
  ['tint', 'Tint', 1, 0, 'linear-gradient(90deg,#4f9a55,#8a8a8a,#b05aa5)'], ['saturation', 'Saturation', 1, 0, 'linear-gradient(90deg,#6a6a6a,#c05a4a)'],
  ['texture', 'Texture', 1, 0], ['clarity', 'Clarity', 1, 0], ['dehaze', 'Dehaze', 1, 0], ['sharpness', 'Sharpness', 1, 0], ['noise', 'Noise', 1, 0],
]
const OPS: Record<MaskOp, string> = { add: 'Plus', subtract: 'Minus', intersect: 'Within' }

function SmartSettings({ at, part }: { at: string; part: MaskPart }) {
  const selecting = useSession((s) => s.selecting)
  return (
    <>
      <Chips label="A click takes" value={picking.whole ? 'whole' : 'part'} options={[['part', 'Part'], ['whole', 'Whole thing']]} onPick={(v) => { picking.whole = v === 'whole'; setSession({ part: part.id }) }} />
      <p className="quiet small">Point at anything and click, or drag a box around it. Click more to add, hold Alt to take away. Hold Shift to switch between part and whole. Zoom in for small things.</p>
      <div className="chips" role="group" aria-label="Find by name">
        {NAMED.map((n) => <button key={n.id} className="chip" title={n.note} disabled={!!selecting} onClick={() => void selectNamed(n.id)}>{n.name}</button>)}
      </div>
      {selecting && <p className="small" role="status">{selecting}</p>}
      {part.area && <>
        <EditSlider path={`${at}.edge`} label="Edge" name="Move edge" min={-100} max={100} start={0} />
        <EditSlider path={`${at}.feather`} label="Feather" name="Mask feather" min={0} max={100} start={0} />
        <button className="soft" onClick={() => change('Clear selection', `${at}.area`, '')}>Clear selection</button>
      </>}
    </>
  )
}

function PartSettings({ m, p, part, mask }: { m: number; p: number; part: MaskPart; mask: Mask }) {
  const at = `masks.${m}.parts.${p}`
  const refresh = () => setSession({ part: part.id })
  if (part.kind === 'brush')
    return (
      <>
        <Chips label="Brush" value={brush.erase ? 'erase' : 'paint'} options={[['paint', 'Paint'], ['erase', 'Erase']]} onPick={(v) => { brush.erase = v === 'erase'; refresh() }} />
        <Slider label="Size" value={brush.size * 500} min={1} max={200} start={30} onHold={(v) => { brush.size = v / 500; refresh() }} onDone={(v) => { brush.size = v / 500; refresh() }} />
        <Slider label="Feather" value={brush.feather} min={0} max={100} start={60} onHold={(v) => { brush.feather = v; refresh() }} onDone={(v) => { brush.feather = v; refresh() }} />
        <Slider label="Flow" value={brush.flow} min={1} max={100} start={100} onHold={(v) => { brush.flow = v; refresh() }} onDone={(v) => { brush.flow = v; refresh() }} />
        <p className="quiet small">Hold Alt to erase. Use [ and ] to change the size.</p>
      </>
    )
  if (part.kind === 'smart') return <SmartSettings at={at} part={part} />
  if (part.kind === 'radial') return <EditSlider path={`${at}.feather`} label="Feather" name="Mask feather" min={0} max={100} start={50} />
  if (part.kind === 'tone') {
    const tones = part.tones
    const put = (i: number, v: number, held: boolean) => {
      const next = [...tones] as MaskPart['tones']
      next[i] = v / 100
      for (let k = i - 1; k >= 0; k--) next[k] = Math.min(next[k], next[k + 1])
      for (let k = i + 1; k < 4; k++) next[k] = Math.max(next[k], next[k - 1])
      change('Tone range', `${at}.tones`, next, held)
    }
    const bar = 'linear-gradient(90deg,#111,#eee)'
    return <>{['From, fades in', 'From, full', 'To, full', 'To, fades out'].map((name, i) => (
      <Slider key={name} label={name} value={Math.round(tones[i] * 100)} min={0} max={100} start={[0, 0, 100, 100][i]} track={bar} onHold={(v) => put(i, v, true)} onDone={(v) => put(i, v, false)} />
    ))}</>
  }
  if (part.kind === 'color')
    return (
      <>
        <EditSlider path={`${at}.reach`} label="Range" name="Color range" min={1} max={100} start={25} />
        <div style={{ display: 'flex', gap: 6 }}>
          <button className="soft" disabled={part.colors.length >= 5} onClick={() => pickMaskColor(mask.id, part.id)}>{part.colors.length ? 'Add another color' : 'Pick a color'}</button>
          {part.colors.length > 0 && <button className="soft" onClick={() => change('Color range', `${at}.colors`, [])}>Clear</button>}
        </div>
      </>
    )
  return <p className="quiet small">Drag on the photo to place it: full where you start, none where you stop.</p>
}

export function MasksPanel() {
  const masks = useEdit((e) => e.masks)
  const { mask: chosen, part: chosenPart, overlay } = useSession((s) => s)
  const m = masks.findIndex((x) => x.id === chosen)
  const mask = masks[m]
  const p = mask ? Math.max(0, mask.parts.findIndex((x) => x.id === chosenPart)) : -1
  const addPart = (op: MaskOp, kind: MaskKind) => {
    const part = fresh(kind, op)
    apply(`${op[0].toUpperCase()}${op.slice(1)} ${NAMES[kind].toLowerCase()}`, set(currentEdit(), `masks.${m}.parts`, [...mask.parts, part]))
    setSession({ part: part.id, overlay: true })
    if (kind === 'color') pickMaskColor(mask.id, part.id)
  }
  return (
    <div className="scroll">
      <section className="group" style={{ gap: 10 }}>
        <div className="head" style={{ margin: 0 }}>
          <h2>Masks</h2>
          <label className="check"><input type="checkbox" checked={overlay} onChange={(e) => setSession({ overlay: e.target.checked })} />Show overlay</label>
        </div>
        <div className="new">
          {KINDS.map((k) => <button key={k.kind} aria-label={k.label} disabled={masks.length >= 16} onClick={() => addMask(k.kind)}><Icon size={16}>{k.icon}</Icon>{k.name}</button>)}
        </div>
        {!masks.length && <p className="quiet">Choose Select to pick out anything in the photo, or a shape, then set what it changes. Masks act on the scene, before the film.</p>}
        {masks.length > 0 && <div>
          {masks.map((x, i) => (
            <div key={x.id} className="row item" aria-current={x.id === chosen || undefined}>
              <button className="grow" style={{ display: 'flex', flexDirection: 'column' }} onClick={() => setSession({ mask: x.id, part: x.parts[0]?.id ?? null })}>
                <span style={{ color: 'var(--strong)', fontWeight: 500 }}>{x.name}</span>
                <span className="quiet small">{x.parts.map((q, k) => (k ? `${OPS[q.op].toLowerCase()} ` : '') + NAMES[q.kind].toLowerCase()).join(', ')}</span>
              </button>
              <button className="icon plain" aria-label={`${x.visible ? 'Hide' : 'Show'} ${x.name}`} aria-pressed={!x.visible} onClick={() => change(x.visible ? 'Hide mask' : 'Show mask', `masks.${i}.visible`, !x.visible)}>
                <Icon size={16}><path d="M1 8s2.500-4.500 7-4.500S15 8 15 8s-2.500 4.500-7 4.500S1 8 1 8z" />{x.visible ? <circle cx="8" cy="8" r="2" /> : <path d="m2 14 12-12" />}</Icon>
              </button>
              <button className="icon plain" aria-label={`Remove ${x.name}`} onClick={() => removeMask(x.id)}><Icon size={16} d="m4 4 8 8M12 4l-8 8" /></button>
            </div>
          ))}
        </div>}
        {mask && <>
          <div className="ops">
            {(['add', 'subtract', 'intersect'] as const).map((op) => (
              <label key={op} className="soft" style={{ position: 'relative' }}>
                {op[0].toUpperCase() + op.slice(1)}
                <select aria-label={`${op} a shape`} value="" style={{ position: 'absolute', inset: 0, opacity: 0, width: '100%', cursor: 'pointer' }} onChange={(e) => e.target.value && addPart(op, e.target.value as MaskKind)}>
                  <option value="">Choose a shape</option>
                  {KINDS.map((k) => <option key={k.kind} value={k.kind}>{NAMES[k.kind]}</option>)}
                </select>
              </label>
            ))}
            <button className="soft" style={{ background: mask.invert ? '#444' : undefined }} aria-pressed={mask.invert} onClick={() => change('Invert mask', `masks.${m}.invert`, !mask.invert)}>Invert</button>
          </div>
          {mask.parts.length > 1 && <div>
            {mask.parts.map((x, i) => (
              <div key={x.id} className="row item" aria-current={i === p || undefined} style={{ padding: '4px 10px' }}>
                <button className="grow" onClick={() => setSession({ part: x.id })}><span className="quiet">{i ? OPS[x.op] : 'Start'}</span> {NAMES[x.kind]}</button>
                <button className="plain small" aria-pressed={x.invert} onClick={() => change('Invert shape', `masks.${m}.parts.${i}.invert`, !x.invert)}>{x.invert ? 'Inverted' : 'Invert'}</button>
                <button className="icon plain" style={{ padding: 4 }} aria-label={`Remove ${NAMES[x.kind]}`} onClick={() => apply('Remove shape', set(currentEdit(), `masks.${m}.parts`, mask.parts.filter((_, k) => k !== i)))}><Icon size={16} d="m5 5 6 6M11 5l-6 6" /></button>
              </div>
            ))}
          </div>}
          {mask.parts[p] && <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}><PartSettings m={m} p={p} part={mask.parts[p]} mask={mask} /></div>}
        </>}
      </section>
      {mask && (
        <section className="group">
          <div className="head">
            <input aria-label="Mask name" value={mask.name} onChange={(e) => change('Rename mask', `masks.${m}.name`, e.target.value, true)} onFocus={(e) => { e.currentTarget.dataset.was = mask.name }} onBlur={(e) => (e.currentTarget.dataset.was !== mask.name ? apply('Rename mask') : dropHeld())}
              onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} style={{ background: 'none', border: 0, padding: 0, fontWeight: 600, color: 'var(--strong)', width: 180 }} />
            <button className="plain" onClick={() => change('Reset mask', `masks.${m}.adjust`, newMaskAdjust())}>Reset</button>
          </div>
          <EditSlider path={`masks.${m}.amount`} label="Amount" name="Mask amount" min={0} max={200} start={100} />
          {KEYS.map(([key, label, step, places, track]) => (
            <EditSlider key={key} path={`masks.${m}.adjust.${key}`} label={label} name={`Mask ${label.toLowerCase()}`} step={step} places={places} track={track}
              min={key === 'exposure' ? -4 : key === 'noise' ? 0 : -100} max={key === 'exposure' ? 4 : 100} />
          ))}
        </section>
      )}
    </div>
  )
}
