import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { test, expect, type CDPSession } from "@playwright/test";
import { unlockApp } from "./helpers";
import { disposeRunnerSet, startRunnerSet } from "./multi-runner-harness";

async function dispatchTouchGesture(
  client: CDPSession,
  start: { x: number; y: number },
  end: { x: number; y: number },
) {
  await client.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ ...start, id: 1 }],
  });
  if (start.x !== end.x || start.y !== end.y) {
    await client.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ ...end, id: 1 }],
    });
  }
  await client.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
}

async function startTouchDrag(
  client: CDPSession,
  start: { x: number; y: number },
  end: { x: number; y: number },
) {
  await client.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ ...start, id: 1 }],
  });
  await client.send("Input.dispatchTouchEvent", {
    type: "touchMove",
    touchPoints: [{ ...end, id: 1 }],
  });
}

async function moveTouchDrag(
  client: CDPSession,
  from: { x: number; y: number },
  to: { x: number; y: number },
  steps = 8,
) {
  for (let step = 1; step <= steps; step += 1) {
    await client.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{
        x: from.x + ((to.x - from.x) * step) / steps,
        y: from.y + ((to.y - from.y) * step) / steps,
        id: 1,
      }],
    });
  }
}

async function endTouchDrag(client: CDPSession) {
  await client.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
}

test("mobile layout exposes sheet controls for navigation and workers", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await unlockApp(page);

  await expect(page.getByRole("button", { name: "Open navigation" })).toBeVisible();
  await expect(page.getByPlaceholder("Do anything. @ to refer to files")).toBeVisible();
});

test("mobile swipes open and close the conversation list", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await unlockApp(page);

  const conversationSurface = page.locator('[data-slot="scroll-area"]:visible');
  await expect(conversationSurface).toBeVisible();
  await expect(conversationSurface.locator('[data-slot="scroll-area-viewport"]')).toHaveCSS("touch-action", "pan-y pinch-zoom");

  const client = await page.context().newCDPSession(page);
  await client.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });

  const settingsButton = page.getByRole("button", { name: "Settings" });
  const settingsButtonBox = await settingsButton.boundingBox();
  expect(settingsButtonBox).not.toBeNull();
  if (!settingsButtonBox) return;
  const settingsButtonCenter = {
    x: settingsButtonBox.x + settingsButtonBox.width / 2,
    y: settingsButtonBox.y + settingsButtonBox.height / 2,
  };
  await dispatchTouchGesture(client, settingsButtonCenter, settingsButtonCenter);
  const composerSettings = page.locator('[data-composer-settings-dialog="true"]');
  await expect(composerSettings).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(composerSettings).toBeHidden();

  await dispatchTouchGesture(client, { x: 180, y: 220 }, { x: 184, y: 320 });
  await expect(page.locator('[data-slot="sheet-content"]:visible')).toHaveCount(0);

  const mobileConversationList = page.locator('[data-slot="sheet-content"]');
  const drawerLeft = async () => (await mobileConversationList.boundingBox())?.x ?? Number.NaN;

  // A short drag reveals part of the drawer, then springs back when released.
  await startTouchDrag(client, { x: 32, y: 320 }, { x: 48, y: 320 });
  await moveTouchDrag(client, { x: 48, y: 320 }, { x: 108, y: 322 });
  await expect(mobileConversationList).toBeVisible();
  const partialDrawerWidth = (await mobileConversationList.boundingBox())?.width ?? 0;
  await expect.poll(drawerLeft).toBeCloseTo(60 - partialDrawerWidth, 0);
  await page.waitForTimeout(150);
  await endTouchDrag(client);
  await expect(mobileConversationList).toBeHidden();

  // Dragging past a quarter of the drawer width opens it fully.
  await startTouchDrag(client, { x: 32, y: 320 }, { x: 48, y: 320 });
  await moveTouchDrag(client, { x: 48, y: 320 }, { x: 48 + partialDrawerWidth * 0.3, y: 326 });
  await page.waitForTimeout(150);
  await endTouchDrag(client);
  await expect(mobileConversationList).toBeVisible();
  await expect.poll(drawerLeft).toBe(0);
  await expect(mobileConversationList.getByPlaceholder("Search")).toBeVisible();
  await expect(mobileConversationList.locator('[data-slot="scroll-area-viewport"]')).toHaveCSS("touch-action", "pan-y pinch-zoom");

  const mobileSidebar = mobileConversationList.locator('[data-conversation-sidebar-surface="mobile"]');
  const mobileSidebarBox = await mobileSidebar.boundingBox();
  expect(mobileSidebarBox).not.toBeNull();
  if (!mobileSidebarBox) return;
  const closeStart = { x: mobileSidebarBox.x + mobileSidebarBox.width - 32, y: mobileSidebarBox.y + 320 };
  const closeSlop = { x: closeStart.x - 16, y: closeStart.y };

  // A short drag back toward the edge leaves the drawer open.
  await startTouchDrag(client, closeStart, closeSlop);
  await moveTouchDrag(client, closeSlop, { x: closeSlop.x - 60, y: closeSlop.y + 4 });
  await expect.poll(drawerLeft).toBeCloseTo(-60, 0);
  await page.waitForTimeout(150);
  await endTouchDrag(client);
  await expect.poll(drawerLeft).toBe(0);

  // Dragging past a quarter of the way closes it.
  await startTouchDrag(client, closeStart, closeSlop);
  await moveTouchDrag(client, closeSlop, { x: closeSlop.x - mobileSidebarBox.width * 0.3, y: closeSlop.y + 4 });
  await page.waitForTimeout(150);
  await endTouchDrag(client);
  await expect(mobileConversationList).toBeHidden();
  await expect(page.getByRole("button", { name: "Open navigation" })).toBeVisible();
});

