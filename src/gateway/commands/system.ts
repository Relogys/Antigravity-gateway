import { isPhotonChannel, type GatewayConfig } from "../../config.js";
import type { ConfigReloadResult } from "../../config-reload.js";
import type { GatewayRestartResult } from "../../restart.js";
import type {
  AcpSessionSummary,
  ApprovalMode,
  BusyMode,
  ChannelHealthStatus,
  HealthSnapshot,
  InboundAttachment,
  InboundMessage,
  PendingPermission,
  QuotaSummary,
  SessionInfo,
  ToolProgressMode,
} from "../../types.js";
import type { ExtendedAgentBackend } from "../router.js";
import type { LoopScheduler } from "../scheduler.js";
import type { GatewayStore } from "../store.js";

export type VerbosityLevel = "off" | "brief" | "full";

/**
 * Typed view of the router state a slash command needs. The router builds one
 * per command so extracted modules never reach into private fields directly.
 */
export interface RouterCommandContext {
  readonly config: GatewayConfig;
  readonly store: GatewayStore;
  readonly backend: ExtendedAgentBackend;
  readonly scheduler: LoopScheduler;
  readonly msg: InboundMessage;
  readonly chatId: string;
  readonly senderId: string;
  readonly cmd: string;
  readonly args: string;
  readonly busy: boolean;
  readonly version: string;
  readonly startedAt: number;

  sendReply(
    chatId: string,
    text: string,
    replyToMessageId?: string,
  ): Promise<void>;
  handleUserPrompt(
    msg: InboundMessage,
    text: string,
    attachments: InboundAttachment[],
  ): Promise<void>;
  steerActiveTurn(
    text: string,
    attachments?: InboundAttachment[],
  ): Promise<boolean>;

  isChannelConnected(): boolean;
  getChannelStatuses(): Record<string, ChannelHealthStatus>;
  resolveAuthSource(): string | undefined | Promise<string | undefined>;
  resolveNativeAdapter(): { adapter: unknown; rawChatId: string };
  getEnabledPhotonCommands?(): readonly string[];
  isAdminSender(): boolean;

  getVerbosity(): VerbosityLevel;
  setVerbosity(level: VerbosityLevel): void;
  getToolProgressMode(): ToolProgressMode;
  setToolProgressMode(mode: ToolProgressMode): void;
  getToolProgressKeep(): boolean;
  setToolProgressKeep(keep: boolean): void;
  shouldUseLiveProgressEdit(): boolean;

  getApprovalMode(): ApprovalMode;
  setApprovalMode(mode: ApprovalMode): Promise<void>;
  getBusyMode(): BusyMode;
  setBusyMode(mode: BusyMode): Promise<void>;
  isBusy(): boolean;
  getQueue(): string[];
  enqueuePrompt(prompt: string): number;
  clearQueue(): number;
  getPendingPermission(): PendingPermission | undefined;
  getHealthSnapshot(): HealthSnapshot;

  getLastPrompt(): string | undefined;
  resolveChannelGroup(): string;
  resolveChannelGroupFor(chatId: string): string;
  resolveDefaultCwd(): string;
  ensureSessionRecord(patch?: Partial<SessionInfo>): Promise<SessionInfo>;
  bumpSessionGeneration(): number;
  forgetChatState(): void;
  markCancelled(): void;
  unmarkCancelled(): void;
  markStopDrain(): void;
  unmarkStopDrain(): void;

  getCachedSessionList(): AcpSessionSummary[] | undefined;
  cacheSessionList(list: AcpSessionSummary[]): void;

  /** Fetches quota and records it for the low-quota notice footer. */
  fetchQuota(): Promise<QuotaSummary>;

  /** Present when the deployment supports `.env` hot-reload (wired by src/index.ts). */
  reloadConfig?(): Promise<ConfigReloadResult>;

  /** Present when the deployment supports process restart (wired by src/index.ts). */
  requestRestart?(options: {
    chatId: string;
    force: boolean;
    sendAck?: (text: string) => Promise<void>;
  }): Promise<GatewayRestartResult>;
}

const PHOTON_HELP_LINES: Readonly<Record<string, string>> = {
  poll: "• /poll <q> | <opt1> | <opt2> — Create native iMessage poll",
  bg: "• /bg [preset|clear|https-url|list] — Set or clear chat background (or attach a photo)",
  unsend: "• /unsend — Retract bot's last iMessage (~2m window)",
  card: "• /card — Share native bot contact card",
};

const PHOTON_HELP_ORDER = ["poll", "bg", "unsend", "card"] as const;

