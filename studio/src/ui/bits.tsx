// Small pieces the panels are made of.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { get } from '../state/edit'
import { change, resetPaths, useEdit } from '../state/session'

export const minus = (text: string) => text.replace('-', '−')
export const signed = (v: number, places = 0, both = true) => minus(`${both && v > 0 ? '+' : ''}${v.toFixed(places)}`)

export interface SliderProps {
  label: string
  value: number
  min: number
  max: number
  step?: number
  places?: number
  unit?: string
  start?: number
  track?: string
  text?: string
  /** For a slider that does not run in its own units: what is typed, and what that is on the slider. */
  typed?: { value: number; read: (v: number) => number }
  disabled?: boolean
  onHold: (v: number) => void
  onDone: (v: number) => void
}

export function Slider({ label, value, min, max, step = 1, places = 0, unit = '', start = 0, track, text, typed, disabled, onHold, onDone }: SliderProps) {
  const held = useRef(false)
  const last = useRef(value)
  const [typing, setTyping] = useState<string | null>(null)
  const share = (v: number) => `${(((Math.min(max, Math.max(min, v)) - min) / (max - min)) * 100).toFixed(2)}%`
  const from = Math.min(Math.max(start, min), max)
  const [a, b] = [share(Math.min(value, from)), share(Math.max(value, from))]
  const done = () => {
    if (!held.current) return
    held.current = false
    onDone(last.current)
  }
  const shown = typed ? String(typed.value) : value.toFixed(places)
  const type = () => {
    const v = parseFloat((typing ?? '').replace('−', '-').replace(',', '.').replace(/[^\d.-]/g, ''))
    // A field that was only visited changes nothing.
    if (typing !== null && typing !== shown && typing.trim() && Number.isFinite(v)) onDone(Math.min(max, Math.max(min, typed ? typed.read(v) : v)))
    setTyping(null)
  }
  return (
    <div className={`slider${disabled ? ' off' : ''}`}>
      <span title="Double-click to reset" onDoubleClick={() => !disabled && value !== start && onDone(start)}>{label}</span>
      <input
        type="range" aria-label={label} min={min} max={max} step={step} value={value} disabled={disabled}
        style={{ ['--t' as string]: track ?? `linear-gradient(90deg,#4a4a4a ${a},#e8a33d ${a},#e8a33d ${b},#4a4a4a ${b})` }}
        onChange={(e) => {
          held.current = true
          last.current = Number(e.target.value)
          onHold(last.current)
        }}
        onPointerUp={done} onKeyUp={done} onBlur={done}
        onDoubleClick={() => value !== start && onDone(start)}
      />
      <input
        type="text" inputMode="decimal" aria-label={`${label}, exact value`} disabled={disabled}
        value={typing ?? text ?? `${signed(value, places, min < 0)}${unit}`}
        onFocus={(e) => {
          const field = e.target
          setTyping(shown)
          // Selecting also takes the focus, so not if it has moved on by then.
          requestAnimationFrame(() => document.activeElement === field && field.select())
        }}
        onChange={(e) => setTyping(e.target.value)} onBlur={type}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur()
          if (e.key === 'Escape') { setTyping(null); e.stopPropagation() }
        }}
      />
    </div>
  )
}

/** A slider for one number of the edit. */
export function EditSlider({ path, label, name, ...rest }: { path: string; label: string; name?: string } & Partial<SliderProps> & { min: number; max: number }) {
  const value = useEdit((e) => get(e, path) as number)
  const title = name ?? label
  return <Slider {...rest} label={label} value={value} onHold={(v) => change(title, path, v, true)} onDone={(v) => change(title, path, v)} />
}

export function Segments<T extends string>({ value, options, onPick, label }: { value: T; options: readonly (readonly [T, string])[]; onPick: (v: T) => void; label: string }) {
  return (
    <span className="segments" role="group" aria-label={label}>
      {options.map(([id, text]) => <button type="button" key={id} aria-pressed={id === value} onClick={() => onPick(id)}>{text}</button>)}
    </span>
  )
}

export function Chips<T extends string>({ value, options, onPick, label, tight }: { value: T; options: readonly (readonly [T, string])[]; onPick: (v: T) => void; label: string; tight?: boolean }) {
  return (
    <div className={tight ? 'chips tight' : 'chips'} role="group" aria-label={label}>
      {options.map(([id, text]) => <button key={id} className="chip" aria-pressed={id === value} onClick={() => onPick(id)}>{text}</button>)}
    </div>
  )
}

export function Pick({ label, value, options, onPick }: { label: string; value: string; options: { id: string; name: string }[]; onPick: (id: string) => void }) {
  return (
    <label className="pick">
      <span>{label}</span>
      <b>{options.find((o) => o.id === value)?.name ?? value}</b>
      <select value={value} aria-label={label} onChange={(e) => onPick(e.target.value)}>
        {options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
      </select>
    </label>
  )
}

const open = new Set<string>(JSON.parse(localStorage.getItem('open') ?? '["Color","Presence"]'))

/** A panel that folds. The dot says something in it has been changed. */
export function Fold({ title, paths, base, children }: { title: string; paths: string[]; base: unknown; children: ReactNode }) {
  const [on, setOn] = useState(open.has(title))
  const changed = useEdit((e) => paths.some((p) => JSON.stringify(get(e, p)) !== JSON.stringify(get(base, p))))
  return (
    <>
      <button className="fold" aria-expanded={on} onClick={() => {
        on ? open.delete(title) : open.add(title)
        localStorage.setItem('open', JSON.stringify([...open]))
        setOn(!on)
      }}>
        <span>{title}{changed && <i className="dot" title="Changed" />}</span>
        <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="m4 2 4 4-4 4" /></svg>
      </button>
      {on && (
        <div className="under">
          {children}
          {changed && <button className="plain" style={{ alignSelf: 'flex-end', marginTop: 4 }} onClick={() => resetPaths(`Reset ${title.toLowerCase()}`, paths)}>Reset {title.toLowerCase()}</button>}
        </div>
      )}
    </>
  )
}

export function Dialog({ onClose, children, label }: { onClose: () => void; children: ReactNode; label: string }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => { ref.current?.showModal() }, [])
  return (
    <dialog ref={ref} aria-label={label} onClose={onClose} onCancel={onClose} onMouseDown={(e) => e.target === ref.current && ref.current?.close()}>
      {children}
    </dialog>
  )
}

export function Icon({ d, size = 18, children }: { d?: string; size?: number; children?: ReactNode }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox={`0 0 ${size} ${size}`} fill="none" stroke="currentColor" strokeWidth="1.5">{d ? <path d={d} /> : children}</svg>
}

export function Stars({ value, onRate, name }: { value: number; onRate: (n: number) => void; name: string }) {
  return (
    <span className="stars" role="group" aria-label={`Rating of ${name}: ${value} of 5`}>
      {[1, 2, 3, 4, 5].map((n) => (
        <button key={n} type="button" tabIndex={-1} data-on={n <= value} aria-label={`${n} ${n === 1 ? 'star' : 'stars'}`}
          onClick={(e) => { e.stopPropagation(); onRate(n === value ? 0 : n) }}>
          <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor"><path d="m6 .8 1.6 3.4 3.7.5-2.7 2.6.7 3.7L6 9.200 2.700 11l.7-3.700L.7 4.700l3.700-.5z" /></svg>
        </button>
      ))}
    </span>
  )
}

