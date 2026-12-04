import { describe, expect, test } from "vitest";
import {
  applyKeyboardViewportFrame,
  computeKeyboardViewportFrame,
  KEYBOARD_OPEN_ATTRIBUTE,
  VIEWPORT_HEIGHT_VARIABLE,
  VIEWPORT_OFFSET_TOP_VARIABLE,
} from "@/lib/keyboard-viewport";

describe("keyboard viewport frame", () => {
  test("pins to the visible area while a soft keyboard covers the page", () => {
    expect(computeKeyboardViewportFrame({ visualHeight: 452.4, visualOffsetTop: 120.6, visualScale: 1, layoutHeight: 844 }))
      .toEqual({ height: 452, offsetTop: 121 });
  });

  test("ignores small browser-chrome height changes", () => {
    expect(computeKeyboardViewportFrame({ visualHeight: 780, visualOffsetTop: 0, visualScale: 1, layoutHeight: 844 })).toBeNull();
  });

  test("ignores pinch zoom", () => {
    expect(computeKeyboardViewportFrame({ visualHeight: 400, visualOffsetTop: 200, visualScale: 2, layoutHeight: 844 })).toBeNull();
  });

  test("does nothing when the browser already resizes the layout for the keyboard", () => {
    expect(computeKeyboardViewportFrame({ visualHeight: 452, visualOffsetTop: 0, visualScale: 1, layoutHeight: 452 })).toBeNull();
  });

  test("writes and clears the root attribute and variables", () => {
    const attributes = new Map<string, string>();
    const properties = new Map<string, string>();
    const root = {
      setAttribute: (name: string, value: string) => attributes.set(name, value),
      removeAttribute: (name: string) => attributes.delete(name),
      style: {
        setProperty: (name: string, value: string) => properties.set(name, value),
        removeProperty: (name: string) => properties.delete(name),
      },
    } as unknown as HTMLElement;

    applyKeyboardViewportFrame(root, { height: 452, offsetTop: 12 });
    expect(attributes.has(KEYBOARD_OPEN_ATTRIBUTE)).toBe(true);
    expect(properties.get(VIEWPORT_HEIGHT_VARIABLE)).toBe("452px");
    expect(properties.get(VIEWPORT_OFFSET_TOP_VARIABLE)).toBe("12px");

    applyKeyboardViewportFrame(root, null);
    expect(attributes.size).toBe(0);
    expect(properties.size).toBe(0);
  });
});
