import { expect, test, type Page } from "@playwright/test";
import type { AgentCliAction, AgentCliInfo, AgentCliSnapshot, AgentSignIn } from "../../src/shared/agent-clis";
import { unlockApp } from "./helpers";

test.use({ actionTimeout: 8_000 });

const cli = (patch: Partial<AgentCliInfo> & Pick<AgentCliInfo, "id" | "workerType">): AgentCliInfo => ({
  terminalCopy: false, installed: true, version: "1.0.0", availableVersion: null, canInstall: true,
  activity: "idle", waitingForIdle: false, lastResult: null, ...patch,
});

/** Answers the agent CLI route itself, so nothing on this machine is installed or signed in to. */
async function fakeClis(page: Page, clis: AgentCliInfo[], autoUpdate = false) {
  const state: AgentCliSnapshot = { autoUpdate, checking: false, checkedAt: new Date().toISOString(), uncheckedIds: [], clis, signIns: [] };
  const actions: AgentCliAction[] = [];
  let onAction: (action: AgentCliAction) => void = () => {};
  await page.route("**/api/agent-clis", async (route) => {
    if (route.request().method() === "POST") {
      const action = route.request().postDataJSON() as AgentCliAction;
      actions.push(action);
      onAction(action);
    }
    await route.fulfill({ json: state });
  });
  return { state, actions, respond: (handler: typeof onAction) => { onAction = handler; } };
}

async function openAgentSettings(page: Page) {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Agents", exact: true }).click();
}

const shot = (page: Page, name: string) => process.env.OMNI_SHOTS ? page.screenshot({ path: `${process.env.OMNI_SHOTS}/${name}.png` }) : null;

test("the server reports real versions and refuses malformed actions", async ({ page }) => {
  await unlockApp(page);
  const snapshot = await page.evaluate(async () => (await fetch("/api/agent-clis")).json()) as AgentCliSnapshot;
  expect(snapshot.autoUpdate).toBe(false);
  expect(snapshot.clis.map((entry) => entry.id)).toContain("codex");
  const status = await page.evaluate(async () => (await fetch("/api/agent-clis", { method: "POST", body: JSON.stringify({ action: "install", id: "rm" }) })).status);
  expect(status).toBe(400);
});

test("a new version can be installed from beside the model picker", async ({ page }) => {
  const codex = cli({ id: "codex", workerType: "codex", availableVersion: "1.1.0" });
  const fake = await fakeClis(page, [codex, cli({ id: "claude", workerType: "claude" })]);
  fake.respond((action) => {
    if (action.action !== "update") return;
    codex.activity = "updating";
    setTimeout(() => Object.assign(codex, {
      activity: "idle", version: "1.1.0", availableVersion: null,
      lastResult: { outcome: "updated", previousVersion: "1.0.0", version: "1.1.0", automatic: false, at: new Date().toISOString() },
    }), 1_000);
  });
  await unlockApp(page);
  const notice = page.locator("[data-agent-update-notice]:visible");
  await expect(notice).toHaveAccessibleName("Codex 1.1.0 is available");
  await notice.click();
  await shot(page, "notice-available");
  await page.getByRole("button", { name: "Update", exact: true }).click();
  await expect(notice).toHaveAccessibleName("Updating Codex…");
  await expect(notice).toHaveAccessibleName("Codex updated to 1.1.0");
  await shot(page, "notice-updated");
  await page.keyboard.press("Escape");
  await expect(notice).toHaveCount(0);
  expect(fake.actions).toEqual([{ action: "update", ids: ["codex"] }]);
});