test("mobile right-swipe opens the conversation list over command output and code boxes", async ({ browser }) => {
  const runners = await startRunnerSet(["SwipeOutputs"]);
  try {
    const [runner] = runners;
    const project = path.join(fs.realpathSync(runner.root), "project");
    fs.mkdirSync(project, { recursive: true });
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
      VALUES('r1','p1','done',${now},${now},'${project}','Command outputs');
      INSERT INTO workers(id,run_id,type,status,cwd,created_at,updated_at)
      VALUES('w1','r1','claude','idle','${project}',${now},${now});
      COMMIT;`]);
    const streams = path.join(path.dirname(database), "run-data", "r1");
    fs.mkdirSync(streams, { recursive: true });
    const isoNow = new Date().toISOString();
    const wideCodeLine = "const very_long_command_output_token = 'abcdefghijklmnopqrstuvwxyz_0123456789_abcdefghijklmnopqrstuvwxyz_0123456789';";
    fs.writeFileSync(path.join(streams, "w1.jsonl"), [
      JSON.stringify({
        id: "t1",
        seq: 1,
        type: "tool_call",
        toolCallId: "cmd-1",
        toolKind: "bash",
        status: "in_progress",
        timestamp: isoNow,
        text: "Run ls -la",
        raw: {
          title: "bash",
          rawInput: { command: "ls -la" },
          rawOutput: "command-output-line-1\ncommand-output-line-2\ncommand-output-line-3\ncommand-output-line-4",
        },
      }),
      JSON.stringify({
        id: "m1",
        seq: 2,
        type: "message",
        timestamp: isoNow,
        text: `Here is a wide code block:\n\n\`\`\`ts\n${wideCodeLine}\n\`\`\``,
      }),
    ].join("\n") + "\n");

    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const page = await context.newPage();
    const client = await context.newCDPSession(page);
    await client.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    await page.addInitScript(() => window.localStorage.setItem("omni.onboarding.seen", "1"));
    await page.goto(runner.origin);
    await page.locator("#omni-password").fill(runner.options.password);
    await page.getByRole("button", { name: "Unlock OmniHarness" }).click();

    await page.getByRole("button", { name: "Open navigation" }).click();
    await page.locator('[data-conversation-sidebar-surface="mobile"] [data-conversation-run-id="r1"]').getByText("Command outputs").click();

    const mobileConversationList = page.locator('[data-slot="sheet-content"]');
    await expect(mobileConversationList).toBeHidden();

    // 1. Swiping right directly over the command output box (ActivityPane <pre>) opens the drawer.
    const commandOutputPre = page.locator("pre", { hasText: "command-output-line-1" });
    await expect(commandOutputPre).toBeVisible();
    await expect(commandOutputPre).toHaveCSS("touch-action", "pan-y pinch-zoom");
    const cmdBox = await commandOutputPre.boundingBox();
    expect(cmdBox).not.toBeNull();
    if (!cmdBox) return;
    const cmdY = cmdBox.y + cmdBox.height / 2;
    await startTouchDrag(client, { x: cmdBox.x + 24, y: cmdY }, { x: cmdBox.x + 40, y: cmdY });
    await moveTouchDrag(client, { x: cmdBox.x + 40, y: cmdY }, { x: cmdBox.x + 220, y: cmdY + 4 });
    await page.waitForTimeout(150);
    await endTouchDrag(client);
    await expect(mobileConversationList).toBeVisible();

    // Close the drawer via the collapse button before testing the wide code block.
    await mobileConversationList.getByRole("button", { name: "Collapse conversations sidebar" }).click();
    await expect(mobileConversationList).toBeHidden();

    // 2. Swiping right over a wide horizontally-scrollable code block at scrollLeft === 0 opens the drawer.
    const wideCodePre = page.locator("pre", { hasText: "very_long_command_output_token" });
    await expect(wideCodePre).toBeVisible();
    expect(await wideCodePre.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    const wideBox = await wideCodePre.boundingBox();
    expect(wideBox).not.toBeNull();
    if (!wideBox) return;
    const wideY = wideBox.y + wideBox.height / 2;
    await startTouchDrag(client, { x: wideBox.x + 24, y: wideY }, { x: wideBox.x + 40, y: wideY });
    await moveTouchDrag(client, { x: wideBox.x + 40, y: wideY }, { x: wideBox.x + 220, y: wideY + 2 });
    await page.waitForTimeout(150);
    await endTouchDrag(client);
    await expect(mobileConversationList).toBeVisible();

    await mobileConversationList.getByRole("button", { name: "Collapse conversations sidebar" }).click();
    await expect(mobileConversationList).toBeHidden();

    // 3. Swiping left on the wide code block (clear of the top-right copy button) still scrolls it horizontally without opening the drawer.
    const swipeLeftStartX = wideBox.x + wideBox.width - 56;
    await startTouchDrag(client, { x: swipeLeftStartX, y: wideY }, { x: swipeLeftStartX - 16, y: wideY });
    await moveTouchDrag(client, { x: swipeLeftStartX - 16, y: wideY }, { x: wideBox.x + 24, y: wideY });
    await endTouchDrag(client);
    await expect(mobileConversationList).toBeHidden();
    const scrolledLeft = await wideCodePre.evaluate((el) => el.scrollLeft);
    expect(scrolledLeft).toBeGreaterThan(20);

    // 4. While scrollLeft > 0, swiping right scrolls the code block back left instead of opening the drawer.
    await startTouchDrag(client, { x: wideBox.x + 24, y: wideY }, { x: wideBox.x + 40, y: wideY });
    await moveTouchDrag(client, { x: wideBox.x + 40, y: wideY }, { x: wideBox.x + 220, y: wideY });
    await endTouchDrag(client);
    await expect(mobileConversationList).toBeHidden();
    const scrolledBackLeft = await wideCodePre.evaluate((el) => el.scrollLeft);
    expect(scrolledBackLeft).toBeLessThan(scrolledLeft);

    await context.close();
  } finally {
    await disposeRunnerSet(runners);
  }
});
