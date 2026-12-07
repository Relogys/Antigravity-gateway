# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- `agygw import --dry-run` no longer creates `DATA_DIR` or quarantines/restores state files. It reads the primary `state.json` only: a missing directory with no backup is treated as empty, and a backup-only, corrupt, or inaccessible state fails with an actionable message instead of being counted as empty.
- `agygw pair` and its `list`, `approve`, `revoke`, and `clear` subcommands now display help for `--help` or `-h` without accessing pairing state.
- `agygw service install|uninstall|status|print` with `--help` or `-h` now print usage and exit 0 without invoking the native service helper or writing service files.
- `agygw logs --help` and `agygw logs -h` now print usage without reading the log. `agygw logs` rejects unknown options, malformed or duplicate `-n`/`--lines`/`--tail` values (such as `-n 1garbage`) with usage on stderr and exit code 1, instead of silently printing a different number of lines.
- `agygw start`, `agygw stop` and `agygw restart` now print usage for `--help` or `-h` without starting or stopping the gateway.
- `agygw start` and `agygw restart` now launch the gateway in the current instance directory. The gateway reads that instance's `.env` itself; variables set in the caller's environment still take precedence.
- `agygw doctor --help` and `agygw doctor -h` now print usage without running diagnostics.
- `agygw logs` no longer drops a complete line when the 1 MiB read window starts immediately after a newline.

### Documentation

- **Synchronized all five READMEs with v0.4.5 and `docs/QUICKSTART.md`**: switched CLI examples to `agygw`, projected the three-step install-to-first-reply flow (source daemon vs. release foreground startup, interactive `agygw pair`, and the channel comparison table), documented `/reload`, `/new --defaults`, `.env` hot-reload, outbound media policy and 24-hour inbound media retention, noted that `agygw service install` is verified for source checkouts only, and updated the test file count to 59.

## [0.4.5] - 2026-12-05

### Added

- **AGY executable discovery in `agygw init`**: interactive setup can locate `agy` on PATH or in the Windows user install directory, or accept a custom absolute path, including spaces and non-English characters. Setup validates the executable before saving and leaves existing `AGY_BIN` settings unchanged.
- **`agygw` operator CLI and interactive pairing**: run `agygw pair` in the gateway instance to review pending requests from all channels and confirm one without copying a code. Installed packages and the Docker image provide the short command; `antigravity-gateway` and existing pairing subcommands remain compatible.
- New inbound attachments are cached in `<DATA_DIR>/inbound-media` and pruned after 24 hours at startup and daily. Existing files in `<DATA_DIR>/media` are left alone and remain available for outbound sends.
- **`.env` hot-reload with `/reload`**: `ConfigReloader` re-reads `.env`, validates it through the normal schema and then applies only the settings that are safe to change in place (prompts, reply splitting, media policy, access control, routing policies, progress/retry/logging, plus `allowedUsers` on already-enabled channels). Anything frozen into adapters or servers at startup — `AGY_BIN`, credentials and endpoints, channel enable/disable, `DATA_DIR`, `LOG_DIR`, the health server, `AUTO_BOOTSTRAP_CHANNEL_SESSION` — is reported as restart-required instead of being half-applied. A failed parse leaves the live config untouched. `/reload` is always available (`ADMIN_SENDERS`-gated in groups and when admins are configured, like `/yolo`), and `CONFIG_WATCH_ENV=true` additionally watches the file with a debounced `fs.watch`. Real process environment variables keep priority over `.env`, exactly as at startup. New env: `CONFIG_WATCH_ENV` (default `false`) and `CONFIG_WATCH_DEBOUNCE_MS` (100–30000, default `500`). The command is also registered in the Discord picker.
- **Declared channel capabilities and a configurable outbound media policy**: every bundled adapter now declares the outbound media categories its `sendMessage` really implements (`[]` for plain-text channels such as IRC, Signal, Zulip, Teams and Google Chat), and the hub/router resolve that declaration live, so the prompt hint follows the actual surface instead of assuming every channel can attach anything. `OUTBOUND_MEDIA_ALLOW_TYPES` narrows the categories per deployment (`none` disables outbound attachments) and `OUTBOUND_MEDIA_ALLOW_EXTENSIONS` overrides the built-in per-category safe-extension tables (`*` allows any non-sensitive file). Blocked `MEDIA:` directives are stripped from the reply and reported once, and sensitive paths (`.env`, `.ssh`, keys, conversation transcripts) are still rejected first regardless of policy.
- **ACP stale-session self-healing and Windows `cwd` normalization**: JSON-RPC errors are now classified from `code` and nested `data` payloads as well as the message text, so a session that was pruned or expired across a restart (`-32002` / `not_found`) is detected even when the driver phrases it differently. A stale id hit during `/model`, `/effort`, `/mode` or a per-turn config update clears the dead id from `state.json`, saves the requested preference and reports a failure to the user; a fresh session is created on the next turn. `normalizeAcpCwd` maps URL-pathname drive paths (leading-slash drive form, as ACP reports them) back to the native Windows drive path, and normalizes drive-letter casing and UNC roots consistently across the client, the store and the gateway, so the same workspace no longer looks like a different one and re-creates a session each turn.
- **Personal WeChat channel (`weixin`) via the Tencent iLink Bot API**: a dependency-free adapter for personal WeChat that speaks the same backend protocol as Tencent's official `openclaw-weixin` plugin (this is not WeCom). It long-polls `ilink/bot/getupdates` with backoff and persists the `get_updates_buf` sync cursor under `<DATA_DIR>/weixin/`; caches and persists each contact's latest `context_token` and echoes it on every `sendmessage` (retrying once without it on a stale-session response); splits long replies into ~2000-character messages and flattens Markdown to plain text; shows a typing indicator through `getconfig` + `sendtyping`; downloads and AES-128-ECB-decrypts inbound images, files, videos and voice from the C2C CDN into the media directory within the usual 20 MB limit, adding `[Attachment not received: <name> (too large | download failed)]` instead of dropping them; and uploads outbound images, videos and files through `getuploadurl` + AES-128-ECB + CDN. uint64 message ids are parsed losslessly, the bot token is redacted from errors and diagnostics, and senders go through the normal `ALLOWED_SENDERS` / `WEIXIN_ALLOWED_USERS` / pairing path. Direct messages only: an iLink bot identity does not receive ordinary group events, so group-scoped messages are ignored. `/commands` work as typed text; WeChat has no button or slash-menu UI for bots, so none is emulated. New env: `WEIXIN_BOT_TOKEN`, `WEIXIN_ACCOUNT_ID`, `WEIXIN_ALLOWED_USERS`, `WEIXIN_BASE_URL`, `WEIXIN_CDN_BASE_URL`, `WEIXIN_CHANNEL_VERSION`. Protocol references: Tencent `openclaw-weixin` (`docs/protocol.md`) and the Hermes Agent weixin adapter.
- **`pnpm cli weixin-login [--save]`**: QR self-bind login for the `weixin` channel (`get_bot_qrcode` + `get_qrcode_status` long poll, including host redirects, QR refresh on expiry and the phone PIN step). It prints the `WEIXIN_*` lines for `.env`, or writes them to `./.env` with `--save`.
- **Discord native slash commands**: the Discord adapter now registers the gateway's commands (and enabled ACP passthrough commands) as application commands on connect, with descriptions, argument hints and choice lists (`/busy`, `/approve`, `/verbose`, `/progress`, `/effort`, `/mode`, `/approvals`). An invocation is acknowledged with an ephemeral echo and routed as the equivalent typed `/command`, so authorization, group gating and command handling are unchanged. The picker follows the router's effective passthrough allowlist: under the default `ACP_PASSTHROUGH_COMMANDS` (`*`) commands advertised by `agy acp` (`available_commands_update`) are registered as they arrive, while an explicit allowlist exposes only the listed names. Guilds that received commands are remembered in `<DATA_DIR>/discord-command-guilds.json`, so removing a guild id, switching to global registration, or setting `DISCORD_SLASH_COMMANDS=false` clears the old guild commands. New env: `DISCORD_SLASH_COMMANDS` (default `true`; `false` removes the registered commands) and `DISCORD_COMMAND_GUILD_IDS` (instant per-guild registration; clears the global set to avoid duplicates). The bot invite needs the `applications.commands` scope.
- **Discord button pickers for choice commands**: invoking `/busy`, `/approve`, `/verbose`, `/progress`, `/effort`, `/mode` or `/approvals` from the picker without an argument replies with an ephemeral row of buttons (each choice, plus `Current` and `Cancel`); a click closes the picker in place and routes the equivalent `/command choice` through the normal authorization path. Button ids are validated against the declared commands and choices (fail closed), and unknown buttons are now acknowledged instead of showing Discord's "interaction failed".
- **AGY-aware session defaults**: new sessions prefer Gemini 4 Hydrogen with medium effort only when AGY advertises that choice. Otherwise the gateway leaves AGY's defaults in place. `/status` distinguishes settings reported by AGY from choices not yet confirmed; existing sessions are not reconfigured on load. Older chat choices are preserved on upgrade. Use `/new --defaults` to clear a chat's saved model and effort and start a fresh session that follows the deployment settings.

