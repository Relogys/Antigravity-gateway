<div align="center">

**English** | [简体中文](README.zh-CN.md) | [繁體中文](README.zh-TW.md) | [日本語](README.ja.md) | [한국어](README.ko.md)

<p align="center">
  <img src="docs/assets/logo.png" width="96" height="96" alt="Antigravity Gateway Logo" />
</p>

# Antigravity Gateway

### Drive your local Google Antigravity agent from any chat app.

One self-hosted process bridges your own **`agy acp`** to **21 messaging platforms** (iMessage, Telegram, Discord, Slack, Feishu, DingTalk, QQ, WeChat, WeCom, Matrix and more), with tool approvals, live progress, sessions and schedules. Most channels need **no public domain, port forwarding or reverse proxy**.

<p>
  <a href="https://github.com/Relogys/Antigravity-gateway/actions/workflows/ci.yml"><img src="https://github.com/Relogys/Antigravity-gateway/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/Relogys/Antigravity-gateway/actions/workflows/security.yml"><img src="https://github.com/Relogys/Antigravity-gateway/actions/workflows/security.yml/badge.svg" alt="Security" /></a>
  <a href="https://github.com/Relogys/Antigravity-gateway/releases"><img src="https://img.shields.io/github/v/release/Relogys/Antigravity-gateway?color=0A84FF" alt="Release" /></a>
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A522-339933?logo=nodedotjs&logoColor=white" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/TypeScript-ESM-3178C6?logo=typescript&logoColor=white" alt="TypeScript ESM" />
  <img src="https://img.shields.io/badge/ACP-v1-6E56CF" alt="ACP v1" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux%20%7C%20Windows-supported-111827" alt="macOS | Linux | Windows" />
  <img src="https://img.shields.io/badge/license-MIT-10B981" alt="MIT" />
</p>

<p>
  <a href="#compliance"><b>⚖️ Terms &amp; Compliance</b></a> ·
  <a href="#quick-start"><b>Quick Start</b></a> ·
  <a href="docs/QUICKSTART.md">3-Minute Guide</a> ·
  <a href="#channels">Channels</a> ·
  <a href="#commands">Commands</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#security">Security</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

<p align="center">
  <img src="docs/assets/banner.webp" width="100%" alt="Antigravity Gateway Banner" />
</p>

</div>

---

<a id="compliance"></a>

## ⚖️ Terms of Service & Compliance

