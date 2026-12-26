# OmniHarness Desktop

The desktop app sets up and runs OmniHarness on this computer, and connects to
servers on others. The main process loads the shared packaged interface, owns
runner HTTP/SSE connections, keeps bearer sessions in `safeStorage`, and exposes
only validated IPC operations to the renderer.

## The server on this computer

On first launch the app asks for a password and sets the server up. It ships the
server's source (`dist/server.tar.gz`, under 2 MB), unpacks it into
`~/.omniharness/server` and runs the same `./omniharness` launcher you would run
from a terminal. The launcher downloads Node.js if there is no usable one,
installs the dependencies and the agent adapters, and starts the server. The app
holds no server code of its own; `src/local-server.ts` only starts and stops it.

- The server is a separate process and keeps running after the app closes, so
  agents finish their work and phones stay connected. "Stop server" in the server
  menu ends it. The app starts it again the next time it opens.
- Updating the app updates the server the next time the server starts. The
  database, `.env` and attachments in `~/.omniharness/server` are left alone.
- A server that was started from a checkout is noted in
  `~/.omniharness/server.json`. The app starts that one and never changes its
  files, so there is no second, empty server beside it.
- It listens on `127.0.0.1` only. Run `pnpm setup:tailscale` in
  `~/.omniharness/server` to reach it from a phone.
- Setup output goes to `~/.omniharness/server.log`.

This works on macOS and Linux. Linux needs `python3`, `make` and `g++` to compile
the terminal support. The server has no Windows launcher, so on Windows the app
only connects to servers.

## Build

Build and run the unsigned local app:

```bash
pnpm electron:build
pnpm exec electron apps/electron
```

Build the installers into `dist/apps`. A Mac can build all three platforms:

```bash
pnpm electron:build
pnpm electron:package -mwl
```

| Platform | Files |
| --- | --- |
| macOS | `.dmg` for `arm64` and `x64` |
| Windows | `.exe` installer for `x64` and `arm64` |
| Linux | `.deb` and `.AppImage` for `x64` and `arm64` |

Pass `-m`, `-w` or `-l` for one platform. `pnpm electron:package:local` builds
an unpacked app for the current machine, which is quicker for testing.

Every download is around 100 MB, nearly all of it Electron. OmniHarness itself
adds two small scripts, the shared interface and the packed server source.

### Signing

Without certificates the installers work, but macOS and Windows warn about an
unknown developer. On macOS, open the app once, then allow it under System
Settings > Privacy & Security.

To sign and notarize for macOS, set `CSC_LINK` and `CSC_KEY_PASSWORD` to a
Developer ID certificate, plus `APPLE_API_KEY`, `APPLE_API_KEY_ID` and
`APPLE_API_ISSUER`. For Windows, set `WIN_CSC_LINK` and `WIN_CSC_KEY_PASSWORD`.
The icons come from `scripts/generate-app-icons.mjs`, which also makes the
mobile ones.

`OMNI_ELECTRON_RENDERER_URL` is a development-only escape hatch for loading an
existing interface origin. The default packaged renderer uses
`app://omniharness`, blocks renderer HTTP/SSE access, and permits runner
networking only in the main process.

On first launch after upgrading from the embedded-runtime desktop app, the
versioned preference export is imported transactionally. The former local
runtime becomes an explicit `http://127.0.0.1:3050` runner profile. Failed imports roll back and remain available for retry.
