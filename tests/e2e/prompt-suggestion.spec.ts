import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { eq } from "drizzle-orm";
import { db } from "@/server/db";
import { conversationReadMarkers, executionEvents, messages, plans, processSessions, queuedConversationMessages, recoveryIncidents, runs, workerCredentialAllocations, workers } from "@/server/db/schema";
import { unlockApp } from "./helpers";

test.use({ actionTimeout: 10_000 });

const suggestionButton = (page: Page) => page.locator("[data-composer-suggestion]");
const shot = (page: Page, name: string) => process.env.OMNI_SHOTS ? page.screenshot({ path: `${process.env.OMNI_SHOTS}/${name}.png` }) : null;

/** An open Claude conversation; playwright.config.ts makes "Claude" the stand-in in fixtures/. */
async function withConversation(page: Page, run: (box: Locator) => Promise<void>) {
  const runId = randomBytes(6).toString("hex");
  const planId = randomUUID();
  const now = new Date();
  const times = { createdAt: now, updatedAt: now };
  const folder = mkdtempSync(path.join(tmpdir(), "omni-suggestion-e2e-"));
  try {
    await db.insert(plans).values({ id: planId, path: `vibes/e2e/suggestion-${runId}.md`, status: "running", ...times });
    await db.insert(runs).values({ id: runId, planId, mode: "direct", status: "running", title: "Suggestion test", preferredWorkerType: "claude", preferredWorkerModel: "claude-opus-5-6", projectPath: folder, ...times });
    await db.insert(workers).values({
      id: `${runId}-worker-1`, runId, type: "claude", status: "idle", cwd: folder, outputLog: "", outputEntriesJson: "[]", currentText: "", lastText: "Ready", workerNumber: 1, ...times,
    });
    await unlockApp(page, `/session/${runId}`);
    await run(page.locator("[data-composer-input]"));
  } finally {
    await page.goto("about:blank");
    for (const table of [executionEvents, recoveryIncidents, queuedConversationMessages, messages, processSessions, workerCredentialAllocations, workers, conversationReadMarkers] as const) {
      await db.delete(table).where(eq(table.runId, runId));
    }
    await db.delete(runs).where(eq(runs.id, runId));
    await db.delete(plans).where(eq(plans.id, planId));
    rmSync(folder, { recursive: true, force: true });
  }
}

async function send(page: Page, box: Locator, message: string, reply: string) {
  await box.fill(message);
  await box.press("Enter");
  await expect(page.getByText(reply, { exact: true })).toBeVisible({ timeout: 20_000 });
}

test("Tab fills in the agent's suggestion, and only sending sends it", async ({ page }) => {
  await withConversation(page, async (box) => {
    await send(page, box, "hello, suggest: run the tests", "Reply 1");
    await expect(box).toHaveAttribute("placeholder", "run the tests", { timeout: 10_000 });
    await expect(box).toHaveValue("");
    await shot(page, "suggestion");

    // Typing replaces it; emptying the box offers it again.
    await box.pressSequentially("no");
    await expect(suggestionButton(page)).toHaveCount(0);
    await box.fill("");
    await box.press("Tab");
    await expect(box).toHaveValue("run the tests");
    await expect(box).toBeFocused();
    await page.waitForTimeout(1_000);
    await expect(page.getByText("Reply 2", { exact: true })).toHaveCount(0);

    await box.pressSequentially(" again");
    await box.press("Enter");
    // It must not flash back into the box that sending just emptied.
    await expect(box).toHaveValue("");
    expect(await box.getAttribute("placeholder")).not.toBe("run the tests");
    await expect(page.getByText("run the tests again", { exact: true })).toBeVisible();
    await expect(page.getByText("Reply 2", { exact: true })).toBeVisible({ timeout: 20_000 });

    // The next reply brings its own. Escape turns it down and gives Tab back its usual job.
    await expect(box).toHaveAttribute("placeholder", "suggestion 2", { timeout: 10_000 });
    await box.focus();
    await box.press("Escape");
    await expect(suggestionButton(page)).toHaveCount(0);
    await box.press("Tab");
    await expect(box).toHaveValue("");
    await expect(box).not.toBeFocused();
  });
});

test("on a phone a long suggestion is readable and can be tapped", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const long = "Add a regression test for the empty-file case, then run the whole suite and summarise whatever still fails in one short table";
  await withConversation(page, async (box) => {
    await box.fill(`suggest: ${long}`);
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(box).toHaveAttribute("placeholder", long, { timeout: 25_000 });
    await shot(page, "suggestion-phone");
    const fits = await box.evaluate((node: HTMLTextAreaElement) => {
      // A placeholder does not report its own height, so measure the same words as a value.
      const copy = node.cloneNode() as HTMLTextAreaElement;
      copy.value = node.placeholder;
      Object.assign(copy.style, { height: "0", minHeight: "0" });
      node.after(copy);
      const needed = copy.scrollHeight;
      copy.remove();
      return { hidden: needed - node.clientHeight, sideways: node.scrollWidth - node.clientWidth };
    });
    expect(fits.sideways).toBeLessThanOrEqual(0);
    expect(fits.hidden).toBeLessThanOrEqual(0);
    await suggestionButton(page).click();
    await expect(box).toHaveValue(long);
  });
});

test("suggestions can be switched off in Settings", async ({ page }) => {
  await unlockApp(page);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Agents", exact: true }).click();
  const toggle = page.getByRole("switch", { name: "Suggest the next message" });
  await expect(toggle).toBeChecked();
  await toggle.scrollIntoViewIfNeeded();
  await shot(page, "suggestion-setting");
  await toggle.click();
  await expect(toggle).not.toBeChecked();
});
