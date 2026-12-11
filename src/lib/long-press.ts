export const LONG_PRESS_DELAY_MS = 450;
const LONG_PRESS_MOVE_TOLERANCE_PX = 10;

/**
 * Press-and-hold detector for a single button. `onLongPress` fires once the
 * pointer has been held still for `delayMs`; the click the browser sends on
 * release is then reported by `consumeClick()` so the caller can swallow it.
 */
export class LongPressGesture {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private origin: { x: number; y: number } | null = null;
  private fired = false;

  constructor(
    private readonly onLongPress: () => void,
    private readonly delayMs = LONG_PRESS_DELAY_MS,
  ) {}

  start(x: number, y: number) {
    this.cancel();
    this.fired = false;
    this.origin = { x, y };
    this.timer = setTimeout(() => {
      this.timer = null;
      this.fired = true;
      this.onLongPress();
    }, this.delayMs);
  }

  move(x: number, y: number) {
    if (!this.timer || !this.origin) return;
    if (Math.hypot(x - this.origin.x, y - this.origin.y) > LONG_PRESS_MOVE_TOLERANCE_PX) {
      this.cancel();
    }
  }

  cancel() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.origin = null;
  }

  reset() {
    this.cancel();
    this.fired = false;
  }

  /** True when the click being handled is the release of a long press. */
  consumeClick() {
    const fired = this.fired;
    this.fired = false;
    return fired;
  }
}