> [!TIP]
> **Compliant by design.** The gateway runs your **unmodified** `agy` through the Agent Client Protocol and headless mode, the use the revised clause 6 of the [Antigravity terms](https://antigravity.google/terms) explicitly permits. Personal Google accounts (free, AI Pro, AI Ultra) and API keys both work.

> [!IMPORTANT]
> Three rules keep it that way:
> - **Keep it to yourself.** Don't share, pool or resell your account. On a personal account, `ALLOWED_SENDERS` and pairings are only you.
> - **Don't turn it into a model API.** Never wire the Webhook / HTTP API into another agent as its model backend.
> - **Don't skip approvals.** Keep `APPROVAL_MODE=interactive`, especially with a Gemini API key.
>
> This is unofficial software, not affiliated with Google. You are responsible for your accounts and for each chat platform's terms.

<details>
<summary><b>📜 Full terms, data and responsibility details</b></summary>

### What this project is

- **Independent and unofficial.** This is a community open-source project. It is **not** made by, affiliated with, sponsored by or endorsed by Google, Apple, Photon or any chat platform. "Google", "Gemini" and "Antigravity" are trademarks of Google LLC; all other names belong to their owners.
- **A single-user, self-hosted client of your own `agy`.** The gateway starts the official Antigravity CLI that **you** installed and signed in to **on your own machine**, as a local subprocess (`agy acp`, Agent Client Protocol v1, JSON-RPC over stdio, the same interface Google documents for editors). Quota checks run `agy -p /usage --output-format json`. Authentication is whatever your `agy` is configured with: your own interactive sign-in, or your own `GEMINI_API_KEY`.

### What it does not do, and must not be used or modified to do

- ❌ **No reverse proxy and no relay.** It exposes no OpenAI-compatible or other model API, and never calls Google model endpoints directly.
- ❌ **No OAuth token extraction or relay.** It never reads, copies, stores, refreshes or forwards `agy`'s cached credentials or OAuth tokens.
- ❌ **No account or quota sharing, pooling, rotation or resale.** One gateway, one owner, one owner's account.
- ❌ **No bypassing of quotas, rate limits, safety filters or human-confirmation prompts.**
- ❌ **No public multi-user service on a personal account.** Keep `ALLOWED_SENDERS` and pairings to yourself. Letting other people (group members, friends, customers) drive your personal account is not something this project supports.

> [!IMPORTANT]
> Forks or modifications that add any of the above are outside this project's purpose, and their authors and users carry the full consequences.

### Where this project stands under the updated Antigravity terms

At the end of November 2026 Google rewrote clause 6 of the **[Google Antigravity Additional Terms of Service](https://antigravity.google/terms)**. It now says that *"running the unmodified Antigravity harness through its supported interfaces—such as wrapping it with a third-party UI (e.g., via agent client protocol), calling it as a tool or subagent from another harness, using the Antigravity CLI in headless mode, or configuring it through supported customization and extension mechanisms … —is permitted"*. The **[Antigravity FAQ](https://antigravity.google/docs/faq)** says the same.

That is exactly what this gateway does: it runs your unmodified `agy` over the [Agent Client Protocol](https://antigravity.google/docs/cli/acp) (`agy acp`) behind a chat UI, and calls `agy -p` in [headless mode](https://antigravity.google/docs/cli/headless) for `/usage`. So it can be used with a **personal Google account (free, Google AI Pro or Google AI Ultra)** as well as with a `GEMINI_API_KEY`, Gemini Enterprise or Gemini Enterprise Agent Platform credentials.

Clause 6 still forbids three things, and the gateway is built to stay clear of all of them. Keep it that way when you configure or fork it:

- **(a) Using Antigravity entitlements or credentials (such as OAuth tokens) directly inside third-party software outside the official runtime.** The gateway never reads, copies or forwards `agy`'s credentials; `agy` signs itself in.
- **(b) Modifying or bypassing the Antigravity runtime, or repurposing the harness as a raw model proxy for an external agent loop or inference backend.** The gateway launches `agy` unmodified and exposes no model API. Do not wire the Webhook / HTTP API into another agent as its model backend.
- **(c) Sharing, pooling or reselling individual entitlements across multiple users.** On a personal account, keep `ALLOWED_SENDERS`, pairings and group access to yourself.

> [!WARNING]
> Per the updated terms, violations *"may result in suspension of your Antigravity access with an appeal path for re-enablement. This will have no impact on your broader Google account."* If you use Antigravity through Gemini Enterprise, a Google Workspace subscription or an API key in Gemini for business, the terms your administrator accepted apply instead.

### If you use a Gemini API key

The **[Gemini API Additional Terms of Service](https://ai.google.dev/gemini-api/terms)** apply, including: you must be 18 or older; you may only use the service in available regions; Google AI Studio and the Gemini API are for professional or business purposes, not consumer use; the **[Generative AI Prohibited Use Policy](https://policies.google.com/terms/generative-ai/use-policy)** applies; and for agentic services *"you will not automatically bypass any requests for human confirmation"*. For that reason:

- Keep `APPROVAL_MODE=interactive` (or `sandbox`). `APPROVAL_MODE=auto` and `/yolo` start `agy` with `--dangerously-skip-permissions`, which auto-approves every tool call.
- On unpaid quota, Google may use your prompts and responses to improve its products, and human reviewers may read them. Do not send sensitive, confidential or personal data.

### Your data

> [!NOTE]
> Everything you send through any chat channel reaches Google as a prompt. The Antigravity terms say Google records your interactions, that human reviewers may read them, and that you should not submit confidential information. The chat platforms you connect also see and store the messages under their own policies.

### One opt-in feature to know about

> [!WARNING]
> `ANTIGRAVITY_LS_ADDRESS` + `ANTIGRAVITY_CSRF_TOKEN` (not in `.env.example`; off unless **both** are set) make the gateway post session titles and tags to the local Antigravity app's `ConversationService/UpdateConversation` endpoint, so gateway sessions are grouped in its sidebar. This is not a documented public interface. **For the strictest compliance, leave both unset.**

### Chat platform terms

Each platform you connect has its own terms, developer policies, bot and automation rules, rate limits and content rules, and you must follow all of them. That includes Apple (iMessage) and Photon, Telegram, Discord, Slack, Feishu/Lark, DingTalk, QQ, WeChat (Weixin, via Tencent's iLink Bot API), WeCom, LINE, WhatsApp (Meta), Microsoft Teams, Google Chat, Matrix homeservers, Mattermost, Zulip, Rocket.Chat, Signal and IRC networks.

### Responsibility and warranty

- You are solely responsible for complying with the Google terms above and with every chat platform's terms. **Any account suspension, ban, quota loss, charge, data loss or other consequence of a violation is your own responsibility.**
- This software is provided under the [MIT License](LICENSE), **"AS IS", without warranty of any kind**. The authors and contributors are not liable for any claim or damage arising from its use.
- This section is not legal advice. Terms change: read the current versions yourself before and while you use this project.

</details>

<details>
<summary><b>Terms and policies this section is based on</b> (read 2026-12-02)</summary>

- Google Antigravity Additional Terms of Service: <https://antigravity.google/terms>
- Google Antigravity FAQ: <https://antigravity.google/docs/faq>
- Google Antigravity, Other editors (ACP): <https://antigravity.google/docs/ide/extensions/acp/>
- Google Terms of Service: <https://policies.google.com/terms>
- Generative AI Prohibited Use Policy: <https://policies.google.com/terms/generative-ai/use-policy>
- Gemini API Additional Terms of Service: <https://ai.google.dev/gemini-api/terms>

</details>

---

## ✨ Why

`agy` is great at the keyboard. Antigravity Gateway lets you keep using your own agent when you walk away:

- 📱 **Ask from your phone.** Send a message in iMessage, Telegram or Feishu; your agent works on your machine and replies in the same chat.
- ✅ **Approve tools remotely.** Permission prompts are forwarded to chat. Tap the native buttons on Telegram and Discord, or reply `/approve` or `/deny` anywhere.
- 🧭 **Stay in control of long turns.** A live progress card, `/stop`, `/steer`, a busy queue and stall alerts.
- ⏰ **Automate.** Recurring `/loop` prompts (intervals, daily times or 5-field cron) and zero-token `/remind` pushes that survive restarts.
- 🔒 **Safe by default.** Fail-closed allowlists with 8-character DM pairing, loopback-only listeners, and channel secrets stripped from the agent's environment.

<p align="center">
  <img src="docs/assets/chat-workflow.webp" width="100%" alt="Mobile chat and remote approval workflow" />
</p>

---

## 🧩 How it works

<p align="center">
  <img src="docs/assets/architecture.webp" width="100%" alt="Antigravity Gateway System Architecture" />
</p>

<details>
<summary>Text version (Mermaid)</summary>

```mermaid
flowchart LR
    subgraph Chat["💬 Your chat apps"]
        A["15 outbound channels<br/>iMessage · Telegram · Discord · Slack<br/>Feishu · DingTalk · QQ · Matrix · …<br/><i>no inbound ports</i>"]
        B["6 callback channels<br/>Webhook · WeCom · LINE · WhatsApp<br/>Teams · Google Chat<br/><i>127.0.0.1 by default</i>"]
    end

    subgraph Local["🖥️ Your machine"]
        subgraph GW["🪐 Antigravity Gateway"]
            H["MultiChannelHub<br/>&lt;channel&gt;::&lt;chatId&gt; · fault isolation"]
            R["GatewayRouter + TurnExecutor<br/>auth & pairing · approvals<br/>busy queue / steer · commands"]
            S["Store · Scheduler · Health<br/>state.json · /loop /remind · :18790"]
        end
        ACP["agy acp · unmodified<br/>(ACP v1 over stdio)"]
        USE["agy -p /usage<br/>(headless quota check)"]
    end

    G["☁️ Google Antigravity<br/><i>agy signs itself in<br/>the gateway never touches tokens</i>"]

    A <--> H
    B <--> H
    H <--> R
    R <--> S
    R <-->|prompts · tool calls · media| ACP
    R -.-> USE
    ACP <--> G
    USE -.-> G
```

</details>

Each enabled channel feeds one shared router, so every platform gets the same auth, approvals, commands and session handling. If one channel fails, the others keep running.

---

<a id="channels"></a>
<a id="supported-channels--支持通道一览"></a>

## 📡 Supported channels

A channel turns on automatically once its credentials are in `.env`. Run any combination at the same time.

| Platform | Key | Connection | Needs inbound port? |
| :--- | :--- | :--- | :---: |
| 📱 **iMessage / SMS / RCS** (Photon) | `photon` | Spectrum gRPC over TLS (`spectrum-ts`) | No |
| ✈️ **Telegram** | `telegram` | Bot API long polling | No |
| 🎮 **Discord** | `discord` | Gateway WebSocket (`discord.js`) | No |
| 💼 **Slack** | `slack` | Socket Mode (`@slack/bolt`) | No |
| 🪶 **Feishu / Lark** | `feishu` | Official WSClient long connection | No |
| 🔔 **DingTalk** | `dingtalk` | Stream Mode WebSocket | No |
| 🐧 **QQ via OneBot v11** (NapCat / LLOneBot / Lagrange) | `onebot` | Forward WebSocket | No |
| 🤖 **QQ Official Bot** | `qqbot` | OpenAPI v2 WebSocket gateway | No |
| 🧩 **Matrix** (Element, Beeper, Synapse) | `matrix` | `/sync` long polling | No |
| 💬 **Mattermost** | `mattermost` | WebSocket + REST v4 | No |
| 🖥️ **IRC** | `irc` | TCP/TLS client | No |
| 💬 **Zulip** | `zulip` | Real-time events long polling | No |
| 🚀 **Rocket.Chat** | `rocketchat` | DDP WebSocket + REST | No |
| 🔒 **Signal** (signal-cli-rest-api) | `signal` | WebSocket, polling fallback | No |
| 💚 **WeChat (personal)** via Tencent iLink Bot API, DMs only (not WeCom) | `weixin` | iLink `getupdates` long polling + AES-128-ECB CDN media | No |
| 🔗 **Generic Webhook / HTTP API** | `webhook` | `POST /v1/messages`, SSE `/v1/events` | Loopback `:18791` |
| 🏢 **WeCom** (self-built app) | `wecom` | Encrypted callback + REST push | Loopback `:18792` |
| 🟢 **LINE** | `line` | Messaging API webhook | Loopback `:18793` |
| 📗 **WhatsApp Cloud API** | `whatsapp` | Graph API webhook | Loopback `:18794` |
| 🟣 **Microsoft Teams** | `teams` | Bot Framework / outgoing webhook | Loopback `:18795` |
| 🔵 **Google Chat** | `googlechat` | Chat app events / incoming webhook | Loopback `:18796` |

Only 5 channels use an SDK (`spectrum-ts`, `discord.js`, `@slack/bolt`, `@larksuiteoapi/node-sdk`, `dingtalk-stream`). The other 16 are dependency-free adapters built on Node's own `fetch`, `WebSocket`, `net`/`tls` and `crypto`.

> [!NOTE]
> `weixin` is **personal WeChat**, connected through Tencent's iLink Bot API (the same backend as Tencent's official `openclaw-weixin` plugin). Run `agygw weixin-login --save` and scan the QR code with WeChat. It handles **direct messages only**: an iLink bot account does not receive ordinary group messages. For a company WeChat (企业微信) app, use `wecom` instead.

> [!TIP]
> New to this? **Telegram is the quickest start**: one bot token, no public domain. Setup for every platform is in **[docs/QUICKSTART.md](docs/QUICKSTART.md)**.

---

<a id="quick-start"></a>

## 🚀 Quick start

**You need:** Node.js **22+** (24 recommended), `npm` (`pnpm` via `corepack enable pnpm` for source checkouts only), the Antigravity CLI `agy` authenticated (`agy --version`; any sign-in `agy` supports works, or set `AGY_BIN` to its absolute path if it is not on `PATH`; see [compliance](#compliance)), plus credentials for at least one channel.

### 🤖 Let your AI agent deploy it

> [!TIP]
> Using an AI coding agent (Antigravity, Claude Code, Codex, Cursor…)? Copy this prompt into it and it will set up the gateway for you, asking you only for the values it can't know.

```text
Deploy Antigravity Gateway (https://github.com/Relogys/Antigravity-gateway) on this machine for me.

1. Read README.md, especially the "Terms of Service & Compliance" section, and docs/QUICKSTART.md before doing anything. Follow them exactly.
2. Check prerequisites: Node.js 22+ (24 recommended), npm (and pnpm via `corepack enable pnpm` for a source checkout), and the official Antigravity CLI `agy` (`agy --version`, or its full executable path with `AGY_BIN` in `.env`). If `agy` is not signed in, ask me to run `agy` once and sign in myself. Never read, copy or move its credentials.
3. For a source checkout, clone the repo and run `pnpm install && pnpm build && npm link` (or install from the official v0.4.5 release tag and verify with `agygw --help`).
4. Ask me which chat platform to use (suggest Telegram if I'm unsure) and for that platform's credentials. Write them to `.env` in the instance directory only. Never commit `.env` or print secrets back to me.
5. Keep it single-user and safe: set `ALLOWED_SENDERS` (or leave allowlists blank for interactive pairing) so only I can talk to it, keep `APPROVAL_MODE=interactive`, leave all ports bound to 127.0.0.1, and leave `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN` unset.
6. Do not modify `agy`, do not add any model or proxy API, and do not share my account with anyone else.
7. Run `agygw doctor` in the instance directory and fix what it reports. For a source checkout, run `agygw start` and `agygw logs -n 120` from the repo root; for a release install, stay in the instance directory and run `node "$(npm root -g)/antigravity-gateway/dist/index.js"` (PowerShell: `node (Join-Path (npm.cmd root -g) 'antigravity-gateway/dist/index.js')`) in the foreground, because `agygw start` spawns the child process with the package root as its working directory.
8. Tell me how to send my first message and approve the request with `agygw pair`, and (for a source checkout only) ask whether I want autostart (`agygw service install`).
```

### Step 1 — Install `agygw` and confirm with `agygw --help`

**From a release (installer pinned to `v0.4.5`):**

The installer requires a latest stable release newer than `v0.4.4` (`v0.4.4` does not include `agygw`; `--version` only verifies that the latest stable release matches that tag and cannot install older releases). It downloads the release tarball, trying `fastgit.akare.space` first and then falling back to GitHub (`AGYGW_RELEASE_MIRRORS` accepts up to 3 mirror URLs or `off` for GitHub-only), verifies its SHA-256 against the official GitHub Releases asset digest returned by the API, and runs `npm install -g` without modifying `PATH` or starting a service. That verification covers the tarball only, not the installer script itself — download the installer from a release tag (never `main`), read it, and only then run it:

```bash
# macOS / Linux: download from the release tag, inspect, then run
curl -fsSLO https://raw.githubusercontent.com/Relogys/Antigravity-gateway/v0.4.5/scripts/install.sh
less install.sh
bash install.sh --version v0.4.5
```

```powershell
# Windows (PowerShell): download from the release tag, inspect, then run
Invoke-WebRequest https://raw.githubusercontent.com/Relogys/Antigravity-gateway/v0.4.5/scripts/install.ps1 -OutFile install.ps1
notepad .\install.ps1
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Version v0.4.5
```

**From source:**

```bash
git clone https://github.com/Relogys/Antigravity-gateway.git
cd Antigravity-gateway
pnpm install && pnpm build && npm link   # once: compiles dist/ and links agygw into PATH
```

Confirm from any directory:

```bash
agygw --help
```

### Step 2 — Sign in `agy`, configure one channel in your instance directory, and start

For a release install, create and enter an instance directory (`mkdir my-gateway && cd my-gateway`); for a source checkout, **stay in the repo root**.

```bash
agy --version
agy                 # run once interactively to sign in (if not on PATH, use its full path and set AGY_BIN in .env)
agygw init          # interactive wizard: pick a channel, write ./.env (leave allowlists blank for pairing)
agygw doctor        # check Node, agy, channels, allowlist and ports
```

`agygw init`, `agygw doctor` and `agygw pair` read `./.env` from the current directory, whereas `agygw start` always spawns the child process with the package root (`REPO_ROOT`) as its working directory. Start using the matching path for your install:

- **Source checkout (in the repo root):**
  ```bash
  agygw start
  agygw logs -n 120
  ```
- **Release install (in the instance directory, foreground; Ctrl+C to stop, open a second terminal in the same directory for `agygw pair`):**
  ```bash
  # macOS / Linux
  node "$(npm root -g)/antigravity-gateway/dist/index.js"
  ```
  ```powershell
  # Windows (PowerShell)
  node (Join-Path (npm.cmd root -g) 'antigravity-gateway/dist/index.js')
  ```

<details>
<summary>Prefer manual setup (source checkout)?</summary>

```bash
cp .env.example .env      # PowerShell: Copy-Item .env.example .env
# fill in ONE channel in .env
agygw doctor && agygw start
```

For hot reload during development, use `pnpm dev`.
</details>

> [!NOTE]
> If `agy` is not authenticated, the gateway starts but never replies. Run `agy` once in a terminal to sign in, or configure `GEMINI_API_KEY` (which disables `/usage` quota reporting).

### Step 3 — First DM, `agygw pair`, and first reply

1. Send a **direct message** to your bot. With empty allowlists, it registers a pending pairing request (the reply still includes the legacy 8-character code; nothing reaches `agy` yet).
2. In an interactive terminal (TTY) in the **same instance directory**, run:
   ```bash
   agygw pair
   ```
   It lists pending requests as `N) <identity> | expires in Xm` without showing the pairing code. Pick the number and enter `y` or `yes` to approve (Enter cancels; without a TTY it prompts you to use `agygw pair approve <CODE>`).
3. Send a second message to get your first real reply from `agy` (marked read, 👀 while working, 👍 when done / 👎 on error). See the **[end-to-end Telegram walkthrough](docs/QUICKSTART.md#telegram-first-reply)** in `docs/QUICKSTART.md`.

### Choose your channel

All four channels below need **no public domain**:

| Channel | Prepare first | Guide |
| :--- | :--- | :--- |
| **Personal WeChat (`weixin`)** | Run `agygw weixin-login --save` in the instance directory, scan the QR URL with WeChat and confirm (Tencent iLink Bot API, personal WeChat — not WeCom; DMs only, inbound-first). | [WeChat steps](docs/QUICKSTART.md#channel-weixin) |
| **Telegram** | Only a **@BotFather** `/newbot` token; leave allowlists blank for interactive pairing. | [Telegram walkthrough](docs/QUICKSTART.md#telegram-first-reply) |
| **Discord** | Discord Developer Portal Bot token; enable **Message Content Intent**; invite with both `bot` and `applications.commands` scopes plus message permissions (DMs only by default). | [Discord steps](docs/QUICKSTART.md#channel-discord) |
| **iMessage (Photon)** | Spectrum Dashboard **Project ID + Project Secret** and register your Apple handle. **Inbound-first:** send the first message from your Apple device to the project's number. | [Photon steps](docs/QUICKSTART.md#channel-imessage) |

---

## 🎛️ Features

<table>
<tr>
<td width="50%" valign="top">

**Agent control**
- Interactive, sandbox or auto tool approval, switchable per chat
- Native approval buttons on Telegram (inline keyboard) and Discord (button components), with the same allowlist and requester checks as typed commands
- Busy-turn policy: `queue`, `interrupt` or `steer`
- Switch model, effort and ACP mode from chat
- List, resume, title and compact ACP sessions
- Per-channel session groups, working directories and workspace bookmarks (`/cwd @alias`)
- Automatic retry of transient turn failures, and self-healing when an upstream ACP session has expired

</td>
<td width="50%" valign="top">

**Chat experience**
- Native rendering per platform: iMessage styling, Telegram HTML, plain-text cleanup for IRC, LINE, Signal and OneBot
- One live progress card edited in place on Telegram, Discord and Slack
- Images in from Photon, Telegram, Discord, WhatsApp and Matrix, passed to `agy` as attachments
- Bursts of quick messages merged into one prompt
- Long replies split cleanly, code fences kept intact

</td>
</tr>
<tr>
<td valign="top">

**Automation**
- `/loop` recurring prompts: intervals (`30m`, `2h`, `1d`), `daily HH:MM`, or standard 5-field cron
- Scheduled loops run in their own isolated session, so they never touch your chat's history or working directory
- `/remind` one-way pushes that use 0 AI tokens
- `/usage` quota check that uses 0 tokens, with a low-quota warning
- `agygw send` to push a message from scripts
- A GitHub Action to post CI events into your chat

</td>
<td valign="top">

**Operations**
- Daemon CLI with PID lock and graceful stop
- Autostart via launchd, systemd `--user` or Task Scheduler
- `/healthz`, `/readyz`, `/status` and Prometheus `/metrics` endpoints
- Secret-free backup and migration (`agygw export` / `import`)
- Docker image on GHCR (`amd64` + `arm64`)
- Photon heartbeat watchdog that reconnects half-open streams

</td>
</tr>
</table>

---

<a id="commands"></a>

## 💬 Chat commands

Send `/help` in any chat for the full list. Add `-h` to most commands for usage.

**Always available, even mid-turn**

| Command | What it does |
| :--- | :--- |
| `/stop` | Cancel the active turn |
| `/new [title\|--defaults]` · `/reset [--defaults]` | Start a fresh session (optionally titled; `--defaults` clears saved model/effort and restores deployment defaults) |
| `/steer <prompt>` · `/s` | Add guidance to the running turn without cancelling its tools |
| `/queue [prompt\|list\|clear]` · `/q` | Queue a follow-up, list or clear the queue |
| `/busy [queue\|interrupt\|steer]` | Choose what happens to messages sent mid-turn |
| `/approve [once\|session\|always]` · `/deny [reason]` | Answer a pending tool permission (or tap the buttons on Telegram / Discord) |
| `/yolo` | Toggle auto-approval for this chat (admins only in groups) |
| `/progress [auto\|edit\|silence\|off\|keep\|delete]` | Live progress style and whether the card stays |
| `/verbose [off\|brief\|full]` | How detailed progress pulses are |
| `/status` · `/ping` | Session, model, queue and uptime |
| `/channels` | Connection state of every channel |
| `/usage` | Antigravity 5-hour and weekly quota (0 tokens) |
| `/sethome` | Make this chat the recovery home |
| `/reload` | Re-read `.env` and hot-apply supported settings (admins only when `ADMIN_SENDERS` is set or in groups) |
| `/whoami` · `/version` · `/help` | Who you are to the gateway, version, help |

**When idle**

| Command | What it does |
| :--- | :--- |
| `/retry` | Re-run the last prompt in this chat |
| `/model [slug]` · `/effort [low\|medium\|high\|xhigh]` | Show or switch model and reasoning effort |
| `/mode [default\|accept-edits\|auto\|plan]` | ACP session mode |
| `/approvals [auto\|interactive\|sandbox]` | Tool approval policy |
| `/sessions [channel\|all]` · `/groups` | List sessions, summarize channel session groups |
| `/resume <id\|index>` · `/title [name]` | Resume a saved session, rename it |
| `/compact` · `/compress` | Summarize and compact context |
| `/cwd [path\|@alias]` | Change working directory (starts a clean session) |
| `/cwd save <alias> [path]` · `/cwd rm <alias>` · `/cwd list` | Manage workspace bookmarks |
| `/discard` | Drop local session state and queue |
| `/loop [list\|add <dur> <prompt>\|rm\|pause\|resume <id>]` | Interval loops |
| `/loop daily <HH:MM> <prompt>` · `/loop cron "<m h dom mon dow>" <prompt>` | Daily or 5-field cron loops |
| `/remind <dur> <text>` | One-way reminder (0 tokens) |

**iMessage only (Photon)**: `/poll <q> | <a> | <b>` native poll · `/bg [preset|clear|list]` one of 24 backgrounds · `/unsend` retract the last reply (~2 min) · `/card` share contact card.

---

## 🛠️ Admin CLI

```bash
agygw init [--yes] [--channels 1,2]   # setup wizard (alias: agygw setup)
agygw start [--foreground]     # start from a source checkout root (daemon by default)
agygw stop | restart           # graceful, PID-verified
agygw logs -n 200              # tail the gateway log
agygw status                   # live health + store summary
agygw doctor [--json] [--probe-acp]   # check Node, agy and every channel
agygw usage                    # 0-token quota check
agygw send --channel telegram --to <chatId> "Hi"
agygw weixin-login [--save]    # personal WeChat QR login (prints or saves WEIXIN_*)

agygw pair                     # interactive TTY pairing menu (N) <identity> | expires in Xm)
agygw pair list | clear
agygw pair approve <CODE>      # non-TTY / script fallback
agygw pair revoke telegram:<userId>

agygw export [--out <file>] [--include-auth]
agygw import <file> [--dry-run] [--overwrite] [--include-auth] [--remap-cwd <from>=<to>]

agygw service install | uninstall | status   # source checkout only
agygw service print --platform darwin|linux  # preview the unit file
```

Both `agygw` and `antigravity-gateway` point to `dist/cli.js`; the source scripts `pnpm cli`, `pnpm setup` and `pnpm dev` remain available, and `agygw setup` is an alias for `agygw init`.

`export` writes a versioned JSON bundle of sessions, scheduled loops and workspace bookmarks. It never includes `.env`, and leaves out allowlists and pairings unless you pass `--include-auth`. `--remap-cwd` rewrites paths when you move between machines or operating systems.

---

<a id="configuration"></a>

## ⚙️ Configuration

Everything lives in `.env`. **[`.env.example`](.env.example) is the full, commented reference.** Leave a value blank to turn that feature or channel off.

### Core settings

```env
# Who may talk to the agent. Photon: E.164 numbers or Apple ID emails.
# Other channels: "<channel>:<userId>", e.g. telegram:123456789
ALLOWED_SENDERS=
ADMIN_SENDERS=                 # may approve others' requests and /yolo in groups
ALLOW_GROUPS=false
GROUP_MENTION_PATTERNS=@agy,@antigravity

AGY_BIN=agy
DEFAULT_CWD=.                  # per channel: TELEGRAM_CWD=, PHOTON_CWD=, ...
WORKSPACE_ALIASES=             # e.g. api=/srv/api,web=/srv/web  ->  /cwd @api
APPROVAL_MODE=interactive      # interactive | sandbox | auto
DEFAULT_MODEL=
DEFAULT_EFFORT=
GEMINI_API_KEY=                # optional; disables /usage reporting
AGY_PASSTHROUGH_ENV=           # stripped env var names to pass to agy anyway

OUTBOUND_MEDIA_ALLOW_TYPES=    # image,audio,voice,video,file | none (blank = channel's safe categories)
OUTBOUND_MEDIA_ALLOW_EXTENSIONS= # e.g. .jpg,.png,.pdf or * (blank = built-in safe allowlist, fails closed)
CONFIG_WATCH_ENV=false         # true watches .env for hot-reload (/reload is always available)
CONFIG_WATCH_DEBOUNCE_MS=500   # 100–30000 ms debounce for CONFIG_WATCH_ENV

DATA_DIR=./data
LOG_DIR=
LOG_LEVEL=info
```

Empty allowlists everywhere mean **deny all**; DMs trigger a pairing request instead. New inbound attachments are cached in `<DATA_DIR>/inbound-media` and retained for **24 hours** (pruned at startup and daily, while `<DATA_DIR>/media` stays untouched for outbound sends).

<details>
<summary><b>Channel credentials</b> (what turns each channel on)</summary>

| Channel | Required | Useful optional |
| :--- | :--- | :--- |
| `photon` | `SPECTRUM_PROJECT_ID`, `SPECTRUM_PROJECT_SECRET` | `PHOTON_READ_RECEIPTS`, `PHOTON_REACTIONS`, `PHOTON_MAX_CHUNK_CHARS=1600`, `PHOTON_HEARTBEAT_TIMEOUT_MS`, `PHOTON_PROBE_SPACE_ID` |
| `telegram` | `TELEGRAM_BOT_TOKEN` | `TELEGRAM_ALLOWED_USERS`, `TELEGRAM_POLL_TIMEOUT_SEC` |
| `discord` | `DISCORD_BOT_TOKEN` | `DISCORD_ALLOWED_USERS`, `DISCORD_ALLOW_GUILDS`, `DISCORD_SLASH_COMMANDS`, `DISCORD_COMMAND_GUILD_IDS` |
| `slack` | `SLACK_BOT_TOKEN` (`xoxb-`), `SLACK_APP_TOKEN` (`xapp-`) | `SLACK_ALLOWED_USERS` |
| `feishu` | `FEISHU_APP_ID`, `FEISHU_APP_SECRET` | `FEISHU_DOMAIN=feishu\|lark`, `FEISHU_ALLOWED_USERS` |
| `dingtalk` | `DINGTALK_CLIENT_ID`, `DINGTALK_CLIENT_SECRET` | `DINGTALK_ALLOWED_USERS` |
| `onebot` | `ONEBOT_WS_URL` | `ONEBOT_ACCESS_TOKEN`, `ONEBOT_SELF_ID`, `ONEBOT_ALLOWED_USERS` |
| `qqbot` | `QQBOT_APP_ID`, `QQBOT_CLIENT_SECRET` | `QQBOT_SANDBOX`, `QQBOT_ALLOWED_USERS` |
| `wecom` | `WECOM_CORP_ID`, `WECOM_AGENT_ID`, `WECOM_SECRET` | `WECOM_TOKEN`, `WECOM_ENCODING_AES_KEY`, `WECOM_HOST`, `WECOM_PORT` |
| `matrix` | `MATRIX_HOMESERVER_URL`, `MATRIX_ACCESS_TOKEN` | `MATRIX_USER_ID`, `MATRIX_ALLOWED_USERS` |
| `mattermost` | `MATTERMOST_BASE_URL`, `MATTERMOST_BOT_TOKEN` | `MATTERMOST_ALLOWED_USERS` |
| `line` | `LINE_CHANNEL_ACCESS_TOKEN`, `LINE_CHANNEL_SECRET` | `LINE_HOST`, `LINE_PORT` |
| `irc` | `IRC_HOST`, `IRC_CHANNELS` | `IRC_PORT=6697`, `IRC_TLS`, `IRC_NICK`, `IRC_PASSWORD` |
| `whatsapp` | `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID` | `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_WEBHOOK_*` |
| `zulip` | `ZULIP_SITE`, `ZULIP_BOT_EMAIL`, `ZULIP_API_KEY` | `ZULIP_STREAMS`, `ZULIP_REQUIRE_MENTION` |
| `rocketchat` | `ROCKETCHAT_URL`, `ROCKETCHAT_USER_ID`, `ROCKETCHAT_AUTH_TOKEN` | `ROCKETCHAT_REQUIRE_MENTION` |
| `signal` | `SIGNAL_API_URL`, `SIGNAL_ACCOUNT` | `SIGNAL_POLL_INTERVAL_MS` |
| `teams` | `TEAMS_WEBHOOK_SECRET`, **or** `TEAMS_APP_ID` + `TEAMS_APP_PASSWORD`, **or** `TEAMS_INCOMING_WEBHOOK_URL` | `TEAMS_TENANT_ID`, `TEAMS_WEBHOOK_*` |
| `googlechat` | any of `GOOGLECHAT_WEBHOOK_URL`, `GOOGLECHAT_ACCESS_TOKEN`, `GOOGLECHAT_VERIFICATION_TOKEN` | `GOOGLECHAT_AUDIENCE` (recommended), `GOOGLECHAT_WEBHOOK_*` |
| `weixin` | `WEIXIN_BOT_TOKEN` (from `agygw weixin-login`) | `WEIXIN_ACCOUNT_ID`, `WEIXIN_ALLOWED_USERS`, `WEIXIN_BASE_URL`, `WEIXIN_CDN_BASE_URL`, `WEIXIN_CHANNEL_VERSION` |
| `webhook` | `WEBHOOK_ENABLED=true` | `WEBHOOK_TOKEN`, `WEBHOOK_SECRET`, `WEBHOOK_CALLBACK_URL`, `WEBHOOK_FIXED_SENDER`, `WEBHOOK_REPLAY_WINDOW_SEC`, `WEBHOOK_REQUIRE_TIMESTAMP` |

Every channel also accepts `<CHANNEL>_ALLOWED_USERS`, merged with `ALLOWED_SENDERS` and paired senders.

**Photon tips:** register the handle you send from under *Photon Dashboard → Users* (check the exact identifier at `https://debug.photon.codes`). On shared iMessage pools, send the **first** message from your Apple device to the project's number, or replies fail with `Target not allowed for this project`.
</details>

<details>
<summary><b>Long turns & progress</b></summary>

```env
TOOL_PROGRESS_MODE=auto            # auto | edit | silence | off
TOOL_PROGRESS_KEEP=false           # true keeps a summary card after the reply
TOOL_PROGRESS_EDIT_INTERVAL_MS=1500
PROGRESS_SILENCE_MS=120000         # pulse after this much silence (0 = off)
SESSION_STALL_TIMEOUT_MS=300000    # warn once when a turn stalls
TURN_MAX_RETRIES=2                 # retries for transient ACP failures
INGRESS_DEBOUNCE_MS=350            # merge rapid-fire bubbles
AUTO_BOOTSTRAP_CHANNEL_SESSION=true
QUOTA_WARN_THRESHOLD=15            # % of 5-hour quota left
```

`auto` edits one card in place where the platform allows it, and uses short pulses on iMessage to stay under Apple's 5-edit limit.
</details>

<details>
<summary><b>Health, metrics & local ports</b></summary>

```env
HEALTH_ENABLED=false
HEALTH_HOST=127.0.0.1
HEALTH_PORT=18790
HEALTH_TOKEN=          # Bearer token for /status and /metrics; set it if you bind beyond loopback
```

| Endpoint | Meaning |
| :--- | :--- |
| `GET /healthz` | Liveness: `200` while at least one channel is connected |
| `GET /readyz` | Readiness: `200` only when every configured channel is connected |
| `GET /status` | Full diagnostics per channel, errors redacted |
| `GET /metrics` | Prometheus text format, bounded cardinality, no sender or chat IDs |

| Port | Used by |
| :--- | :--- |
| `18790` | Health server |
| `18791`–`18796` | `webhook`, `wecom`, `line`, `whatsapp`, `teams`, `googlechat` callbacks |

All bind to `127.0.0.1` by default. Expose a callback only through your own TLS reverse proxy or tunnel, and only when that platform requires it.
</details>

<details>
<summary><b>Webhook / HTTP API</b></summary>

```bash
curl -X POST http://127.0.0.1:18791/v1/messages \
  -H "Authorization: Bearer $WEBHOOK_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"chatId":"ops","text":"summarize the git log for today","wait":true}'
```

With `"wait": true` you get `{ "ok": true, "messageId": "...", "replies": [...] }` back synchronously. Otherwise subscribe to `GET /v1/events` (SSE) or set `WEBHOOK_CALLBACK_URL`. Requests can be signed with `X-Webhook-Signature: sha256=<hmac>` plus `X-Webhook-Timestamp` and `X-Webhook-Id` for replay protection. The gateway refuses to bind a non-loopback host without a token or secret.

> [!WARNING]
> This endpoint is for your own scripts and tools. Do not use it to offer the agent to other people (see [compliance](#compliance)).

</details>

---

## 📦 Deployment

### Run as a service

```bash
pnpm install && pnpm build && npm link   # once, from a source checkout
agygw service install                    # macOS launchd · Linux systemd --user · Windows Task Scheduler
```

Autostart service installation (`agygw service install`) is **only verified for source checkouts**: `launchd`, `systemd` and Windows Task Scheduler use the package root as `WorkingDirectory` (and `systemd` reads `<repoRoot>/.env`), so a global npm release install would run inside the global package directory instead of your instance directory. Prefer plain scripts? See [`scripts/`](scripts/): `install-launchd.sh`, `install-systemd.sh`, `install-task.ps1`, and the crash-backoff supervisors `start-gateway.sh` / `start-gateway.ps1` (2s→60s backoff, 5 MB log rotation).

### Docker

```bash
cp .env.example .env               # fill in at least one channel
docker compose pull && docker compose up -d     # or: docker compose up -d --build
curl http://127.0.0.1:18790/healthz
docker compose exec gateway agygw pair          # allocates a TTY by default for interactive pairing
```

Image: `ghcr.io/relogys/antigravity-gateway` (`latest` and `vX.Y.Z`, `amd64` + `arm64`), with `/usr/local/bin/agygw` on `PATH`. It runs as non-root, reads `.env` read-only, keeps state in `./data`, and publishes only `127.0.0.1:18790`. `agy` isn't bundled: mount your own `agy` binary and its config directory so `agy` signs in and reads its own credentials inside the container (the gateway never touches them), or set your own `GEMINI_API_KEY`. On Linux, run `mkdir -p data && sudo chown -R 1000:1000 data` first. Details in the [Docker guide](docs/QUICKSTART.md#4-docker--容器部署).

### Notify from GitHub Actions

```yaml
- uses: Relogys/Antigravity-gateway/.github/actions/notify@v0.4.5
  with:
    url: ${{ secrets.GATEWAY_WEBHOOK_URL }}
    secret: ${{ secrets.GATEWAY_WEBHOOK_SECRET }}
    chat-id: ops-alerts
    text: "Deployed ${{ github.ref_name }}"
```

---

<a id="security"></a>

## 🔐 Security

- **Fail-closed access.** Unknown senders get nothing but a pairing code: 8 unambiguous characters, valid for 1 hour, locked after 5 wrong tries.
- **Group approvals are bound to the requester.** Only the person who triggered a tool call, or an `ADMIN_SENDERS` member, can approve it, whether by command or by button. `/yolo` in groups is admin-only.
- **Clean child environment.** Before spawning `agy acp`, the gateway removes every channel credential family (`TELEGRAM_*`, `SLACK_*`, …) and its own internal settings (allowlists, health and progress settings, `ANTIGRAVITY_*`). Other variables, such as `PATH`, `HOME`, `GEMINI_API_KEY` and Google Cloud settings, still reach `agy`. `AGY_PASSTHROUGH_ENV` opts specific removed keys back in.
- **Verified callbacks.** Webhook (Bearer + HMAC + anti-replay), Google Chat (RS256 OIDC via `GOOGLECHAT_AUDIENCE`), WeCom (WXBizMsgCrypt), LINE, WhatsApp and Teams signatures are checked before dispatch. Authorization headers are parsed in linear time.
- **No leaks into chat.** `file:///` IDE paths are stripped on every channel, outbound `MEDIA:` refuses `.env*`, `.ssh` and private keys, and health errors are redacted.
- **Durable state.** Cross-process store lock, `.bak` rollback and corrupt-file quarantine.
- **CI checks.** CodeQL, a dependency audit and `pnpm audit:secrets` on every push.

<p align="center">
  <img src="docs/assets/security-ops.webp" width="100%" alt="Security and automation overview" />
</p>

Found a vulnerability? Please follow [SECURITY.md](SECURITY.md) rather than opening a public issue.

---

## 🧱 Add your own channel

Create `src/channels/<name>.ts`, extend [`BaseChannelAdapter`](src/channels/base.ts), export `createAdapter(config)`, and add its config block in [`src/config.ts`](src/config.ts):

```ts
import type { GatewayConfig } from "../config.js";
import { BaseChannelAdapter, type InboundHandler } from "./base.js";
import type { ChannelAdapter, OutboundMessage } from "../types.js";

export class MyChatAdapter extends BaseChannelAdapter {
  readonly name = "my-chat";

  async start(onMessage: InboundHandler): Promise<void> {
    this.handler = onMessage;
    this.setConnected(true);
    // call `await this.emit({ ... })` with the raw chatId and senderId
  }

  async stop(): Promise<void> {
    this.setConnected(false);
  }

  async sendMessage(msg: OutboundMessage) {
    this.noteOutbound();
    return { messageId: "outbound-id" };
  }
}

export function createAdapter(config: GatewayConfig): ChannelAdapter {
  return new MyChatAdapter();
}
```

Optional hooks (`sendTyping`, `markRead`, `react`, `editMessage`, `deleteMessage`) are detected automatically. Implement `editMessage` and `deleteMessage` to get the live progress card.

---

## 🧪 Development

```bash
pnpm install
pnpm dev            # run from source with tsx
pnpm typecheck
pnpm test           # vitest, 59 test files
pnpm probe:acp      # smoke-test the agy ACP connection
pnpm audit:secrets
```

CI runs on Ubuntu (Node 22 and 24), macOS (Apple Silicon, Node 24), Windows (Node 24) and a Docker build. Pull requests that only touch Markdown or `LICENSE` skip the heavy matrix but still report their required checks. Tagging `vX.Y.Z` publishes the GHCR image and a GitHub Release with the npm tarball and `SHA256SUMS.txt`.

<details>
<summary>Project layout</summary>

```
src/
├── acp/           # agy acp client, sessions, permissions, quota
├── channels/      # 21 adapters + hub, registry, formatting, media
├── gateway/       # router, turn executor, burst coalescing, progress, scheduler, store
│   └── commands/  # session, system, loop and Photon slash commands
├── photon/        # iMessage adapter, formatting, staleness probe
├── backup.ts      # export / import bundles
├── cli.ts         # admin CLI (start/stop/doctor/pair/export/service/…)
├── wizard.ts      # pnpm setup onboarding
├── health.ts      # /healthz /readyz /status /metrics
└── index.ts       # entry point
scripts/           # installers, service installers, supervisors, audits
docs/QUICKSTART.md # per-platform setup and troubleshooting
```
</details>

---

## 📚 More

- [docs/QUICKSTART.md](docs/QUICKSTART.md): credentials for each platform, Docker, daily operations and troubleshooting
- [CHANGELOG.md](CHANGELOG.md): what changed in each release
- [SECURITY.md](SECURITY.md): reporting vulnerabilities
- [CONTRIBUTING.md](CONTRIBUTING.md): how to contribute, and the compliance rules every pull request must keep

## 📄 License

[MIT](LICENSE) © Relogys. Provided "AS IS", without warranty of any kind.

<sub>Antigravity Gateway is an independent open-source project and is not affiliated with, sponsored by or endorsed by Google. See [Terms of Service & Compliance](#compliance).</sub>

<p align="center"><img src="https://count.getloli.com/get/@Relogys-Antigravity-gateway?theme=miku" alt="Visitor count" /></p>
