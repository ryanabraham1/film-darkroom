// How finely to draw while a control is being dragged, so that the picture keeps up with the hand.

const STEPS = [1, 0.71, 0.5, 0.35]
/** Milliseconds a frame may take before the next is drawn smaller, and must stay under before one is drawn larger. */
const [SLOW, EASY] = [24, 18]

export class Pace {
  private at: number
  /** The first frame of a size also makes its textures, and says nothing about the next. */
  private fresh = true

  /** Starts at a step, and goes on from there with how long frames take. */
  constructor(at = 0) { this.at = at }

  /** Parts of the full width and height to draw. */
  get scale() { return STEPS[this.at] }

  /** Told how long a frame took at a scale. The work goes with the number of pixels. */
  took(ms: number) {
    const { scale } = this
    if (this.fresh) return void (this.fresh = false)
    const at = (s: number) => ms * (s / scale) ** 2
    let next = this.at
    // Down as far as it takes, but up one step at a time: part of a frame's time does not shrink with it.
    if (ms > SLOW) {
      while (next < STEPS.length - 1 && at(STEPS[next]) > SLOW) next++
    } else if (next > 0 && at(STEPS[next - 1]) <= EASY) next--
    this.fresh = next !== this.at
    this.at = next
  }
}
