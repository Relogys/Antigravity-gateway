import type { ConversationGroupSync } from "../acp/conversation-sync.js";
import type {
  PermissionResolveActor,
  PermissionResolveResult,
} from "../acp/permissions.js";
import { fetchAgyQuota } from "../acp/quota.js";
import { resolveAdapterCapabilities } from "../channels/base.js";
import { splitQualifiedChatId } from "../channels/hub.js";
import { resolveInboundMediaDir } from "../channels/utils.js";
import {
  ALL_PHOTON_NATIVE_COMMANDS,
  DEFAULT_ACP_PASSTHROUGH_COMMANDS,
  getChannelAllowedUsers,
  isPhotonChannel,
  normalizeSenderId,
  normalizeUserId,
  senderKeyFor,
  type ChannelName,
  type GatewayConfig,
} from "../config.js";
import type { ConfigReloadResult } from "../config-reload.js";
import type { GatewayRestartResult } from "../restart.js";
import type {
  AcpSessionSummary,
  AgentBackend,
  ApprovalMode,
  BusyMode,
  ConfigApplyStatus,
  ChannelAdapter,
  ChannelHealthStatus,
  HealthSnapshot,
  InboundAttachment,
  InboundMessage,
  LoopJob,
  ModelCatalogEntry,
  OutboundActionButton,
  PendingPermission,
  PhotonNativeCommandName,
  QuotaSummary,
  QueuedPrompt,
  ResolvedChannelCapabilities,
  SessionInfo,
  SessionDefaultsSnapshot,
  ToolProgressMode,
  TurnActivitySnapshot,
} from "../types.js";
import { materializeInboundAttachments } from "./attachments.js";
import { IngressBurstCoalescer, type ReplyQuoteMetadata } from "./burst.js";
import { handleLoopCommand } from "./commands/loop.js";
import { handlePhotonNativeCommand } from "./commands/photon.js";
import { handleSessionCommand } from "./commands/session.js";
import {
  handleSystemCommand,
  type RouterCommandContext,
  type VerbosityLevel,
} from "./commands/system.js";
import { splitReplyBubbles } from "./directives.js";
import { BotLoopGuard } from "./guards.js";
import { LoopScheduler } from "./scheduler.js";
import type { GatewayStore } from "./store.js";
import { TurnExecutor } from "./turn-executor.js";
import { setTimeout as sleep } from "node:timers/promises";

const DEFAULT_TYPING_INTERVAL_MS = 5000;
const DEFAULT_PROGRESS_POLL_INTERVAL_MS = 15_000;
const QUOTA_CHECK_INTERVAL_MS = 5 * 60 * 1000;
const GATEWAY_VERSION = "0.4.5";
const MAX_SESSION_LIST_CACHE = 500;
const MAX_LAST_PROMPTS = 500;
const REPLY_QUOTE_SNIPPET_MAX = 500;

export interface ExtendedAgentBackend extends AgentBackend {
  getBusyMode?(chatId: string): BusyMode;
  setBusyMode?(chatId: string, mode: BusyMode): void;
  getQueue?(chatId: string): QueuedPrompt[];
  enqueuePrompt?(chatId: string, prompt: QueuedPrompt): number;
  shiftQueuedPrompt?(chatId: string): QueuedPrompt | undefined;
  clearQueue?(chatId: string): number;
  isBusy?(chatId: string): boolean;
  setModel?(
    chatId: string,
    modelInput: string,
  ): Promise<{
    model: string;
    effort?: string;
    label?: string;
    status?: ConfigApplyStatus;
  }>;
  setEffort?(chatId: string, effort: string): Promise<ConfigApplyStatus | void>;
  getAvailableModels?(): string[];
  getAvailableEfforts?(): string[];
  getAvailableModes?(): string[];
  /** Slash command names advertised by the ACP agent (lowercased, no leading `/`). */
  getAvailableCommands?(): string[];
  /** Live model catalog (id + human-friendly name + efforts). Falls back to getAvailableModels. */
  getModelCatalog?(options?: { forceRefresh?: boolean }): Promise<ModelCatalogEntry[]>;
  /** Most recent ACP model catalog load error, if the last probe failed. */
  getLastCatalogError?(): string | undefined;
  /** Live per-turn activity used by the silence/stall watchdog. */
  getTurnActivity?(chatId: string): TurnActivitySnapshot | undefined;
  setApprovalMode?(chatId: string, mode: ApprovalMode): void;
  getApprovalMode?(chatId: string): ApprovalMode;
  getPendingPermission?(chatId: string): PendingPermission | undefined;
  resolvePermission?(
    chatId: string,
    decision: "once" | "session" | "always" | "deny",
    actor?: PermissionResolveActor,
  ): boolean;
  resolvePermissionWithResult?(
    chatId: string,
    decision: "once" | "session" | "always" | "deny",
    actor?: PermissionResolveActor,
  ): PermissionResolveResult;
  getStats?(): {
    activeSessions: number;
    activeTurns: number;
    pendingPermissions: number;
  };
  getSessionInfo?(chatId: string): SessionInfo | undefined;
  /** Truthful in-memory session selections for `/status` (no ACP calls). */
  getSessionDefaults?(chatId: string): SessionDefaultsSnapshot;
}

export interface ExtendedChannelAdapter extends ChannelAdapter {
  /** Implemented by MultiChannelHub: per-channel health keyed by channel name. */
  getChannelSnapshots?(): Record<string, ChannelHealthStatus>;
  /** Implemented by MultiChannelHub: true when the target channel supports silent live edits. */
  supportsLiveProgressEdit?(chatId: string): boolean;
  /** Implemented by MultiChannelHub: true when the target channel supports message deletion. */
  canDeleteMessage?(chatId: string): boolean;
  /** Implemented by MultiChannelHub: resolve the owning adapter + raw chat id for a chat. */
  resolveTarget?(chatId: string): {
    channel: string;
    adapter: ChannelAdapter;
    rawChatId: string;
  };
  /** Implemented by MultiChannelHub: look up a registered adapter by channel name. */
  getAdapter?(name: string): ChannelAdapter | undefined;
  /** Implemented by MultiChannelHub: resolved capabilities of the adapter behind a chat. */
  getChannelCapabilities?(chatIdOrChannel: string): ResolvedChannelCapabilities;
}

