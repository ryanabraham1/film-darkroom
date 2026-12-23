// What the picture measures: levels across the frame, colors around the wheel, and how often each level comes.
import { useEffect, useRef } from 'react'
import { onScopes, shown } from '../../video/player'
import { SCOPE_H, SCOPE_W } from '../../video/shaders'
import { put, useVideo, type Scope } from '../../video/store'
import { Segments } from '../bits'

const [W, H] = [SCOPE_W, SCOPE_H]

function paint(c: HTMLCanvasElement, kind: Scope) {
  const bins = shown.scopes
  const ctx = c.getContext('2d')!
  const [w, h] = kind === 'vector' ? [H, H] : [W, H]
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h }
  const image = ctx.createImageData(w, h)
  const px = image.data
  if (bins) {
    if (kind === 'vector') {
      const at = 4 * W * H
      let top = 1
      for (let i = 0; i < H * H; i++) top = Math.max(top, bins[at + i])
      const k = 255 / Math.log2(1 + top)
      for (let i = 0; i < H * H; i++) {
        const v = Math.log2(1 + bins[at + i]) * k
        if (!v) continue
        // Drawn in the color it stands for.
        const u = (i % H) / H - 0.5
        const q = 0.5 - Math.floor(i / H) / H
        const rgb = [0.5 + 1.5748 * q, 0.5 - 0.1873 * u - 0.4681 * q, 0.5 + 1.8556 * u]
        for (let n = 0; n < 3; n++) px[i * 4 + n] = Math.min(255, 70 + rgb[n] * 200)
        px[i * 4 + 3] = Math.min(255, v * 1.3)
      }
    } else if (kind === 'histogram') {
      const count = [0, 1, 2].map((n) => { const list = new Float32Array(H); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) list[y] += bins[(n * H + y) * W + x]; return list })
      const top = Math.sqrt([...count.flatMap((l) => [...l.slice(2, H - 2)])].sort((a, b) => b - a)[4] || 1)
      for (let x = 0; x < W; x++) for (let n = 0; n < 3; n++) {
        const tall = Math.min(H, (Math.sqrt(count[n][Math.floor((x / W) * H)]) / top) * (H - 8))
        for (let y = 0; y < tall; y++) { const i = ((H - 1 - y) * W + x) * 4; px[i + n] = 205; for (let m = 0; m < 3; m++) px[i + m] = Math.max(px[i + m], 62); px[i + 3] = 255 }
      }
    } else {
      const parade = kind === 'parade'
      const gain = parade ? 40 : 30
      for (let n = 0; n < 3; n++) for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const v = bins[(n * H + y) * W + x]
        if (!v) continue
        const to = parade ? Math.floor((x + n * W) / 3) : x
        const i = ((H - 1 - y) * W + to) * 4
        const add = Math.log2(1 + v) * gain
        for (let m = 0; m < 3; m++) px[i + m] = Math.min(255, px[i + m] + add * (m === n ? 1 : 0.28))
        px[i + 3] = 255
      }
    }
  }
  ctx.putImageData(image, 0, 0)
}

export function Scopes() {
  const ref = useRef<HTMLCanvasElement>(null)
  const kind = useVideo((s) => s.scope)
  useEffect(() => { const go = () => ref.current && paint(ref.current, kind); go(); return onScopes(go) }, [kind])
  return (
    <section className="scopes" aria-label="Scopes">
      <Segments label="Scope" value={kind} options={[['parade', 'Parade'], ['waveform', 'Waveform'], ['vector', 'Vector'], ['histogram', 'Levels']]} onPick={(scope) => put({ scope })} />
      <div className="plot" data-kind={kind}>
        {kind === 'vector' ? (
          <svg viewBox="0 0 256 256" aria-hidden="true">
            <circle cx="128" cy="128" r="96" /><circle cx="128" cy="128" r="48" /><path d="M128 8v240M8 128h240" />
            {/* Where the pure colors of the primaries land at three quarters of full strength, and where skin does. */}
            {[['R', 191, 16, 16], ['Y', 191, 191, 16], ['G', 16, 191, 16], ['C', 16, 191, 191], ['B', 16, 16, 191], ['M', 191, 16, 191]].map(([n, r, g, b]) => {
              const [R, G, B] = [r, g, b].map((v) => Number(v) / 255)
              const y = 0.2126 * R + 0.7152 * G + 0.0722 * B
              const [u, v] = [(B - y) / 1.8556, (R - y) / 1.5748]
              return <g key={n}><rect x={128 + u * 256 - 5} y={128 - v * 256 - 5} width="10" height="10" /><text x={128 + u * 256 + 8} y={128 - v * 256 + 3}>{n}</text></g>
            })}
            <path className="skin" d="M128 128 71 27" />
          </svg>
        ) : kind !== 'histogram' && <div className="lines">{[100, 75, 50, 25, 0].map((v) => <span key={v} style={v === 100 ? { top: 0, border: 0 } : { bottom: `${v}%` }}>{v}</span>)}</div>}
        <canvas ref={ref} />
      </div>
    </section>
  )
}
