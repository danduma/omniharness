import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { eq } from "drizzle-orm";
import { db } from "@/server/db";
import { conversationReadMarkers, executionEvents, messages, plans, processSessions, queuedConversationMessages, recoveryIncidents, runs, workerCounters, workerCredentialAllocations, workers } from "@/server/db/schema";
import { unlockApp } from "./helpers";

const SCREEN = { width: 390, height: 844 };
const KEYBOARD_HEIGHT = 340;

test.use({ viewport: SCREEN, hasTouch: true, isMobile: true, actionTimeout: 10_000 });
test.setTimeout(60_000);

const shot = (page: Page, name: string) => process.env.OMNI_SHOTS ? page.screenshot({ path: `${process.env.OMNI_SHOTS}/${name}.png` }) : null;

/** Stands in for a phone keyboard, which covers the page without resizing it. */
async function installFakeKeyboard(page: Page) {
  await page.addInitScript(() => {
    const viewport = Object.assign(new EventTarget(), { offsetTop: 0, offsetLeft: 0, scale: 1, covered: 0 });
    Object.defineProperty(viewport, "height", { get: () => window.innerHeight - viewport.covered });
    Object.defineProperty(viewport, "width", { get: () => window.innerWidth });
    Object.defineProperty(window, "visualViewport", { configurable: true, get: () => viewport });
  });
}

async function setKeyboard(page: Page, covered: number) {
  await page.evaluate((next) => {
    (window.visualViewport as unknown as { covered: number }).covered = next;
    window.visualViewport?.dispatchEvent(new Event("resize"));
  }, covered);
}

/** One finger, moving by `distance` down and `across` to the right, the way a person drags. */
async function drag(page: Page, from: { x: number; y: number }, distance: number, across = 0) {
  const client = await page.context().newCDPSession(page);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", progress?: number) => client.send("Input.dispatchTouchEvent", {
    type, touchPoints: progress === undefined ? [] : [{ x: from.x + across * progress, y: from.y + distance * progress, id: 1 }],
  });
  await touch("touchStart", 0);
  for (let step = 1; step <= 12; step += 1) await touch("touchMove", step / 12);
  await touch("touchEnd");
  await client.detach();
  await page.waitForTimeout(400);
}

const composerMetrics = (page: Page) => page.locator("[data-composer-input]").evaluate((node: HTMLTextAreaElement) => {
  const scroller = node.closest('[data-slot="scroll-area-viewport"]') as HTMLElement;
  const controls = node.form?.querySelector("[data-composer-controls]") as HTMLElement;
  return {
    boxBottom: node.getBoundingClientRect().bottom,
    controlsBottom: controls.getBoundingClientRect().bottom,
    boxScrollTop: node.scrollTop,
    boxScrollRange: node.scrollHeight - node.clientHeight,
    pageScrollTop: scroller.scrollTop,
    pageScrollRange: scroller.scrollHeight - scroller.clientHeight,
  };
});

const pngBuffer = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mNk+M9Qz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC",
  "base64",
);

test("a growing draft stays above the phone keyboard", async ({ page }) => {
  await installFakeKeyboard(page);
  await unlockApp(page);
  const box = page.locator("[data-composer-input]");
  const visibleBottom = SCREEN.height - KEYBOARD_HEIGHT;

  await box.tap();
  await setKeyboard(page, KEYBOARD_HEIGHT);
  for (let line = 0; line < 30; line += 1) {
    await page.keyboard.type(`line ${line}`);
    await page.keyboard.press("Shift+Enter");
  }
  await shot(page, "keyboard-typing");
  expect((await composerMetrics(page)).controlsBottom).toBeLessThanOrEqual(visibleBottom);

  // Reopening the keyboard on a draft that is already long.
  await setKeyboard(page, 0);
  await page.waitForTimeout(200);
  await box.evaluate((node: HTMLTextAreaElement) => {
    (node.closest('[data-slot="scroll-area-viewport"]') as HTMLElement).scrollTop = 0;
  });
  await setKeyboard(page, KEYBOARD_HEIGHT);
  await page.waitForTimeout(200);
  await shot(page, "keyboard-reopened");
  expect((await composerMetrics(page)).controlsBottom).toBeLessThanOrEqual(visibleBottom);

  // An attachment makes the form taller without any typing.
  await page.locator('form input[type="file"]').setInputFiles({ name: "photo.png", mimeType: "image/png", buffer: pngBuffer });
  await expect(page.getByRole("button", { name: "Preview photo.png" })).toBeVisible();
  await page.waitForTimeout(200);
  await shot(page, "keyboard-attachment");
  expect((await composerMetrics(page)).controlsBottom).toBeLessThanOrEqual(visibleBottom);

  // Correcting something in the middle of it.
  await box.evaluate((node: HTMLTextAreaElement) => {
    node.setSelectionRange(node.value.length / 2, node.value.length / 2);
    (node.closest('[data-slot="scroll-area-viewport"]') as HTMLElement).scrollTop = 0;
  });
  await page.keyboard.type("x");
  await page.waitForTimeout(200);
  expect((await composerMetrics(page)).controlsBottom).toBeLessThanOrEqual(visibleBottom);
});