export interface GatewayRouterDeps {
  config: GatewayConfig;
  channel: ExtendedChannelAdapter;
  backend: ExtendedAgentBackend;
  store: GatewayStore;
  scheduler: LoopScheduler;
  quotaFetcher?: () => Promise<QuotaSummary>;
  version?: string;
  /** Optional best-effort bridge mirroring session groups into the Antigravity sidebar. */
  conversationSync?: ConversationGroupSync;
  /** Per-chat circuit breaker for group-chat bursts (defaults to a new BotLoopGuard). */
  loopGuard?: BotLoopGuard;
  /** Typing refresh cadence during long ACP turns (default 5000ms; 0 disables). */
  typingIntervalMs?: number;
  /** How often the silence/stall watchdog samples turn activity (default 15000ms). */
  progressPollIntervalMs?: number;
  /**
   * Rapid-fire bubble coalescing window; 0 disables coalescing (default: live
   * `config.ingressDebounceMs`, 0 when unset).
   */
  burstDebounceMs?: number;
  /** `/reload` handler; hot-reloads `.env` when provided. */
  reloadConfig?: () => Promise<ConfigReloadResult>;
  /** `/restart` handler; gracefully restarts the gateway process when provided. */
  requestRestart?: (options: {
    chatId: string;
    force: boolean;
    sendAck?: (text: string) => Promise<void>;
  }) => Promise<GatewayRestartResult>;
  /** Hard ceiling from the first buffered bubble before a coalesced flush (default 1000ms). */
  burstHardCapMs?: number;
}

export type { GatewayRestartResult };

const ALWAYS_DISPATCHABLE_COMMANDS = new Set([
  "stop",
  "cancel",
  "new",
  "reset",
  "status",
  "usage",
  "queue",
  "q",
  "reload",
  "restart",
  "steer",
  "s",
  "inject",
  "busy",
  "approve",
  "deny",
  "yolo",
  "whoami",
  "channels",
  "groups",
  "help",
  "commands",
  "version",
  "v",
  "ping",
  "sethome",
  "verbose",
  "progress",
  "poll",
  "bg",
  "unsend",
  "card",
]);

/** Slash commands that wipe/inspect pending work must also drop buffered burst fragments. */
const BURST_DISCARD_COMMANDS = new Set([
  "stop",
  "cancel",
  "new",
  "reset",
  "discard",
]);

/** @deprecated Wave 8A optional metadata, read defensively. */
type InboundWithQuote = InboundMessage & ReplyQuoteMetadata;

/** Slash commands that may take a while (network / agent work) get a 👀 working receipt. */
const SLOW_SLASH_COMMANDS = new Set([
  "usage",
  "sessions",
  "resume",
  "model",
  "effort",
  "mode",
]);

/** Optional per-message effects applied by the router when sending a reply. */
export interface SendReplyOptions {
  effect?: string;
  split?: boolean;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Central gateway router handling fail-closed authentication, slash commands,
 * serialized/queued turn execution, media extraction, quota notices, and health state.
 */
export class GatewayRouter {
  private readonly config: GatewayConfig;
  private readonly channel: ExtendedChannelAdapter;
  private readonly backend: ExtendedAgentBackend;
  private readonly store: GatewayStore;
  private readonly scheduler: LoopScheduler;
  private readonly quotaFetcher: () => Promise<QuotaSummary>;
  private readonly version: string;
  private readonly typingIntervalMs: number;
  private readonly progressPollIntervalMs: number;
  /** Static override from deps; when unset the live `config.ingressDebounceMs` is used. */
  private readonly staticBurstDebounceMs?: number;
  private readonly burstCoalescer: IngressBurstCoalescer;
  private readonly reloadConfig?: () => Promise<ConfigReloadResult>;
  private readonly requestRestart?: GatewayRouterDeps["requestRestart"];
  private readonly conversationSync?: ConversationGroupSync;
  private readonly loopGuard: BotLoopGuard;

  private readonly startedAt = Date.now();
  private ready = false;
  private lastInboundAt?: number;
  private lastOutboundAt?: number;
  private lastError?: string;

  private readonly cancelledByUser = new Set<string>();
  private readonly stopDrainChats = new Set<string>();
  private readonly sessionGenerations = new Map<string, number>();
  private readonly fallbackQueues = new Map<string, QueuedPrompt[]>();
  private readonly fallbackBusyModes = new Map<string, BusyMode>();
  private readonly fallbackApprovalModes = new Map<string, ApprovalMode>();
  private readonly hydratedChats = new Set<string>();
  private readonly sessionListCache = new Map<string, AcpSessionSummary[]>();
  private readonly verbosityByChatId = new Map<string, VerbosityLevel>();
  private readonly toolProgressModeByChatId = new Map<string, ToolProgressMode>();
  private readonly toolProgressKeepByChatId = new Map<string, boolean>();
  private readonly lastPromptByChatId = new Map<string, string>();
  private readonly unsupportedPhotonCommands = new Set<string>();
  private readonly turnExecutor: TurnExecutor;
  private cachedQuota?: QuotaSummary;
  private quotaRefreshPromise?: Promise<QuotaSummary>;

