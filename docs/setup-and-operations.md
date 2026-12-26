# Setup and operations

Everything the [README](../README.md) skips: authentication, remote access,
agent adapters, credential profiles, runtime data and troubleshooting.

- [Password auth](#password-auth)
- [Private access with Tailscale](#private-access-with-tailscale)
- [Clients and deployment](#clients-and-deployment) (ngrok, other clients, restart controller)
- [Agent adapters](#agent-adapters) (Codex/Claude ACP installs, updates, Docker)
- [Voice](#voice)
- [Optional setup](#optional-setup)
- [Runtime data](#runtime-data)
- [Agent tool environment](#agent-tool-environment)
- [External credential profiles](#external-credential-profiles)
- [Troubleshooting setup](#troubleshooting-setup)

## Password Auth

OmniHarness requires a password before the web UI can create an authenticated session or pair a phone.

For the simplest local setup, run the launcher and follow the prompt:

```bash
./omniharness
```

If `.env` or the current shell already contains `OMNIHARNESS_AUTH_PASSWORD` or
`OMNIHARNESS_AUTH_PASSWORD_HASH`, the launcher keeps that existing configuration.

Change or reset the password from the repo root:

```bash
pnpm auth:password set
```

Pass the password as an argument when you need a one-line command:

```bash
pnpm auth:password set "new-password"
```

The command removes active `OMNIHARNESS_AUTH_PASSWORD` and
`OMNIHARNESS_AUTH_PASSWORD_HASH` lines from `.env`, then writes one fresh
Argon2 hash. Restart OmniHarness after changing the password.

Check or test the configured password:

```bash
pnpm auth:password status
pnpm auth:password verify "new-password"
```

Hash-only passwords cannot be printed back out. If `status` says the password is
hash-only and you do not know it, run `pnpm auth:password set` to replace it.

## Private Access With Tailscale

Tailscale Serve is the recommended way to reach OmniHarness from another Mac,
phone, or tablet. It keeps the service inside your tailnet, applies your
Tailscale access rules, and provides a private HTTPS URL. Install the recommended
standalone [Tailscale app for macOS](https://tailscale.com/download/mac), sign in,
and run:

```bash
pnpm setup:tailscale
./omniharness
```

The command verifies the tailnet connection, refuses to overwrite an existing
LAN or tunnel configuration, configures:

```bash
tailscale serve --bg http://127.0.0.1:3050
```

It writes the private `https://...ts.net` origin and loopback bind address to the
ignored local `.env`; the second command restarts OmniHarness with those values.

Check the real private route with `tailscale serve status`, then open the printed
URL from another device on the tailnet. Password authentication remains required;
tailnet membership is an additional security boundary, not a replacement.

Useful safe operations:

```bash
pnpm setup:tailscale -- --dry-run  # inspect without changing Tailscale or .env
pnpm setup:tailscale -- --force    # preserve conflicting values as comments, then replace them
pnpm setup:tailscale -- --reset    # disable OmniHarness HTTPS Serve and remove managed settings
```

`--force` applies only to conflicting OmniHarness values in `.env`. The command
never replaces an unrelated existing Tailscale Serve route; move or remove that
route explicitly first.

If Serve reports an operator, administrator, MagicDNS, or HTTPS-certificate
problem, follow the exact Tailscale error and retry. The setup command leaves
`.env` unchanged when Serve fails.

### Opening localhost links from another device

When an agent links to `http://localhost:5173`, clicking the link on your phone
opens it through Tailscale on the computer running the conversation. On that
computer itself the link opens directly, even if you opened OmniHarness through
its Tailscale or Cloudflare address. The browser may ask once for permission to
reach your local network, which is how OmniHarness recognises the computer. If
you decline, the link opens through Tailscale. No setup
command is needed: that computer and the phone only have to be connected to the
same tailnet, with HTTPS certificates enabled in the Tailscale admin console.
This also works when OmniHarness itself is reached another way, such as through
Cloudflare.

OmniHarness adds 20000 to the port, so `localhost:5173` opens as
`https://<device>.<tailnet>.ts.net:25173`. The address closes after two hours
without use, or when OmniHarness stops. Your saved Serve routes are not changed.
While the address is open, any device your tailnet access rules allow can reach
that server, and it does not ask for the OmniHarness password.

A Claude agent's background servers stop when OmniHarness stops the agent, which
normally happens after 30 idle minutes. An agent with a server still running is
kept for up to 24 hours after its last activity, so its links keep working.

OmniHarness's own ports cannot be opened this way. A page whose scripts call a
second server at a hardcoded `localhost` address will load, but those calls fail
on the phone.

### Optional Public Access With Cloudflare

Use a public tunnel only when tailnet-only access is not sufficient. Expose port
`3050`, never the ACP bridge on `7800`:

```bash
cloudflared tunnel --url http://localhost:3050
```

Set `OMNIHARNESS_PUBLIC_ORIGIN` in `.env` to the generated HTTPS URL and restart
OmniHarness. Keep OmniHarness password authentication enabled even when the
tunnel provider has separate access controls.

## Clients and deployment

### Access through ngrok

After completing local setup, run `ngrok http http://127.0.0.1:3050` in a
second terminal ([ngrok CLI documentation](https://ngrok.com/docs/agent/cli)).
Copy the HTTPS forwarding URL printed by ngrok and add it to the repository's
`.env`, alongside the password configuration created by the launcher:

```dotenv
OMNIHARNESS_PUBLIC_ORIGIN=https://your-assigned-domain.ngrok-free.app
OMNIHARNESS_TRUSTED_PROXIES=127.0.0.1
```

Replace the example domain with your actual URL, then restart OmniHarness with
`./omniharness`. Open the HTTPS URL and log in with the password chosen during
setup. Update the public origin and restart if your tunnel URL changes.

Without the public origin or trusted proxy configuration, login can fail with
“Cross-site request rejected.” Forward to port `3050`, which serves both the
production interface and API. The proxy address above applies to ngrok running
on the same machine and forwarding to `127.0.0.1`; other deployments should use
their actual proxy peer address, never a catch-all trusted range.

### Other clients

The browser/PWA is served by any runner with `dist/interface`. The other hosts
are clients and have no runner inside them:

```bash
pnpm electron:build
pnpm electron:package -mwl       # macOS, Windows and Linux installers in dist/apps
pnpm vscode:build
pnpm vscode:package
pnpm build:interface:web && pnpm mobile:sync
pnpm mobile:package:android      # release APK and AAB
```

On macOS and Linux the desktop app can also set up and start the server, without
a terminal. The [desktop](../apps/electron/README.md) and [mobile](../apps/mobile/README.md)
READMEs cover toolchains, signing and iOS.

Operational and security details:

- [Runner deployment, data roots, proxies, backup, and smoke checks](deployment/runner-operations.md)
- [Authentication, sessions, credential storage, identity, and TLS](security/authentication-and-tls.md)
- [Desktop/editor migration, mobile/PWA limits, and v1 non-goals](platforms/client-migration-and-limits.md)

Run the separate restart control app if you want a small remote escape hatch
with its own password-gated interface:

```bash
pnpm restart:control
```

It listens on port `3099`. Open `http://localhost:3099` to see status, recent
logs, and buttons to start OmniHarness in dev or production mode. The web login
uses `OMNIHARNESS_AUTH_PASSWORD_HASH` or `OMNIHARNESS_AUTH_PASSWORD` when either
is configured, then falls back to `OMNIHARNESS_REMOTE_RESTART_PASSWORD`, then to
the generated token file.

To keep the restart controller alive across reboots even when macOS does not
auto-login, install the boot-time daemon:

```bash
./scripts/install-restarter.sh
```

It installs as a `LaunchDaemon` by default. If you explicitly want the older
login-session `LaunchAgent` behavior, set
`OMNIHARNESS_RESTART_LAUNCHD_SCOPE=user` before running the installer.
The installed job also restores the last runner mode (`dev` or `prod`) after a
reboot. Using Stop in the restart controller removes that saved intent, so an
intentionally stopped runner stays stopped after later controller restarts.

The script API creates `.omniharness/remote-restart-token` on first run and
accepts bearer auth:

```bash
curl -X POST "http://HOST:3099/restart?mode=dev" \
  -H "Authorization: Bearer $(cat .omniharness/remote-restart-token)"
```

Use `mode=prod` to launch `./omniharness` instead of `pnpm run dev`.

For public access through Cloudflare Tunnel, expose the restart app as a second
hostname only if you intentionally want that public-tunnel deployment:

```yaml
ingress:
  - hostname: horse-battery-staple.omniharness.dev
    service: http://localhost:3050
  - hostname: restart-horse-battery-staple.omniharness.dev
    service: http://localhost:3099
  - service: http_status:404
```

## Agent Adapters

The launcher does not require a global `omniharness` install. Run the app from
the checkout with `./omniharness`, and run CLI conversations from the checkout
with `./omni`.

The launcher installs missing Codex and Claude ACP dependencies before opening
the app. If installation fails, setup stops with the error. Existing adapters
are checked locally on warm launches; upgrades run in the background.

Preview the agent adapter setup or refresh it manually:

```bash
scripts/install-agent-acp.sh --dry-run
```

Then run the installer directly when you are ready:

```bash
scripts/install-agent-acp.sh
```

The setup script installs or refreshes Codex and Claude ACP dependencies,
including on machines without preinstalled agent CLIs. Codex uses the maintained
`@agentclientprotocol/codex-acp` package plus the current `@openai/codex`
package. The Codex package selects its published macOS binary for the current
CPU; the user does not compile an ACP adapter. Claude's adapter is installed from
npm and includes the Claude Agent SDK; a standalone Claude CLI is not required.
OpenCode and Google Antigravity expose native ACP commands and need no separate
adapter. The launcher does not install those two; use the Install button in
Settings > Agents, or their own installers. On Windows, only Codex and Claude
have an Install button.

Each agent's settings, and the setup window on first run, have a sign-in button.
Codex signs in with ChatGPT and Antigravity with Google. Both work from a phone
or another computer, because the page's code can be typed or pasted across.
OpenCode has no single account to sign in to: run `opencode providers login` in a
terminal.

API keys such as `ANTHROPIC_API_KEY` still work when there is no subscription to
use. Once Codex or Claude is signed in with a subscription, OmniHarness removes
that agent's own key before starting it, wherever the key came from, so work is
not billed per token by accident. For Codex that means `OPENAI_API_KEY` and
`CODEX_API_KEY`; for Claude, `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN`.
Commands the agent runs no longer see the key either. If a project needs it, keep
it in that project's `.env` file.

To run on a key anyway, pick its API key account for the conversation or use a
credential profile. A key set in the agent's own config also stays, as does one
used with a custom `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL`, or named by
`env_key` in Codex's `config.toml`. OpenCode and Antigravity keep their keys. Each
ignored key is recorded as an `account.api_key_ignored` event, with its name but
never its value.

The setup script also checks common agent tools.

### Agent Updates

OmniHarness checks for new versions once the runner is listening, and again every
six hours. It covers the Codex and Claude it runs itself, OpenCode, Antigravity,
and the `codex` and `claude` commands on your own PATH. New versions install by
themselves unless you switch off "Update agents automatically" in Settings >
Agents. With the switch off you still see what is available and can update with a
button there or beside the model picker. `AGENT_AUTO_UPDATE=false` in the
runner's environment does the same until the setting is first saved.

Running work is left alone. Codex and Claude each get a new folder per version,
so agents that are already running keep the files they started with. OpenCode and
Antigravity replace themselves in place, and those updates wait until no agent of
that type is in the middle of a turn. A `codex` installed with npm or Homebrew is
updated the same way it was installed, once nothing is running from it.

Older versions installed Claude's adapter as a global npm package. OmniHarness
now keeps its own copy in `~/.local/share/omniharness/claude-acp` and no longer
uses the global one, which you can remove with
`npm uninstall -g @agentclientprotocol/claude-agent-acp`. Windows still uses the
global package.

Boot and restart never wait for registry checks or downloads. One update runs at a
time per OS user, for at most 30 minutes, and it stops with its runner. A failed
update leaves the old version in place and is tried again at the next check.

Update output is appended to `~/.omniharness/agent-updates/agent-updates.log`.
Named `agent.update_*` events (and `error.surfaced` on failure) are available in
`GET /api/events/log`. Starts and restarts rebuild the interface when its
source changed, falling back to the previous build if that rebuild fails.
Force an immediate refresh with:

```bash
scripts/install-agent-acp.sh --codex-acp=npm
```

Useful overrides:

```bash
OMNIHARNESS_CODEX_ACP_INSTALL=npm
OMNIHARNESS_CODEX_ACP_NPM_ROOT=/custom/package/root
OMNIHARNESS_CODEX_ACP_INSTALL_DIR=/custom/bin
OMNIHARNESS_CLAUDE_ACP_NPM_ROOT=/custom/claude/root
```

Cargo mode remains an explicit adapter-development override and is never used by
normal installation:

```bash
scripts/install-agent-acp.sh --codex-acp=cargo
```

### Suggested Next Message

After a reply, Claude Code can suggest what you might say next. OmniHarness shows
it in the empty message box. Press Tab, or tap "Use" on a phone, to fill it in;
nothing is sent until you send it. Escape dismisses it, and typing replaces it.

Claude Code writes the suggestion with one small extra request after each turn. It
skips this in plan mode and when you are close to your usage limit. Codex, OpenCode
and Antigravity do not send suggestions yet.

To turn this off, use "Suggest the next message" in Settings > Agents. Turning it
on applies to agents started afterwards.

### Docker-backed Codex ACP

If you deliberately want ACP isolation, install a Docker-backed wrapper instead:

```bash
OMNIHARNESS_CODEX_ACP_INSTALL=docker ./omniharness
```

Or run the adapter installer directly:

```bash
scripts/install-agent-acp.sh --codex-acp=docker
```

This builds the local image `omniharness/codex-acp:local`, installs a
`codex-acp` wrapper into `~/.local/bin`, and runs the ACP adapter inside Docker
while mounting the current project and Codex credential/config paths. The normal
OmniHarness worker `PATH` already includes `~/.local/bin`, so no extra PATH
setup is usually needed.

Useful overrides:

```bash
OMNIHARNESS_CODEX_ACP_DOCKER_IMAGE=ghcr.io/your-org/codex-acp:latest
OMNIHARNESS_CODEX_ACP_INSTALL_DIR=/custom/bin
OMNIHARNESS_DOCKER_BIN=/custom/bin/docker
OMNIHARNESS_CODEX_ACP_DOCKER_AS_ROOT=1
```

On a Mac, [Colima](https://github.com/abiosoft/colima) runs the containers. When no
Docker daemon is reachable, the installer and the wrapper start Colima themselves:

```bash
brew install colima docker
```

If you build the image locally instead of using a prebuilt image, give the
Colima VM more than the default 2 GiB memory:

```bash
colima stop
colima start --memory 8
```

Colima shares your home folder with its containers. Projects outside it need
their own `colima start --mount` option.

The container includes Node.js, Codex CLI, `codex-acp`, `git`, `rg`, Python,
`jq`, `make`, and common shell tools. Project commands run inside the Linux
container, so host-only tools still need to be installed in the image or run via
a non-Docker adapter.

## Voice

The microphone beside the send button turns speech into text and puts it at the
cursor, so you can edit the message before sending it. Press Send while still dictating
and the message goes out as soon as its text is ready. It works with every agent.
Choose what does the transcribing in Settings > Voice:

| Engine | Languages | Download | Where the audio goes |
| --- | --- | --- | --- |
| Parakeet v3 (default) | 25 European languages, including English | 640 MB | Stays on the runner |
| SenseVoice | Chinese, Cantonese, Japanese, Korean, English | 228 MB | Stays on the runner |
| Whisper large v3 turbo | About 100 | 989 MB | Stays on the runner |
| ChatGPT | Many | None | OpenAI, which stores recordings for 30 days |

The local models come from Hugging Face the first time you ask for them, and each
file is checked against a known SHA-256 before it is used. They live in
`~/.omniharness/voice-models`, shared by every runner of the same OS user. Set
`OMNIHARNESS_VOICE_MODELS_DIR` to keep them elsewhere, or
`OMNIHARNESS_VOICE_MODELS_URL` to download from a mirror with the same paths. A
model leaves memory after five idle minutes. One recording can last ten minutes.

ChatGPT needs a Codex that is signed in with ChatGPT; an API key won't do. It uses
the same undocumented endpoint as the microphone in the Codex app, so OpenAI can
change it without notice. The local models are unaffected if that happens.

### Live voice

The wave button starts a call, in an open conversation or on the new-session screen.
In a new session, your first request creates the conversation with the project, CLI,
model and permissions selected in the composer; hang up before asking for anything and
nothing is created.

ChatGPT listens and speaks, and each request goes to the conversation's own agent as
an ordinary message, whether that agent is Claude, Codex, OpenCode or another one.
When the agent finishes, its answer is read out. Calls also need Codex signed in with
ChatGPT and count against that plan. They use Codex's experimental realtime interface.

During a call OpenAI receives your voice, the agent's last answer and its new
answers. Audio travels straight between your browser and OpenAI. A runner handles
one call at a time, so starting a second one ends the first.

### Microphone access

Browsers only allow the microphone over HTTPS or on `localhost`. A phone that opens
OmniHarness at `http://192.168.x.x` can't record; the HTTPS address from
[Tailscale](#private-access-with-tailscale) works.

## Optional Setup

Create a local env file only if you want password auth, phone pairing, public-origin links, or API-key based agent/model access:

```bash
cp .env.example .env
```

Local agent CLIs that are already logged in usually work without API keys. If you want workers to use provider keys from the environment, fill in the relevant variables in `.env`.

## Runtime Data

OmniHarness stores persisted conversation state in SQLite at `sqlite.db` under the app root. The app root is `OMNIHARNESS_ROOT` when set, otherwise the current working directory used to start the app.

For normal local development, inspect runs, messages, workers, execution events, settings, and auth records with:

```bash
sqlite3 sqlite.db
```

`.omniharness/` is used for runtime side files such as the managed runtime lock, but it is not the default conversation database location.

To delete all conversations and associated persisted artifacts:

```bash
scripts/delete-conversations.sh
```

## Agent Tool Environment

ACP workers may be launched from a GUI app, service manager, editor integration, or another non-login process. Those environments often do not inherit the same `PATH` as your normal terminal.

Before spawning agents, the OmniHarness runtime builds a managed worker `PATH` that includes:

- project `node_modules/.bin`
- common user bins such as `~/.cargo/bin`, `~/.local/bin`, `~/.bun/bin`, `~/.opencode/bin`, and pyenv shims
- Homebrew, MacPorts, and system bins
- the inherited environment `PATH`
- login-shell `PATH` when available

This keeps agents from losing essential tools just because the runtime was started from a thin environment. Installing tools globally is still recommended, but the runtime no longer depends only on the parent process `PATH`.

Inspect runtime-side agent health with:

```bash
curl http://127.0.0.1:7800/doctor
```

The doctor response reports adapter availability, API key status, endpoint reachability, and tool diagnostics.

## External Credential Profiles

OmniHarness can apply a generic credential env overlay before spawning any ACP worker. Configure it in Settings -> Agents, set `OMNIHARNESS_CREDENTIAL_PROFILES_DIR` to a directory of profiles, or use the default `.omniharness/credential-profiles` under the OmniHarness root.

Profiles are auto-discovered by worker type, so `.omniharness/credential-profiles/claude` applies to Claude workers. You can also set `OMNIHARNESS_CREDENTIAL_PROFILE_CLAUDE=runner` or pass `credentialProfile` to the runtime API.

File-backed profile:

```text
.omniharness/credential-profiles/claude/
  env/
    ANTHROPIC_BASE_URL
    ANTHROPIC_AUTH_TOKEN
  unset
  expires_at
```

`unset` is one environment variable per line. `expires_at` is optional and only used for status metadata. Secret values are applied to the child process but only key names are exposed in runtime status.

Command-backed profile:

```json
{
  "command": "/Users/you/.local/bin/baton",
  "args": ["credential-profile"],
  "timeoutMs": 5000
}
```

Settings can also point a worker directly at a provider command without a profile folder. For Claude and Baton, set:

```text
OMNIHARNESS_CREDENTIAL_COMMAND_CLAUDE=/Users/you/.local/bin/baton
OMNIHARNESS_CREDENTIAL_COMMAND_ARGS_CLAUDE=["credential-profile"]
```

The command must print JSON:

```json
{
  "env": { "ANTHROPIC_BASE_URL": "https://api.example", "ANTHROPIC_AUTH_TOKEN": "..." },
  "unset": ["ANTHROPIC_API_KEY"],
  "expiresAt": "2026-06-14T04:23:48.000Z"
}
```

## Troubleshooting Setup

- **`This repository is pnpm-only`:** run commands with `pnpm`, not `npm install` or `yarn`.
- **Unsupported pnpm version:** install pnpm 9 or newer, or run `./omniharness` from the repo root so the launcher can use Corepack's known-good default when available.
- **Unsupported Node version:** use Node.js 22.13 or newer, but below Node.js 26. If you already installed dependencies with a different Node version, run `pnpm rebuild better-sqlite3 @node-rs/argon2 sharp`.
- **Native SQLite binding errors:** run `pnpm rebuild better-sqlite3` under your current supported Node version.
- **`ERR_PNPM_IGNORED_BUILDS` mentions `node-pty`:** current checkouts allow the `node-pty` build in `pnpm-workspace.yaml`. If you are upgrading an older checkout, make sure `allowBuilds.node-pty` is `true`, then rerun `pnpm install`; use `pnpm approve-builds node-pty` only if pnpm still reports the build as pending approval.
- **No supported worker appears:** install or log into at least one supported agent CLI, then run `scripts/install-agent-acp.sh --dry-run` and inspect `curl http://127.0.0.1:7800/doctor`.
- **Port already in use:** stop the previous OmniHarness process, or set `OMNIHARNESS_RUNNER_PORT` and `OMNIHARNESS_BRIDGE_URL` to unused addresses before starting.
- **The private Tailscale URL times out:** run `tailscale status` and `tailscale serve status`, confirm the client device is in the same tailnet and permitted by its access rules, then restart `./omniharness` after setup.
- **Phone pairing asks for auth:** set `OMNIHARNESS_AUTH_PASSWORD` or `OMNIHARNESS_AUTH_PASSWORD_HASH` in `.env` and restart.

Gemini CLI is no longer a supported worker. Use Antigravity (`agy`) for Google agent sessions. Existing Gemini conversation transcripts remain available; use the cross-CLI handoff to continue them with a supported worker.
