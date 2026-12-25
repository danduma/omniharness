import path from "node:path";
import { execFileSync } from "node:child_process";
import { expect, test, type CDPSession, type Page } from "@playwright/test";
import { RealRunnerHarness, disposeRunnerSet, startRunnerSet } from "./multi-runner-harness";

const SESSIONS_PER_PROJECT = 10;
let runners: RealRunnerHarness[] = [];
let projectPaths: string[] = [];
let cookie = "";

async function savedProjects() {
  const response = await fetch(`${runners[0].origin}/api/settings`, { headers: { cookie } });
  const body = await response.json() as { values: Record<string, string> };
  return (JSON.parse(body.values.PROJECTS) as string[]).map((entry) => path.basename(entry));
}

async function saveProjects() {
  const response = await fetch(`${runners[0].origin}/api/settings`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json", origin: runners[0].origin },
    body: JSON.stringify({ PROJECTS: JSON.stringify(projectPaths) }),
  });
  expect(response.ok).toBe(true);
}

test.beforeAll(async () => {
  runners = await startRunnerSet(["Solo"]);
  const [runner] = runners;
  cookie = await runner.loginCookie();
  projectPaths = Array.from({ length: 6 }, (_, index) => path.join(runner.root, `proj-${index}`));
  await saveProjects();
  const now = Math.floor(Date.now() / 1000);
  const inserts = projectPaths.flatMap((projectPath, project) => Array.from({ length: SESSIONS_PER_PROJECT }, (_, session) => (
    `INSERT INTO plans VALUES('p${project}-${session}','${projectPath}/x.md','done',${now},${now});
     INSERT INTO runs(id,plan_id,status,created_at,updated_at,project_path,title)
     VALUES('r${project}-${session}','p${project}-${session}','done',${now},${now},'${projectPath}','Session ${project}-${session}');`
  )));
  const [database] = execFileSync("find", [runner.root, "-name", "sqlite.db"], { encoding: "utf8" }).trim().split("\n");
  execFileSync("sqlite3", [database, `PRAGMA busy_timeout=5000; BEGIN; ${inserts.join("\n")} COMMIT;`]);
});

test.beforeEach(saveProjects);

test.afterAll(async () => {
  await disposeRunnerSet(runners);
  runners = [];
});

async function login(page: Page) {
  await page.addInitScript(() => window.localStorage.setItem("omni.onboarding.seen", "1"));
  await page.goto(runners[0].origin);
  await page.locator("#omni-password").fill(runners[0].options.password);
  await page.getByRole("button", { name: "Unlock OmniHarness" }).click();
}

async function touch(client: CDPSession, type: "touchStart" | "touchMove" | "touchEnd", point?: { x: number; y: number }) {
  await client.send("Input.dispatchTouchEvent", { type, touchPoints: point ? [{ ...point, id: 1 }] : [] });
}