  constructor(deps: GatewayRouterDeps) {
    this.config = deps.config;
    this.channel = deps.channel;
    this.backend = deps.backend;
    this.store = deps.store;
    this.scheduler = deps.scheduler;
    this.version = deps.version ?? GATEWAY_VERSION;
    this.typingIntervalMs =
      deps.typingIntervalMs ?? DEFAULT_TYPING_INTERVAL_MS;
    this.progressPollIntervalMs =
      deps.progressPollIntervalMs ?? DEFAULT_PROGRESS_POLL_INTERVAL_MS;
    this.staticBurstDebounceMs = deps.burstDebounceMs;
    this.reloadConfig = deps.reloadConfig;
    this.requestRestart = deps.requestRestart;
    this.conversationSync = deps.conversationSync;
    this.loopGuard = deps.loopGuard ?? new BotLoopGuard();
    this.burstCoalescer = new IngressBurstCoalescer({
      debounceMs: () => this.getBurstDebounceMs(),
      hardCapMs: deps.burstHardCapMs ?? 1000,
      onFlush: (merged) =>
        this.handleUserPrompt(merged, merged.text, merged.attachments),
    });
    this.quotaFetcher =
      deps.quotaFetcher ??
      (() =>
        fetchAgyQuota(this.config.agyBin, {
          env: {
            ...process.env,
            ...(this.config.geminiApiKey
              ? { GEMINI_API_KEY: this.config.geminiApiKey }
              : {}),
          },
        }));
    this.turnExecutor = new TurnExecutor({
      config: this.config,
      channel: this.channel,
      backend: this.backend,
      store: this.store,
      typingIntervalMs: this.typingIntervalMs,
      progressPollIntervalMs: this.progressPollIntervalMs,
      rememberLastPrompt: (chatId, prompt) => this.rememberLastPrompt(chatId, prompt),
      withReplyQuote: (msg, text) => this.withReplyQuote(msg, text),
      getSessionGeneration: (chatId) => this.getSessionGeneration(chatId),
      consumeStopDrain: (chatId) => this.stopDrainChats.delete(chatId),
      consumeUserCancel: (chatId) => this.cancelledByUser.delete(chatId),
      shiftChatQueue: (chatId) => this.shiftChatQueue(chatId),
      reactionsEnabled: (ch) => this.reactionsEnabled(ch),
      resolveDefaultCwd: (chatId) => this.resolveDefaultCwd(chatId),
      resolveChannelGroup: (chatId) => this.resolveChannelGroup(chatId),
      getChatApprovalMode: (chatId) => this.getChatApprovalMode(chatId),
      getChatBusyMode: (chatId) => this.getChatBusyMode(chatId),
      getChatVerbosity: (chatId) => this.getChatVerbosity(chatId),
      getChatToolProgressMode: (chatId) => this.getChatToolProgressMode(chatId),
      getChatToolProgressKeep: (chatId) => this.getChatToolProgressKeep(chatId),
      shouldUseLiveProgressEdit: (chatId, ch) => this.shouldUseLiveProgressEdit(chatId, ch),
      getChannelCapabilities: (chatId, ch) => this.getChannelCapabilities(chatId, ch),
      ensureSessionRecord: (chatId, patch) => this.ensureSessionRecord(chatId, patch),
      maybeGetLowQuotaNotice: () => this.maybeGetLowQuotaNotice(),
      recordError: (message) => {
        this.lastError = message;
      },
      sendReply: (chatId, text, replyToMessageId, mediaPaths, actions, options) =>
        this.sendReply(chatId, text, replyToMessageId, mediaPaths, actions, options),
    });

    this.scheduler.setPromptRunner?.((job) => this.runLoopPrompt(job));
  }

  markReady(): void {
    this.ready = true;
  }

  /** Stops pending burst timers and active typing/progress timers so nothing leaks after shutdown. */
  stop(): void {
    this.burstCoalescer.stop();
    this.turnExecutor.stop();
  }

  /**
   * Called by AgyAgentBackend's permissionNotifier to alert the user.
   * Attaches interactive action buttons (rendered natively on Telegram/Discord)
   * alongside the text command fallback for plain-text channels.
   */
  async notifyPermission(
    chatId: string,
    perm: PendingPermission,
  ): Promise<void> {
    const lines = [
      `⚠️ Permission requested: ${perm.title}${perm.kind ? ` (${perm.kind})` : ""}`,
      ...(perm.requesterSenderId
        ? [`Requested by: ${perm.requesterSenderId}`]
        : []),
      "Reply with:",
      "• /approve (once)",
      "• /approve session",
      "• /approve always",
      "• /deny",
    ];
    const actions: OutboundActionButton[] = [
      { id: "perm:once", label: "✅ Allow Once", style: "primary" },
      { id: "perm:session", label: "🔓 Allow Session", style: "secondary" },
      { id: "perm:always", label: "⭐ Always", style: "secondary" },
      { id: "perm:deny", label: "🛑 Deny", style: "danger" },
    ];
    await this.sendReply(chatId, lines.join("\n"), undefined, [], actions);
  }

  async handleInbound(msg: InboundMessage): Promise<void> {
    this.lastInboundAt = Date.now();

    const channel = msg.channel || this.channel.name;
    const groupsAllowed =
      this.config.allowGroups ||
      (channel === "discord" && Boolean(this.config.discord?.allowGuilds));

    if (msg.isGroup && (!groupsAllowed || !msg.mentionsBot)) {
      return;
    }

    const rawSender = msg.senderId || msg.rawSenderId || "";
    const senderId = senderKeyFor(channel, rawSender);
    const authSource = await this.resolveAuthSource(channel, rawSender, senderId);
    const authorized = senderId.length > 0 && authSource !== undefined;

    if (msg.isGroup) {
      if (!authorized) {
        return;
      }
      const verdict = this.loopGuard.checkAndRecord(msg.chatId);
      if (!verdict.allowed) {
        return;
      }
    } else if (!authorized) {
      if (senderId) {
        const pairing = await this.store.createOrGetPairing(senderId);
        if (pairing.shouldNotify && pairing.code) {
          await this.sendReply(
            msg.chatId,
            `Access pending approval. Ask the host operator to run agygw pair (legacy alias: antigravity-gateway pair) from the gateway instance directory and select your request. Legacy pairing code ${pairing.code} (expires in 1 hour).`,
            msg.id,
          );
        }
      }
      return;
    }

    if (this.readReceiptsEnabled(channel) && this.channel.markRead) {
      this.channel.markRead(msg.chatId, msg.id).catch(() => {});
    }

    const homeSave =
      !msg.isGroup && !this.store.getHomeChatId()
        ? this.store.setHomeChatId(msg.chatId).catch(() => {})
        : Promise.resolve();

    try {
      if (msg.attachments.length > 0) {
        await materializeInboundAttachments(msg.attachments, {
          mediaDir: resolveInboundMediaDir(this.config.dataDir),
          channel,
          msgId: msg.id,
        });
      }

      const bodyText = this.stripGroupMention(msg.text ?? "", msg.isGroup).trim();
      const cmdMatch = /^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(bodyText);

      if (cmdMatch) {
        const cmd = cmdMatch[1].toLowerCase();
        const args = (cmdMatch[2] ?? "").trim();
        // Commands never wait behind the coalescer; destructive ones also drop stale fragments.
        if (BURST_DISCARD_COMMANDS.has(cmd)) {
          this.burstCoalescer.discard(msg.chatId);
        }
        await this.handleSlashCommand(msg, senderId, cmd, args);
        return;
      }

      if (!bodyText && msg.attachments.length === 0) {
        return;
      }

      // Malformed slash input must bypass coalescing as well.
      if (bodyText.startsWith("/")) {
        await this.handleUserPrompt(msg, bodyText, msg.attachments);
        return;
      }

      if (this.getBurstDebounceMs() > 0) {
        this.burstCoalescer.enqueue({ ...msg, text: bodyText });
        return;
      }

      await this.handleUserPrompt(msg, bodyText, msg.attachments);
    } finally {
      await homeSave;
    }
  }