export function formatHelpText(options?: {
  channel?: string;
  enabledPhotonCommands?: readonly string[];
}): string {
  const lines = [
    "Antigravity Gateway Commands:",
    "Always available (even while busy):",
    "• /stop — Cancel active turn",
    "• /new [title] (/reset) — Start a fresh session (optionally titled)",
    "• /status — Show session, model, busy & queue state",
    "• /ping — Health check (uptime & connection state)",
    "• /usage — Show context window usage & remaining Antigravity quota (0 tokens)",
    "• /queue (/q) [prompt|list|clear] — Manage prompt queue",
    "• /steer (/s, /inject) <prompt> — Inject mid-turn interjection (falls back to redirect)",
    "• /busy [steer|queue|interrupt] — Set busy-turn policy (default: steer)",
    "• /approve [once|session|always] | /deny — Resolve tool permission",
    "• /yolo — Toggle auto-approval mode",
    "• /verbose [off|brief|full] — Progress-pulse verbosity",
    "• /progress [auto|edit|silence|off|keep|delete] — Live tool-call progress & cleanup policy",
    "• /sethome — Set this chat as the recovery home",
    "• /reload — Re-read .env and hot-apply supported settings",
    "• /restart [--force] — Restart the gateway process",
    "• /channels — Show active channels & connection state",
    "• /whoami | /version | /help",
    "",
    "Session & Config (when idle):",
    "• /retry — Re-run the last prompt in this chat",
    "• /model [slug] — View or switch model",
    "• /effort [low|medium|high|xhigh] — Set reasoning effort",
    "• /mode [default|accept-edits|auto|plan] — Set ACP mode",
    "• /approvals [auto|interactive|sandbox] — Set permission mode",
    "• /sessions [channel|all] — List sessions (defaults to this channel group)",
    "• /groups — Summarize every IM channel session group",
    "• /resume [id|index] — Resume a saved session",
    "• /title [name] — View or rename session",
    "• /compact [instructions] (/compress) — Compact context natively via ACP",
    "• /cwd [path|@alias|save|rm|list] — Switch or bookmark working directories",
    "• /discard — Discard session & queue",
    "• /loop [list|add <dur>|daily <HH:MM>|cron <expr>|rm|pause|resume]",
    "• /remind <dur> <text> — One-way reminder push",
    "• Native ACP commands (e.g. /swarm, /plan, /grill-me, /boost) forward directly to ACP",
  ];

  const showPhoton =
    options?.channel === undefined || isPhotonChannel(options.channel);
  if (showPhoton) {
    const allowed = options?.enabledPhotonCommands
      ? new Set(options.enabledPhotonCommands.map((c) => c.toLowerCase()))
      : undefined;
    const photonLines = PHOTON_HELP_ORDER.filter(
      (cmd) => !allowed || allowed.has(cmd),
    ).map((cmd) => PHOTON_HELP_LINES[cmd]);
    if (photonLines.length > 0) {
      lines.push("", "Photon iMessage native:", ...photonLines);
    }
  }

  return lines.join("\n");
}

export const HELP_TEXT = formatHelpText();

