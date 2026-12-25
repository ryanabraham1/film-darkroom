// Which neural models there are, where they come from, and how to ask the worker that runs them.
import type { Ask, Files } from './ai.worker'

const at = (repo: string, file: string) => `https://huggingface.co/${repo}/resolve/main/${file}`
const one = (repo: string, name: string): Files => ({ graph: at(repo, `onnx/${name}.onnx`) })
/** BRIA's RMBG 1.4 (free for non-commercial use), as it was when it was tested. It needs under 1 GB of memory, where BiRefNet lite needed over 6 and brought browsers down. */
const rmbg = (name: string): Files => ({ graph: `https://huggingface.co/briaai/RMBG-1.4/resolve/da1d078376e6691105a5530a374a010627fc60b5/onnx/${name}.onnx` })
/** EdgeTAM with its memory of earlier frames (Meta, Apache 2.0; exported by jax-image-tools and ClickUp), as it was when it was tested. */
const edge = (file: string): { half: Files; full: Files } => {
  const files = { graph: `https://huggingface.co/clickup/edgetam-video-onnx/resolve/f469adda8846e60f50e030c6860667d38464bbc8/${file}`, table: file.endsWith('.bin') }
  return { half: files, full: files }
}
/** Google's MediaPipe model of hair, skin, faces and clothes (Apache 2.0), as it was when it was tested. It is done on the CPU before a GPU has its shaders ready. */
const SELFIE: Files = { graph: 'https://huggingface.co/senty-au/selfie_multiclass_256x256-ONNX/resolve/6db8421a7150ac20558f2c24675078eb3a1a04d0/onnx/model.onnx', cpu: true }
/** Built by tools/build-denoise-model.py, and served with the app. */
const NAFNET: Files = { graph: new URL('models/nafnet-sidd-32.onnx', document.baseURI).href }
export type Needs = Record<string, { half: Files; full: Files }>
export const NEEDS: Record<'people' | 'fine' | 'object' | 'denoise' | 'parts' | 'click', Needs> = {
  people: { people: { half: one('Xenova/modnet', 'model_fp16'), full: one('Xenova/modnet', 'model') } },
  fine: { fine: { half: rmbg('model_fp16'), full: rmbg('model') } },
  object: {
    see: edge('vision_encoder.onnx'), recall: edge('memory_attention.onnx'), cut: edge('mask_decoder_tokens.onnx'), keep: edge('memory_encoder.onnx'), times: edge('memory_tensors.bin'),
  },
  denoise: { denoise: { half: NAFNET, full: NAFNET } },
  parts: { parts: { half: SELFIE, full: SELFIE } },
  click: { see: edge('vision_encoder.onnx'), cut: edge('mask_decoder_tokens.onnx'), times: edge('memory_tensors.bin') },
}

/** A worker with the neural models in it. */
export class Brain {
  over = false
  private worker = new Worker(new URL('./ai.worker.ts', import.meta.url), { type: 'module' })
  private waiting = new Map<number, { done: (v: never) => void; fail: (e: Error) => void; progress?: (n: number, note?: string) => void }>()
  private n = 0
  constructor() {
    this.worker.onmessage = ({ data }) => {
      const w = this.waiting.get(data.id)
      if (!w) return
      if (data.error) w.fail(new Error(data.error))
      else if (data.done) w.done(data as never)
      else return w.progress?.(data.progress, data.note)
      this.waiting.delete(data.id)
    }
    this.worker.onerror = (e) => this.end(new Error(e.message || 'The model stopped.'))
  }
  ask<T>(message: Ask extends infer A ? (A extends Ask ? Omit<A, 'id'> : never) : never, transfer: Transferable[] = [], progress?: (n: number, note?: string) => void): Promise<T> {
    const id = ++this.n
    return new Promise<T>((done, fail) => {
      this.waiting.set(id, { done, fail, progress })
      this.worker.postMessage({ ...message, id }, transfer)
    })
  }
  end(why = new Error('Stopped')) {
    this.worker.terminate()
    for (const w of this.waiting.values()) w.fail(why)
    this.waiting.clear()
    this.over = true
  }
}
