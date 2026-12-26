import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
const electronVersion = JSON.parse(
  readFileSync(new URL("../../node_modules/electron/package.json", import.meta.url), "utf8"),
).version;
const entitlements = fileURLToPath(new URL("resources/entitlements.mac.plist", import.meta.url));
const signsForMac = Boolean(process.env.CSC_LINK || process.env.CSC_NAME);

/** @type {import("electron-builder").Configuration} */
export default {
  appId: "dev.omniharness.app",
  productName: "OmniHarness",
  artifactName: "OmniHarness-${version}-${os}-${arch}.${ext}",
  electronVersion,
  extraMetadata: {
    name: "omniharness",
    version,
    homepage: "https://omniharness.dev",
    license: "AGPL-3.0-only",
    desktopName: "omniharness.desktop",
  },
  directories: { buildResources: "resources", output: "../../dist/apps" },
  files: ["dist/*.js", "package.json"],
  extraResources: [
    { from: "../../dist/interface-packaged", to: "interface-packaged" },
    { from: "../../dist/server.tar.gz", to: "server.tar.gz" },
  ],
  // The interface brings its own translations. These only cover native menus and dialogs.
  electronLanguages: ["en", "en-US", "de", "es", "fr", "it", "ja", "ko", "pt_BR", "pt-BR", "zh_CN", "zh-CN"],
  icon: "resources/icon.png",
  // main.js is already bundled. Without this, electron-builder ships the
  // repository's whole node_modules inside the app.
  beforeBuild: async () => false,
  publish: null,
  mac: {
    category: "public.app-category.developer-tools",
    target: [{ target: "dmg", arch: ["arm64", "x64"] }],
    // Apple Silicon refuses to run an app with no signature at all, so without
    // a certificate the app is signed ad hoc.
    identity: signsForMac ? undefined : "-",
    hardenedRuntime: signsForMac,
    notarize: signsForMac,
    entitlements,
    entitlementsInherit: entitlements,
    extendInfo: {
      NSMicrophoneUsageDescription: "OmniHarness uses the microphone for dictation and for talking with your agents.",
    },
  },
  win: {
    target: [{ target: "nsis", arch: ["x64", "arm64"] }],
  },
  nsis: { buildUniversalInstaller: false, differentialPackage: false },
  dmg: { writeUpdateInfo: false },
  // The default AppImage launcher needs FUSE 2, which current Ubuntu leaves out,
  // and on ARM a library name that only development packages provide.
  toolsets: { appimage: "1.0.3" },
  deb: {
    // electron-builder's own list, plus the sound library it leaves out.
    depends: [
      "libgtk-3-0",
      "libnotify4",
      "libnss3",
      "libxss1",
      "libxtst6",
      "xdg-utils",
      "libatspi2.0-0",
      "libuuid1",
      "libsecret-1-0",
      "libasound2t64 | libasound2",
    ],
  },
  linux: {
    category: "Development",
    icon: "resources/icons",
    syncDesktopName: true,
    maintainer: "OmniHarness",
    target: [
      { target: "AppImage", arch: ["x64", "arm64"] },
      { target: "deb", arch: ["x64", "arm64"] },
    ],
  },
};
