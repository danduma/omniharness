// Renders every desktop and mobile app icon and splash screen from the logo:
//   node scripts/generate-app-icons.mjs
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const logo = readFileSync(path.join(root, "public/icons/oh1-vector.svg"), "utf8");
const android = path.join(root, "apps/mobile/android/app/src/main/res");
const iosAssets = path.join(root, "apps/mobile/ios/App/App/Assets.xcassets");
const PAPER = "#fffefa";

const browser = await chromium.launch({ channel: "chrome" });
const page = await browser.newPage();

/**
 * `logoSize` and `inset` are fractions of the shorter side. `inset` is the
 * transparent margin around the background, `radius` rounds the background.
 */
async function render(file, { width, height = width, logoSize, background = PAPER, inset = 0, radius = 0 }) {
  const side = Math.min(width, height);
  await page.setViewportSize({ width, height });
  await page.setContent(`<style>
    html, body { margin: 0; background: transparent }
    div { position: fixed; inset: ${inset * side}px; border-radius: ${radius * side}px; background: ${background} }
    svg { position: fixed; inset: 0; margin: auto; width: ${logoSize * side}px; height: ${logoSize * side}px }
  </style><div></div>${logo}`);
  await page.screenshot({ path: file, omitBackground: true });
}

const desktop = { logoSize: 0.64, inset: 0.098, radius: 0.18 };
await render(path.join(root, "apps/electron/resources/icon.png"), { width: 1024, ...desktop });
// Linux desktops only look for icons in these sizes.
const linuxIcons = path.join(root, "apps/electron/resources/icons");
mkdirSync(linuxIcons, { recursive: true });
for (const width of [32, 48, 64, 128, 256, 512]) {
  await render(path.join(linuxIcons, `${width}x${width}.png`), { width, ...desktop });
}
await render(path.join(iosAssets, "AppIcon.appiconset/AppIcon-512@2x.png"), {
  width: 1024, logoSize: 0.76,
});
for (const name of ["splash-2732x2732.png", "splash-2732x2732-1.png", "splash-2732x2732-2.png"]) {
  await render(path.join(iosAssets, "Splash.imageset", name), { width: 2732, logoSize: 0.14 });
}

const densities = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };
for (const [density, scale] of Object.entries(densities)) {
  const directory = path.join(android, `mipmap-${density}`);
  await render(path.join(directory, "ic_launcher.png"), { width: 48 * scale, logoSize: 0.7, inset: 0.04, radius: 0.2 });
  await render(path.join(directory, "ic_launcher_round.png"), { width: 48 * scale, logoSize: 0.7, inset: 0.04, radius: 0.5 });
  // Launchers crop the foreground to a shape that only guarantees the middle 61%.
  await render(path.join(directory, "ic_launcher_foreground.png"), { width: 108 * scale, logoSize: 0.5, background: "transparent" });
}
for (const directory of readdirSync(android).filter((name) => /^drawable(-(land|port)-|$)/.test(name))) {
  const file = path.join(android, directory, "splash.png");
  const png = readFileSync(file);
  await render(file, { width: png.readUInt32BE(16), height: png.readUInt32BE(20), logoSize: 0.3 });
}

await browser.close();