  /**
   * Executes a scheduled prompt loop in an isolated backend session key so
   * background cron/loop runs never clobber, reset, or pollute the user's
   * interactive conversation session or working directory.
   */
  async runLoopPrompt(job: LoopJob): Promise<void> {
    const syntheticMsg: InboundMessage = {
      id: `loop-${job.id}-${Date.now()}`,
      channel: splitQualifiedChatId(job.chatId).channel ?? this.channel.name,
      chatId: job.chatId,
      senderId: "scheduler",
      isGroup: false,
      text: job.prompt,
      attachments: [],
      timestamp: Date.now(),
    };
    const cwd = job.cwd ?? this.resolveDefaultCwd(job.chatId);
    await this.executeTurn(syntheticMsg, job.prompt, [], {
      overrideCwd: cwd,
      isLoop: true,
      loopJobId: job.id,
    });
  }

  getHealthSnapshot(): HealthSnapshot {
    const channels = this.getChannelStatuses();
    const channelList = Object.values(channels);
    const channelConnected =
      channelList.length > 0
        ? channelList.some((c) => c.connected)
        : this.channel.isConnected();
    const allChannelsConnected =
      channelList.length > 0
        ? channelList.every((c) => c.connected)
        : channelConnected;
    const backendStats = this.backend.getStats?.();
    const channelStats = this.channel.getStats?.();
    const activeSessions =
      backendStats?.activeSessions ??
      this.store.listSessions().filter((s) => Boolean(s.sessionId)).length;

    const status = allChannelsConnected
      ? "ok"
      : this.ready
        ? "degraded"
        : "starting";

    return {
      status,
      startedAt: this.startedAt,
      uptimeMs: Date.now() - this.startedAt,
      channelConnected,
      activeSessions,
      activeTurns: backendStats?.activeTurns ?? this.turnExecutor.activeTurnCount(),
      pendingPermissions: backendStats?.pendingPermissions ?? 0,
      activeLoops: this.scheduler.activeCount(),
      lastInboundAt: channelStats?.lastInboundAt ?? this.lastInboundAt,
      lastOutboundAt: channelStats?.lastOutboundAt ?? this.lastOutboundAt,
      lastError: channelStats?.lastError ?? this.lastError,
      channels,
    };
  }

  private getChannelStatuses(): Record<string, ChannelHealthStatus> {
    const fromHub = this.channel.getChannelSnapshots?.();
    if (fromHub) {
      return fromHub;
    }
    const stats = this.channel.getStats?.() ?? {};
    return {
      [this.channel.name]: {
        name: this.channel.name,
        connected: this.channel.isConnected(),
        ...stats,
      },
    };
  }

  /**
   * Fail-closed sender authorization shared by every channel. Sources (unioned):
   * - per-channel `<CHANNEL>_ALLOWED_USERS` (platform ids)
   * - global `ALLOWED_SENDERS` (photon: phone/email; others: `<channel>:<id>` entries)
   * - paired senders in the store (`senderKey` is channel-namespaced for non-photon)
   */
  private async resolveAuthSource(
    channel: string,
    rawSender: string,
    senderKey: string,
  ): Promise<"channel allowlist" | "env allowlist" | "paired allowlist" | undefined> {
    if (!senderKey) {
      return undefined;
    }
    if (
      !isPhotonChannel(channel) &&
      getChannelAllowedUsers(this.config, channel).has(normalizeUserId(rawSender))
    ) {
      return "channel allowlist";
    }
    if (this.config.allowedSenders.has(senderKey)) {
      return "env allowlist";
    }
    if (await this.store.isApprovedSender(senderKey)) {
      return "paired allowlist";
    }
    return undefined;
  }

  /**
   * True when the sender is listed in `ADMIN_SENDERS`, using the same keys as
   * `ALLOWED_SENDERS`: photon uses bare phone/email, other channels use
   * `<channel>:<userId>` (all case-insensitive).
   */
  private isAdminSender(
    channel: string,
    rawSender: string,
    canonicalSenderId: string,
  ): boolean {
    const admins = this.config.adminSenders;
    if (!admins || admins.size === 0) {
      return false;
    }

    const candidates = new Set<string>();
    const canonical = canonicalSenderId.trim().toLowerCase();
    if (canonical) {
      candidates.add(canonical);
    }
    const senderKey = senderKeyFor(channel, rawSender);
    if (senderKey) {
      candidates.add(senderKey.toLowerCase());
    }
    const raw = rawSender.trim();
    if (raw) {
      candidates.add(raw.toLowerCase());
      if (isPhotonChannel(channel)) {
        const normalized = normalizeSenderId(raw);
        if (normalized) {
          candidates.add(normalized);
        }
      } else {
        const normalized = normalizeUserId(raw);
        if (normalized) {
          candidates.add(normalized);
          candidates.add(`${channel.toLowerCase()}:${normalized}`);
        }
      }
    }

    for (const candidate of candidates) {
      if (admins.has(candidate)) {
        return true;
      }
    }
    return false;
  }

  private readReceiptsEnabled(channel: string): boolean {
    return isPhotonChannel(channel) ? (this.config.photon?.readReceipts ?? true) : true;
  }

  private reactionsEnabled(channel: string): boolean {
    return isPhotonChannel(channel) ? (this.config.photon?.reactions ?? true) : true;
  }

  private getChatVerbosity(chatId: string): VerbosityLevel {
    return this.verbosityByChatId.get(chatId) ?? "brief";
  }

  private getChatToolProgressMode(chatId: string): ToolProgressMode {
    return (
      this.toolProgressModeByChatId.get(chatId) ??
      this.config.toolProgressMode ??
      "auto"
    );
  }

  private getChatToolProgressKeep(chatId: string): boolean {
    return (
      this.toolProgressKeepByChatId.get(chatId) ??
      this.config.toolProgressKeep ??
      false
    );
  }

