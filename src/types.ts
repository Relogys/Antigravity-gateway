export type ApprovalMode = "auto" | "interactive" | "sandbox";

export type BusyMode = "queue" | "interrupt" | "steer";

export type LogLevel = "debug" | "info" | "warn" | "error";

export type ToolProgressMode = "auto" | "edit" | "silence" | "off";

export type ReplySplitMode = "off" | "marker" | "paragraph";

export type AttachmentKind = "image" | "audio" | "video" | "file" | "other";

export interface InboundAttachment {
  type: AttachmentKind;
  mimeType?: string;
  name?: string;
  sizeBytes?: number;
  data?: Buffer;
  localPath?: string;
  url?: string;
  guid?: string;
  read?: () => Promise<Buffer>;
}

export interface InboundMessage {
  id: string;
  channel: string;
  chatId: string;
  senderId: string;
  rawSenderId?: string;
  isGroup: boolean;
  text: string;
  attachments: InboundAttachment[];
  replyToMessageId?: string;
  /** Text of the message this one replies to, when the platform or hub can resolve it. */
  replyToText?: string;
  /** True when the replied-to message was sent by the gateway itself. */
  replyToIsOwnMessage?: boolean;
  timestamp: number;
  service?: "iMessage" | "SMS" | "RCS" | "unknown";
  /** Optional verified sender device identifier reported by the transport (e.g., Spectrum 12.16+). */
  senderDeviceId?: string;
  mentionsBot?: boolean;
  raw?: unknown;
}

/** A turn waiting behind an active one; the original message keeps replies, quotes, and media intact. */
export interface QueuedPrompt {
  msg: InboundMessage;
  text: string;
  attachments: InboundAttachment[];
}

export interface OutboundAttachment {
  path?: string;
  buffer?: Buffer;
  url?: string;
  name?: string;
  mimeType?: string;
}

export interface OutboundActionButton {
  /** Action identifier emitted back on button click (e.g. `perm:once`, `perm:deny`). */
  id: string;
  /** Visible button text. */
  label: string;
  /** Semantic style mapped natively on platforms that support styled buttons. */
  style?: "primary" | "secondary" | "danger";
}

export interface OutboundMessage {
  chatId: string;
  text?: string;
  markdown?: boolean;
  replyToMessageId?: string;
  attachments?: OutboundAttachment[];
  effect?: string;
  /** Optional interactive action buttons (rendered as Telegram inline keyboard / Discord buttons; safely ignored on plain-text channels). */
  actions?: OutboundActionButton[];
}

export type OutboundMediaCategory = "image" | "audio" | "voice" | "video" | "file";

/** Outbound feature declaration every channel adapter exposes for live gateway wiring. */
export interface ChannelCapabilities {
  /** Outbound attachment categories natively supported by this adapter (`[]` or omitted = plain-text only). */
  readonly outboundMedia?: readonly OutboundMediaCategory[];
  /** True when the adapter supports native message effects (`[[effect:...]]`). */
  readonly messageEffects?: boolean;
  /** Optional explicit override for reactions support (otherwise inferred from `typeof adapter.react === "function"`). */
  readonly reactions?: boolean;
  /** Optional explicit override for live message editing (otherwise inferred from `typeof adapter.editMessage === "function"`). */
  readonly editMessage?: boolean;
  /** Extensions the adapter renders as a voice bubble (a distinct form from a plain audio file). */
  readonly voiceExtensions?: readonly string[];
  /** Maximum outbound local attachment size in bytes (defaults to `MAX_INLINE_MEDIA_BYTES`, 20 MiB). */
  readonly maxFileBytes?: number;
}

/** Fully resolved capabilities (declarations merged with runtime method reflection). */
export interface ResolvedChannelCapabilities {
  readonly outboundMedia: readonly OutboundMediaCategory[];
  /**
   * Extensions this channel sends as a voice bubble. The voice bubble is a
   * distinct outbound form, so its extensions stay blocked unless `voice` is
   * allowed, even when the same extension is also a plain audio file.
   */
  readonly voiceExtensions?: readonly string[];
  /** Maximum outbound local attachment size in bytes (defaults to `MAX_INLINE_MEDIA_BYTES`, 20 MiB). */
  readonly maxFileBytes?: number;
  readonly messageEffects: boolean;
  readonly reactions: boolean;
  readonly editMessage: boolean;
  readonly sendTyping: boolean;
}