test("dragging inside the draft scrolls the page once the text has no further to go", async ({ page }) => {
  await installFakeKeyboard(page);
  await unlockApp(page);
  const box = page.locator("[data-composer-input]");
  await box.tap();
  await setKeyboard(page, KEYBOARD_HEIGHT);
  await box.fill(Array.from({ length: 40 }, (_, line) => `line ${line}`).join("\n"));
  await box.evaluate((node: HTMLTextAreaElement) => {
    node.scrollTop = node.scrollHeight;
    (node.closest('[data-slot="scroll-area-viewport"]') as HTMLElement).scrollTop = 0;
  });
  const before = await composerMetrics(page);
  expect(before.boxScrollRange).toBeGreaterThan(0);
  expect(before.pageScrollRange).toBeGreaterThan(0);
  const bounds = (await box.boundingBox())!;
  await drag(page, { x: bounds.x + 100, y: bounds.y + 180 }, -150);
  expect((await composerMetrics(page)).pageScrollTop).toBeGreaterThan(0);
});

async function withConversation(page: Page, use: () => Promise<void>) {
  const runId = randomBytes(6).toString("hex");
  const planId = randomUUID();
  const times = { createdAt: new Date(), updatedAt: new Date() };
  const folder = mkdtempSync(path.join(tmpdir(), "omni-image-e2e-"));
  try {
    await db.insert(plans).values({ id: planId, path: `vibes/ad-hoc/image-${runId}.md`, status: "running", ...times });
    await db.insert(runs).values({ id: runId, planId, mode: "direct", status: "running", title: "Image test", preferredWorkerType: "claude", preferredWorkerModel: "claude-opus-5-6", projectPath: folder, ...times });
    await db.insert(workers).values({
      id: `${runId}-worker-1`, runId, type: "claude", status: "idle", cwd: folder, outputLog: "", outputEntriesJson: "[]", currentText: "", lastText: "Ready", workerNumber: 1, ...times,
    });
    await unlockApp(page, `/session/${runId}`);
    await use();
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await page.goto("about:blank");
    for (const table of [executionEvents, recoveryIncidents, queuedConversationMessages, messages, processSessions, workerCredentialAllocations, workers, workerCounters, conversationReadMarkers] as const) {
      await db.delete(table).where(eq(table.runId, runId));
    }
    await db.delete(runs).where(eq(runs.id, runId));
    await db.delete(plans).where(eq(plans.id, planId));
    rmSync(folder, { recursive: true, force: true });
  }
}

test("tapping an attached image opens it, before and after sending", async ({ page }) => {
  await withConversation(page, async () => {
    const opened = page.locator('[data-slot="dialog-content"] img');
    const isDrawn = () => opened.evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth > 0);
    const preview = page.getByRole("button", { name: "Preview photo.png" });
    const close = page.getByRole("button", { name: "Close image preview" });

    await page.locator('form input[type="file"]').setInputFiles({ name: "photo.png", mimeType: "image/png", buffer: pngBuffer });
    await shot(page, "image-attached");
    await preview.tap();
    await expect(opened).toBeVisible();
    await expect.poll(isDrawn).toBe(true);
    await close.tap();
    await expect(opened).toHaveCount(0);

    // Hold the upload back, so the message is still on its way when it is tapped.
    let releaseUpload = () => {};
    const held = new Promise<void>((resolve) => { releaseUpload = resolve; });
    await page.route("**/api/**", async (route) => {
      if (route.request().method() === "POST" && /attachment|upload/.test(route.request().url())) await held;
      await route.continue();
    });
    await page.locator("[data-composer-input]").fill("Look at this");
    await page.locator("form button[type=submit]").tap();
    await expect(page.locator("form").getByText("photo.png")).toHaveCount(0);
    await preview.tap();
    await expect(opened).toBeVisible();
    await expect.poll(isDrawn).toBe(true);

    // It must stay on screen while the server's copy replaces the local one.
    releaseUpload();
    await expect(page.getByText("Reply 1", { exact: true })).toBeAttached({ timeout: 25_000 });
    await page.waitForTimeout(500);
    expect(await isDrawn()).toBe(true);
    await close.tap();
    await expect(opened).toHaveCount(0);
    await preview.tap();
    await expect.poll(isDrawn).toBe(true);
    await shot(page, "image-sent");
  });
});

