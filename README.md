<p align="center">
  <img src="public/icons/icon-192-v2.png" width="84" height="84" alt="OmniHarness logo" />
</p>

<h1 align="center">OmniHarness</h1>

<p align="center">
  <strong>All your coding agents in one window.</strong><br />
  Claude Code, Codex, Gemini, OpenCode and Antigravity, on every machine you work on, with files, a terminal and previews next to each conversation.
</p>

<p align="center">
  <a href="https://omniharness.dev">Website</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="docs/setup-and-operations.md">Setup &amp; operations</a> ·
  <a href="LICENSE">AGPL-3.0</a>
</p>

<p align="center">
  <img src="docs/images/chat.jpg" alt="OmniHarness desktop app: three machines in the sidebar, Claude and Codex sessions grouped by project, and a conversation showing generated app screens inline" />
</p>

## Why

Coding CLIs are good at the work and bad at being managed. You end up with a
terminal tab per agent, a different machine for each project, and no way to
check on any of it from your phone. When a subscription hits its limit at 2am,
the run just stops.

OmniHarness gives those CLIs one home. A small runner on each of your machines
owns the agent processes, terminals, credentials and history. The interface
connects to every runner at once, from a browser, the desktop app, VS Code or
your phone, and keeps each conversation in its project with the files and shell
it needs.

It uses the CLI logins and subscriptions you already have. No API keys needed.

## What it looks like

<table>
  <tr>
    <td width="50%"><img src="docs/images/files.jpg" alt="File browser with a code viewer next to the session list" /></td>
    <td width="50%"><img src="docs/images/terminal.jpg" alt="Terminal panel open beside a conversation" /></td>
  </tr>
  <tr>
    <td><strong>File browser.</strong> Browse the session's project on whichever machine it runs on, read highlighted code, edit in place, or dock it beside the chat.</td>
    <td><strong>Terminal.</strong> A real shell in the project directory on the agent's machine, for checking git or running the tests yourself.</td>
  </tr>
</table>

## Features

### One place for every agent and machine

