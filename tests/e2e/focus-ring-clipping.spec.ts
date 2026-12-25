import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { eq } from "drizzle-orm";
import { db } from "@/server/db";
import { conversationReadMarkers, executionEvents, messages, plans, runs, workers } from "@/server/db/schema";
import { unlockApp } from "./helpers";

test.use({ actionTimeout: 10_000 });

const shot = (page: Page, name: string) => process.env.OMNI_SHOTS ? page.screenshot({ path: `${process.env.OMNI_SHOTS}/${name}.png` }) : null;

/**
 * Focuses every control inside `root` and reports the ones whose focus ring is
 * cut off by a scrolling or clipping container, with the pixels lost per side.
 */
async function clippedFocusRings(root: Locator) {
  return root.evaluate((container) => {
    const still = document.createElement("style");
    still.textContent = "*,*::before,*::after{transition:none!important;animation:none!important}";
    document.head.append(still);
    const found: string[] = [];
    const controls = container.querySelectorAll<HTMLElement>("button,input,select,textarea,a[href],[tabindex='0']");
    for (const control of controls) {
      if (!control.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      if (control.matches(":disabled") || control.closest("[inert],[aria-hidden=true]")) continue;
      control.focus({ focusVisible: true } as FocusOptions);
      if (document.activeElement !== control) continue;
      control.scrollIntoView({ block: "center", inline: "center" });
      const style = getComputedStyle(control);
      let ring = style.outlineStyle === "none" ? 0 : parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
      for (const shadow of style.boxShadow.split(/,(?![^(]*\))/)) {
        const [x, y, blur, spread] = [...shadow.matchAll(/(-?[\d.]+)px/g)].map((match) => Number(match[1]));
        // Solid rings only; a soft drop shadow may fade out under an edge.
        if (!shadow.includes("inset") && x === 0 && y === 0 && blur === 0) ring = Math.max(ring, spread);
      }
      if (ring <= 0) continue;
      const box = control.getBoundingClientRect();
      const sides = new Set<string>();
      for (let parent = control.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
        const parentStyle = getComputedStyle(parent);
        const edge = parent.getBoundingClientRect();
        const left = edge.left + parent.clientLeft;
        const top = edge.top + parent.clientTop;
        const lost = {
          left: left - (box.left - ring),
          right: box.right + ring - (left + parent.clientWidth),
          top: top - (box.top - ring),
          bottom: box.bottom + ring - (top + parent.clientHeight),
        };
        for (const [side, pixels] of Object.entries(lost)) {
          const overflow = side === "left" || side === "right" ? parentStyle.overflowX : parentStyle.overflowY;
          // More than the ring means the control itself runs past the edge, which is not a ring problem.
          if (overflow !== "visible" && pixels > 0.5 && pixels <= ring + 0.5) sides.add(`${side} ${pixels.toFixed(1)}px by .${parent.className.toString().slice(0, 70)}`);
        }
        if (parentStyle.position === "fixed") break;
      }
      const name = control.getAttribute("aria-label") || control.id || control.textContent?.trim().slice(0, 40) || control.className.slice(0, 60);
      if (sides.size) found.push(`${control.tagName.toLowerCase()} "${name}": ${[...sides].join("; ")}`);
    }
    still.remove();
    return found;
  });
}

async function withConversation(page: Page, run: (runId: string) => Promise<void>) {
  const runId = randomBytes(6).toString("hex");
  const planId = randomUUID();
  const now = new Date();
  const times = { createdAt: now, updatedAt: now };
  const folder = mkdtempSync(path.join(tmpdir(), "omni-focus-ring-e2e-"));
  try {
    await db.insert(plans).values({ id: planId, path: `vibes/e2e/focus-${runId}.md`, status: "running", ...times });
    await db.insert(runs).values({ id: runId, planId, mode: "direct", status: "running", title: "Focus ring test", preferredWorkerType: "claude", preferredWorkerModel: "claude-sonnet-5-6", preferredWorkerEffort: "low", projectPath: folder, ...times });
    await db.insert(workers).values({
      id: `${runId}-worker-1`, runId, type: "claude", status: "idle", cwd: folder, outputLog: "", outputEntriesJson: "[]", currentText: "", lastText: "Ready", workerNumber: 1, ...times,
    });
    await db.insert(messages).values({ id: randomUUID(), runId, role: "user", kind: "checkpoint", content: "Implement the feature", createdAt: now });
    await unlockApp(page, `/session/${runId}`);
    await run(runId);
  } finally {
    await page.goto("about:blank");
    for (const table of [executionEvents, messages, workers, conversationReadMarkers] as const) await db.delete(table).where(eq(table.runId, runId));
    await db.delete(runs).where(eq(runs.id, runId));
    await db.delete(plans).where(eq(plans.id, planId));
    rmSync(folder, { recursive: true, force: true });
  }
}

test("focus rings are not cut off in the folder picker or the file browser", async ({ page }) => {
  test.setTimeout(90_000);
  await withConversation(page, async () => {
    await page.getByRole("button", { name: "Add project", exact: true }).click();
    const picker = page.getByRole("dialog");
    await expect(picker.locator("[data-folder-path], [data-root-path]").first()).toBeVisible();
    expect.soft(await clippedFocusRings(picker), "folder picker").toEqual([]);
    await shot(page, "folder-picker");
    await page.keyboard.press("Escape");
    const project = page.locator("[data-project-drag-row]").first();
    await project.hover();
    await project.locator("[data-slot=dropdown-menu-trigger]").click();
    await page.getByRole("menuitem", { name: "File browser" }).click();
    await expect(page.getByRole("navigation", { name: "Folder path" })).toBeVisible();
    expect.soft(await clippedFocusRings(page.locator("body")), "file browser").toEqual([]);
    await page.getByRole("button", { name: "Dock to sidebar" }).click();
    await expect(page.getByRole("button", { name: "Dock to sidebar" })).toBeHidden();
    expect.soft(await clippedFocusRings(page.locator("body")), "docked file browser").toEqual([]);
    await shot(page, "file-browser");
  });
});

for (const [name, viewport] of [["desktop", { width: 1280, height: 900 }], ["phone", { width: 390, height: 844 }]] as const) {
  test(`focus rings are not cut off in the fork dialog or the page around it (${name})`, async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize(viewport);
    await withConversation(page, async () => {
      await expect(page.locator("[data-composer-input]")).toBeVisible({ timeout: 30_000 });
      expect.soft(await clippedFocusRings(page.locator("body")), "conversation page").toEqual([]);

      await page.getByRole("button", { name: "Session options", exact: true }).click();
      await page.getByRole("menuitem", { name: "Fork and choose CLI" }).click();
      const dialog = page.getByRole("dialog");
      const target = dialog.getByRole("combobox", { name: "Target CLI" });
      // The conversation's own CLI is offered, and starts on what it already runs.
      await target.selectOption("claude");
      await expect(dialog.getByLabel("Effort")).toHaveValue("Low");
      await expect(dialog.getByRole("button", { name: "Prepare handoff" })).toBeEnabled();
      expect.soft(await clippedFocusRings(dialog), "fork dialog").toEqual([]);
      await target.focus(); await page.waitForTimeout(500);
      await shot(page, `fork-${name}`);
    });
  });

  test(`focus rings are not cut off in Settings (${name})`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize(viewport);
    await unlockApp(page);
    if (name === "phone") await page.getByRole("button", { name: "Open navigation" }).click();
    await page.getByRole("button", { name: "Settings", exact: true }).filter({ visible: true }).click();
    await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
    const dialog = page.getByRole("dialog");
    const tabs = await dialog.getByRole("navigation").getByRole("button").allTextContents();
    expect.soft(await clippedFocusRings(dialog), "menu").toEqual([]);
    for (const tab of tabs.slice(0, -1)) {
      await dialog.getByRole("navigation").getByRole("button", { name: tab, exact: true }).click();
      expect.soft(await clippedFocusRings(dialog), tab).toEqual([]);
      // Opening one agent closes the last, so check each as it opens.
      const sections = dialog.locator("[data-slot=collapsible-trigger][aria-label]");
      for (let index = 0; index < await sections.count(); index += 1) {
        await sections.nth(index).click();
        await page.waitForTimeout(300);
        const inner = dialog.locator("[data-slot=collapsible-trigger][aria-expanded=false]:not([aria-label]):visible");
        for (let left = await inner.count(); left > 0; left -= 1) await inner.first().click();
        await page.waitForTimeout(300);
        expect.soft(await clippedFocusRings(dialog), `${tab}, section ${index + 1}`).toEqual([]);
      }
      await shot(page, `settings-${name}-${tab}`);
      if (name === "phone") await dialog.locator("header button").first().click();
    }
  });
}
