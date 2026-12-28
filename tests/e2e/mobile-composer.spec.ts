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

/** One finger, moving up or down by `distance`, the way a person drags. */
async function drag(page: Page, from: { x: number; y: number }, distance: number) {
  const client = await page.context().newCDPSession(page);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", y?: number) => client.send("Input.dispatchTouchEvent", {
    type, touchPoints: y === undefined ? [] : [{ x: from.x, y, id: 1 }],
  });
  await touch("touchStart", from.y);
  for (let step = 1; step <= 12; step += 1) await touch("touchMove", from.y + (distance * step) / 12);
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

test("tapping an attached image opens it, before and after sending", async ({ page }) => {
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
});
