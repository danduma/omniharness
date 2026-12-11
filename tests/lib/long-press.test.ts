import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LongPressGesture } from "@/lib/long-press";

describe("LongPressGesture", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("fires after the hold delay and swallows the release click", () => {
    const onLongPress = vi.fn();
    const gesture = new LongPressGesture(onLongPress, 400);

    gesture.start(10, 10);
    vi.advanceTimersByTime(399);
    expect(onLongPress).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onLongPress).toHaveBeenCalledTimes(1);

    expect(gesture.consumeClick()).toBe(true);
    expect(gesture.consumeClick()).toBe(false);
  });

  it("lets a short tap click through", () => {
    const onLongPress = vi.fn();
    const gesture = new LongPressGesture(onLongPress, 400);

    gesture.start(10, 10);
    vi.advanceTimersByTime(100);
    gesture.cancel();
    vi.advanceTimersByTime(1000);

    expect(onLongPress).not.toHaveBeenCalled();
    expect(gesture.consumeClick()).toBe(false);
  });

  it("cancels when the pointer drifts away", () => {
    const onLongPress = vi.fn();
    const gesture = new LongPressGesture(onLongPress, 400);

    gesture.start(10, 10);
    gesture.move(14, 14);
    gesture.move(30, 10);
    vi.advanceTimersByTime(1000);

    expect(onLongPress).not.toHaveBeenCalled();
  });
});
