// The one GPU device, with the small amount of WebGPU bookkeeping the renderer needs.

export class Gpu {
  readonly sampler: GPUSampler
  private pipelines = new Map<string, GPUComputePipeline>()
  lost: string | null = null
  onLost: (message: string) => void = () => {}

  readonly device: GPUDevice
  readonly name: string

  private constructor(device: GPUDevice, name: string) {
    this.device = device
    this.name = name
    this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' })
    void device.lost.then((info) => {
      // Nothing here destroys the device, so that reason too means it was lost: Chrome gives it when its GPU process ends.
      this.lost = info.message || 'The graphics device stopped responding.'
      this.onLost(this.lost)
    })
    device.addEventListener('uncapturederror', (event) => console.error('WebGPU:', event.error.message))
  }

  static async create(): Promise<Gpu> {
    if (!navigator.gpu) throw new Error('no-webgpu')
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })
    if (!adapter) throw new Error('no-webgpu')
    const { limits } = adapter
    const device = await adapter.requestDevice({
      requiredLimits: {
        maxTextureDimension2D: Math.min(limits.maxTextureDimension2D, 16384),
        maxBufferSize: Math.min(limits.maxBufferSize, 1 << 30),
        maxStorageBufferBindingSize: Math.min(limits.maxStorageBufferBindingSize, 1 << 30),
      },
    })
    const name = [adapter.info?.vendor, adapter.info?.architecture].filter(Boolean).join(' ') || 'WebGPU'
    return new Gpu(device, name)
  }

  compute(code: string, entry = 'main'): GPUComputePipeline {
    const key = `${entry}\n${code}`
    let pipeline = this.pipelines.get(key)
    if (!pipeline) {
      const module = this.device.createShaderModule({ code })
      pipeline = this.device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint: entry } })
      this.pipelines.set(key, pipeline)
    }
    return pipeline
  }

  texture(width: number, height: number, format: GPUTextureFormat = 'rgba16float', extra: Partial<GPUTextureDescriptor> = {}): GPUTexture {
    return this.device.createTexture({
      size: [width, height], format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
      ...extra,
    })
  }

  buffer(data: Float32Array | Uint32Array | Uint16Array | Uint8Array, usage: number = GPUBufferUsage.STORAGE): GPUBuffer {
    const buffer = this.device.createBuffer({ size: Math.ceil(data.byteLength / 4) * 4, usage: usage | GPUBufferUsage.COPY_DST })
    const bytes = data.byteLength % 4 ? new Uint8Array(Math.ceil(data.byteLength / 4) * 4) : null
    bytes?.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
    this.device.queue.writeBuffer(buffer, 0, (bytes ?? data) as Uint8Array<ArrayBuffer>)
    return buffer
  }

  /** Records one dispatch over a `width` by `height` target. Resources bind in order from 0. */
  run(encoder: GPUCommandEncoder, pipeline: GPUComputePipeline, resources: (GPUBuffer | GPUTextureView | GPUSampler)[], width: number, height: number) {
    const pass = encoder.beginComputePass()
    pass.setPipeline(pipeline)
    pass.setBindGroup(0, this.device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: resources.map((resource, binding) => ({
        binding, resource: resource instanceof GPUBuffer ? { buffer: resource } : resource,
      })),
    }))
    pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8))
    pass.end()
  }

  /** One dispatch over a cube of `n` a side, for shaders that work in blocks of four. */
  run3d(encoder: GPUCommandEncoder, pipeline: GPUComputePipeline, resources: (GPUBuffer | GPUTextureView)[], n: number) {
    const pass = encoder.beginComputePass()
    pass.setPipeline(pipeline)
    pass.setBindGroup(0, this.device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: resources.map((resource, binding) => ({ binding, resource: resource instanceof GPUBuffer ? { buffer: resource } : resource })),
    }))
    pass.dispatchWorkgroups(Math.ceil(n / 4), Math.ceil(n / 4), Math.ceil(n / 4))
    pass.end()
  }

  writeCube(texture: GPUTexture, data: Float32Array, n: number) {
    this.device.queue.writeTexture({ texture }, halves(data), { bytesPerRow: n * 8, rowsPerImage: n }, [n, n, n])
  }

  /** Half-float RGBA from ordinary floats. */
  upload(data: Float32Array, width: number, height: number): GPUTexture {
    const texture = this.texture(width, height)
    this.write(texture, data, width, height)
    return texture
  }

  write(texture: GPUTexture, data: Float32Array, width: number, height: number) {
    this.device.queue.writeTexture({ texture }, halves(data), { bytesPerRow: width * 8 }, [width, height])
  }

  async read(buffer: GPUBuffer, size: number): Promise<ArrayBuffer> {
    const staging = this.device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    const encoder = this.device.createCommandEncoder()
    encoder.copyBufferToBuffer(buffer, 0, staging, 0, size)
    this.device.queue.submit([encoder.finish()])
    await staging.mapAsync(GPUMapMode.READ)
    const copy = staging.getMappedRange().slice(0)
    staging.destroy()
    return copy
  }
}

const HalfArray = (globalThis as { Float16Array?: new (from: Float32Array) => { buffer: ArrayBuffer } }).Float16Array

export function halves(data: Float32Array): Uint16Array<ArrayBuffer> {
  if (HalfArray) return new Uint16Array(new HalfArray(data).buffer)
  const bits = new Uint32Array(data.buffer, data.byteOffset, data.length)
  const out = new Uint16Array(data.length)
  for (let i = 0; i < bits.length; i++) {
    const b = bits[i]
    const e = ((b >>> 23) & 255) - 112
    const sign = (b >>> 16) & 0x8000
    out[i] = e <= 0 ? sign : e >= 31 ? sign | 0x7bff : sign | (e << 10) | ((b >>> 13) & 0x3ff)
  }
  return out
}

export function fromHalf(h: number): number {
  const e = (h >> 10) & 31
  const m = h & 1023
  const v = e === 0 ? m * 2 ** -24 : e === 31 ? Infinity : (1 + m / 1024) * 2 ** (e - 15)
  return h & 0x8000 ? -v : v
}

