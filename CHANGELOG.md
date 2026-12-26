# Changelog

All notable OmniHarness distribution and runtime setup changes should be tracked
here.

## Unreleased

## 0.1.0 - 2026-12-26

The first desktop release: https://github.com/danduma/omniharness/releases/tag/v0.1.0

### Added

- Added installers for the desktop app: DMG for macOS, EXE for Windows, and AppImage and
  DEB for Linux, each for Intel/AMD and ARM. `pnpm electron:package -mwl` builds them all.
- The desktop app sets up OmniHarness on a Mac or Linux computer and starts it when needed,
  with no terminal. The server keeps running after the app closes; "Stop server" ends it.
- Added a one-line install for macOS and Linux:
  `curl -fsSL https://omniharness.dev/install.sh | bash`. The same line updates it.
- The `./omniharness` launcher downloads Node.js itself when nvm cannot be installed, such as
  on a Mac without Apple's developer tools.
- Added a release build of the Android app (`pnpm mobile:package:android`).
- The desktop and mobile apps now have the OmniHarness icon, and open on a screen that
  explains how to connect when no server has been added.
- Added dictation for every agent, using Parakeet v3, SenseVoice or Whisper on the
  runner, or ChatGPT through Codex. Settings > Voice manages the models.
- Added live voice: talk with an agent through ChatGPT, in an open conversation or
  to start a new one.
- The message box now shows the next message Claude Code suggests. Press Tab to fill it
  in. Settings > Agents turns it off.
- Added binary-first `codex-acp` installation for macOS/Linux on arm64 and x64,
  plus Windows x64.
- Added a GitHub Actions workflow to build and publish prebuilt `codex-acp`
  release assets.
- Added a Windows PowerShell installer for prebuilt `codex-acp.exe`.
- Added a button to send a waiting agent message immediately.
- Added explicit Codex ACP installer modes: `binary`, `cargo`, and `docker`.
- Added Docker-backed `codex-acp` wrapper support as a fallback. On a Mac it runs on Colima,
  which the installer and the wrapper start when needed.

### Fixed

- Fixed sign-in from the desktop, iOS and Android apps, which the server refused or the
  app forgot to use, and fixed the iOS and Android projects so they build and load their
  native code.
- A failed sign-in in the server dialog now says what went wrong, and trying again no
  longer adds the same server twice.

### Changed

- Agent questions are easier to answer. Several questions open one at a time, and answered
  ones shrink to a line you can edit. "Something else" is now an option in each list. You
  can add a note to a choice, or leave a question to the agent. A message typed while a
  question is open now answers it and keeps the choices you already made.
- Questions from Codex no longer appear twice, and options now show the descriptions that
  Claude and Codex send with them.
- Changed the Codex ACP installer default from host Rust compilation to
  prebuilt binary download, with Docker and Cargo fallback paths.
- Documented the supported ACP adapter inventory: Codex uses `codex-acp`,
  Claude uses the npm `claude-agent-acp` package, Gemini uses
  `gemini --experimental-acp`, and OpenCode uses `opencode acp`.
- Localhost links open directly when you are on the computer that serves them, even
  if you opened OmniHarness through its Tailscale or Cloudflare address.
- A machine where a CLI is signed out no longer adds its own usage icon. Usage comes
  from a machine that is signed in, and the details list the ones that are not.
- Claude usage no longer depends on Claude's terminal UI, which failed on machines
  where its first-run setup was unfinished.
- Messages from other agents now reach a busy agent during its current turn when
  its CLI supports that, instead of always waiting for the turn to end.
