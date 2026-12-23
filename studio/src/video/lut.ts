// Lookup tables: reading and writing .cube files, and the lattice a grade is measured on to make one.

export interface Cube {
  size: number
  low: [number, number, number]
  high: [number, number, number]
  /** Red, green, blue triples, red changing fastest. */
  data: Float32Array
  title: string
}

/** The value of a table with one row per input level, for each channel by itself. */
function ramp(rows: Float32Array, n: number, c: number, v: number) {
  const x = Math.min(1, Math.max(0, v)) * (n - 1)
  const i = Math.min(n - 2, Math.floor(x))
  return rows[i * 3 + c] * (1 - x + i) + rows[(i + 1) * 3 + c] * (x - i)
}

export function parseCube(text: string): Cube {
  let size = 0
  let shaper = 0
  let title = ''
  let low = [0, 0, 0]
  let high = [1, 1, 1]
  let range = [0, 1]
  const values: number[] = []
  for (const line of text.split(/\r?\n/)) {
    const row = line.replace(/#.*/, '').trim()
    if (!row) continue
    if (/^[-+.\d]/.test(row)) {
      const v = row.split(/[\s,]+/).map(Number)
      if (v.length < 3 || !v.slice(0, 3).every(Number.isFinite)) throw new Error(`A line of this LUT is not three numbers: ${row.slice(0, 40)}`)
      values.push(v[0], v[1], v[2])
      continue
    }
    const [key, ...rest] = row.split(/\s+/)
    const numbers = rest.map(Number)
    if (key === 'TITLE') title = row.slice(5).trim().replace(/^"|"$/g, '')
    else if (key === 'LUT_3D_SIZE') size = numbers[0]
    else if (key === 'LUT_1D_SIZE') shaper = numbers[0]
    else if (key === 'DOMAIN_MIN') low = numbers
    else if (key === 'DOMAIN_MAX') high = numbers
    else if (key === 'LUT_3D_INPUT_RANGE' || (key === 'LUT_1D_INPUT_RANGE' && !size)) range = numbers
  }
  if (range[0] !== 0 || range[1] !== 1) [low, high] = [Array(3).fill(range[0]), Array(3).fill(range[1])]
  if (!size && !shaper) throw new Error('This file has no LUT size, so it is not a .cube LUT.')
  const whole = (n: number, most: number) => n === 0 || (Number.isInteger(n) && n > 1 && n <= most)
  if (!whole(size, 129) || !whole(shaper, 65536)) throw new Error(`A LUT of size ${size || shaper} is not supported.`)
  if (![0, 1, 2].every((c) => high[c] > low[c])) throw new Error('The range of colors this LUT is for makes no sense.')
  if (values.length !== (size ** 3 + shaper) * 3) throw new Error(`This LUT should have ${size ** 3 + shaper} colors but has ${values.length / 3}.`)
  const all = Float32Array.from(values)
  const rows = all.subarray(0, shaper * 3)
  if (size && !shaper) return { size, low: low as Cube['low'], high: high as Cube['high'], data: all, title }
  // A one-channel table, or one in front of a cube, is folded into a cube.
  const inner = all.subarray(shaper * 3)
  const n = 65
  const data = new Float32Array(n ** 3 * 3)
  for (let b = 0, i = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++, i += 3) {
    const v = [r, g, b].map((x, c) => ramp(rows, shaper, c, x / (n - 1)))
    data.set(size ? sampleCube({ size, low: [0, 0, 0], high: [1, 1, 1], data: inner, title }, v) : v, i)
  }
  return { size: n, low: low as Cube['low'], high: high as Cube['high'], data, title }
}

/** A color through a cube, tetrahedron by tetrahedron, exactly as the shader does it. */
export function sampleCube(cube: Cube, rgb: number[]): [number, number, number] {
  const n = cube.size
  const x = rgb.map((v, c) => Math.min(1, Math.max(0, (v - cube.low[c]) / (cube.high[c] - cube.low[c]))) * (n - 1))
  const i = x.map((v) => Math.min(n - 2, Math.floor(v)))
  const d = x.map((v, c) => v - i[c])
  const order = [0, 1, 2].sort((a, b) => d[b] - d[a] || a - b)
  const step = [1, n, n * n]
  let at = i[0] + i[1] * n + i[2] * n * n
  const w = [1 - d[order[0]], d[order[0]] - d[order[1]], d[order[1]] - d[order[2]], d[order[2]]]
  const out: [number, number, number] = [0, 0, 0]
  for (let k = 0; k < 4; k++) {
    for (let c = 0; c < 3; c++) out[c] += cube.data[at * 3 + c] * w[k]
    if (k < 3) at += step[order[k]]
  }
  return out
}

export function writeCube(cube: Cube, notes: string[] = []): string {
  const rows = [`TITLE "${cube.title.replace(/"/g, "'")}"`, ...notes.map((x) => `# ${x}`), `LUT_3D_SIZE ${cube.size}`, 'DOMAIN_MIN 0.0 0.0 0.0', 'DOMAIN_MAX 1.0 1.0 1.0', '']
  const f = (v: number) => v.toFixed(6)
  for (let i = 0; i < cube.data.length; i += 3) rows.push(`${f(cube.data[i])} ${f(cube.data[i + 1])} ${f(cube.data[i + 2])}`)
  return `${rows.join('\n')}\n`
}

/** Where a lattice of `n` a side sits on a flat picture: slices of blue side by side. */
export const latticeSize = (n: number): [number, number] => {
  const across = Math.ceil(Math.sqrt(n))
  return [across * n, Math.ceil(n / across) * n]
}
export function latticeSpot(n: number, r: number, g: number, b: number): [number, number] {
  const across = Math.ceil(Math.sqrt(n))
  return [(b % across) * n + r, Math.floor(b / across) * n + g]
}
/** The lattice as a picture, each point put through `make`. */
export function lattice(n: number, make: (r: number, g: number, b: number) => number[]): Float32Array {
  const [w, h] = latticeSize(n)
  const out = new Float32Array(w * h * 4)
  for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++) {
    const [x, y] = latticeSpot(n, r, g, b)
    const c = make(r / (n - 1), g / (n - 1), b / (n - 1))
    out.set([c[0], c[1], c[2], 1], (y * w + x) * 4)
  }
  return out
}
/** A lattice picture's colors, back in the order of a cube. `row` is how many values one row of it takes. */
export function unlattice(n: number, pixels: ArrayLike<number>, row: number): Float32Array {
  const out = new Float32Array(n ** 3 * 3)
  let i = 0
  for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++) {
    const [x, y] = latticeSpot(n, r, g, b)
    for (let c = 0; c < 3; c++) out[i++] = pixels[y * row + x * 4 + c]
  }
  return out
}

