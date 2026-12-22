/** Names a shader's numbers once: the WGSL struct (all f32) and the code that fills it come from one list. */
export class Layout<Name extends string> {
  readonly size: number
  private at = new Map<string, number>()
  readonly name: string
  readonly fields: readonly (Name | readonly [Name, number])[]

  constructor(name: string, fields: readonly (Name | readonly [Name, number])[]) {
    this.name = name
    this.fields = fields
    let n = 0
    for (const field of fields) {
      const [key, count] = typeof field === 'string' ? [field, 1] : field
      this.at.set(key as string, n)
      n += count as number
    }
    this.size = n
  }
  get wgsl() {
    return `struct ${this.name} {\n${this.fields
      .map((f) => (typeof f === 'string' ? `  ${f}: f32,` : `  ${f[0]}: array<f32, ${f[1]}>,`)).join('\n')}\n}\n`
  }
  pack(values: Record<Name, number | ArrayLike<number>>): Float32Array<ArrayBuffer> {
    const out = new Float32Array(this.size)
    for (const [key, value] of Object.entries(values) as [string, number | ArrayLike<number>][]) {
      const at = this.at.get(key)
      if (at === undefined) throw new Error(`${this.name} has no ${key}`)
      if (typeof value === 'number') out[at] = value
      else out.set(value, at)
    }
    return out
  }
}