### Changed

- **Official `agygw` installers** require a latest stable release newer than v0.4.4, verify its tarball against the SHA-256 digest from GitHub Releases, and then install it through npm. Downloads try `fastgit.akare.space` first by default and fall back to GitHub; `AGYGW_RELEASE_MIRRORS` replaces the default or can be set to `off` for GitHub only. The installers check that `agygw` is available on PATH without changing PATH or starting a service.
- **Outbound media extension policy fails closed by default**: with `OUTBOUND_MEDIA_ALLOW_EXTENSIONS` unset, extensions outside the built-in per-category allowlist are blocked — including `.json`, `.ts`, `.py`, `.html` and `.log` (unknown extensions are treated as `file`). Operators who need those files can opt in with an explicit extension list or `OUTBOUND_MEDIA_ALLOW_EXTENSIONS=*`; `OUTBOUND_MEDIA_ALLOW_TYPES` still restricts the permitted categories.

### Removed

- **Unimplemented `LOG_FORMAT` daemon logging removed**: the setting was parsed, documented and classified as `/reload` restart-required, but never wired to a file sink, so it did nothing. The dead `RotatingFileLogger` class and its exclusive helpers/tests are gone; CLI `logs`, `tailLogFile` and `redactSecrets` are unchanged. A leftover `LOG_FORMAT` line in an existing `.env` is now ignored through the schema's normal unknown-key stripping, so dotenv files need no edit.

### Fixed