  /**
   * Decides whether a turn should render a single in-place edited progress card
   * (Telegram/Discord/Slack) instead of periodic silence pulses (iMessage/Photon).
   */
  private shouldUseLiveProgressEdit(chatId: string, channelName: string): boolean {
    if (this.getChatVerbosity(chatId) === "off") {
      return false;
    }
    const mode = this.getChatToolProgressMode(chatId);
    if (mode === "off" || mode === "silence") {
      return false;
    }
    if (mode === "edit") {
      return Boolean(this.getChannelCapabilities(chatId, channelName)?.editMessage);
    }
    if (this.channel.supportsLiveProgressEdit) {
      return this.channel.supportsLiveProgressEdit(chatId);
    }
    return Boolean(this.channel.editMessage) && !isPhotonChannel(channelName);
  }

  /** Live ingress debounce: static dep override, else the hot-reloadable config value. */
  private getBurstDebounceMs(): number {
    return this.staticBurstDebounceMs !== undefined
      ? this.staticBurstDebounceMs
      : (this.config.ingressDebounceMs ?? 0);
  }

  /**
   * Resolve capabilities for the adapter serving `chatId` (hub-aware). Falls back
   * to method reflection when the channel is a bare adapter (tests, direct use).
   */
  private getChannelCapabilities(
    chatId: string,
    channelName: string,
  ): ResolvedChannelCapabilities | undefined {
    if (this.channel.getChannelCapabilities) {
      try {
        return this.channel.getChannelCapabilities(chatId);
      } catch {
        // Unroutable chat; fall through to adapter reflection.
      }
    }
    const { adapter } = this.resolveNativeAdapter(chatId, channelName);
    return resolveAdapterCapabilities(adapter as ChannelAdapter | undefined);
  }

  /** Resolve the underlying adapter + raw platform chat id for native (Photon) calls. */
  private resolveNativeAdapter(
    chatId: string,
    channelName: string,
  ): { adapter: unknown; rawChatId: string } {
    if (this.channel.resolveTarget) {
      try {
        const target = this.channel.resolveTarget(chatId);
        return { adapter: target.adapter, rawChatId: target.rawChatId };
      } catch {
        // Fall through to the simpler resolution paths below.
      }
    }
    if (this.channel.getAdapter) {
      return {
        adapter: this.channel.getAdapter(channelName),
        rawChatId: splitQualifiedChatId(chatId).chatId,
      };
    }
    return {
      adapter: this.channel,
      rawChatId: splitQualifiedChatId(chatId).chatId,
    };
  }

  private rememberLastPrompt(chatId: string, text: string): void {
    if (!text.trim()) {
      return;
    }
    this.lastPromptByChatId.delete(chatId);
    this.lastPromptByChatId.set(chatId, text);
    while (this.lastPromptByChatId.size > MAX_LAST_PROMPTS) {
      const oldest = this.lastPromptByChatId.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.lastPromptByChatId.delete(oldest);
    }
  }

  /**
   * Prepends reply-quote context so the agent can resolve "this"/"that" references.
   * Wave 8A adds these optional fields to InboundMessage; read them defensively.
   */
  private withReplyQuote(msg: InboundMessage, text: string): string {
    const quote = msg as InboundWithQuote;
    const raw = typeof quote.replyToText === "string" ? quote.replyToText.trim() : "";
    if (!raw) {
      return text;
    }
    const snippet = raw.slice(0, REPLY_QUOTE_SNIPPET_MAX);
    const label =
      quote.replyToIsOwnMessage === true
        ? "previous assistant message"
        : "quoted message";
    return `[Replying to ${label}: "${snippet}"]\n\n${text}`;
  }

  private stripGroupMention(text: string, isGroup: boolean): string {
    if (!isGroup || !text) {
      return text;
    }
    let out = text.trim();
    for (const pattern of this.config.groupMentionPatterns) {
      const trimmed = pattern.trim();
      if (!trimmed) continue;
      const re = new RegExp(`^${escapeRegExp(trimmed)}(?=$|[\\s:,.!?])[:,\\s]*`, "i");
      out = out.replace(re, "").trim();
    }
    return out;
  }

  private cacheSessionList(chatId: string, list: AcpSessionSummary[]): void {
    this.sessionListCache.delete(chatId);
    this.sessionListCache.set(chatId, list);
    while (this.sessionListCache.size > MAX_SESSION_LIST_CACHE) {
      const oldest = this.sessionListCache.keys().next().value;
      if (oldest === undefined) break;
      this.sessionListCache.delete(oldest);
    }
  }

  private hydrateChatFromStore(chatId: string): void {
    if (this.hydratedChats.has(chatId)) {
      return;
    }
    this.hydratedChats.add(chatId);
    const stored = this.store.getSession(chatId);
    if (!stored) {
      return;
    }
    if (stored.busyMode) {
      this.backend.setBusyMode?.(chatId, stored.busyMode);
      this.fallbackBusyModes.set(chatId, stored.busyMode);
    }
    if (stored.approvalMode) {
      this.backend.setApprovalMode?.(chatId, stored.approvalMode);
      this.fallbackApprovalModes.set(chatId, stored.approvalMode);
    }
  }

  private getSessionGeneration(chatId: string): number {
    return this.sessionGenerations.get(chatId) ?? 0;
  }

  private bumpSessionGeneration(chatId: string): number {
    const next = this.getSessionGeneration(chatId) + 1;
    this.sessionGenerations.set(chatId, next);
    return next;
  }

  private isChatBusy(chatId: string): boolean {
    return (
      this.turnExecutor.isChatActive(chatId) ||
      (this.backend.isBusy?.(chatId) ?? false)
    );
  }

  private getEnabledPhotonCommands(): PhotonNativeCommandName[] {
    const configured = this.config.photon?.nativeCommands;
    return ALL_PHOTON_NATIVE_COMMANDS.filter(
      (cmd) =>
        (!configured || configured.has(cmd)) &&
        !this.unsupportedPhotonCommands.has(cmd),
    );
  }

  private async steerActiveTurn(
    chatId: string,
    text: string,
    attachments?: InboundAttachment[],
  ): Promise<boolean> {
    await this.turnExecutor.flushPendingOutput(chatId);
    return (await this.backend.steerTurn?.(chatId, text, attachments)) ?? false;
  }