- Claude Code, Codex, Gemini CLI, OpenCode and Google Antigravity, all driven over the
  [Agent Client Protocol](https://agentclientprotocol.com/).
- Any number of machines. Each runs its own runner; the app stays connected to
  all of them, tags every session with its machine, and switches without
  reconnecting.
- Sessions grouped by project, with search and pinning that follows you across
  runners.

### The context next to the conversation

- Project file browser, code viewer and Markdown editor.
- Inline previews for images, HTML pages and video.
- An integrated terminal on the same machine as the agent.
- Per-CLI model, reasoning effort and permission mode pickers in the composer.

### Long runs that look after themselves

- Quota-aware recovery: when a CLI hits its usage limit, the conversation waits
  and resumes automatically at the reset time, even across restarts.
- Several accounts per CLI, picked by priority, round robin, remaining quota, or
  subscription first with API keys as a fallback.
- Fork a conversation into the same or a different CLI with an inspectable
  handoff, or into a fresh git worktree.
- Resume Claude Code sessions you started in a terminal.
- Push notifications when an agent asks a question or needs permission.
- Optional auto-commit of milestones.
- Durable history in SQLite, so reconnecting or restarting never loses a
  conversation.

### Use it from anywhere

- Web app and installable PWA, Electron desktop app, iOS and Android, and a
  VS Code extension. All of them are clients; the runner does the work.
- Private access from your other devices through Tailscale, set up with one
  command.
- A terminal CLI (`./omni`), an ACP server mode so other agents and editors can
  drive OmniHarness, and a key-protected [HTTP API](docs/public-http-api.md).

## Quick start

Paste this into Terminal on a Mac or Linux computer:

```bash
curl -fsSL https://omniharness.dev/install.sh | bash
```

It downloads OmniHarness into `~/omniharness`, installs what it needs, asks you
to pick a password and opens [http://localhost:3050](http://localhost:3050).
Run the same line again to update.

There is also a [desktop app](https://github.com/danduma/omniharness/releases/latest)
for macOS, Windows and Linux. On macOS and Linux it sets up the same server
without a terminal; on Windows it connects to a server on another computer. The
apps are not signed yet, so macOS and Windows warn you the first time.

If you would rather clone the repository yourself:

```bash
git clone https://github.com/danduma/omniharness.git
cd omniharness
./omniharness
```

The `./omniharness` launcher does the setup in both cases. It:

1. selects a supported Node version (`>=22.13 <26`), downloading one if needed;
2. installs the repository's pnpm version and dependencies;
3. installs the maintained Codex ACP adapter and Codex CLI from published npm
   packages, with no ACP source build;
4. builds the production Vite interface when its inputs change; and
5. starts OmniHarness and opens it in your browser.

On first start, choose a web login password or press Enter to generate one. A
generated password is printed once; save it before continuing. OmniHarness
stores only its Argon2 hash in `.env`.

Set `OMNIHARNESS_OPEN_BROWSER=0` if you do not want the launcher to open a
browser automatically.

The running deployment contains:

- the API/SSE server and production web interface together on `http://localhost:3050`
- the co-located ACP bridge on `http://127.0.0.1:7800`

There is no separate production UI server to install or expose. The separate
Vite process is only for development.

If OmniHarness is running while you update, choose **Restart server** in the app
afterwards. The install line starts a copy with local changes as it is, without
updating it. Set `OMNIHARNESS_DIR` to install into another folder.

The launcher refreshes its managed published Codex ACP and Codex packages when
new versions are available and rebuilds the UI only when needed. Rolling release
automation separately checks new Codex/model metadata against OmniHarness.

### Requirements and supported agents

- macOS or Linux with `curl`. The install line adds `git` and build tools on
  Linux when they are missing. Releases are only tested on macOS so far.
- `ripgrep` (`rg`) is recommended for fast repository search. The launcher
  installs it when a supported system package manager is available. Set
  `OMNIHARNESS_SKIP_RECOMMENDED_TOOLS=1` to skip that step.
- At least one coding agent for real worker runs:
  - Codex (published ACP adapter and Codex CLI installed by the launcher)
  - Claude (`claude-agent-acp` and its bundled SDK installed by the launcher)
  - Gemini CLI with native ACP mode
  - OpenCode with native ACP mode
  - Google Antigravity CLI (`agy`) with native ACP mode (`agy acp`)

Start the runner directly with `pnpm runner`. Use `--no-static` for a supported
API-only deployment, or `--static-dir <path>` for an explicit interface
artifact. Production starts, including the in-app **Restart server** action,
check `dist/interface/.build-state.json` and rebuild the web interface only
when the artifact is missing, incomplete, or stale, so a restart after
`git pull` serves the pulled interface. If that rebuild fails while a complete
earlier build exists, the runner starts on the earlier build and logs the
failure; run `pnpm build` to see the error. Development mode uses Vite and does
not run this production rebuild gate.

## Reach it from your phone or another Mac

Tailscale Serve is the recommended route. It keeps OmniHarness inside your
tailnet and gives it a private HTTPS address:

```bash
pnpm setup:tailscale
./omniharness
```

Password login stays on either way. Public tunnels (Cloudflare, ngrok), the
restart controller, password management and the native client builds are
covered in [Setup and operations](docs/setup-and-operations.md).

## CLI

Start and watch conversations from the terminal, against the local runner or a
remote one:

```bash
./omni -w codex "inspect the current repo state"
./omni -w claude --cwd ~/code/app "fix the flaky auth test"
./omni --runner https://my-mac.tailnet.ts.net -w antigravity "summarise open TODOs"
```

The CLI watches the created conversation and prints messages, events and worker
output. Use `-w` to choose a worker, `--model` and `--effort` to pick a model,
`--no-watch` to fire and return, or `--json` for the created conversation
payload. A remote `--runner` needs a token from `--token-file`, `--token-stdin`
or `OMNI_TOKEN`. Run `./omni --help` for every option.

Run OmniHarness itself as an ACP agent over stdio:

```bash
./omni acp
```

In ACP mode, clients can create sessions, list persisted runs, load or resume
a run, fork a fresh session from an existing one, prompt OmniHarness, and
receive streamed run updates as ACP `session/update` notifications.

## Documentation

- [Setup and operations](docs/setup-and-operations.md): auth, Tailscale and tunnels, agent adapters, credential profiles, runtime data, troubleshooting
- [Public HTTP API](docs/public-http-api.md)
- [Runner deployment, data roots, proxies, backup, and smoke checks](docs/deployment/runner-operations.md)
- [Authentication, sessions, credential storage, identity, and TLS](docs/security/authentication-and-tls.md)
- [Desktop/editor migration, mobile/PWA limits, and v1 non-goals](docs/platforms/client-migration-and-limits.md)

## Development

Run the runner and Vite interface together:

```bash
pnpm dev
```

Or run them independently:

```bash
pnpm runner --host 127.0.0.1 --port 3050
pnpm dev:interface
```

Run checks before opening a pull request:

```bash
pnpm test
pnpm build
```

## Repository Layout

- `src/server` and `src/runtime` - runner, persistence, auth, lifecycle, and HTTP/SSE
- `src/interface`, `src/ui`, and `src/components` - shared React interface
- `src/runtime-api` - transport-neutral runner API and platform adapters
- `src/shared` - pure contracts shared across the runner/interface boundary
- `apps/interface`, `apps/electron`, `apps/mobile`, `apps/vscode` - platform hosts
- `scripts` - development, setup, runtime, and maintenance scripts
- `tests` - Vitest and Playwright coverage
- `docs/superpowers` - design notes, specs, and implementation plans used by the project

## Project Status

OmniHarness is early open-source software under active development. Expect sharp edges, fast-moving internals, and occasional database or workflow changes. The core local loop is the priority: reliable worker launch, observable agent activity, durable recovery, and straightforward developer setup.

## Contributing

Issues and pull requests are welcome. This project is still settling its public contribution process, so keep changes focused and include the checks you ran.

Good first contributions include:

- setup and installation fixes
- clearer docs for supported agents and ACP adapters
- focused bug reports with logs from `/doctor`
- small UI and CLI ergonomics improvements
- tests around conversation recovery, event streaming, and worker lifecycle behavior

Before sending a pull request, run:

```bash
pnpm test
pnpm build
```

## Security

OmniHarness is designed around local-first supervision. The web UI and runtime can start local coding agents that may read and modify files in the projects you point them at. Only run OmniHarness on machines and networks you trust, review agent permissions carefully, and avoid exposing the local runtime directly to the public internet.

## License

OmniHarness is licensed under the GNU Affero General Public License v3.0. See `LICENSE` for the full terms.