- Pairing approvals, revocations, and pending-code changes made by the CLI are visible to the running gateway without a restart and survive subsequent gateway writes.
- Queued messages retain their sender, quote, reply target, and attachments, including image-only messages.
- **Discord outbound messages no longer ping**: every message the gateway sends sets `allowedMentions: { parse: [] }`, so `@everyone`, `@here`, role or user mentions in agent output are rendered but never notify.
- **Discord attachments that cannot be read are no longer dropped silently**: a failed download or an oversize file adds `[Attachment not received: <name> (too large | download failed)]` to the inbound text, so attachment-only messages still reach the agent (through the normal authorization and group gating) and it can tell the sender.
- `OUTBOUND_MEDIA_ALLOW_TYPES` with an unrecognized category (a typo such as `imgae`) is now rejected at config load instead of silently widening back to "all categories"; the setting narrows a permission, so it fails closed.
- `OUTBOUND_MEDIA_ALLOW_EXTENSIONS=*` no longer defeats `OUTBOUND_MEDIA_ALLOW_TYPES`: an extension override widens which files of an allowed category go out, never which categories are allowed, and extensions no category claims count as `file`.
- An `fs.watch` event without a filename (FSEvents on a write-then-rename) now schedules the debounced `.env` reload instead of being ignored; the reload re-reads and diffs, so a stray event is harmless.
- A webhook that the OS put on a port `fetch` refuses (undici blocks SIP 5060, X11 6000, IRC 6665-6669 and similar) accepted real platform traffic but was unreachable from any in-process `fetch` client. `listenHttpServer` now re-draws an ephemeral port that lands in that set; an explicitly configured port is still honoured as given.
- Discord `start()` resolved before native command registration finished, so a caller could observe a ready adapter whose command picker was not yet synced. It now awaits the sync (still bounded by `readyTimeoutMs`).
- A failed Discord command registration is no longer mistaken for a synced picker: `commandsSynced` and the command-set key are recorded only after the remote call succeeds, so an unchanged command set still re-registers on the next `available_commands_update` instead of being suppressed as "nothing changed". The failure also schedules a background retry with exponential backoff (`stop()` clears it), instead of leaving the picker empty until restart. A failed update after the first successful sync takes the same retry path, because the agent may never advertise commands again.
- `OUTBOUND_MEDIA_ALLOW_TYPES=audio` no longer lets a voice message through on a channel that renders one: `.m4a`/`.caf` are sent as a voice bubble by Photon, so they now require `voice` to be allowed even though `.m4a` is also listed as plain audio. An extension several categories share must satisfy all of them.
- Discord no longer sends a reply reference or reaction for synthetic interaction ids (`int:` button clicks, `slash:` commands), which Discord rejects as invalid snowflakes.
- A session that went stale between turns no longer wedges the chat: a `-32002` / `not_found` failure from a config command (`/model`, `/effort`, `/mode`) clears the dead id from `state.json`, saves the requested preference and reports that the live apply failed; the next turn creates a fresh session with those settings. A per-turn model/effort config failure still recreates and replays the settings immediately.
- Discord command registrations are serialized: an older `commands.set()` finishing after a newer one can no longer overwrite the picker with an obsolete command set or record it as synced; each queued sync registers the latest advertised set, and a superseded one is skipped.
- **Per-chat session mutations are serialized** (`attachSession`, `resetSession`, `/model`, `/effort`, `/mode`, each turn's session preparation and per-turn config application, and stale-session healing all run on one queue; only the prompt itself stays off it). A session replacement can no longer land while a config RPC or turn preparation is in flight, so the captured-id race, repeated re-apply loop and late stale-response handling are gone entirely. Stale-prompt recovery compares the id actually used by the failing prompt, so a replacement that landed during the prompt is reused rather than overwritten. `/stop` that arrives while queued stale-session recovery is waiting now cancels before a replacement session is created or the prompt is retried.
- `OUTBOUND_MEDIA_ALLOW_TYPES` that contains only separators (e.g. `,,,`) is rejected at config load instead of meaning "all categories"; blank/unset still allows all and `none` still disables. A `your-*` placeholder copied from an example file is no longer treated as blank for this key, since that would silently widen the policy to all five categories.
- **Config commands now report what actually happened**: `applied` (sent to the live session), `saved` (no live session; only the persisted preference changed), or `failed` (a live session existed but the apply failed/went stale). `/model`, `/effort` and `/mode` no longer reply "set to …" when the option never reached a live session.
- Discord `start()` shares one absolute `readyTimeoutMs` budget across login, readiness and every queued command registration; each wait is raced against that deadline, an exhausted budget returns immediately, and a timeout is recorded instead of silently claiming readiness. A client discarded after timeout has its listeners removed, so a late `clientReady` cannot reconnect the adapter or sync commands on a dead client; a no-op `error` listener remains so a late socket error cannot crash the process.
- `/reload` no longer claims that startup-frozen settings took effect: `APPROVAL_MODE`, `GROUP_MENTION_PATTERNS`, `ACP_PASSTHROUGH_COMMANDS` and `LOG_LEVEL` are classified as restart-required. In particular, tightening `APPROVAL_MODE` cannot remove `--dangerously-skip-permissions` / `--sandbox` from an already-spawned `agy acp` process, so it must never be reported as an applied security change.
- On Windows, a workspace reached through a URL-pathname drive path (a leading slash before the drive letter, as ACP sessions and some ACP clients report it) is now normalized to the native drive path everywhere — client spawn, session create/load, store persistence and the gateway — so the same directory is no longer treated as a different one and a fresh session is no longer re-created on every turn.

### Documentation

- **Reworked `docs/QUICKSTART.md`**: walks operators step by step from release/source install through `agygw init`, interactive `agygw pair`, and the first reply.

## [0.4.4] - 2026-12-02

### Native ACP Compaction, Slash Passthrough, Rich Chat UX & Windows Hidden Service

- **True native ACP `/compact` (`/compress`) passthrough**: `AgyAcpClient` now advertises `clientCapabilities.session.compaction: {}` and handles `compaction_update` and `compaction_summary_chunk` notifications. `/compact [instructions]` forwards verbatim to `agy acp` (preserving optional instructions and attachments instead of rewriting to a generic summary prompt) and resets `promptInjected` so the next ordinary turn re-injects gateway context cleanly.
- **Native ACP slash-command passthrough & `/swarm` stall exemption**: Unregistered slash commands matching `ACP_PASSTHROUGH_COMMANDS` (or dynamically advertised via `available_commands_update` when passthrough is open/wildcarded; `ACP_PASSTHROUGH_COMMANDS=none` disables all passthrough strictly) forward verbatim to `agy acp` without prepending reply quotes or context headers. Long-running native commands (`/swarm`, `/goal`, `/teamwork`, `/boost`) are exempted from `SESSION_STALL_TIMEOUT_MS` false silence alerts.
- **Single-turn multi-bubble splitting & outbound chat directives**: Added code-fence-safe `splitReplyBubbles` (`REPLY_SPLIT_MODE=marker|paragraph|off`, `REPLY_SPLIT_DELAY_MS`, `REPLY_SPLIT_MAX_BUBBLES`) splitting on `[[split]]` / standalone `---` rules with configurable inter-bubble pacing, plus `parseOutboundDirectives` supporting `[[silent]]`, `[[react:<emoji|alias>]]` (without triggering false `🛑` stop reactions or clobbering reactions after delegated slash turns), and `[[effect:<name>]]` wired directly into `OutboundMessage.effect`.
- **Per-channel prompt-file override & lightweight turn metadata**: Added `PROMPT_FILE` and `<CHANNEL>_PROMPT_FILE` (strict per-channel override over global `PROMPT_FILE`), first-turn `<gateway_context>` injection with compact channel capability hints (`PROMPT_CAPABILITY_HINTS`), and per-turn `[Channel: ... | Group: ... | TZ: ...]` metadata headers (`PROMPT_DYNAMIC_HEADER`, `USER_TIMEZONE`), automatically skipped on native `/` slash commands and loops.
- **`/usage` context window + quota display**: Captures ACP `usage_update` (`used`/`size`) and per-turn token usage; `/usage` now renders both the active session's context window utilization bar / remaining percentage and Antigravity 5h/weekly remaining quota.
- **Photon enhancements & SSRF-hardened `/bg` image backgrounds**: Added opt-in `PHOTON_SURFACE_REACTIONS` for inbound Tapbacks, stickers, and message effects (with outbound loop guard); upgraded `/bg` to accept inbound photo attachments and HTTPS image URLs verified with DNS IPv4/IPv6 private-range checks, manual redirect re-validation, `image/*` enforcement, and streaming byte caps before handing buffers to the transport; added `stream=`/`line=` detail to heartbeat-timeout diagnostics.
- **Expanded safe `MEDIA:` allowlist**: Extended `extractOutboundMedia` with `~/` expansion, `OUTBOUND_MEDIA_ALLOW_DIRS`, `OUTBOUND_MEDIA_ALLOW_BRAIN`, and `realpathSync` symlink-escape checks while strictly blocking `.env`, `.ssh`, private keys, `.system_generated`, and conversation `transcript*.jsonl` files.
- **Windows 11 zero-window hidden Task Scheduler launcher**: Added `scripts/launch-hidden.vbs` (packaged in npm `files` with CRLF `.gitattributes` rules) and updated `scripts/install-task.ps1` to launch via GUI-subsystem `wscript.exe //B //NoLogo` so Windows 11 with Windows Terminal as default host no longer opens a visible console window.

### Documentation

- **README compliance section updated for the revised Antigravity Terms of Service (clause 6, late November 2026)** in all five languages: the gateway runs the unmodified `agy` over ACP and headless `agy -p`, which the new terms explicitly permit, so personal Google accounts (free, Google AI Pro, Google AI Ultra) are now documented as supported. The section still lists the three behaviours clause 6 forbids (credential reuse outside the runtime, raw-model-proxy use, sharing or pooling entitlements) and quotes the new suspension wording (Antigravity access only, with an appeal path). The open clarification-request reference has been removed.
- **Copy-paste deployment prompt for AI coding agents** in every README, plus GitHub alert callouts (`[!NOTE]`, `[!WARNING]`, `[!IMPORTANT]`) for the key compliance and safety notes. Release installer examples now pin `v0.4.4`.
- **New `CONTRIBUTING.md`** with compliance rules for code, plus issue forms (bug, feature) and a pull request template with a compliance checklist. `docs/QUICKSTART.md` now notes that personal Google sign-ins are supported.
- **Shorter README compliance header**: a `[!TIP]` on why the gateway is compliant and a `[!IMPORTANT]` with the three key rules; the full terms, data and responsibility details are folded into a collapsible section. A Moe-Counter visit counter (miku theme) sits at the bottom of each README.
- **README fixes**: the architecture diagram now shows the gateway and `agy` both on your machine, the `agy` → Google Antigravity hop and the headless `agy -p /usage` call, with labels translated in each language; a stray `> </details>` that broke the Webhook / HTTP API section is fixed; `/steer` is described as in-turn guidance that does not cancel running tools; the test file count is updated; the Docker note now says `agy` reads its own credentials from its mounted config directory and the gateway never touches them.
- **Visual assets**: new project logo (transparent rounded corners), a header banner, a mobile chat and approval walkthrough, an architecture diagram and a security and automation overview in `docs/assets/` (WebP, about 380 KB in total), embedded in all five READMEs. The Mermaid diagram is kept as a collapsible text version.

## [0.4.3] - 2026-11-27

### Live Mid-Turn Steering, Intermediate Reply Bubbles & Photon Capability Gating

- **Pre-tool-call intermediate reply bubble flushing**: `TurnExecutor` now flushes buffered assistant text immediately as separate chat bubbles before tool execution begins (controlled by `STREAM_INTERMEDIATE_REPLIES=true` by default), keeping narrative updates clearly separated from final tool-assisted answers.
- **Native ACP in-flight mid-turn steering (`/steer`, `/s`, `/inject`)**: `AgyAcpClient.steer()` and `AgyAgentBackend.steerTurn()` inject follow-up prompts directly into an active turn without cancelling running tools, flushing pending output first. `DEFAULT_BUSY_MODE` now defaults to `steer` (`queue` and `interrupt` remain configurable via `DEFAULT_BUSY_MODE` and `/busy`), with automatic fallback to cancel-and-redirect when a backend does not support in-flight steering.
- **Photon native command gating & context-aware `/help`**: Added `PHOTON_NATIVE_COMMANDS` (`all` | `none` | comma-separated subset of `poll,bg,unsend,card`), automatic runtime detection of unsupported Photon/Spectrum backend errors (`UNIMPLEMENTED`, shared-mode / plan restrictions) with clean guidance, and channel/capability-aware `/help` formatting that hides unavailable Photon commands.
- **Windows service & supervisor hardening**: Updated `scripts/install-task.ps1` for non-admin current-user Task Scheduler registration and fixed PowerShell 5.1 stderr handling and `.clean_shutdown` exit coordination in `scripts/start-gateway.ps1`.

## [0.4.2] - 2026-11-26

### Interactive UX, Modularity & Zero High Prod Advisories

- **Native interactive tool-approval buttons (Telegram & Discord)**: `GatewayRouter.notifyPermission()` now attaches `OutboundActionButton[]` (`✅ Allow Once`, `🔓 Allow Session`, `⭐ Always`, `🛑 Deny`) alongside the plain-text command fallback. `TelegramChannelAdapter` renders a 2-column `inline_keyboard` and handles `callback_query` updates (with immediate `answerCallbackQuery` acknowledgement and deduplication); `DiscordChannelAdapter` renders native ActionRow button components and handles `interactionCreate` button taps. Button clicks flow through the exact same fail-closed allowlist and requester-bound group permission checks as typed `/approve` / `/deny` commands.
- **Modular `TurnExecutor` extraction**: Extracted turn execution, typing keep-alive, live progress cards, silence/stall watchdogs, isolated scheduled-loop execution, and outbound reply assembly into `src/gateway/turn-executor.ts`, shrinking `src/gateway/router.ts` by ~370 lines for clearer ownership and testability.
- **Zero high production dependency advisories**: Upgraded `zod` from `3.25.76` to `^4.6.7` (supported by `@agentclientprotocol/sdk`), resolving `GHSA-mrhx-c7xc-m3w5` so `pnpm audit --prod --audit-level=high` exits `0` cleanly.

## [0.4.1] - 2026-11-26

### Security (Zero CodeQL High Alerts)

- **Eliminated polynomial ReDoS in HTTP Authorization parsers**: Replaced backtracking `/^(Bearer|HMAC)\s+(.+)$/i` regexes across `HealthServer`, `Webhook`, `Microsoft Teams`, and `Google Chat` with a shared linear-time `O(n)` `extractAuthSchemeToken()` helper in `src/channels/utils.ts` (resolves CodeQL `#1`, `#2`, `#3`, `#11`).
- **Bounded remote QQBot heartbeat intervals**: Enforced strict `[1s, 300s]` finite bounds on remote `heartbeat_interval` frames in `src/channels/qqbot.ts` so hostile or overflowed server intervals cannot cause 32-bit `setInterval` timer exhaustion (resolves CodeQL `#4`).
- **Hardened secret-audit placeholder domain checks**: Replaced `.includes("example.com")` / `.includes("example.org")` substring checks in `scripts/audit-secrets.mjs` with exact RFC 2606 parsed URL hostname / email domain matching so lookalike hosts like `https://example.com.attacker.net` can never bypass leak scanning (resolves CodeQL `#8`, `#9`, `#10`).
- **Clean startup log taint isolation**: Logged the OS-bound socket address from `HealthServer.getBoundAddress()` and explicit approval mode label constants in `src/index.ts` instead of raw environment-derived fields (resolves CodeQL `#6`, `#7`).
- **Docs-only CI matrix fix**: Incorporated PR `#9` so `Node 22` and `Node 24` status checks always report cleanly on Markdown-only PRs.

## [0.4.0] - 2026-11-26

### Session Reliability & Real-World Gateway Hardening

- **Stale ACP session self-healing**: `AgyAgentBackend` now automatically detects pruned or expired upstream ACP sessions (`session not found` / `unknown session` / `-32002`) during `loadSession` and pre-stream `prompt`, seamlessly creating a fresh session (re-applying saved model/effort/mode) instead of wedging the chat after restarts or idle evictions.
- **Isolated cron/loop execution**: Scheduled `/loop` prompts now run under an isolated per-job backend session key and release their ephemeral session on completion — preventing background schedules from clobbering, resetting, or polluting interactive conversation history or `cwd` in `state.json`.
- **Zero leaked typing/progress timers on shutdown**: `GatewayRouter.stop()` now drains all active typing indicators and progress polling handles cleanly during shutdown.

### Agent Harness Power Features

- **Full 5-field cron & daily schedules**: Upgraded `LoopScheduler` to support full standard 5-field cron expressions (`*`, `*/n`, ranges `1-5`, lists, stepped ranges, Sunday `0`/`7`, Vixie DOM/DOW semantics) alongside `HH:MM`, and exposed `/loop daily <HH:MM> <prompt>` and `/loop cron "<expr>" <prompt>` in chat.
- **Mobile-friendly workspace bookmarks (`/cwd @alias`)**: Added `WORKSPACE_ALIASES` env support plus persistent `/cwd save <alias> [path]`, `/cwd rm <alias>`, `/cwd list`, and one-tap `/cwd @<alias>` switching.
- **Portable secret-free backup & migration (`pnpm cli export` / `import`)**: Versioned JSON bundle for sessions, scheduled loops, and workspace bookmarks (excluding `.env` and auth lists by default), with `--dry-run` preview and `--remap-cwd <from>=<to>` cross-OS path rewriting.

### Observability, Diagnostics & Zero-Friction Installers

- **Prometheus `/metrics` endpoint & structured JSON logging**: `HealthServer` now exposes bounded-cardinality Prometheus metrics at `GET /metrics` (no sender/chat IDs; respects `HEALTH_TOKEN`), and `RotatingFileLogger` supports `LOG_FORMAT=json` with recursive secret redaction.
- **Actionable `pnpm cli doctor`**: Displays redacted Zod field-level `.env` validation errors, honors `HEALTH_TOKEN`, flags unauthenticated non-loopback health bindings, inspects PID identity & native OS service status, and adds `--json` output plus opt-in `--probe-acp` live handshake checks.
- **Checksum-verified one-line installers & smart docs-only CI**: Added `scripts/install.sh` (macOS/Linux) and `scripts/install.ps1` (Windows) verifying `SHA256SUMS.txt` against GitHub Releases, optional npm `--provenance` publishing in `release.yml`, `@types/node` major-version Dependabot pin, and a fast `changes` gate in `ci.yml` so Markdown/LICENSE-only PRs skip heavy multi-OS/Docker matrices while keeping secret scanning active.

## [0.3.0] - 2026-11-26

### Cross-Platform Support (macOS / Linux / Windows)

- **macOS (`launchd`) & Apple Silicon first-class support**: Added native `launchd` LaunchAgent generation (`~/Library/LaunchAgents/com.antigravity.gateway.plist`) with Homebrew `/opt/homebrew/bin` + `/usr/local/bin` PATH wiring, crash-only `KeepAlive`, and `scripts/install-launchd.sh` / `scripts/uninstall-launchd.sh`.
- **Linux (`systemd --user`) support**: Added user-unit generation (`~/.config/systemd/user/antigravity-gateway.service`) with `Restart=on-failure`, `NoNewPrivileges=true`, and `scripts/install-systemd.sh` / `scripts/uninstall-systemd.sh`.
- **Portable POSIX supervisor (`scripts/start-gateway.sh`)**: Bash crash-backoff supervisor (`2s`→`60s` exponential delay, 5 MB log rotation, `--one-shot` flag) mirroring `scripts/start-gateway.ps1` for macOS and Linux.
- **Unified native service CLI (`pnpm cli service`)**: Added `pnpm cli service [install|uninstall|status|print]` (with `--platform darwin|linux` preview) dispatching to `launchd` on macOS, `systemd --user` on Linux, and Task Scheduler on Windows.
- **macOS CI matrix & LF hygiene**: Added `verify-macos` (`macos-latest` Apple Silicon, Node 24) to `.github/workflows/ci.yml`, added `.gitattributes` to enforce LF line endings on scripts/source and CRLF on `.ps1`, fixed Windows CRLF shebang parsing in `.github/actions/notify/send.mjs`, and upgraded CodeQL to `v4`.

### Security & Operational Hardening

- **Non-loopback Webhook anti-replay by default**: `WEBHOOK_REQUIRE_TIMESTAMP` now defaults to `true` whenever `WEBHOOK_HOST` binds beyond loopback (still `false` on `127.0.0.1`/`localhost`/`::1` and explicitly overridable).
- **Hardened `HealthServer` (`/status`)**: All `lastError` diagnostic strings are passed through `redactSecrets()`, optional `HEALTH_TOKEN` enforces timing-safe Bearer auth on `GET /status` (keeping `/healthz` and `/readyz` open for probes), and unauthenticated non-loopback `/status` responses omit raw `lastError` details.
- **PID identity verification**: `data/gateway.pid` now writes structured JSON (`{ pid, startedAt, entry }`, backward-compatible with legacy integer PID files) and verifies the target process command line before signaling in `pnpm cli stop` so OS-recycled PIDs are never killed; startup now exits non-zero with log tail if the PID file fails to appear.
- **Global-install safe log directory**: Added `LOG_DIR` override and automatic fallback to `<DATA_DIR>/logs/gateway.log` when installed inside read-only `node_modules`.

## [0.2.0] - 2026-11-26

### Security & Reliability

- **Subprocess environment isolation**: `buildChildProcessEnv` now strips credentials and configuration keys for all 20 IM channel families (plus internal gateway tokens) before spawning `agy acp`, while preserving OS runtime variables and supporting an explicit `AGY_PASSTHROUGH_ENV` allowlist.
- **Requester-bound group approvals & admin-gated `/yolo`**: Pending tool permissions now record `requesterSenderId`. In group chats, only the originating requester or a configured `ADMIN_SENDERS` member can `/approve` or `/deny` (non-requesters are rejected without cancelling the pending prompt), and `/yolo` is restricted to `ADMIN_SENDERS` in groups.
- **Google Chat OIDC RS256 JWT verification**: Added native `node:crypto` RS256 Bearer JWT verification (`GOOGLECHAT_AUDIENCE` + cached Google JWKS with automatic key-rotation refresh), retaining static token support only for legacy/dev configurations.
- **Webhook anti-replay & sender pinning**: Added `X-Webhook-Timestamp` freshness validation (`WEBHOOK_REPLAY_WINDOW_SEC`, default `300s`), `X-Webhook-Id` delivery deduplication (`409` on replay after auth), optional strict enforcement (`WEBHOOK_REQUIRE_TIMESTAMP=true`), and `WEBHOOK_FIXED_SENDER` to override client-supplied `senderId`.
- **Store cross-process lock, `.bak` recovery & schema migration**: `GatewayStore` now coordinates writes via an exclusive lockfile with stale-PID recovery, rolls the previous `state.json` to `state.json.bak` before atomic replacement, quarantines corrupt JSON files while auto-recovering from `.bak`, and validates/migrates schema versions.
- **Reminder retry without silent loss**: One-shot `/remind` tasks now retry transient delivery failures with exponential backoff (up to 3 attempts) instead of deleting the job on the first send error; permanent dead targets stop cleanly.
- **Liveness vs readiness health split**: `GET /healthz` now returns `200` while the gateway is ready and at least one configured channel is connected (preventing single-channel outages from causing container restart loops), while `GET /readyz` strictly requires all channels connected.

### Architecture & CI/CD

- **Modular slash-command architecture**: Extracted `/help`, `/channels`, `/progress`, session/model/approval commands, loop/reminder commands, and Photon native commands into dedicated modules under `src/gateway/commands/`, reducing `src/gateway/router.ts` by over 1,000 lines.
- **Expanded CI, security scanning & release automation**: Added `windows-latest` Node 24 verification and Docker build checks to `.github/workflows/ci.yml`, CodeQL + secret/dependency scanning in `.github/workflows/security.yml`, Dependabot updates (`.github/dependabot.yml`), automated `v*.*.*` release publishing to GHCR (`linux/amd64` + `linux/arm64`) and GitHub Release tarballs with `SHA256SUMS.txt` (`.github/workflows/release.yml`), and a reusable anti-replay signed `.github/actions/notify` composite action.

### Added

#### Wave 10 — Cross-platform Markdown rendering, live progress & Photon 1.0

- **Cross-platform Markdown rendering**: Photon/iMessage now keeps native
  UTF-16 Markdown styling even for replies containing URLs, falls back to plain
  text on render errors, and formats wide tables as mobile-friendly cards.
  `PHOTON_MAX_CHUNK_CHARS` (default `1600`) caps bubble size so long messages
  never fold/collapse on iOS. Telegram sends native HTML
  (`parse_mode: "HTML"`) with automatic plain-text retry on parse errors and
  gains `editMessage` / `deleteMessage`. Discord and Slack implement
  `deleteMessage`; IRC, LINE, Signal, and OneBot convert Markdown to readable
  plain text.
- **Global IDE link sanitization**: `file:///` links are stripped from outbound
  replies on all 20 channels, so local workspace paths never leak into chat.
- **Live editable tool-call progress**: editable channels (Telegram, Discord,
  Slack, …) show one compact progress card updated in place during long turns
  (throttled by `TOOL_PROGRESS_EDIT_INTERVAL_MS`, default `1500`, with clean
  ≤48-character tool titles). `TOOL_PROGRESS_KEEP=false` (default) deletes the
  card when the final reply arrives; `true` keeps a compact completed summary.
  `TOOL_PROGRESS_MODE=auto|edit|silence|off` selects live edits, silence pulses
  (used on iMessage to avoid Apple's 5-edit cap), or no card.
- **New `/progress` command**: `/progress [auto|edit|silence|off|keep|delete]`
  is always available (with `-h` help) to inspect or switch progress mode and
  the final card disposition at runtime.
- **Photon 1.0 (`spectrum-ts@^12.16.0`) native upgrades**: startup cancellation
  via `Spectrum({ signal })`, detailed `onHeartbeat(hb)` stream telemetry
  (`stream` / `lineId`), `senderDeviceId` metadata, and inbound parsing for
  iMessage polls (`poll` / `poll_option`), Mini App cards (`app`), and group
  events (`addMember`, `removeMember`, `rename`, `avatar`, `leaveSpace`).
- **Photon iMessage slash commands**: `/poll <question> | <opt1> | <opt2>`
  (native polls), `/bg [preset|clear|list]` (24 built-in backgrounds),
  `/unsend` (unsend the last outbound message, ~2-minute Apple window), and
  `/card` (native "Share Name and Photo" contact card).

#### Wave 5 & Wave 6 — Onboarding, reliability & containers

- Photon iMessage **dual-layer heartbeat**: a transport heartbeat watchdog
  (`PHOTON_HEARTBEAT_TIMEOUT_MS`, default `180000`) combined with an
  application-level probe (`PHOTON_PROBE_SPACE_ID`) and zombie-inbound
  detection, so half-open gRPC streams are detected and reconnected after long
  idle periods.
- **Daemon lifecycle CLI**: `pnpm cli start | stop | restart | logs` with a PID
  file, stale-lock cleanup, graceful `SIGTERM` (with a Windows `taskkill`
  fallback), background log capture, and foreground mode.
- Crash-backoff supervisor `scripts/start-gateway.ps1` (2s→60s exponential
  restart delay, 5 MB log rotation) and Windows Scheduled Task autostart via
  `scripts/install-task.ps1`.
- Rotating, redacting file logger (`RotatingFileLogger`): size-based rotation
  (`gateway.log` → `.1` → `.3`) that masks bearer tokens, Slack/Discord/Telegram
  tokens, provider API keys, and Spectrum project secrets before writing.
- **Cross-channel inbound image bridge**: images from Photon, Telegram,
  Discord, WhatsApp, and Matrix are downloaded, cached, and forwarded to `agy`
  as native image attachments; the outbound media guard still blocks
  `.env*`/`.ssh`/private-key paths.
- Native **reaction lifecycle and read receipts**: `已读` (read) → `👀`
  while working → `👍` on success / `👎` on error, with periodically refreshed
  typing indicators during long turns.
- Interactive first-run onboarding wizard entry point (`pnpm setup`, alias
  `pnpm cli init`) with a documented manual fallback (`pnpm install` +
  `.env.example`).
- `docs/QUICKSTART.md`: bilingual 3-minute quick start, per-platform credential
  recipes (Photon, Telegram, Discord, Slack, Feishu/Lark, DingTalk, OneBot, plus
  WhatsApp/Teams/Signal/Matrix/Webhook pointers), a daily-operations cheat
  sheet, and a troubleshooting FAQ.
- **Docker support**: multi-stage `Dockerfile` on `node:24-slim` (corepack
  pnpm, frozen-lockfile install, non-root `node` user, `/healthz`
  `HEALTHCHECK`), `docker-compose.yml` (read-only `.env`, `./data` volume,
  loopback-only `127.0.0.1:18790`, `restart: unless-stopped`), and
  `.dockerignore`.

#### CI, documentation & cross-channel tests

- GitHub Actions CI workflow (`.github/workflows/ci.yml`) that runs on pushes to
  `main` and on pull requests, on a Node.js `[22, 24]` matrix with pnpm caching.
  Each job installs from the frozen lockfile, then runs typecheck, build, the
  full test suite, and the secret audit.
- `SECURITY.md` documenting the fail-closed authorization model, 8-character
  pairing codes with lockouts, loopback-default listeners, timing-safe webhook
  verification, secret hygiene, and coordinated vulnerability disclosure.
- `CHANGELOG.md` (this file).
- Cross-channel test coverage (`tests/multichannel-20.test.ts`) asserting that
  all 20 channels enable, construct, isolate their allowlists, round-trip
  qualified chat ids, and route outbound/inbound messages through the hub.

### Changed

- Documented Wave 10 in `README.md` (rendering matrix, live-progress env vars,
  `/progress`, Photon native commands, `PHOTON_MAX_CHUNK_CHARS`) and
  `docs/QUICKSTART.md` (a "Rich rendering & live progress" section plus FAQ
  entries for folded iMessage bubbles and a missing progress card).
- Redesigned the README top-level Quick Start around a 4-step copy-paste
  onboarding flow (`pnpm setup` → `pnpm build` → `pnpm cli doctor` →
  `pnpm cli start`), with a prominent link to `docs/QUICKSTART.md`, a Docker
  subsection, and a summary of the new read-receipt, heartbeat, image-vision,
  daemon CLI, and container capabilities.

### Security

- Documented and pinned the default-deny posture for every transport, including
  loopback-only health and callback servers and constant-time signature checks.

## 0.1.0 - 2026-11-26

First public release. The gateway evolved from a single iMessage bridge into a
20-channel hub while keeping one fail-closed authorization path.

### Added

#### Core gateway (Photon iMessage + Antigravity ACP v1)

- Photon Spectrum iMessage transport with read receipts, reactions, media
  handling, and inbound-first delivery support.
- Antigravity `agy acp` backend over the Agent Client Protocol (ACP v1), using
  the local cached `agy` session or `GEMINI_API_KEY`.
- Read-only local health server (`GET /healthz`, `GET /status`) bound to
  `127.0.0.1`.
- Session manager with serialized turns, prompt queueing, busy modes
  (queue/interrupt/steer), and cancellation.
- Loop scheduler and reminders (`/loop`, `/remind`) persisted across restarts.
- Admin CLI (`pnpm cli`) for doctor checks, one-off sends, pairing approvals and
  revocations, quota checks, and live status.
- Slash commands for session, model, effort, mode, approvals, queue, and
  scheduled automation control.

#### Multi-channel hub (8 channels)

- `MultiChannelHub` running many adapters concurrently behind one interface,
  with channel-qualified chat ids, per-channel health snapshots, and isolated
  start failures.
- New adapters: Telegram, Discord, Slack (Socket Mode), Feishu/Lark, DingTalk
  (Stream mode), OneBot v11 / QQ, and a generic HTTP/webhook adapter.
- Per-channel allowlists (`<CHANNEL>_ALLOWED_USERS`) and channel-namespaced
  global `ALLOWED_SENDERS` entries.
- Fail-closed DM pairing with 8-character codes, expiry, rate limiting, and
  lockouts; channel-aware `/channels` and `/whoami` reports.

#### Expansion to 14 channels

- Added WeCom/WeChat Work, QQ Bot, Matrix, Mattermost, LINE Messaging API, and
  IRC adapters.
- Loopback-only callback receivers for WeCom and LINE with signature
  verification and passive replies.
- Expanded health reporting to list every active channel with last
  inbound/outbound timestamps and errors.

#### Expansion to 20 channels

- Added WhatsApp Cloud API (Meta Graph API), Zulip, Rocket.Chat, Signal (via
  `signal-cli-rest-api`), Microsoft Teams, and Google Chat adapters.
- Signed callbacks across webhook platforms: WhatsApp `X-Hub-Signature-256`,
  Teams `Authorization: HMAC`, Google Chat verification token, plus existing
  WeCom and LINE verification.
- Six loopback-default callback receivers (`webhook`, `wecom`, `line`,
  `whatsapp`, `teams`, `googlechat`) alongside the health server.
- `pnpm audit:secrets` repository scanner plus `.env.example` placeholder
  conventions (`your-...` values are treated as unset).

### Security

- Default-deny authorization for all channels; empty allowlists authorize no
  one.
- Group access disabled by default and gated on explicit mentions.
- Timing-safe HMAC/signature comparisons with length checks for inbound
  callbacks.
- Outbound media guard blocking `.env*`, `.ssh`, and private-key material.
- Single-instance PID lock and secret audit to reduce accidental exposure.