export interface ChannelAdapter {
  readonly name: string;
  readonly capabilities?: ChannelCapabilities;
  start(onMessage: (msg: InboundMessage) => Promise<void> | void): Promise<void>;
  stop(): Promise<void>;
  sendMessage(msg: OutboundMessage): Promise<{ messageId?: string } | void>;
  sendTyping?(chatId: string, active: boolean): Promise<void>;
  markRead?(chatId: string, messageId?: string): Promise<void>;
  react?(chatId: string, messageId: string, emoji: string): Promise<void>;
  editMessage?(
    chatId: string,
    messageId: string,
    text: string,
    options?: { markdown?: boolean },
  ): Promise<void>;
  deleteMessage?(chatId: string, messageId: string): Promise<void>;
  isConnected(): boolean;
  /** Optional per-channel counters surfaced by `/channels`, health, and the hub. */
  getStats?(): {
    lastInboundAt?: number;
    lastOutboundAt?: number;
    lastHeartbeatAt?: number;
    heartbeatStream?: string;
    heartbeatLineId?: string;
    lastError?: string;
  };
}

export type PhotonNativeCommandName = "poll" | "bg" | "unsend" | "card";

/** Optional iMessage / Photon-native interactive capabilities exposed by PhotonChannelAdapter. */
export interface PhotonNativeCapabilities {
  sendPoll(chatId: string, title: string, options: string[]): Promise<{ messageId?: string }>;
  setBackground(
    chatId: string,
    presetOrClear: string,
    attachment?: { buffer: Buffer; mimeType?: string },
  ): Promise<void>;
  shareContactCard(chatId: string): Promise<void>;
  unsendLastMessage(chatId: string): Promise<{ ok: boolean; messageId?: string; reason?: string }>;
}

export interface ChannelHealthStatus {
  name: string;
  connected: boolean;
  lastInboundAt?: number;
  lastOutboundAt?: number;
  lastHeartbeatAt?: number;
  heartbeatStream?: string;
  heartbeatLineId?: string;
  lastError?: string;
}

export interface SessionInfo {
  chatId: string;
  sessionId: string;
  cwd: string;
  model?: string;
  effort?: string;
  mode?: string;
  approvalMode: ApprovalMode;
  busyMode: BusyMode;
  title?: string;
  channelGroup?: string;
  onboarded?: boolean;
  /** True once the first-turn prompt/capability preamble has been injected for the active sessionId (reset on /new and /compact). */
  promptInjected?: boolean;
  createdAt: number;
  updatedAt: number;
}

/** How a session setting is known: reported by AGY, requested as a preference/override, or not yet known. */
export type SessionSettingSource =
  | "reported"
  | "preferred"
  | "explicit"
  | "inherited"
  | "unknown";

export interface SessionSettingSnapshot {
  value?: string;
  source: SessionSettingSource;
}

/**
 * In-memory truth for `/status`: current values AGY actually reported plus the
 * gateway's requested preference. Never persisted into `state.json`, so a
 * restart or `/new` cannot present stale metadata as an effective setting.
 */
export interface SessionDefaultsSnapshot {
  live: boolean;
  model: SessionSettingSnapshot;
  effort: SessionSettingSnapshot;
  mode: SessionSettingSnapshot;
}

export interface BoundChannelRecord {
  channel: string;
  groupName: string;
  firstBoundAt: number;
  defaultChatId?: string;
  defaultSessionId?: string;
}

export interface ModelCatalogEntry {
  id: string;
  name: string;
  efforts?: string[];
}

export type TurnActivityPhase =
  | "starting"
  | "thinking"
  | "tool"
  | "streaming"
  | "retrying";

export interface TurnActivitySnapshot {
  chatId: string;
  startedAt: number;
  lastActivityAt: number;
  phase: TurnActivityPhase;
  model?: string;
  effort?: string;
  currentTool?: string;
  toolCount: number;
  retryCount: number;
  maxRetries: number;
  lastRetryReason?: string;
}

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: string;
}

export interface PendingPermission {
  id: string;
  chatId: string;
  sessionId: string;
  toolCallId: string;
  title: string;
  kind?: string;
  /** Canonical sender key of the user whose turn triggered this permission prompt. */
  requesterSenderId?: string;
  options: PermissionOption[];
  createdAt: number;
  resolve: (optionId: string | null) => void;
}

export interface ToolCallEvent {
  toolCallId: string;
  title: string;
  status: string;
  kind?: string;
  output?: string;
}

export interface CompactionUpdateEvent {
  compactionId: string;
  status: string;
  summaryText?: string;
  error?: string;
}

