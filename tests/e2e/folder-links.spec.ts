import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { expect, test } from "@playwright/test";
import { RealRunnerHarness, disposeRunnerSet, startRunnerSet } from "./multi-runner-harness";

const STATUS_BAR = 40;
const NAVIGATION_BAR = 24;
let runners: RealRunnerHarness[] = [];

test.beforeAll(async () => {
  process.env.OMNIHARNESS_FS_ROOTS = fs.realpathSync(os.tmpdir());
  runners = await startRunnerSet(["Solo"]);
  const [runner] = runners;
  const project = path.join(fs.realpathSync(runner.root), "project");
  fs.mkdirSync(path.join(project, "docs/design/tab-bar"), { recursive: true });
  fs.writeFileSync(path.join(project, "docs/design/tab-bar/notes.txt"), "Tab bar notes\n");
  const response = await fetch(`${runner.origin}/api/settings`, {
    method: "POST",
    headers: { cookie: await runner.loginCookie(), "content-type": "application/json", origin: runner.origin },
    body: JSON.stringify({ PROJECTS: JSON.stringify([project]) }),
  });
  expect(response.ok).toBe(true);
  const now = Math.floor(Date.now() / 1000);
  const [database] = execFileSync("find", [runner.root, "-name", "sqlite.db"], { encoding: "utf8" }).trim().split("\n");
  execFileSync("sqlite3", [database, `PRAGMA busy_timeout=5000; BEGIN;
    INSERT INTO plans VALUES('p1','${project}/x.md','done',${now},${now});
    INSERT INTO runs(id,plan_id,status,created_at,updated_at,project_path,title)
    VALUES('r1','p1','done',${now},${now},'${project}','Folder link');
    INSERT INTO workers(id,run_id,type,status,cwd,created_at,updated_at)
    VALUES('w1','r1','claude','idle','${project}',${now},${now});
    COMMIT;`]);
  const streams = path.join(path.dirname(database), "run-data", "r1");
  fs.mkdirSync(streams, { recursive: true });
  fs.writeFileSync(path.join(streams, "w1.jsonl"), `${JSON.stringify({
    id: "e1", seq: 1, type: "message", timestamp: new Date().toISOString(),
    text: "The designs are in [the folder](docs/design/tab-bar/).",
  })}\n`);
});

test.afterAll(async () => {
  delete process.env.OMNIHARNESS_FS_ROOTS;
  await disposeRunnerSet(runners);
  runners = [];
});

test("a folder link lists the folder, clear of the phone's system bars", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  const client = await context.newCDPSession(page);
  await client.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: STATUS_BAR, bottom: NAVIGATION_BAR } });
  await page.addInitScript(() => window.localStorage.setItem("omni.onboarding.seen", "1"));
  await page.goto(runners[0].origin);
  await page.locator("#omni-password").fill(runners[0].options.password);
  await page.getByRole("button", { name: "Unlock OmniHarness" }).click();

  await page.getByRole("button", { name: "Open navigation" }).click();
  await page.locator('[data-conversation-sidebar-surface="mobile"] [data-conversation-run-id="r1"]').getByText("Folder link").click();

  await page.getByRole("button", { name: "the folder" }).click();
  const sheet = page.getByRole("dialog", { name: "Workspace tools" });
  const file = sheet.getByRole("button", { name: "notes.txt" });
  await expect(file).toBeVisible();
  await expect(sheet.getByText("Could not open file")).toHaveCount(0);
  await expect.poll(async () => (await sheet.boundingBox())?.x).toBe(0);
  const back = await sheet.getByRole("button", { name: "Back" }).boundingBox();
  expect(back?.y).toBeGreaterThanOrEqual(STATUS_BAR);

  await sheet.getByRole("button", { name: "Parent folder" }).click();
  await sheet.getByRole("button", { name: "tab-bar", exact: true }).last().click();
  await file.click();
  await expect(sheet.getByText("Tab bar notes")).toBeVisible();

  await sheet.getByRole("button", { name: "Back" }).click();
  await page.getByRole("button", { name: "Open terminal" }).click();
  const closeTerminal = page.getByRole("button", { name: "Close terminal" });
  await expect(closeTerminal).toBeVisible();
  expect((await closeTerminal.boundingBox())?.y).toBeGreaterThanOrEqual(STATUS_BAR);
  await context.close();
});