export function formatUptime(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (days > 0) return `${days}d ${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h ${mins}m`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

/** True for `-h`, `--h`, `--help`, `help`, `?` (case-insensitive). */
export function isHelpFlag(s: string): boolean {
  return /^(?:-h|--h|--help|help|\?)$/i.test(s.trim());
}

/** True for `list` / `ls` (case-insensitive). */
export function isListFlag(s: string): boolean {
  return /^(?:list|ls)$/i.test(s.trim());
}

export function formatChannelsReport(
  entries: ChannelHealthStatus[],
  currentChannel: string,
): string {
  if (entries.length === 0) {
    return "No channels registered.";
  }
  const now = Date.now();
  const ago = (ts?: number) => (ts ? `${formatUptime(now - ts)} ago` : "never");
  const lines = entries.map((c) => {
    const parts = [
      `${c.connected ? "✅" : "❌"} ${c.name}${c.name === currentChannel ? " (this chat)" : ""} — ${c.connected ? "connected" : "disconnected"}`,
      `in ${ago(c.lastInboundAt)}`,
      `out ${ago(c.lastOutboundAt)}`,
    ];
    if (c.lastHeartbeatAt !== undefined) {
      const streamTag = c.heartbeatStream ? ` [${c.heartbeatStream}]` : "";
      parts.push(`hb ${ago(c.lastHeartbeatAt)}${streamTag}`);
    } else if (c.heartbeatStream) {
      parts.push(`hb [${c.heartbeatStream}]`);
    }
    if (c.lastError && !c.connected) {
      parts.push(`error: ${c.lastError.slice(0, 100)}`);
    }
    return `• ${parts.join(" | ")}`;
  });
  return `Channels (${entries.length}):\n${lines.join("\n")}`;
}

const SYSTEM_COMMANDS = new Set([
  "help",
  "commands",
  "channels",
  "reload",
  "restart",
  "version",
  "v",
  "whoami",
  "ping",
  "sethome",
  "verbose",
  "progress",
]);

/** Handles system/info commands. Returns `true` when the command was consumed. */
export async function handleSystemCommand(
  ctx: RouterCommandContext,
  cmd: string,
): Promise<boolean> {
  if (!SYSTEM_COMMANDS.has(cmd)) {
    return false;
  }

  const { chatId, msg, args } = ctx;

  switch (cmd) {
    case "help":
    case "commands":
      await ctx.sendReply(
        chatId,
        formatHelpText({
          channel: msg.channel,
          enabledPhotonCommands: ctx.getEnabledPhotonCommands?.(),
        }),
        msg.id,
      );
      return true;

    case "channels":
      await ctx.sendReply(
        chatId,
        formatChannelsReport(Object.values(ctx.getChannelStatuses()), msg.channel),
        msg.id,
      );
      return true;

    case "reload": {
      if (isHelpFlag(args)) {
        await ctx.sendReply(
          chatId,
          [
            "Usage: /reload",
            "Re-reads .env from disk. Hot-reloadable settings are applied in place;",
            "credentials/endpoints, channel enable/disable, AGY_BIN, DATA_DIR, LOG_DIR,",
            "the health server, and AUTO_BOOTSTRAP_CHANNEL_SESSION require a restart.",
          ].join("\n"),
          msg.id,
        );
        return true;
      }
      const adminConfigured = Boolean(ctx.config.adminSenders?.size);
      if ((adminConfigured || msg.isGroup) && !ctx.isAdminSender()) {
        await ctx.sendReply(
          chatId,
          "⛔ /reload is restricted to configured ADMIN_SENDERS.",
          msg.id,
        );
        return true;
      }
      if (!ctx.reloadConfig) {
        await ctx.sendReply(
          chatId,
          "⚠️ Config hot-reload is unavailable in this deployment (no .env watcher wired).",
          msg.id,
        );
        return true;
      }
      const result = await ctx.reloadConfig();
      if (!result.ok) {
        await ctx.sendReply(
          chatId,
          `⚠️ Config reload failed (previous config retained): ${result.error ?? "unknown error"}`,
          msg.id,
        );
        return true;
      }
      const lines = [
        result.updatedFields.length > 0
          ? `✅ Config reloaded successfully. Updated: ${result.updatedFields.join(", ")}.`
          : "✅ Config reloaded successfully (no hot-reloadable changes).",
      ];
      if (result.restartRequiredFields.length > 0) {
        lines.push(
          `⚠️ Restart gateway to apply: ${result.restartRequiredFields.join(", ")}.`,
        );
      }
      await ctx.sendReply(chatId, lines.join("\n"), msg.id);
      return true;
    }

    case "restart": {
      const usage =
        "Usage: /restart [--force] — Restart the gateway process. Use --force to interrupt active turns.";
      if (isHelpFlag(args)) {
        await ctx.sendReply(chatId, usage, msg.id);
        return true;
      }
      const trimmedArgs = args.trim().toLowerCase();
      let force = false;
      if (trimmedArgs === "--force" || trimmedArgs === "-f" || trimmedArgs === "force") {
        force = true;
      } else if (trimmedArgs !== "") {
        await ctx.sendReply(chatId, `Invalid option: ${args.trim()}\n${usage}`, msg.id);
        return true;
      }
      const adminConfigured = Boolean(ctx.config.adminSenders?.size);
      if ((adminConfigured || msg.isGroup) && !ctx.isAdminSender()) {
        await ctx.sendReply(
          chatId,
          "⛔ /restart is restricted to configured ADMIN_SENDERS.",
          msg.id,
        );
        return true;
      }
      if (!ctx.requestRestart) {
        await ctx.sendReply(
          chatId,
          "⚠️ /restart is unavailable in this deployment (no process lifecycle hook wired).",
          msg.id,
        );
        return true;
      }
      const activeTurns = ctx.getHealthSnapshot().activeTurns;
      if ((activeTurns > 0 || ctx.busy) && !force) {
        await ctx.sendReply(
          chatId,
          `⚠️ Cannot restart while ${Math.max(1, activeTurns)} turn(s) are active. Wait for them to finish, or send /restart --force to cancel and restart.`,
          msg.id,
        );
        return true;
      }
      let ackSent = false;
      const result = await ctx.requestRestart({
        chatId,
        force,
        sendAck: async (text) => {
          ackSent = true;
          await ctx.sendReply(chatId, text, msg.id);
        },
      });
      if (!result.ok) {
        await ctx.sendReply(
          chatId,
          `⚠️ Restart unavailable: ${result.message ?? "unknown error"}`,
          msg.id,
        );
      } else if (!ackSent && result.message) {
        await ctx.sendReply(chatId, result.message, msg.id);
      }
      return true;
    }

    case "version":
    case "v":
      await ctx.sendReply(
        chatId,
        `antigravity-gateway v${ctx.version} | Node ${process.version}`,
        msg.id,
      );
      return true;

    case "whoami": {
      const source = (await ctx.resolveAuthSource()) ?? "unknown";
      await ctx.sendReply(
        chatId,
        [
          `Sender: ${ctx.senderId}`,
          `Channel: ${msg.channel}`,
          `Chat: ${chatId} (${msg.isGroup ? "group" : "dm"})`,
          `Service: ${msg.service ?? "unknown"}`,
          `Auth: ${source}`,
        ].join("\n"),
        msg.id,
      );
      return true;
    }

    case "ping": {
      if (isHelpFlag(args)) {
        await ctx.sendReply(
          chatId,
          "Usage: /ping — Report gateway uptime and channel connection state.",
          msg.id,
        );
        return true;
      }
      await ctx.sendReply(
        chatId,
        `🏓 Pong! channel=${msg.channel} | uptime=${formatUptime(Date.now() - ctx.startedAt)} | connected=${ctx.isChannelConnected()}`,
        msg.id,
      );
      return true;
    }

    case "sethome": {
      if (isHelpFlag(args)) {
        await ctx.sendReply(
          chatId,
          "Usage: /sethome — Set this conversation as the recovery home chat.",
          msg.id,
        );
        return true;
      }
      await ctx.store.setHomeChatId(chatId);
      await ctx.sendReply(
        chatId,
        `🏠 Home chat set to this conversation (${chatId}).`,
        msg.id,
      );
      return true;
    }

    case "verbose": {
      const current = ctx.getVerbosity();
      if (!args || isHelpFlag(args)) {
        await ctx.sendReply(
          chatId,
          [
            `Verbosity: ${current}`,
            "Usage: /verbose [off|brief|full]",
            "off — silence periodic progress pulses (stall alerts stay on)",
            "brief — concise progress pulses (default)",
            "full — add tool count, model, effort & retry detail",
          ].join("\n"),
          msg.id,
        );
        return true;
      }
      const next = args.toLowerCase();
      if (next !== "off" && next !== "brief" && next !== "full") {
        await ctx.sendReply(
          chatId,
          "Invalid verbosity. Use: /verbose [off|brief|full]",
          msg.id,
        );
        return true;
      }
      ctx.setVerbosity(next);
      await ctx.sendReply(chatId, `Verbosity set to: ${next}`, msg.id);
      return true;
    }

    case "progress": {
      const usage = "Usage: /progress [auto|edit|silence|off|keep|delete]";
      const mode = ctx.getToolProgressMode();
      const keep = ctx.getToolProgressKeep();
      const liveEdit = ctx.shouldUseLiveProgressEdit();
      const interval = ctx.config.toolProgressEditIntervalMs ?? 1500;

      if (!args || isHelpFlag(args)) {
        await ctx.sendReply(
          chatId,
          [
            `Tool progress: mode=${mode} | live-edit=${liveEdit ? "yes" : "no — silence pulses"} | on-finish=${keep ? "keep" : "delete"}`,
            `Edit interval: ${interval}ms`,
            usage,
            "auto — edit in place on editable channels, silence pulses on iMessage",
            "edit — always edit a single live message in place",
            "silence — periodic silence pulses only",
            "off — no progress (stall alerts stay on)",
            "keep / delete — keep or delete the final tool summary",
          ].join("\n"),
          msg.id,
        );
        return true;
      }

      const tokens = args.toLowerCase().split(/\s+/).filter(Boolean);
      const validModes = new Set<ToolProgressMode>(["auto", "edit", "silence", "off"]);
      let nextMode: ToolProgressMode | undefined;
      let nextKeep: boolean | undefined;
      for (const token of tokens) {
        if (validModes.has(token as ToolProgressMode)) {
          nextMode = token as ToolProgressMode;
        } else if (token === "keep") {
          nextKeep = true;
        } else if (token === "delete" || token === "clean") {
          nextKeep = false;
        } else {
          await ctx.sendReply(chatId, `Invalid option: ${token}\n${usage}`, msg.id);
          return true;
        }
      }

      if (nextMode) {
        ctx.setToolProgressMode(nextMode);
      }
      if (nextKeep !== undefined) {
        ctx.setToolProgressKeep(nextKeep);
      }

      const effectiveMode = ctx.getToolProgressMode();
      const effectiveKeep = ctx.getToolProgressKeep();
      await ctx.sendReply(
        chatId,
        `⚙️ Tool progress updated: mode=${effectiveMode} | on-finish=${effectiveKeep ? "keep" : "delete"}`,
        msg.id,
      );
      return true;
    }
  }

  return false;
}