  private getChatBusyMode(chatId: string): BusyMode {
    this.hydrateChatFromStore(chatId);
    if (this.backend.getBusyMode) {
      return this.backend.getBusyMode(chatId);
    }
    return (
      this.fallbackBusyModes.get(chatId) ??
      this.store.getSession(chatId)?.busyMode ??
      this.config.defaultBusyMode ??
      "steer"
    );
  }

  private async setChatBusyMode(chatId: string, mode: BusyMode): Promise<void> {
    this.hydratedChats.add(chatId);
    this.backend.setBusyMode?.(chatId, mode);
    this.fallbackBusyModes.set(chatId, mode);
    await this.ensureSessionRecord(chatId, { busyMode: mode });
  }

  private getChatApprovalMode(chatId: string): ApprovalMode {
    this.hydrateChatFromStore(chatId);
    if (this.backend.getApprovalMode) {
      return this.backend.getApprovalMode(chatId);
    }
    return (
      this.fallbackApprovalModes.get(chatId) ??
      this.store.getSession(chatId)?.approvalMode ??
      this.config.approvalMode
    );
  }

  private async setChatApprovalMode(
    chatId: string,
    mode: ApprovalMode,
  ): Promise<void> {
    this.hydratedChats.add(chatId);
    this.backend.setApprovalMode?.(chatId, mode);
    this.fallbackApprovalModes.set(chatId, mode);
    await this.ensureSessionRecord(chatId, { approvalMode: mode });
  }

  private getChatQueue(chatId: string): string[] {
    const entries = this.backend.getQueue
      ? this.backend.getQueue(chatId)
      : this.fallbackQueues.get(chatId) ?? [];
    return entries.map((entry) =>
      entry.text.trim() ? entry.text : entry.attachments.length > 0 ? "[attachment]" : "",
    );
  }

  private enqueueChatPrompt(
    chatId: string,
    msg: InboundMessage,
    prompt: string,
    attachments: InboundAttachment[] = [],
  ): number {
    this.stopDrainChats.delete(chatId);
    const entry: QueuedPrompt = { msg, text: prompt, attachments };
    if (this.backend.enqueuePrompt) {
      return this.backend.enqueuePrompt(chatId, entry);
    }
    const q = this.fallbackQueues.get(chatId) ?? [];
    q.push(entry);
    this.fallbackQueues.set(chatId, q);
    return q.length;
  }

  private shiftChatQueue(chatId: string): QueuedPrompt | undefined {
    if (this.backend.shiftQueuedPrompt) {
      return this.backend.shiftQueuedPrompt(chatId);
    }
    if (this.backend.getQueue && this.backend.clearQueue && this.backend.enqueuePrompt) {
      const items = [...this.backend.getQueue(chatId)];
      if (items.length === 0) {
        return undefined;
      }
      const next = items.shift()!;
      this.backend.clearQueue(chatId);
      for (const rest of items) {
        this.backend.enqueuePrompt(chatId, rest);
      }
      return next;
    }
    return this.fallbackQueues.get(chatId)?.shift();
  }

  private clearChatQueue(chatId: string): number {
    if (this.backend.clearQueue) {
      return this.backend.clearQueue(chatId);
    }
    const q = this.fallbackQueues.get(chatId);
    const count = q?.length ?? 0;
    this.fallbackQueues.delete(chatId);
    return count;
  }

  /** Channel group a chat belongs to: qualified prefix, else the channel name (hub legacy => photon). */
  private resolveChannelGroup(chatId: string): string {
    return (
      splitQualifiedChatId(chatId).channel ??
      (this.channel.name === "hub" ? "photon" : this.channel.name)
    );
  }

  /** Resolve this chat's working directory: stored cwd, then per-channel default, then global default. */
  private resolveDefaultCwd(chatId: string): string {
    const channelGroup = this.resolveChannelGroup(chatId);
    return (
      this.store.getSession(chatId)?.cwd ??
      this.config.channelDefaultCwds?.[channelGroup as ChannelName] ??
      this.config.defaultCwd
    );
  }

  private async ensureSessionRecord(
    chatId: string,
    patch: Partial<SessionInfo> = {},
  ): Promise<SessionInfo> {
    const existing = this.store.getSession(chatId);
    const now = Date.now();
    const channelGroup =
      existing?.channelGroup ?? this.resolveChannelGroup(chatId);

    let title = existing?.title;
    if (!title) {
      const siblings = this.store.countSessionsByChannel(channelGroup, chatId);
      title = `[${channelGroup}] Session #${siblings + 1}`;
    }

    const merged: SessionInfo = {
      chatId,
      sessionId: existing?.sessionId ?? "",
      cwd:
        existing?.cwd ??
        this.config.channelDefaultCwds?.[channelGroup as ChannelName] ??
        this.config.defaultCwd,
      // Only an explicit chat choice is persisted. Deployment defaults stay in
      // config and are resolved by the backend when a new ACP session is
      // created, so a hot-reload to blank/`agy` is not overridden by a stale
      // value copied into the session record.
      model: existing?.model,
      effort: existing?.effort,
      mode: existing?.mode,
      approvalMode: existing?.approvalMode ?? this.getChatApprovalMode(chatId),
      busyMode: existing?.busyMode ?? this.getChatBusyMode(chatId),
      title,
      channelGroup,
      onboarded: existing?.onboarded,
      promptInjected: existing?.promptInjected,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      ...patch,
    };
    await this.store.upsertSession(merged, { ensureChannelBinding: channelGroup });

    if (merged.sessionId) {
      this.conversationSync
        ?.syncSessionGroup({
          sessionId: merged.sessionId,
          channelGroup: merged.channelGroup ?? this.resolveChannelGroup(chatId),
          title: merged.title,
        })
        .catch(() => {});
    }

    return merged;
  }

