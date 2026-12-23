// Titles, drawn on a canvas the size of the frame.
import type { Clip, Title } from './model'

export const FONTS = [
  ['Inter Variable', 'Inter'], ['system-ui', 'System'], ['Georgia, "Noto Serif", serif', 'Serif'], ['"Courier New", "Liberation Mono", monospace', 'Typewriter'],
  ['Impact, "Arial Narrow", "Liberation Sans Narrow", sans-serif', 'Condensed'], ['"Segoe Print", "Bradley Hand", "Comic Neue", cursive', 'Handwritten'],
] as const

const ease = (t: number) => 1 - (1 - Math.min(1, Math.max(0, t))) ** 3

/** Whether a title looks the same at every frame, so that it need be drawn only once. */
export const isStill = (t: Title) => t.motion === 'none'

export function drawTitle(canvas: OffscreenCanvas, clip: Clip, local: number) {
  const t = clip.title!
  const { width: w, height: h } = canvas
  const ctx = canvas.getContext('2d')!
  ctx.clearRect(0, 0, w, h)
  const size = (t.size / 100) * h
  const step = (size * t.leading) / 100
  ctx.font = `${t.italic ? 'italic ' : ''}${t.weight} ${size}px ${/[ ,"]/.test(t.font) && !t.font.includes(',') ? `"${t.font}"` : t.font}, sans-serif`
  ctx.textBaseline = 'alphabetic'
  ctx.lineJoin = 'round'
  const at = local - clip.in
  const n = Math.max(1, t.motionLength)
  const on = t.motion === 'none' ? 1 : ease((at + 1) / n)
  const off = t.motion === 'none' || t.motion === 'scroll' ? 1 : ease((clip.length - at) / n)
  const shown = Math.min(on, off)
  let spacing = (t.spacing / 100) * size
  if (t.motion === 'track') spacing += size * (0.25 * (at / Math.max(1, clip.length)))
  ;(ctx as unknown as { letterSpacing: string }).letterSpacing = `${spacing}px`
  const lines = t.text.split('\n')
  // Whole letters as they are seen: an emoji or an accented letter is several characters, and is never typed in parts.
  const letters = t.motion === 'type' ? lines.map((l) => Array.from(new Intl.Segmenter().segment(l), (s) => s.segment)) : null
  const typed = letters ? Math.floor((at / n) * letters.reduce((sum, l) => sum + l.length + 1, -1)) + 1 : 0
  const widths = lines.map((l) => Math.max(0, ctx.measureText(l).width - spacing))
  const wide = Math.max(1, ...widths)
  const tall = step * (lines.length - 1) + size
  const x0 = (t.x / 100) * w - wide / 2
  let y0 = (t.y / 100) * h - tall / 2
  if (t.motion === 'rise') y0 += (1 - on) * size * 0.8 - (1 - off) * size * 0.4
  if (t.motion === 'scroll') y0 = h - ((h + tall) * at) / Math.max(1, clip.length - 1)
  ctx.globalAlpha = t.motion === 'type' || t.motion === 'scroll' ? (t.motion === 'type' ? off : 1) : shown
  if (t.box > 0) {
    const pad = size * 0.35
    ctx.save()
    ctx.globalAlpha *= t.box / 100
    ctx.fillStyle = t.boxColor
    ctx.beginPath()
    ctx.roundRect(x0 - pad, y0 - pad * 0.6, wide + pad * 2, tall + pad * 1.2, size * 0.08)
    ctx.fill()
    ctx.restore()
  }
  let used = 0
  lines.forEach((full, i) => {
    const line = letters ? letters[i].slice(0, Math.max(0, typed - used)).join('') : full
    used += letters ? letters[i].length + 1 : 0
    const x = x0 + (t.align === 'left' ? 0 : t.align === 'right' ? wide - widths[i] : (wide - widths[i]) / 2)
    const y = y0 + size * 0.86 + i * step
    if (t.shadow > 0) {
      ctx.shadowColor = `rgba(0,0,0,${Math.min(1, t.shadow / 70)})`
      ctx.shadowBlur = size * 0.004 * t.shadow
      ctx.shadowOffsetY = size * 0.0008 * t.shadow
    }
    if (t.outline > 0) {
      ctx.strokeStyle = t.outlineColor
      ctx.lineWidth = (t.outline / 100) * size * 0.3
      ctx.strokeText(line, x, y)
      ctx.shadowColor = 'transparent'
    }
    ctx.fillStyle = t.color
    ctx.fillText(line, x, y)
    ctx.shadowColor = 'transparent'
  })
}
