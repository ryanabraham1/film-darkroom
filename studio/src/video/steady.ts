// Steadying a shaky clip: where the camera went, and how far each frame is moved so that it seems to have gone smoothly.
import * as db from '../state/db'

/** For each frame of the footage from `from`: the camera's x, y, log of scale, and turn so far. In parts of the height. */
export interface Shake { from: number; moves: [number, number, number, number][] }
type Steady = { id: string; smooth: number; zoom: boolean; per?: number }

const kept = new Map<string, Shake | null>()
export async function loadShake(id: string) {
  if (!kept.has(id)) kept.set(id, (await db.read<Shake>('settings', `video:shake:${id}`)) ?? null)
  return kept.get(id)!
}
export async function keepShake(id: string, shake: Shake) {
  kept.set(id, shake)
  await db.write('settings', `video:shake:${id}`, shake)
}

const made = new Map<string, { moves: [number, number, number, number][]; zoom: number }>()
/** The correction of every frame, and how much closer the picture must be for its edges never to show. */
export function smooth(shake: Shake, amount: number): { moves: [number, number, number, number][]; zoom: number } {
  const n = shake.moves.length
  const sigma = 1 + (amount / 100) ** 1.5 * 60
  const reach = Math.ceil(sigma * 2.5)
  const moves = shake.moves.map((own, i) => {
    const sum = [0, 0, 0, 0]
    let weight = 0
    for (let k = -reach; k <= reach; k++) {
      // Past either end the path is turned over, so that a pan does not stall there.
      let j = i + k
      let v: number[]
      if (j < 0) { j = Math.min(n - 1, -j); v = shake.moves[0].map((e, c) => 2 * e - shake.moves[j][c]) } else if (j >= n) { j = Math.max(0, 2 * (n - 1) - j); v = shake.moves[n - 1].map((e, c) => 2 * e - shake.moves[j][c]) } else v = shake.moves[j]
      const w = Math.exp(-0.5 * (k / sigma) ** 2)
      for (let c = 0; c < 4; c++) sum[c] += v[c] * w
      weight += w
    }
    return own.map((v, c) => v - sum[c] / weight) as [number, number, number, number]
  })
  let zoom = 1
  for (const [x, y, s, r] of moves) zoom = Math.max(zoom, 1 + 2 * Math.max(Math.abs(x) / 1.6, Math.abs(y)) + Math.abs(s) + Math.abs(Math.sin(r)) * 1.8)
  return { moves, zoom: Math.min(zoom, 1.8) }
}

export function steadyAt(s: Steady, local: number): [number, number, number, number] | null {
  const shake = kept.get(s.id)
  if (shake === undefined) void loadShake(s.id)
  if (!shake?.moves.length) return null
  const key = `${s.id} ${s.smooth} ${shake.moves.length}`
  let fixed = made.get(key)
  if (!fixed) {
    made.set(key, (fixed = smooth(shake, s.smooth)))
    if (made.size > 12) made.delete(made.keys().next().value!)
  }
  const [x, y, z, r] = fixed.moves[Math.min(fixed.moves.length - 1, Math.max(0, Math.round(local * (s.per ?? 1)) - shake.from))]
  return [x, y, Math.exp(z) / (s.zoom ? fixed.zoom : 1), r]
}