  private async handleSlashCommand(
    msg: InboundMessage,
    senderId: string,
    cmd: string,
    args: string,
  ): Promise<void> {
    const { chatId } = msg;
    const busy = this.isChatBusy(chatId);

    if (busy && !ALWAYS_DISPATCHABLE_COMMANDS.has(cmd)) {
      await this.sendReply(
        chatId,
        "Agent is currently busy. Wait for completion, or use /stop, /status, /queue, /steer, /approve, or /deny.",
        msg.id,
      );
      return;
    }

    const reactionsOn = this.reactionsEnabled(msg.channel) && Boolean(this.channel.react);
    const slow = SLOW_SLASH_COMMANDS.has(cmd);
    if (reactionsOn && slow) {
      this.channel.react!(chatId, msg.id, "👀").catch(() => {});
    }

    try {
      const delegated = await this.dispatchSlashCommand(msg, senderId, cmd, args, busy);
      // A delegated turn owns its reactions (👀 -> 👍 / 🛑 / [[react:...]] / [[silent]]).
      // A trailing 👍 here would clobber explicit reactions or silence.
      if (reactionsOn && !delegated) {
        // Fast commands confirm immediately after replying; slow ones report completion here.
        this.channel.react!(chatId, msg.id, "👍").catch(() => {});
      }
    } catch (err) {
      if (reactionsOn) {
        this.channel.react!(chatId, msg.id, "👎").catch(() => {});
      }
      throw err;
    }
  }

  /** Returns `true` when the command delegated to a turn via `handleUserPrompt`. */
  private async dispatchSlashCommand(
    msg: InboundMessage,
    senderId: string,
    cmd: string,
    args: string,
    busy: boolean,
  ): Promise<boolean> {
    let delegated = false;
    const ctx = this.createCommandContext(msg, senderId, cmd, args, busy, () => {
      delegated = true;
    });

    if (await handleSystemCommand(ctx, cmd)) {
      return delegated;
    }
    if (await handleSessionCommand(ctx, cmd)) {
      return delegated;
    }
    if (await handleLoopCommand(ctx, cmd)) {
      return delegated;
    }

    if (cmd === "poll" || cmd === "bg" || cmd === "unsend" || cmd === "card") {
      const { adapter, rawChatId } = ctx.resolveNativeAdapter();
      await handlePhotonNativeCommand({
        cmd,
        args,
        chatId: msg.chatId,
        rawChatId,
        channelName: msg.channel,
        replyToMessageId: msg.id,
        attachments: msg.attachments,
        adapter,
        enabledCommands: this.config.photon?.nativeCommands,
        unsupportedCommands: this.unsupportedPhotonCommands,
        sendReply: (to, text, replyTo) => this.sendReply(to, text, replyTo),
      });
      return delegated;
    }

    const configuredPassthrough = this.config.acpPassthroughCommands;
    const allowAdvertised =
      configuredPassthrough === undefined || configuredPassthrough.has("*");
    const passthrough =
      configuredPassthrough ?? new Set(DEFAULT_ACP_PASSTHROUGH_COMMANDS);
    const advertised = allowAdvertised
      ? (this.backend.getAvailableCommands?.() ?? []).map((c) =>
          c.trim().toLowerCase().replace(/^\/+/, ""),
        )
      : [];
    if (passthrough.has(cmd) || advertised.includes(cmd)) {
      const nativePrompt = args ? `/${cmd} ${args}` : `/${cmd}`;
      delegated = true;
      await this.handleUserPrompt(msg, nativePrompt, msg.attachments ?? []);
      return delegated;
    }

    await this.sendReply(
      msg.chatId,
      `Unknown command: /${cmd}. Send /help for available commands.`,
      msg.id,
    );
    return delegated;
  }

  private createCommandContext(
    msg: InboundMessage,
    senderId: string,
    cmd: string,
    args: string,
    busy: boolean,
    onHandleUserPrompt?: () => void,
  ): RouterCommandContext {
    const chatId = msg.chatId;
    const channel = msg.channel || this.channel.name;
    const rawSender = msg.senderId || msg.rawSenderId || "";

    return {
      config: this.config,
      store: this.store,
      backend: this.backend,
      scheduler: this.scheduler,
      msg,
      chatId,
      senderId,
      cmd,
      args,
      busy,
      version: this.version,
      startedAt: this.startedAt,
      sendReply: (to, text, replyTo) => this.sendReply(to, text, replyTo),
      handleUserPrompt: (m, text, attachments) => {
        onHandleUserPrompt?.();
        return this.handleUserPrompt(m, text, attachments);
      },
      steerActiveTurn: (text, attachments) =>
        this.steerActiveTurn(chatId, text, attachments),
      isChannelConnected: () => this.channel.isConnected(),
      getChannelStatuses: () => this.getChannelStatuses(),
      resolveAuthSource: () =>
        this.resolveAuthSource(channel, rawSender, senderId),
      resolveNativeAdapter: () => this.resolveNativeAdapter(chatId, channel),
      getEnabledPhotonCommands: () => this.getEnabledPhotonCommands(),
      isAdminSender: () => this.isAdminSender(channel, rawSender, senderId),
      getVerbosity: () => this.getChatVerbosity(chatId),
      setVerbosity: (level) => this.verbosityByChatId.set(chatId, level),
      getToolProgressMode: () => this.getChatToolProgressMode(chatId),
      setToolProgressMode: (mode) =>
        this.toolProgressModeByChatId.set(chatId, mode),
      getToolProgressKeep: () => this.getChatToolProgressKeep(chatId),
      setToolProgressKeep: (keep) =>
        this.toolProgressKeepByChatId.set(chatId, keep),
      shouldUseLiveProgressEdit: () =>
        this.shouldUseLiveProgressEdit(chatId, channel),
      getApprovalMode: () => this.getChatApprovalMode(chatId),
      setApprovalMode: (mode) => this.setChatApprovalMode(chatId, mode),
      getBusyMode: () => this.getChatBusyMode(chatId),
      setBusyMode: (mode) => this.setChatBusyMode(chatId, mode),
      isBusy: () => this.isChatBusy(chatId),
      getQueue: () => this.getChatQueue(chatId),
      enqueuePrompt: (prompt) =>
        this.enqueueChatPrompt(chatId, msg, prompt, msg.attachments ?? []),
      clearQueue: () => this.clearChatQueue(chatId),
      getPendingPermission: () => this.backend.getPendingPermission?.(chatId),
      getHealthSnapshot: () => this.getHealthSnapshot(),
      getLastPrompt: () => this.lastPromptByChatId.get(chatId),
      resolveChannelGroup: () => this.resolveChannelGroup(chatId),
      resolveChannelGroupFor: (id) => this.resolveChannelGroup(id),
      resolveDefaultCwd: () => this.resolveDefaultCwd(chatId),
      ensureSessionRecord: (patch) => this.ensureSessionRecord(chatId, patch),
      bumpSessionGeneration: () => this.bumpSessionGeneration(chatId),
      forgetChatState: () => {
        this.sessionListCache.delete(chatId);
        this.fallbackBusyModes.delete(chatId);
        this.fallbackApprovalModes.delete(chatId);
        this.hydratedChats.delete(chatId);
      },
      markCancelled: () => {
        this.cancelledByUser.add(chatId);
      },
      unmarkCancelled: () => {
        this.cancelledByUser.delete(chatId);
      },
      markStopDrain: () => {
        this.stopDrainChats.add(chatId);
      },
      unmarkStopDrain: () => {
        this.stopDrainChats.delete(chatId);
      },
      getCachedSessionList: () => this.sessionListCache.get(chatId),
      cacheSessionList: (list) => this.cacheSessionList(chatId, list),
      reloadConfig: this.reloadConfig,
      requestRestart: this.requestRestart,
      fetchQuota: () => this.refreshQuotaSingleFlight(),
    };
  }
  private async handleUserPrompt(
    msg: InboundMessage,
    text: string,
    attachments: InboundAttachment[],
  ): Promise<void> {
    const { chatId } = msg;
    if (this.isChatBusy(chatId)) {
      const mode = this.getChatBusyMode(chatId);
      if (mode === "queue") {
        const pos = this.enqueueChatPrompt(chatId, msg, text, attachments);
        await this.sendReply(
          chatId,
          `Queued (#${pos}). Use /queue to inspect or /stop to cancel.`,
          msg.id,
        );
        return;
      }
      if (mode === "steer") {
        const steered = await this.steerActiveTurn(
          chatId,
          this.withReplyQuote(msg, text),
          attachments,
        );
        if (steered) {
          if (this.reactionsEnabled(msg.channel) && this.channel.react) {
            this.channel.react(chatId, msg.id, "👀").catch(() => {});
          }
          await this.sendReply(
            chatId,
            "💬 Injected into active turn (in-flight).",
            msg.id,
          );
          return;
        }
        if (!this.isChatBusy(chatId)) {
          await this.executeTurn(msg, text, attachments);
          return;
        }
        this.clearChatQueue(chatId);
      }
      // interrupt or steer fallback: enqueue before cancelling so the single executeTurn loop drains it cleanly
      this.enqueueChatPrompt(chatId, msg, text, attachments);
      this.stopDrainChats.delete(chatId);
      this.cancelledByUser.add(chatId);
      await this.backend.cancelTurn(chatId);
      return;
    }

    await this.executeTurn(msg, text, attachments);
  }

