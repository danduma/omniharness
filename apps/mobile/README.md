# OmniHarness mobile

The iOS and Android apps load the shared `dist/interface` build. Runner
requests, streams, credentials, TLS pins, links, lifecycle recovery, and local
notifications are owned by the native `OmniNativeRuntime` plugin; the WebView
does not connect to runners directly.

## Prerequisites

- Node.js 22+ and the repository pnpm version.
- iOS: macOS, full Xcode with an iOS simulator runtime, and an Apple signing
  identity for device/archive builds. Capacitor 8 uses Swift Package Manager.
- Android: JDK 21 in `JAVA_HOME` (`brew install openjdk@21`; the build fails with
  17 and 26), the Android SDK, and `ANDROID_HOME` or `local.properties`.

## Build

```bash
pnpm build:interface:web
pnpm mobile:sync
pnpm mobile:build:ios
pnpm mobile:build:android
```

The iOS command is a simulator no-sign build. For a device or the App Store, run
`pnpm --dir apps/mobile open:ios`, choose your team under Signing &
Capabilities, and use Product > Archive. The project is untested in Xcode: it
has only been type-checked against stubs.

`pnpm mobile:package:android` builds a release APK to install directly and an
AAB for Google Play, under `apps/mobile/android/app/build/outputs`. Sign them
with your own key by setting `OMNI_ANDROID_KEYSTORE`,
`OMNI_ANDROID_KEYSTORE_PASSWORD` and `OMNI_ANDROID_KEY_ALIAS` (and
`OMNI_ANDROID_KEY_PASSWORD` if it differs). Without them the build uses the debug
key: it installs, but a later build signed with your key cannot update it, and
Google Play will not take it.

Keys, provisioning profiles, SDK caches, and generated archives must remain
outside version control. The Android version comes from the root `package.json`;
the iOS one is `MARKETING_VERSION` in the Xcode project.

Release builds accept HTTPS runner origins only. Debug builds additionally
permit cleartext loopback (`localhost`, `127.0.0.1`, `::1`) and do not add a
general cleartext/certificate bypass.

iOS stores sessions with Keychain Services. Android encrypts them with
AES-GCM keys held in Android Keystore. A certificate outside system trust
requires explicit per-profile SPKI confirmation, and a changed certificate
requires confirmation again.

The apps keep every authenticated runner stream connected while foregrounded.
On suspension, native code persists each SSE cursor and closes sockets; on
resume it reconnects and requests replay or a full resync. Version 1 does not
promise background execution or remote push delivery.