test("a finger reorders projects with no hold, in a list that collapses around it", async ({ browser }) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  const uncaught: string[] = [];
  page.on("pageerror", (error) => uncaught.push(error.message));
  await login(page);
  await page.getByRole("button", { name: "Open navigation" }).click();
  const drawer = page.locator('[data-conversation-sidebar-surface="mobile"]');
  const rows = drawer.locator("[data-project-drag-row]");
  await expect(rows).toHaveCount(6, { timeout: 30_000 });
  await expect(drawer.locator('[data-conversation-run-id^="r1-"]')).toHaveCount(SESSIONS_PER_PROJECT);
  const order = () => rows.evaluateAll((elements) => elements.map((row) => row.getAttribute("data-project-path")?.split("/").pop()));
  const line = drawer.locator("[data-project-drop-line]");
  const preview = drawer.locator("[data-project-drag-preview]");
  const client = await context.newCDPSession(page);
  // Let the drawer finish sliding in before measuring anything.
  await expect.poll(async () => (await drawer.boundingBox())?.x).toBe(0);

  const handleCenter = async (name: string) => {
    const box = await drawer.locator(`[data-project-path$="/${name}"] [data-project-drag-handle]`).boundingBox();
    if (!box) throw new Error(`No handle for ${name}`);
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  const viewport = drawer.locator('[data-slot="scroll-area-viewport"]');
  const scrollTop = () => viewport.evaluate((element) => element.scrollTop);
  const rowTop = async (name: string) => (await drawer.locator(`[data-project-path$="/${name}"]`).boundingBox())?.y ?? Number.NaN;
  const sessions = drawer.locator("[data-conversation-run-id]:visible");
  const allSessions = 6 * SESSIONS_PER_PROJECT;

  // Start mid-list, where collapsing takes away far more than can be scrolled.
  await drawer.locator('[data-project-path$="/proj-3"]').evaluate((row) => row.scrollIntoView({ block: "center" }));
  const scrolledTo = await scrollTop();
  expect(scrolledTo).toBeGreaterThan(500);
  const originalTop = await rowTop("proj-3");

  // The list closes up around the finger, so a nudge moves nothing.
  let start = await handleCenter("proj-3");
  await touch(client, "touchStart", start);
  await touch(client, "touchMove", { x: start.x, y: start.y + 8 });
  await expect(preview).toBeVisible();
  await expect(sessions).toHaveCount(0);
  expect(Math.abs(await rowTop("proj-3") - originalTop)).toBeLessThan(2);
  await expect(line).toHaveCount(0);
  await touch(client, "touchEnd");
  await expect(sessions).toHaveCount(allSessions);
  expect(Math.abs(await scrollTop() - scrolledTo)).toBeLessThan(2);
  expect(await order()).toEqual(["proj-0", "proj-1", "proj-2", "proj-3", "proj-4", "proj-5"]);

  // Two folders up is now a short move, and the drop stays under the finger.
  start = await handleCenter("proj-3");
  await touch(client, "touchStart", start);
  await touch(client, "touchMove", { x: start.x, y: start.y - 10 });
  await expect(sessions).toHaveCount(0);
  const target = { x: start.x + 60, y: await rowTop("proj-1") + 4 };
  expect(start.y - target.y).toBeLessThan(120);
  await touch(client, "touchMove", target);
  await expect(line).toHaveCount(1);
  await page.screenshot({ path: test.info().outputPath("dragging.png") });
  await touch(client, "touchEnd");
  await expect(preview).toHaveCount(0);
  await expect(line).toHaveCount(0);
  await expect(sessions).toHaveCount(allSessions);
  await expect(drawer).toBeVisible();
  const moved = ["proj-0", "proj-3", "proj-1", "proj-2", "proj-4", "proj-5"];
  expect(await order()).toEqual(moved);
  await expect.poll(async () => Math.abs((await handleCenter("proj-3")).y - target.y)).toBeLessThan(4);
  await page.screenshot({ path: test.info().outputPath("dropped.png") });
  await expect.poll(savedProjects).toEqual(moved);

  // On a short screen even the collapsed list overflows: holding at the bottom
  // edge scrolls it to the end.
  await page.setViewportSize({ width: 390, height: 460 });
  await drawer.locator('[data-project-path$="/proj-3"]').evaluate((row) => row.scrollIntoView({ block: "center" }));
  start = await handleCenter("proj-3");
  await touch(client, "touchStart", start);
  await touch(client, "touchMove", { x: start.x, y: start.y + 10 });
  await touch(client, "touchMove", { x: start.x, y: 455 });
  await expect(line).toHaveCount(1);
  await expect.poll(() => viewport.evaluate((element) => (
    element.scrollHeight - element.clientHeight - element.scrollTop
  ))).toBeLessThan(2);
  await touch(client, "touchEnd");
  await expect.poll(async () => (await savedProjects()).at(-1)).toBe("proj-3");

  expect(uncaught).toEqual([]);
  await context.close();
});

test("a reorder survives dropped connections and stale settings, and Escape cancels one", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await login(page);
  const sidebar = page.locator('[data-conversation-sidebar-surface="desktop"]');
  const rows = sidebar.locator("[data-project-drag-row]");
  await expect(rows).toHaveCount(6, { timeout: 30_000 });
  await page.waitForTimeout(6_000); // Settings count as fresh for five seconds.
  const order = () => rows.evaluateAll((elements) => elements.map((row) => row.getAttribute("data-project-path")?.split("/").pop()));
  const dragSecondAboveFirst = async () => {
    const first = await rows.nth(0).boundingBox();
    const handle = await rows.nth(1).locator("[data-project-drag-handle]").boundingBox();
    if (!first || !handle) throw new Error("Missing rows");
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(handle.x + 10, first.y + 4, { steps: 5 });
    await expect(sidebar.locator("[data-project-drop-line]")).toHaveCount(1);
  };

  await dragSecondAboveFirst();
  await page.keyboard.press("Escape");
  await expect(sidebar.locator("[data-project-drag-preview]")).toHaveCount(0);
  await page.mouse.up();
  expect((await order()).slice(0, 2)).toEqual(["proj-0", "proj-1"]);

  // A phone's connection drops now and then; the move must survive it.
  let drops = 0;
  await page.route("**/api/settings", async (route) => {
    if (route.request().method() !== "POST" || drops === 2) return route.fallback();
    drops += 1;
    await route.abort("connectionreset");
  });
  await dragSecondAboveFirst();
  await page.mouse.up();
  await expect.poll(async () => (await savedProjects()).slice(0, 2)).toEqual(["proj-1", "proj-0"]);
  expect(drops).toBe(2);
  expect((await order()).slice(0, 2)).toEqual(["proj-1", "proj-0"]);
  await expect(page.getByText("Failed to fetch")).toHaveCount(0);

  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  let staleRead = () => {};
  const readStale = new Promise<void>((resolve) => { staleRead = resolve; });
  await page.route("**/api/settings", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    staleRead();
    await held;
    await route.fulfill({ response });
  });
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  await readStale;
  await dragSecondAboveFirst();
  await page.mouse.up();
  await expect.poll(async () => (await savedProjects()).slice(0, 2)).toEqual(["proj-0", "proj-1"]);
  const delivered = page.waitForResponse((response) => response.url().endsWith("/api/settings") && response.request().method() === "GET");
  release();
  await delivered;
  await page.waitForTimeout(500);
  expect((await order()).slice(0, 2)).toEqual(["proj-0", "proj-1"]);
});