test("several images show as one strip and swipe full screen", async ({ page }) => {
  await withConversation(page, async () => {
    const sizes = [[540, 1200], [540, 1200], [1200, 700], [540, 1200]];
    const files = await page.evaluate((list) => list.map(([width, height], index) => {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d")!;
      context.fillStyle = ["#a33", "#383", "#33a", "#a83"][index];
      context.fillRect(0, 0, width, height);
      context.fillStyle = "#fff";
      context.font = "200px sans-serif";
      context.fillText(String(index + 1), width / 2 - 55, height / 2 + 70);
      return canvas.toDataURL("image/png").split(",")[1];
    }), sizes);
    await page.locator('form input[type="file"]').setInputFiles([
      ...files.map((data, index) => ({ name: `Screenshot_20261227-22350${index}.png`, mimeType: "image/png", buffer: Buffer.from(data, "base64") })),
      { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes") },
    ]);
    const pending = page.locator("[data-composer-attachments]");
    await expect(pending.getByRole("button", { name: /^Preview/ })).toHaveCount(4);
    await shot(page, "strip-composer");
    expect((await pending.boundingBox())!.height).toBeLessThan(90);

    await page.locator("[data-composer-input]").fill("Compare these");
    await page.locator("form button[type=submit]").tap();
    await expect(page.getByText("Reply 1", { exact: true })).toBeAttached({ timeout: 25_000 });
    const strip = page.locator("[data-image-strip]");
    await expect.poll(() => strip.locator("img").evaluateAll((all) => all.filter((node) => (node as HTMLImageElement).naturalWidth > 0).length)).toBe(4);
    await expect(page.getByText("notes.txt")).toBeVisible();
    await page.waitForTimeout(300);
    await shot(page, "strip-sent");
    const range = await strip.evaluate((node) => node.scrollWidth - node.clientWidth);
    expect(range).toBeGreaterThan(50);

    // Swiping the strip moves it both ways, and never pulls out the conversation list.
    const area = (await strip.boundingBox())!;
    const y = area.y + 100;
    await drag(page, { x: area.x + area.width - 40, y }, 0, -180);
    expect(await strip.evaluate((node) => node.scrollLeft)).toBeGreaterThan(50);
    await drag(page, { x: area.x + 60, y }, 0, 180);
    await expect(page.locator('[data-slot="sheet-content"]:visible')).toHaveCount(0);

    // The viewer opens on the image that was tapped, and swipes to its neighbours.
    await strip.getByRole("button").nth(1).tap();
    const viewer = page.locator('[data-slot="dialog-content"]');
    await expect(viewer.getByText("Image 2 of 4")).toBeVisible();
    await page.waitForTimeout(300);
    await shot(page, "strip-viewer");
    await drag(page, { x: 320, y: 420 }, 0, -240);
    await expect(viewer.getByText("Image 3 of 4")).toBeVisible();
    await expect(viewer.getByRole("link")).toHaveAttribute("download", "Screenshot_20261227-223502.png");
    await drag(page, { x: 60, y: 420 }, 0, 240);
    await expect(viewer.getByText("Image 2 of 4")).toBeVisible();
    // Turning the phone keeps the same image in view.
    const settledOn = async (position: string) => {
      await page.waitForTimeout(700);
      await expect(viewer.getByText(position)).toBeVisible();
      expect(await page.locator("[data-image-viewer-strip]").evaluate((node) => node.scrollLeft / node.clientWidth)).toBeCloseTo(Number(position.split(" ")[1]) - 1, 1);
    };
    await settledOn("Image 2 of 4");
    await page.setViewportSize({ width: SCREEN.height, height: SCREEN.width });
    await settledOn("Image 2 of 4");
    await page.setViewportSize(SCREEN);
    await settledOn("Image 2 of 4");
    await page.keyboard.press("ArrowLeft");
    await settledOn("Image 1 of 4");
    await page.setViewportSize({ width: 1280, height: 800 });
    await settledOn("Image 1 of 4");
    await viewer.getByRole("button", { name: "Next image" }).click();
    await settledOn("Image 2 of 4");
    await shot(page, "strip-viewer-desktop");
    await viewer.getByRole("button", { name: "Close image preview" }).click();
    await page.waitForTimeout(300);
    await shot(page, "strip-desktop");
  });
});
