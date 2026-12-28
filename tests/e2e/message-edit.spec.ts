import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, type Page, type Request } from "@playwright/test";
import { eq } from "drizzle-orm";
import { getAppDataPath } from "@/server/app-root";
import { db } from "@/server/db";
import { conversationReadMarkers, executionEvents, messages, plans, processSessions, queuedConversationMessages, recoveryIncidents, runs, workerCounters, workerCredentialAllocations, workers } from "@/server/db/schema";
import { unlockApp } from "./helpers";

test.use({ actionTimeout: 10_000 });
test.setTimeout(60_000);

const shot = (page: Page, name: string) => process.env.OMNI_SHOTS ? page.screenshot({ path: `${process.env.OMNI_SHOTS}/${name}.png` }) : null;

for (const [name, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1280, height: 800 }]] as const) {
  test(`a sent message is edited in the composer and reruns on the model shown there (${name})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const runId = randomBytes(6).toString("hex");
    const planId = randomUUID();
    const times = { createdAt: new Date(), updatedAt: new Date() };
    const folder = mkdtempSync(path.join(tmpdir(), "omni-edit-e2e-"));
    const planPath = `vibes/ad-hoc/edit-${runId}.md`;
    // An edit rewrites the plan file, as it would for a real conversation.
    mkdirSync(path.dirname(getAppDataPath(planPath)), { recursive: true });
    try {
      await db.insert(plans).values({ id: planId, path: planPath, status: "running", ...times });
      await db.insert(runs).values({ id: runId, planId, mode: "direct", status: "running", title: "Edit test", preferredWorkerType: "claude", preferredWorkerModel: "claude-opus-5-6", projectPath: folder, ...times });
      await db.insert(workers).values({
        id: `${runId}-worker-1`, runId, type: "claude", status: "idle", cwd: folder, outputLog: "", outputEntriesJson: "[]", currentText: "", lastText: "Ready", workerNumber: 1, ...times,
      });
      // Phone in the dark theme, desktop in the light one.
      if (name === "phone") await page.addInitScript(() => localStorage.setItem("omni-theme-mode", "night"));
      await unlockApp(page, `/session/${runId}`);
      const box = page.locator("[data-composer-input]");
      const sendButton = page.locator("form button[type=submit]");
      const strip = page.locator("[data-composer-message-edit]");
      const original = "We're still getting blocked.\n\nhttps://example.com/blog/a-long-article-address-that-has-to-wrap-on-a-phone\n\nRead that, then look at the logs again and tell me which request fails first.";
      for (const [text, reply] of [[original, "Reply 1"], ["And the second question", "Reply 2"]]) {
        await box.fill(text);
        await sendButton.click();
        await expect(page.getByText(reply, { exact: true })).toBeVisible({ timeout: 25_000 });
      }
      await expect(page.getByRole("button", { name: "Stop conversation" })).toHaveCount(0, { timeout: 15_000 });
      await box.fill("my unsent draft");

      const edit = page.getByRole("button", { name: "Edit message", exact: true }).first();
      await edit.click();
      await expect(strip).toBeVisible();
      await expect(box).toHaveValue(original);
      await expect(box).toBeFocused();
      await expect(page.locator("[data-editing=true]")).toContainText("still getting blocked");
      await page.waitForTimeout(500);
      await shot(page, `edit-${name}`);
      const fits = await box.evaluate((node: HTMLTextAreaElement) => ({ hidden: node.scrollHeight - node.clientHeight, sideways: node.scrollWidth - node.clientWidth }));
      expect(fits.hidden).toBeLessThanOrEqual(1);
      expect(fits.sideways).toBeLessThanOrEqual(0);

      await box.press("Escape");
      await expect(strip).toHaveCount(0);
      await expect(box).toHaveValue("my unsent draft");

      await edit.click();
      if (name === "phone") await page.locator("[data-composer-controls]").getByRole("button").filter({ hasText: /Opus 5\.6/ }).click();
      const picker = page.getByLabel("Worker model", { exact: true }).filter({ visible: true });
      if (await picker.evaluate((node) => node.tagName === "SELECT")) {
        await picker.selectOption("claude-sonnet-5-6");
      } else {
        await picker.click();
        await page.getByRole("option", { name: /claude-sonnet-5-6/ }).click();
      }
      if (name === "phone") await page.keyboard.press("Escape");
      await expect(page.locator("form[data-selected-worker-model]")).toHaveAttribute("data-selected-worker-model", "claude-sonnet-5-6");
      await box.fill("Reworded question");

      // A refused edit comes back with the reason, and the reason leaves with it.
      const isEdit = (candidate: Request) => candidate.method() === "POST" && candidate.url().includes(`/api/runs/${runId}`) && candidate.postDataJSON()?.action === "edit";
      await page.route(`**/api/runs/${runId}`, (route) => isEdit(route.request())
        ? route.fulfill({ status: 409, json: { error: { message: "This edit was refused" } } })
        : route.continue());
      await sendButton.click();
      await expect(page.getByText("This edit was refused")).toBeVisible();
      await expect(box).toHaveValue("Reworded question");
      await expect(strip).toBeVisible();
      await page.unroute(`**/api/runs/${runId}`);

      const request = page.waitForRequest(isEdit);
      await sendButton.click();
      expect((await request).postDataJSON()).toMatchObject({ action: "edit", content: "Reworded question", preferredWorkerModel: "claude-sonnet-5-6" });
      await expect(strip).toHaveCount(0);
      await expect(page.getByText("This edit was refused")).toHaveCount(0);
      await expect(box).toHaveValue("my unsent draft");
      await expect(page.getByText("Reworded question", { exact: true })).toHaveCount(1, { timeout: 20_000 });
      await expect(page.getByText("And the second question", { exact: true })).toHaveCount(0, { timeout: 20_000 });
      await expect(page.getByText("Reply 1", { exact: true })).toHaveCount(1, { timeout: 15_000 });
      await shot(page, `edited-${name}`);
      expect(await db.select().from(runs).where(eq(runs.id, runId)).get()).toMatchObject({ preferredWorkerModel: "claude-sonnet-5-6" });
    } finally {
      await page.goto("about:blank");
      for (const table of [executionEvents, recoveryIncidents, queuedConversationMessages, messages, processSessions, workerCredentialAllocations, workers, workerCounters, conversationReadMarkers] as const) {
        await db.delete(table).where(eq(table.runId, runId));
      }
      await db.delete(runs).where(eq(runs.id, runId));
      await db.delete(plans).where(eq(plans.id, planId));
      rmSync(getAppDataPath(planPath), { force: true });
      rmSync(folder, { recursive: true, force: true });
    }
  });
}