export interface CompactionSummaryChunkEvent {
  compactionId: string;
  text: string;
}

export interface AgentTurnCallbacks {
  onTextDelta?: (delta: string) => Promise<void> | void;
  onThoughtDelta?: (delta: string) => Promise<void> | void;
  onToolCall?: (event: ToolCallEvent) => Promise<void> | void;
  onCompactionUpdate?: (event: CompactionUpdateEvent) => Promise<void> | void;
  onCompactionSummaryChunk?: (event: CompactionSummaryChunkEvent) => Promise<void> | void;
  onPermissionRequest?: (
    perm: Omit<PendingPermission, "id" | "chatId" | "resolve" | "createdAt">,
  ) => Promise<string | null>;
}

export interface AgentTurnInput {
  chatId: string;
  sessionId?: string;
  cwd: string;
  text: string;
  attachments?: InboundAttachment[];
  model?: string;
  effort?: string;
  approvalMode?: ApprovalMode;
  /** Canonical sender key of the user initiating this turn (used to bind group approvals). */
  requesterSenderId?: string;
  callbacks?: AgentTurnCallbacks;
}

export interface TurnTokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

export interface SessionContextUsage {
  used: number;
  size: number;
  remaining: number;
  usedPercent: number;
  remainingPercent: number;
  updatedAt: number;
  lastTurnUsage?: TurnTokenUsage;
}

export interface AgentTurnResult {
  sessionId: string;
  text: string;
  stopReason: string;
}

export interface AcpSessionSummary {
  sessionId: string;
  cwd: string;
  title?: string;
  updatedAt?: string;
}

/**
 * C2: outcome of a config command — `applied` (sent to the live session),
 * `saved` (no live session; persisted preference only), or `failed` (a live
 * session existed but the apply failed). Only `applied` permits a "set to" reply.
 */
export type ConfigApplyStatus = "applied" | "saved" | "failed";

export interface AgentBackend {
  start?(): Promise<void>;
  stop(): Promise<void>;
  sendTurn(input: AgentTurnInput): Promise<AgentTurnResult>;
  /** Inject a live mid-turn steering prompt into an active turn without cancelling running tools. */
  steerTurn?(
    chatId: string,
    text: string,
    attachments?: InboundAttachment[],
  ): Promise<boolean>;
  cancelTurn(chatId: string): Promise<boolean>;
  resetSession(chatId: string, options?: { clearModelAndEffort?: boolean }): Promise<void>;
  listSessions(cwd?: string): Promise<AcpSessionSummary[]>;
  attachSession?(chatId: string, sessionId: string, cwd: string): Promise<void>;
  setConfigOption?(chatId: string, configId: string, value: string): Promise<ConfigApplyStatus | void>;
  setMode?(chatId: string, modeId: string): Promise<ConfigApplyStatus | void>;
  getSessionContextUsage?(chatId: string): SessionContextUsage | undefined;
}

export interface LoopJob {
  id: string;
  chatId: string;
  prompt: string;
  intervalMs?: number;
  cron?: string;
  cwd?: string;
  enabled: boolean;
  lastRunAt?: number;
  nextRunAt?: number;
  /** Number of consecutive transient delivery failures (used for one-shot/reminder retries). */
  failedAttempts?: number;
  /** Most recent transient failure message, if any. */
  lastError?: string;
  createdAt: number;
}

export interface QuotaBucket {
  id: string;
  name: string;
  window: "5h" | "weekly" | string;
  remainingFraction: number;
  remainingPercent: number;
  resetTime: string;
  description?: string;
}

export interface QuotaGroup {
  name: string;
  description?: string;
  buckets: QuotaBucket[];
}

export interface QuotaSummary {
  available: boolean;
  fetchedAt: number;
  groups: QuotaGroup[];
  fiveHourRemainingPercent?: number;
  fiveHourResetTime?: string;
  weeklyRemainingPercent?: number;
  weeklyResetTime?: string;
  rawText?: string;
  error?: string;
}

export interface HealthSnapshot {
  status: "ok" | "degraded" | "starting";
  startedAt: number;
  uptimeMs: number;
  channelConnected: boolean;
  activeSessions: number;
  activeTurns: number;
  pendingPermissions: number;
  activeLoops: number;
  lastInboundAt?: number;
  lastOutboundAt?: number;
  lastError?: string;
  /** Per-channel connection state keyed by channel name (multi-channel hub). */
  channels?: Record<string, ChannelHealthStatus>;
}