test("Settings shows every version, explains failures and saves the automatic switch", async ({ page }) => {
  await fakeClis(page, [
    cli({ id: "codex", workerType: "codex", availableVersion: "1.1.0" }),
    cli({ id: "claude", workerType: "claude", waitingForIdle: true, availableVersion: "2.0.0" }),
    cli({ id: "opencode", workerType: "opencode", availableVersion: "2.6.7", lastResult: {
      outcome: "failed", failure: "permission", detail: `npm error EACCES: permission denied, rename '/usr/local/lib/${"deep/".repeat(30)}'`,
      previousVersion: "1.0.0", version: "1.0.0", automatic: true, at: new Date().toISOString(),
    } }),
    cli({ id: "antigravity", workerType: "antigravity", installed: false, version: null }),
    cli({ id: "codex-terminal", workerType: "codex", terminalCopy: true, canInstall: false }),
  ]);
  await unlockApp(page);
  await openAgentSettings(page);
  const section = page.getByRole("region", { name: "Updates" });
  await section.scrollIntoViewIfNeeded();
  await expect(section.getByText("1.1.0 is available")).toBeVisible();
  await expect(section.getByText("Update failed: OmniHarness isn't allowed to change its files.")).toBeVisible();
  await expect(section.getByText("Codex in your terminal")).toBeVisible();
  await expect(section.getByRole("button", { name: "Install Antigravity" })).toBeVisible();
  await expect(section.getByRole("button", { name: "Update all" })).toBeVisible();
  expect(await section.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await shot(page, "settings-updates");

  const saved = page.waitForRequest((request) => request.url().endsWith("/api/settings") && request.method() === "POST");
  await section.getByRole("switch", { name: "Update agents automatically" }).click();
  await page.getByRole("button", { name: "Save" }).click();
  expect((await saved).postDataJSON()).toMatchObject({ AGENT_AUTO_UPDATE: "false" });
});

test("Codex sign-in shows the code to enter and confirms at the end", async ({ page }) => {
  const fake = await fakeClis(page, [cli({ id: "codex", workerType: "codex" })]);
  const waiting: AgentSignIn = {
    workerType: "codex", phase: "waiting", method: "code", url: "https://auth.openai.com/codex/device", userCode: "JJA3-JPB3F", acceptsCode: false,
  };
  fake.respond((action) => {
    if (action.action === "sign_in") {
      fake.state.signIns = [action.method === "code" ? waiting : { ...waiting, method: "browser", userCode: null }];
    }
  });
  await unlockApp(page);
  await openAgentSettings(page);
  await page.getByRole("button", { name: "Codex details" }).click();
  await page.getByRole("button", { name: "Sign in with ChatGPT" }).click();
  const dialog = page.getByRole("dialog", { name: "Sign in with ChatGPT" });
  await dialog.getByRole("button", { name: "Use a code instead" }).click();
  await expect(dialog.getByText("JJA3-JPB3F")).toBeVisible();
  await shot(page, "sign-in-code");
  fake.state.signIns = [{ ...waiting, phase: "completed", url: null, userCode: null }];
  await expect(dialog.getByText("You're signed in to Codex.")).toBeVisible();
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(dialog).toHaveCount(0);
});

test("first-run setup signs in with a button instead of a command, and passes the pasted code on", async ({ page }) => {
  const fake = await fakeClis(page, [
    cli({ id: "codex", workerType: "codex" }),
    cli({ id: "antigravity", workerType: "antigravity", installed: false, version: null }),
  ]);
  const signIn: AgentSignIn = {
    workerType: "antigravity", phase: "waiting", method: "code", url: "https://accounts.google.com/o/oauth2/auth", userCode: null, acceptsCode: true,
  };
  fake.respond((action) => { if (action.action === "sign_in") fake.state.signIns = [signIn]; });
  await page.route("**/api/agents/catalog**", async (route) => {
    const response = await route.fetch();
    const catalog = await response.json() as { workers: Array<{ type: string; availability: object; authentication: object }> };
    for (const worker of catalog.workers) {
      if (worker.type === "antigravity") worker.availability = { type: worker.type, status: "error", binary: false, apiKey: null, endpoint: null, message: "" };
      if (worker.type === "codex") worker.authentication = { status: "not_authenticated", method: "missing", message: "", setupCommand: "codex login" };
    }
    await route.fulfill({ response, json: catalog });
  });
  await page.goto("/");
  const setup = page.getByRole("dialog", { name: "Finish CLI setup" });
  await expect(setup.getByRole("button", { name: "Sign in with ChatGPT" })).toBeVisible();
  await expect(setup.getByText("codex login")).toHaveCount(0);
  await shot(page, "setup");
  await setup.getByRole("button", { name: "Sign in with Google" }).click();
  const dialog = page.getByRole("dialog", { name: "Sign in with Google" });
  await dialog.getByLabel("Code from the sign-in page").fill(" 4/abc ");
  await shot(page, "sign-in-paste");
  await dialog.getByRole("button", { name: "Finish sign-in" }).click();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => fake.actions.map((action) => action.action)).toEqual(["sign_in", "sign_in_code", "sign_in_cancel"]);
  expect(fake.actions[1]).toMatchObject({ code: "4/abc" });
});

test("on a phone the notice and settings fit without sideways scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 760 });
  await fakeClis(page, [cli({ id: "codex", workerType: "codex", availableVersion: "1.1.0" }), cli({ id: "claude-terminal", workerType: "claude", terminalCopy: true, availableVersion: "2.1.358" })]);
  await unlockApp(page);
  const notice = page.locator("[data-agent-update-notice]:visible");
  await expect(notice).toHaveAccessibleName(/is available \(\+1\)/);
  await shot(page, "phone-composer");
  await notice.click();
  await shot(page, "phone-notice");
  await page.getByRole("button", { name: "Update settings" }).click();
  const section = page.getByRole("region", { name: "Updates" });
  await section.scrollIntoViewIfNeeded();
  await shot(page, "phone-settings");
  expect(await section.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
});