/** Many files as one .zip, stored as they are. */
export function zip(files: { name: string; data: Uint8Array }[]): Blob {
  const table = Uint32Array.from({ length: 256 }, (_, i) => {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (data: Uint8Array) => {
    let c = 0xffffffff
    for (const v of data) c = table[(c ^ v) & 255] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const parts: BlobPart[] = []
  const index: Uint8Array<ArrayBuffer>[] = []
  let at = 0
  for (const file of files) {
    const name = new TextEncoder().encode(file.name)
    const head = new DataView(new ArrayBuffer(30 + name.length))
    const sum = crc(file.data)
    ;[[0, 0x04034b50], [14, sum], [18, file.data.length], [22, file.data.length]].forEach(([o, v]) => head.setUint32(o, v, true))
    ;[[4, 20], [6, 0x800], [12, 0x21], [26, name.length]].forEach(([o, v]) => head.setUint16(o, v, true))
    new Uint8Array(head.buffer).set(name, 30)
    const entry = new DataView(new ArrayBuffer(46 + name.length))
    ;[[0, 0x02014b50], [16, sum], [20, file.data.length], [24, file.data.length], [42, at]].forEach(([o, v]) => entry.setUint32(o, v, true))
    ;[[4, 20], [6, 20], [8, 0x800], [14, 0x21], [28, name.length]].forEach(([o, v]) => entry.setUint16(o, v, true))
    new Uint8Array(entry.buffer).set(name, 46)
    index.push(new Uint8Array(entry.buffer))
    parts.push(head.buffer, file.data as Uint8Array<ArrayBuffer>)
    at += head.byteLength + file.data.length
  }
  const end = new DataView(new ArrayBuffer(22))
  end.setUint32(0, 0x06054b50, true)
  end.setUint16(8, files.length, true)
  end.setUint16(10, files.length, true)
  end.setUint32(12, index.reduce((s, e) => s + e.length, 0), true)
  end.setUint32(16, at, true)
  return new Blob([...parts, ...index, end.buffer], { type: 'application/zip' })
}