  private async executeTurn(
    msg: InboundMessage,
    text: string,
    attachments: InboundAttachment[],
    options: { overrideCwd?: string; isLoop?: boolean; loopJobId?: string } = {},
  ): Promise<void> {
    this.triggerBackgroundQuotaRefresh();
    await this.turnExecutor.executeTurn(msg, text, attachments, options);
  }

  private isQuotaCacheStale(now = Date.now()): boolean {
    return (
      !this.cachedQuota ||
      now - this.cachedQuota.fetchedAt > QUOTA_CHECK_INTERVAL_MS
    );
  }

  private refreshQuotaSingleFlight(): Promise<QuotaSummary> {
    if (!this.quotaRefreshPromise) {
      let pending: Promise<QuotaSummary> | undefined;
      pending = (async () => {
        try {
          const summary = await this.quotaFetcher();
          this.cachedQuota = summary;
          return summary;
        } finally {
          if (this.quotaRefreshPromise === pending) {
            this.quotaRefreshPromise = undefined;
          }
        }
      })();
      this.quotaRefreshPromise = pending;
    }
    return this.quotaRefreshPromise;
  }

  private triggerBackgroundQuotaRefresh(): void {
    if (this.config.quotaWarnThreshold <= 0 || !this.isQuotaCacheStale()) {
      return;
    }
    void this.refreshQuotaSingleFlight().catch(() => {
      // Background quota refresh is best-effort; never reject unhandled or block turns.
    });
  }

  private async maybeGetLowQuotaNotice(): Promise<string> {
    if (this.config.quotaWarnThreshold <= 0) {
      return "";
    }
    if (this.isQuotaCacheStale()) {
      this.triggerBackgroundQuotaRefresh();
    }
    const q = this.cachedQuota;
    if (
      q &&
      q.available &&
      typeof q.fiveHourRemainingPercent === "number" &&
      q.fiveHourRemainingPercent <= this.config.quotaWarnThreshold
    ) {
      return `[Notice: 5h Antigravity quota at ${Math.round(q.fiveHourRemainingPercent)}% remaining]`;
    }
    return "";
  }

  private async sendReply(
    chatId: string,
    text: string,
    replyToMessageId?: string,
    mediaPaths: string[] = [],
    actions?: OutboundActionButton[],
    options?: SendReplyOptions,
  ): Promise<void> {
    if (options?.split === true && text.trim()) {
      const bubbles = splitReplyBubbles(
        text,
        this.config.replySplitMode ?? "marker",
        this.config.replySplitMaxBubbles ?? 8,
      );
      if (bubbles.length > 1) {
        const delayMs = Math.max(0, this.config.replySplitDelayMs ?? 300);
        for (let i = 0; i < bubbles.length; i += 1) {
          if (i > 0 && delayMs > 0) {
            await sleep(delayMs);
          }
          const isFirst = i === 0;
          const isLast = i === bubbles.length - 1;
          await this.channel.sendMessage({
            chatId,
            text: bubbles[i],
            markdown: true,
            replyToMessageId: isFirst ? replyToMessageId : undefined,
            ...(isFirst && options?.effect ? { effect: options.effect } : {}),
            attachments:
              isLast && mediaPaths.length > 0
                ? mediaPaths.map((p) => ({ path: p }))
                : undefined,
            ...(isLast && actions && actions.length > 0 ? { actions } : {}),
          });
          this.lastOutboundAt = Date.now();
        }
        return;
      }
    }

    await this.channel.sendMessage({
      chatId,
      text: text || undefined,
      markdown: true,
      replyToMessageId,
      ...(options?.effect ? { effect: options.effect } : {}),
      attachments:
        mediaPaths.length > 0
          ? mediaPaths.map((p) => ({ path: p }))
          : undefined,
      ...(actions && actions.length > 0 ? { actions } : {}),
    });
    this.lastOutboundAt = Date.now();
  }
}
