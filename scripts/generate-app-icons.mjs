// Renders every desktop, mobile and web app icon and splash screen from the logo:
//   node scripts/generate-app-icons.mjs
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const logo = readFileSync(path.join(root, "public/icons/oh1-vector.svg"), "utf8");
// The same longer crossbar as `OmniHarnessMark`, which these icons sit beside.
const webLogo = readFileSync(path.join(root, "public/icons/oh1-split.svg"), "utf8")
  .replace("M 27.372 32 L 36.467 32", "M 26.417 32 L 37.466 32");
const android = path.join(root, "apps/mobile/android/app/src/main/res");
const iosAssets = path.join(root, "apps/mobile/ios/App/App/Assets.xcassets");
const PAPER = "#fffefa";

const browser = await chromium.launch({ channel: "chrome" });

/**
 * `logoSize` and `inset` are fractions of the shorter side. `inset` is the
 * transparent margin around the background, `radius` rounds the background.
 */
async function render(file, { width, height = width, logoSize, background = PAPER, inset = 0, radius = 0, artwork = logo }) {
  const side = Math.min(width, height);
  // Whole pixels on every side, or the browser nudges a small logo off centre.
  const logoPixels = Math.round((logoSize * side) / 2) * 2;
  // A page of its own: resizing a shared one can capture a half-drawn frame.
  const page = await browser.newPage({ viewport: { width, height } });
  await page.setContent(`<style>
    html, body { margin: 0; background: transparent }
    div { position: fixed; inset: ${inset * side}px; border-radius: ${radius * side}px; background: ${background} }
    svg { position: fixed; inset: 0; margin: auto; width: ${logoPixels}px; height: ${logoPixels}px }
  </style><div></div>${artwork}`);
  const image = await page.screenshot({ path: file, omitBackground: true });
  await page.close();
  return image;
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

const web = { artwork: webLogo, background: "#fffdf8", logoSize: 0.86, inset: 0.02, radius: 0.5 };
const interfaceIcons = path.join(root, "apps/interface/public/icons");
const publicIcons = path.join(root, "public/icons");
for (const [file, width] of [
  [path.join(publicIcons, "apple-touch-icon.png"), 180],
  [path.join(publicIcons, "icon-192.png"), 192],
  [path.join(publicIcons, "icon-512.png"), 512],
  [path.join(interfaceIcons, "icon-192.png"), 192],
  ...[publicIcons, interfaceIcons].flatMap((directory) => [
    [path.join(directory, "apple-touch-icon-v2.png"), 180],
    [path.join(directory, "favicon-v2.png"), 64],
    [path.join(directory, "icon-192-v2.png"), 192],
    [path.join(directory, "icon-512-v2.png"), 512],
  ]),
]) {
  await render(file, { width, ...web });
}

// An .ico file is a small directory followed by the PNGs themselves.
const faviconSizes = [16, 32, 48, 64];
const faviconImages = [];
for (const width of faviconSizes) faviconImages.push(await render(undefined, { width, ...web }));
const faviconHeader = Buffer.alloc(6 + 16 * faviconSizes.length);
faviconHeader.writeUInt16LE(1, 2);
faviconHeader.writeUInt16LE(faviconSizes.length, 4);
let faviconOffset = faviconHeader.length;
faviconImages.forEach((image, index) => {
  const entry = 6 + 16 * index;
  faviconHeader.writeUInt8(faviconSizes[index], entry);
  faviconHeader.writeUInt8(faviconSizes[index], entry + 1);
  faviconHeader.writeUInt16LE(1, entry + 4);
  faviconHeader.writeUInt16LE(32, entry + 6);
  faviconHeader.writeUInt32LE(image.length, entry + 8);
  faviconHeader.writeUInt32LE(faviconOffset, entry + 12);
  faviconOffset += image.length;
});
writeFileSync(path.join(root, "apps/interface/public/favicon.ico"), Buffer.concat([faviconHeader, ...faviconImages]));

await browser.close();
