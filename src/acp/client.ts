import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import type {
  AcpSessionSummary,
  AgentTurnCallbacks,
  AgentTurnResult,
  ApprovalMode,
  InboundAttachment,
  ModelCatalogEntry,
  SessionContextUsage,
  TurnTokenUsage,
} from "../types.js";
import { mapWithConcurrency } from "../channels/utils.js";
import { redactSecrets } from "../logger.js";
import { normalizeAcpCwd } from "./paths.js";

export const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MiB
const INIT_TIMEOUT_MS = 30_000;
const CATALOG_HYDRATE_TIMEOUT_MS = 15_000;
const STOP_GRACE_MS = 1500;
const MAX_SESSION_USAGE_ENTRIES = 200;
const EFFORT_TOKENS = new Set(["low", "medium", "high", "xhigh", "max"]);

function isMethodNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const record = err as Record<string, unknown>;
  const nested =
    record.error && typeof record.error === "object"
      ? (record.error as Record<string, unknown>)
      : undefined;
  const code = record.code !== undefined ? record.code : nested?.code;
  return code === -32601 || code === "-32601";
}

function toError(err: unknown): Error {
  if (err instanceof Error) {
    return err;
  }
  if (err && typeof err === "object") {
    const record = err as Record<string, unknown>;
    const nested =
      record.error && typeof record.error === "object"
        ? (record.error as Record<string, unknown>)
        : undefined;
    const rawMsg =
      typeof record.message === "string" && record.message.trim()
        ? record.message
        : typeof nested?.message === "string" && nested.message.trim()
          ? nested.message
          : undefined;
    const msg =
      rawMsg ??
      (() => {
        try {
          return JSON.stringify(err);
        } catch {
          return String(err);
        }
      })();
    const wrapped = new Error(msg) as Error & { code?: unknown; data?: unknown };
    const code = record.code !== undefined ? record.code : nested?.code;
    const data = record.data !== undefined ? record.data : nested?.data;
    if (code !== undefined) {
      wrapped.code = code;
    }
    if (data !== undefined) {
      wrapped.data = data;
    }
    return wrapped;
  }
  return new Error(String(err));
}

const WINDOWS_RUNTIME_ENV_KEYS = [
  "SYSTEMROOT",
  "SystemRoot",
  "COMSPEC",
  "TEMP",
  "TMP",
  "PATHEXT",
  "WINDIR",
  "PATH",
  "Path",
] as const;

/**
 * Gateway/channel credential and internal-config variable families that must
 * never leak into the spawned agent process (it can log its env to telemetry).
 */
const SENSITIVE_ENV_PREFIXES = [
  "SPECTRUM_",
  "PHOTON_",
  "TELEGRAM_",
  "DISCORD_",
  "SLACK_",
  "FEISHU_",
  "DINGTALK_",
  "ONEBOT_",
  "WEBHOOK_",
  "WECOM_",
  "WEIXIN_",
  "QQBOT_",
  "MATRIX_",
  "MATTERMOST_",
  "LINE_",
  "IRC_",
  "WHATSAPP_",
  "ZULIP_",
  "ROCKETCHAT_",
  "SIGNAL_",
  "TEAMS_",
  "GOOGLECHAT_",
  "HEALTH_",
  "TOOL_PROGRESS_",
  "PROGRESS_SILENCE_",
  "SESSION_STALL_",
] as const;

const SENSITIVE_ENV_EXACT_KEYS = new Set([
  "ANTIGRAVITY_CSRF_TOKEN",
  "ANTIGRAVITY_LS_ADDRESS",
  "ALLOWED_SENDERS",
  "ADMIN_SENDERS",
  "ALLOW_GROUPS",
  "GROUP_MENTION_PATTERNS",
  "AGY_PASSTHROUGH_ENV",
  "QUOTA_WARN_THRESHOLD",
  "TURN_MAX_RETRIES",
  "INGRESS_DEBOUNCE_MS",
  "AUTO_BOOTSTRAP_CHANNEL_SESSION",
  "DEFAULT_BUSY_MODE",
  "STREAM_INTERMEDIATE_REPLIES",
]);

/** True for any gateway/channel credential or internal config env variable. */
export function isSensitiveGatewayEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (SENSITIVE_ENV_EXACT_KEYS.has(upper)) {
    return true;
  }
  return SENSITIVE_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/**
 * Build a child-process env that strips gateway/channel credentials and keeps
 * Windows runtime variables intact. Dropping SYSTEMROOT/TEMP makes Python
 * agents fail with WinError 10106. Keys in `passthroughKeys` (case-insensitive)
 * opt back in even when they match a sensitive family.
 */
export function buildChildProcessEnv(
  baseEnv: NodeJS.ProcessEnv,
  overrides: Record<string, string | undefined> = {},
  passthroughKeys: readonly string[] = [],
): NodeJS.ProcessEnv {
  const passthrough = new Set(passthroughKeys.map((key) => key.toUpperCase()));
  const env: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) {
      continue;
    }
    if (isSensitiveGatewayEnvKey(key) && !passthrough.has(key.toUpperCase())) {
      continue;
    }
    env[key] = value;
  }

  for (const key of WINDOWS_RUNTIME_ENV_KEYS) {
    const value = baseEnv[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }

  env.PYTHONUTF8 = baseEnv.PYTHONUTF8 ?? "1";

  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }

  return env;
}

/**
 * Client capabilities advertised to `agy acp` during `initialize`.
 * `session.compaction` opts into ACP v2.12+ ID-addressed context-compaction
 * updates (`compaction_update` / `compaction_summary_chunk`) so native
 * `/compact` turns can stream progress and summaries.
 */
export const ACP_CLIENT_CAPABILITIES: acp.ClientCapabilities = {
  fs: { readTextFile: false, writeTextFile: false },
  session: { compaction: {} },
};

export interface AgyAcpClientOptions {
  agyBin: string;
  defaultCwd: string;
  approvalMode: ApprovalMode;
  geminiApiKey?: string;
  extraArgs?: string[];
  clientName?: string;
  clientVersion?: string;
  onStderr?: (line: string) => void;
  /** Gateway env keys to forward to the child despite the sensitive-key filter. */
  passthroughEnv?: string[];
}

export interface SessionConfigOption {
  id: string;
  name: string;
  category?: string;
  type: string;
  currentValue?: string | boolean;
  options?: Array<{ value: string; name: string; description?: string }>;
}

export interface NewSessionInfo {
  sessionId: string;
  models?: {
    currentModelId?: string;
    availableModels?: Array<{ modelId: string; name?: string }>;
  };
  modes?: {
    currentModeId?: string;
    availableModes?: Array<{ id: string; name?: string; description?: string }>;
  };
  configOptions?: SessionConfigOption[];
}

export type AcpPermissionHandler = (
  req: acp.RequestPermissionRequest,
) => Promise<acp.RequestPermissionResponse>;

interface ActiveTurnState {
  sessionId: string;
  textChunks: string[];
  /** Latest summary text per compaction ID, accumulated from compaction updates/chunks. */
  compactionSummaries: Map<string, string>;
  /** Most recent compaction lifecycle status reported for this turn. */
  compactionStatus?: string;
  /** Most recent compaction error reported for this turn. */
  compactionError?: string;
  callbacks?: AgentTurnCallbacks;
  permissionHandler?: AcpPermissionHandler;
  inFlightCount: number;
  latestRequestId: number;
  anyResolved: boolean;
  lastStopReason: string;
  lastError?: unknown;
  latestOutcome?: { ok: true; stopReason: string } | { ok: false; error: Error };
  resolve: (stopReason: string) => void;
  reject: (err: Error) => void;
}

export class AgyAcpClient {
  private proc: ChildProcess | null = null;
  private connection: acp.ClientConnection | null = null;
  private startPromise: Promise<acp.ClientConnection> | null = null;
  private initResult: acp.InitializeResponse | null = null;
  private sessionResumeUnsupported = false;
  private readonly activeTurns = new Map<string, ActiveTurnState>();
  private readonly replayingSessions = new Set<string>();
  private readonly sessionPermissionHandlers = new Map<string, AcpPermissionHandler>();
  private readonly sessionUsageById = new Map<string, SessionContextUsage>();
  private readonly pendingLastTurnUsageById = new Map<string, TurnTokenUsage>();

  private cachedAvailableModels: string[] = [];
  private cachedBaseModels: string[] = [];
  private cachedEfforts: string[] = ["low", "medium", "high", "xhigh"];
  private cachedModes: string[] = ["default", "accept-edits", "auto", "plan"];
  private cachedConfigOptions: SessionConfigOption[] = [];
  private cachedModelCatalog: ModelCatalogEntry[] = [];
  private lastCatalogError: string | undefined;
  private cachedAvailableCommands: string[] = [];
  private readonly availableCommandsListeners = new Set<(names: string[]) => void>();
  private catalogPromise: Promise<ModelCatalogEntry[]> | null = null;

  constructor(private readonly options: AgyAcpClientOptions) {}

  isRunning(): boolean {
    return this.connection !== null && this.proc !== null && this.proc.exitCode === null;
  }

  getInitializeResult(): acp.InitializeResponse | null {
    return this.initResult;
  }

  getAvailableModels(): string[] {
    return [...this.cachedAvailableModels];
  }

  getAvailableBaseModels(): string[] {
    return [...this.cachedBaseModels];
  }

  getAvailableEfforts(): string[] {
    return [...this.cachedEfforts];
  }

  getAvailableModes(): string[] {
    return [...this.cachedModes];
  }

  getConfigOptions(): SessionConfigOption[] {
    return [...this.cachedConfigOptions];
  }

  /** Slash command names advertised by `agy acp` via `available_commands_update` (lowercased, no leading `/`). */
  getAvailableCommands(): string[] {
    return [...this.cachedAvailableCommands];
  }

  /** Subscribe to `available_commands_update`; returns an unsubscribe function. */
  onAvailableCommandsChanged(listener: (names: string[]) => void): () => void {
    this.availableCommandsListeners.add(listener);
    return () => this.availableCommandsListeners.delete(listener);
  }

  /** Shallow copy of the live model catalog hydrated from the most recent session metadata. */
  getModelCatalog(): ModelCatalogEntry[] {
    return [...this.cachedModelCatalog];
  }

  /** Concise, redacted error from the most recent catalog hydration attempt, if it failed or returned empty. */
  getLastCatalogError(): string | undefined {
    return this.lastCatalogError;
  }

  getSessionUsage(sessionId: string): SessionContextUsage | undefined {
    const entry = this.sessionUsageById.get(sessionId);
    if (!entry) {
      return undefined;
    }
    return {
      ...entry,
      ...(entry.lastTurnUsage ? { lastTurnUsage: { ...entry.lastTurnUsage } } : {}),
    };
  }

  /**
   * Returns the live model catalog, hydrating it via a throwaway single-flight
   * `newSession(cwd)` (bounded by `timeoutMs`) if empty or when `forceRefresh`
   * is true. Never throws when ACP is offline: records `lastCatalogError`, logs
   * a redacted warning, and falls back to whatever metadata is cached so far.
   */
  async ensureCatalogLoaded(
    cwd: string,
    options?: { forceRefresh?: boolean; timeoutMs?: number },
  ): Promise<ModelCatalogEntry[]> {
    const forceRefresh = options?.forceRefresh === true;
    const timeoutMs = options?.timeoutMs ?? CATALOG_HYDRATE_TIMEOUT_MS;

    if (!forceRefresh && this.cachedModelCatalog.length > 0) {
      return this.getModelCatalog();
    }
    if (!forceRefresh && this.catalogPromise) {
      return this.catalogPromise;
    }

    const normalizedCwd = normalizeAcpCwd(cwd);
    const run = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      const probePromise = (async () => {
        await this.ensureStarted();
        return this.newSession(normalizedCwd);
      })();
      try {
        const info = await Promise.race([
          probePromise,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              reject(new Error(`model catalog probe timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            timer.unref?.();
          }),
        ]);
        const freshCatalog = this.buildModelCatalog(info);
        if (freshCatalog.length > 0) {
          this.cachedModelCatalog = freshCatalog;
          this.lastCatalogError = undefined;
        } else if (forceRefresh || this.cachedModelCatalog.length === 0) {
          const msg = "ACP session/new returned no models";
          this.lastCatalogError = msg;
          console.warn(`[acp] Failed to load model catalog: ${msg}`);
        }
        if (info?.sessionId) {
          await this.closeSession(info.sessionId).catch(() => undefined);
        }
      } catch (err) {
        if (timedOut) {
          probePromise.then(
            (lateInfo) => {
              if (lateInfo?.sessionId) {
                void this.closeSession(lateInfo.sessionId).catch(() => undefined);
              }
            },
            () => undefined,
          );
        }
        const rawMsg = err instanceof Error ? err.message : String(err);
        const safeMsg = redactSecrets(rawMsg.split(/\r?\n/)[0]?.trim() || "unknown error").slice(
          0,
          200,
        );
        this.lastCatalogError = safeMsg;
        console.warn(`[acp] Failed to load model catalog: ${safeMsg}`);
      } finally {
        if (timer) {
          clearTimeout(timer);
        }
      }
      return this.getModelCatalog();
    })();

    const wrapped = run.finally(() => {
      if (this.catalogPromise === wrapped) {
        this.catalogPromise = null;
      }
    });
    this.catalogPromise = wrapped;
    return wrapped;
  }

  setSessionPermissionHandler(
    sessionId: string,
    handler: AcpPermissionHandler | undefined,
  ): void {
    if (handler) {
      this.sessionPermissionHandlers.set(sessionId, handler);
    } else {
      this.sessionPermissionHandlers.delete(sessionId);
    }
  }

  async ensureStarted(): Promise<acp.ClientConnection> {
    if (this.connection && this.proc && this.proc.exitCode === null && !this.proc.killed) {
      return this.connection;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = this.spawnAndInitialize().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async spawnAndInitialize(): Promise<acp.ClientConnection> {
    const args = ["acp"];
    if (this.options.approvalMode === "auto") {
      args.push("--dangerously-skip-permissions");
    } else if (this.options.approvalMode === "sandbox") {
      args.push("--sandbox");
    }
    if (this.options.extraArgs && this.options.extraArgs.length > 0) {
      args.push(...this.options.extraArgs);
    }

    const env = buildChildProcessEnv(
      process.env,
      { GEMINI_API_KEY: this.options.geminiApiKey },
      this.options.passthroughEnv,
    );

    const spawnCwd = normalizeAcpCwd(this.options.defaultCwd);
    const proc = spawn(this.options.agyBin, args, {
      cwd: spawnCwd || undefined,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    if (!proc.stdin || !proc.stdout) {
      proc.kill();
      throw new Error("Failed to open stdio pipes for agy acp process");
    }

    proc.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text && this.options.onStderr) {
        this.options.onStderr(text);
      }
    });

    const input = Writable.toWeb(proc.stdin);
    const output = Readable.toWeb(proc.stdout) as ReadableStream<Uint8Array>;
    const stream = acp.ndJsonStream(input, output);

    const clientApp = acp
      .client({
        name: this.options.clientName ?? "antigravity-gateway",
      })
      .onRequest(acp.methods.client.session.requestPermission, async (ctx) => {
        const turn = this.activeTurns.get(ctx.params.sessionId);
        const handler =
          turn?.permissionHandler ??
          this.sessionPermissionHandlers.get(ctx.params.sessionId);
        if (handler) {
          return handler(ctx.params);
        }
        return this.defaultPermissionOutcome(ctx.params);
      })
      .onNotification(acp.methods.client.session.update, async (ctx) => {
        await this.handleSessionUpdate(ctx.params);
      });

    const connection = clientApp.connect(stream);
    this.proc = proc;
    this.connection = connection;

    let disconnected = false;
    const handleDisconnect = (reason: string) => {
      if (disconnected) {
        return;
      }
      disconnected = true;
      const isCurrentProc = this.proc === proc;
      const isCurrentConn = this.connection === connection;
      if (isCurrentProc) {
        this.proc = null;
      }
      if (isCurrentConn) {
        this.connection = null;
        this.initResult = null;
        this.sessionResumeUnsupported = false;
      }
      if (isCurrentProc || isCurrentConn) {
        this.sessionResumeUnsupported = false;
        this.replayingSessions.clear();
        this.sessionPermissionHandlers.clear();
        this.sessionUsageById.clear();
        this.pendingLastTurnUsageById.clear();
        for (const [sid, turn] of this.activeTurns.entries()) {
          this.activeTurns.delete(sid);
          turn.reject(new Error(`agy acp process exited unexpectedly: ${reason}`));
        }
      }
    };

    proc.once("error", (err) => {
      handleDisconnect(err.message);
    });
    proc.once("exit", (code, signal) => {
      handleDisconnect(`code=${code ?? "null"} signal=${signal ?? "null"}`);
    });
    connection.closed.then(
      () => handleDisconnect("connection closed"),
      (err) => handleDisconnect(err instanceof Error ? err.message : String(err)),
    );

    let initTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const initResult = await Promise.race([
        connection.agent.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: ACP_CLIENT_CAPABILITIES,
        }),
        new Promise<never>((_resolve, reject) => {
          initTimer = setTimeout(
            () => reject(new Error("agy acp initialize timed out")),
            INIT_TIMEOUT_MS,
          );
          initTimer.unref?.();
        }),
      ]);
      this.initResult = initResult;
      this.sessionResumeUnsupported = false;
      return connection;
    } catch (err) {
      handleDisconnect(err instanceof Error ? err.message : String(err));
      connection.close();
      if (proc.exitCode === null && !proc.killed) {
        proc.kill();
      }
      throw err;
    } finally {
      if (initTimer) {
        clearTimeout(initTimer);
      }
    }
  }

  private defaultPermissionOutcome(
    req: acp.RequestPermissionRequest,
  ): acp.RequestPermissionResponse {
    if (this.options.approvalMode === "auto") {
      const allow =
        req.options.find((o) => o.kind === "allow_always") ??
        req.options.find((o) => o.kind === "allow_once");
      if (allow) {
        return { outcome: { outcome: "selected", optionId: allow.optionId } };
      }
    }
    const reject =
      req.options.find((o) => o.kind === "reject_once") ??
      req.options.find((o) => o.kind === "reject_always");
    if (reject) {
      return { outcome: { outcome: "selected", optionId: reject.optionId } };
    }
    return { outcome: { outcome: "cancelled" } };
  }

  private async handleSessionUpdate(notification: acp.SessionNotification): Promise<void> {
    const { sessionId, update } = notification;
    if (this.replayingSessions.has(sessionId)) {
      return;
    }

    // `agy acp` advertises slash commands right after `session/new`, before any
    // prompt turn exists, so this must be handled ahead of the active-turn guard.
    if (update.sessionUpdate === "available_commands_update") {
      this.cachedAvailableCommands = (update.availableCommands ?? [])
        .map((command) => command.name.trim().toLowerCase().replace(/^\/+/, ""))
        .filter((name) => name.length > 0);
      for (const listener of this.availableCommandsListeners) {
        try {
          listener([...this.cachedAvailableCommands]);
        } catch {
          // A listener must never break ACP update handling.
        }
      }
      return;
    }

    const rawUpdate = update as Record<string, unknown>;
    if (update.sessionUpdate === "usage_update" || rawUpdate.sessionUpdate === "usage_update") {
      this.recordUsageUpdate(sessionId, rawUpdate);
      return;
    }

    const turn = this.activeTurns.get(sessionId);
    if (!turn) {
      return;
    }

    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        if (update.content.type === "text" && update.content.text) {
          turn.textChunks.push(update.content.text);
          await turn.callbacks?.onTextDelta?.(update.content.text);
        }
        break;
      }
      case "agent_thought_chunk": {
        if (update.content.type === "text" && update.content.text) {
          await turn.callbacks?.onThoughtDelta?.(update.content.text);
        }
        break;
      }
      case "tool_call": {
        await turn.callbacks?.onToolCall?.({
          toolCallId: update.toolCallId,
          title: update.title,
          status: update.status ?? "pending",
          kind: update.kind ?? undefined,
        });
        break;
      }
      case "tool_call_update": {
        await turn.callbacks?.onToolCall?.({
          toolCallId: update.toolCallId,
          title: update.title ?? update.toolCallId,
          status: update.status ?? "in_progress",
          kind: update.kind ?? undefined,
        });
        break;
      }
      case "compaction_update": {
        turn.compactionStatus = update.status;
        if (update.error !== undefined) {
          turn.compactionError = update.error ?? undefined;
        }
        if (update.summary !== undefined) {
          const summaryText = Array.isArray(update.summary)
            ? update.summary
                .filter(
                  (block): block is Extract<acp.ContentBlock, { type: "text" }> =>
                    block.type === "text",
                )
                .map((block) => block.text)
                .join("")
                .trim()
            : "";
          if (summaryText) {
            turn.compactionSummaries.set(update.compactionId, summaryText);
          } else {
            turn.compactionSummaries.delete(update.compactionId);
          }
        }
        await turn.callbacks?.onCompactionUpdate?.({
          compactionId: update.compactionId,
          status: update.status,
          summaryText: turn.compactionSummaries.get(update.compactionId) || undefined,
          error: update.error ?? undefined,
        });
        break;
      }
      case "compaction_summary_chunk": {
        if (update.content?.type === "text" && update.content.text) {
          const previous = turn.compactionSummaries.get(update.compactionId) ?? "";
          turn.compactionSummaries.set(update.compactionId, previous + update.content.text);
          await turn.callbacks?.onCompactionSummaryChunk?.({
            compactionId: update.compactionId,
            text: update.content.text,
          });
        }
        break;
      }
      default:
        break;
    }
  }

  private cacheSessionMetadata(raw: NewSessionInfo): void {
    if (raw.models?.availableModels) {
      this.cachedAvailableModels = raw.models.availableModels.map((m) => m.modelId);
    }
    if (raw.modes?.availableModes) {
      this.cachedModes = raw.modes.availableModes.map((m) => m.id);
    }
    if (Array.isArray(raw.configOptions)) {
      this.cachedConfigOptions = raw.configOptions;
      const modelOpt = raw.configOptions.find((c) => c.id === "model");
      if (modelOpt?.options) {
        this.cachedBaseModels = modelOpt.options.map((o) => o.value);
      }
      const effortOpt = raw.configOptions.find((c) => c.id === "thought_level");
      if (effortOpt?.options) {
        this.cachedEfforts = effortOpt.options.map((o) => o.value);
      }
      const modeOpt = raw.configOptions.find((c) => c.id === "mode");
      if (modeOpt?.options) {
        this.cachedModes = modeOpt.options.map((o) => o.value);
      }
    } else if (
      this.cachedBaseModels.length === 0 &&
      this.cachedAvailableModels.length > 0
    ) {
      // No explicit configOptions model entry: fall back to the available slugs as bases.
      this.cachedBaseModels = [...this.cachedAvailableModels];
    }

    const catalog = this.buildModelCatalog(raw);
    if (catalog.length > 0) {
      this.cachedModelCatalog = catalog;
      this.lastCatalogError = undefined;
    }
  }

  private buildModelCatalog(raw: NewSessionInfo): ModelCatalogEntry[] {
    const available = raw.models?.availableModels ?? [];
    const modelOpt = Array.isArray(raw.configOptions)
      ? raw.configOptions.find((c) => c.id === "model")
      : undefined;

    if (modelOpt?.options && modelOpt.options.length > 0) {
      return modelOpt.options.map((o) => ({
        id: o.value,
        name: o.name ?? o.value,
        efforts: this.availableEffortsForBase(o.value, available),
      }));
    }

    if (available.length > 0) {
      return available.map((m) => ({
        id: m.modelId,
        name: m.name ?? m.modelId,
      }));
    }

    return [];
  }

  private availableEffortsForBase(
    base: string,
    available: Array<{ modelId: string }>,
  ): string[] {
    const prefix = `${base}-`;
    const efforts: string[] = [];
    let hasExactBase = false;
    for (const model of available) {
      if (model.modelId === base) {
        hasExactBase = true;
        continue;
      }
      if (!model.modelId.startsWith(prefix)) {
        continue;
      }
      const suffix = model.modelId.slice(prefix.length).toLowerCase();
      if (EFFORT_TOKENS.has(suffix) && !efforts.includes(suffix)) {
        efforts.push(suffix);
      }
    }
    if (efforts.length > 0) {
      return efforts;
    }
    if (hasExactBase) {
      return [];
    }
    return [...this.cachedEfforts];
  }

  async newSession(cwd: string): Promise<NewSessionInfo> {
    const conn = await this.ensureStarted();
    const normalizedCwd = normalizeAcpCwd(cwd);
    const res = (await conn.agent.request(acp.methods.agent.session.new, {
      cwd: normalizedCwd,
      mcpServers: [],
    })) as unknown as NewSessionInfo;
    this.cacheSessionMetadata(res);
    return res;
  }

  /**
   * Loads an existing ACP session and returns whatever current metadata the
   * server supplies. `agy acp` may omit it; callers must treat absent values as
   * "not yet reported" instead of assuming a selection.
   */
  async loadSession(sessionId: string, cwd: string): Promise<Partial<NewSessionInfo> | void> {
    const conn = await this.ensureStarted();
    const normalizedCwd = normalizeAcpCwd(cwd);
    this.replayingSessions.add(sessionId);
    try {
      const res = (await conn.agent.request(acp.methods.agent.session.load, {
        sessionId,
        cwd: normalizedCwd,
        mcpServers: [],
      })) as unknown as Partial<NewSessionInfo> | void;
      if (res && typeof res === "object") {
        this.cacheSessionMetadata({ sessionId, ...res });
        return res;
      }
      return undefined;
    } finally {
      this.replayingSessions.delete(sessionId);
    }
  }

  async resumeSession(sessionId: string, cwd: string): Promise<Partial<NewSessionInfo> | void> {
    const conn = await this.ensureStarted();
    const normalizedCwd = normalizeAcpCwd(cwd);
    const res = (await conn.agent.request(acp.methods.agent.session.resume, {
      sessionId,
      cwd: normalizedCwd,
      mcpServers: [],
    })) as unknown as Partial<NewSessionInfo> | void;
    if (res && typeof res === "object") {
      this.cacheSessionMetadata({ sessionId, ...res });
      return res;
    }
    return undefined;
  }

  /**
   * Attaches an existing ACP session, preferring history-free `session/resume`
   * when the agent advertises `sessionCapabilities.resume` and falling back to
   * `session/load` when unsupported or rejected with JSON-RPC `-32601`.
   */
  async attachSession(sessionId: string, cwd: string): Promise<Partial<NewSessionInfo> | void> {
    await this.ensureStarted();
    if (
      !this.sessionResumeUnsupported &&
      this.initResult?.agentCapabilities?.sessionCapabilities?.resume
    ) {
      try {
        return await this.resumeSession(sessionId, cwd);
      } catch (err) {
        if (!isMethodNotFoundError(err)) {
          throw err;
        }
        this.sessionResumeUnsupported = true;
      }
    } else {
      this.sessionResumeUnsupported = true;
    }
    return this.loadSession(sessionId, cwd);
  }

  async listSessions(cwd?: string): Promise<AcpSessionSummary[]> {
    const conn = await this.ensureStarted();
    if (!this.initResult?.agentCapabilities?.sessionCapabilities?.list) {
      return [];
    }
    const normalizedCwd = cwd ? normalizeAcpCwd(cwd) : undefined;
    const res = await conn.agent.request(acp.methods.agent.session.list, {
      cwd: normalizedCwd,
    });
    return (res.sessions ?? []).map((s) => ({
      sessionId: s.sessionId,
      cwd: typeof s.cwd === "string" && s.cwd ? normalizeAcpCwd(s.cwd) : s.cwd,
      title: s.title ?? undefined,
      updatedAt: s.updatedAt ?? undefined,
    }));
  }

  async closeSession(sessionId: string): Promise<void> {
    this.sessionUsageById.delete(sessionId);
    this.pendingLastTurnUsageById.delete(sessionId);
    if (!this.isRunning() || !this.connection) {
      return;
    }
    if (!this.initResult?.agentCapabilities?.sessionCapabilities?.close) {
      return;
    }
    await this.connection.agent.request(acp.methods.agent.session.close, {
      sessionId,
    });
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<SessionConfigOption[] | void> {
    const conn = await this.ensureStarted();
    const res = (await conn.agent.request(
      acp.methods.agent.session.setConfigOption,
      {
        sessionId,
        configId,
        value,
      },
    )) as unknown as { configOptions?: SessionConfigOption[] } | void;
    if (res && Array.isArray(res.configOptions)) {
      this.cacheSessionMetadata({ sessionId, configOptions: res.configOptions });
      return res.configOptions;
    }
    return undefined;
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    const conn = await this.ensureStarted();
    await conn.agent.request(acp.methods.agent.session.setMode, {
      sessionId,
      modeId,
    });
  }

  async prompt(
    sessionId: string,
    input: {
      text: string;
      attachments?: InboundAttachment[];
      callbacks?: AgentTurnCallbacks;
      permissionHandler?: AcpPermissionHandler;
    },
  ): Promise<AgentTurnResult> {
    const conn = await this.ensureStarted();
    const blocks = await this.buildPromptBlocks(input.text, input.attachments);

    let resolveTurn: (stopReason: string) => void = () => undefined;
    let rejectTurn: (err: Error) => void = () => undefined;
    const completionPromise = new Promise<string>((resolve, reject) => {
      resolveTurn = resolve;
      rejectTurn = reject;
    });

    const turnState: ActiveTurnState = {
      sessionId,
      textChunks: [],
      compactionSummaries: new Map(),
      callbacks: input.callbacks,
      permissionHandler: input.permissionHandler,
      inFlightCount: 1,
      latestRequestId: 1,
      anyResolved: false,
      lastStopReason: "end_turn",
      resolve: resolveTurn,
      reject: rejectTurn,
    };
    this.activeTurns.set(sessionId, turnState);

    this.attachPromptRequest(
      turnState,
      1,
      conn.agent.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: blocks,
      }),
    );

    try {
      const stopReason = await completionPromise;
      return {
        sessionId,
        text: this.resolveTurnResultText(turnState),
        stopReason,
      };
    } finally {
      if (this.activeTurns.get(sessionId) === turnState) {
        this.activeTurns.delete(sessionId);
      }
    }
  }

  /**
   * Native compaction turns (`/compact`) usually stream zero `agent_message_chunk`
   * updates, so fall back to the compaction summary (or status) instead of
   * handing the chat an empty reply.
   */
  private resolveTurnResultText(turnState: ActiveTurnState): string {
    const streamed = turnState.textChunks.join("");
    if (streamed.trim().length > 0) {
      return streamed;
    }

    const summaries = [...turnState.compactionSummaries.values()]
      .map((summary) => summary.trim())
      .filter(Boolean);
    if (summaries.length > 0) {
      return `🗜️ Context compacted.\n\n${summaries.join("\n\n")}`;
    }
    if (turnState.compactionStatus === "completed") {
      return "🗜️ Context compacted.";
    }
    if (turnState.compactionStatus === "failed") {
      return turnState.compactionError
        ? `⚠️ Compaction failed: ${turnState.compactionError}`
        : "⚠️ Compaction failed.";
    }
    return streamed;
  }

  /**
   * Injects a live mid-turn steering prompt into an already-running ACP turn
   * using `agy acp`'s concurrent `session/prompt` steering semantics. Running
   * tools continue to completion without cancellation while the agent weaves
   * the user's interjection into the active turn.
   *
   * Returns `true` when dispatched to an active turn, or `false` if no turn is
   * currently active on `sessionId`.
   */
  async steer(
    sessionId: string,
    input: {
      text: string;
      attachments?: InboundAttachment[];
    },
  ): Promise<boolean> {
    if (!this.isRunning() || !this.connection) {
      return false;
    }
    const turnState = this.activeTurns.get(sessionId);
    if (!turnState || turnState.inFlightCount <= 0) {
      return false;
    }

    const blocks = await this.buildPromptBlocks(input.text, input.attachments);
    const conn = this.connection;
    if (!conn || this.activeTurns.get(sessionId) !== turnState || turnState.inFlightCount <= 0) {
      return false;
    }

    const reqId = turnState.latestRequestId + 1;
    turnState.latestRequestId = reqId;
    turnState.latestOutcome = undefined;
    turnState.inFlightCount += 1;
    this.attachPromptRequest(
      turnState,
      reqId,
      conn.agent.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: blocks,
      }),
    );
    return true;
  }

  private settleTurnIfIdle(turnState: ActiveTurnState, fallbackError?: Error): void {
    if (turnState.inFlightCount > 0) {
      return;
    }
    if (turnState.latestOutcome) {
      if (turnState.latestOutcome.ok) {
        turnState.resolve(turnState.latestOutcome.stopReason);
      } else {
        turnState.reject(turnState.latestOutcome.error);
      }
      return;
    }
    if (turnState.anyResolved || !fallbackError) {
      turnState.resolve(turnState.lastStopReason);
    } else {
      turnState.reject(fallbackError);
    }
  }

  private setBoundedMapEntry<T>(map: Map<string, T>, sessionId: string, value: T): void {
    map.delete(sessionId);
    map.set(sessionId, value);
    if (map.size > MAX_SESSION_USAGE_ENTRIES) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) {
        map.delete(oldestKey);
      }
    }
  }

  private recordUsageUpdate(sessionId: string, rawUpdate: Record<string, unknown>): void {
    const used =
      typeof rawUpdate.used === "number" && Number.isFinite(rawUpdate.used)
        ? rawUpdate.used
        : undefined;
    const size =
      typeof rawUpdate.size === "number" && Number.isFinite(rawUpdate.size)
        ? rawUpdate.size
        : undefined;
    if (used === undefined || used < 0 || size === undefined || size <= 0) {
      return;
    }

    const remaining = Math.max(0, size - used);
    const usedPercent = Math.min(100, Math.max(0, (used / size) * 100));
    const remainingPercent = Math.max(0, 100 - usedPercent);
    const existing = this.sessionUsageById.get(sessionId);
    const lastTurnUsage = existing?.lastTurnUsage ?? this.pendingLastTurnUsageById.get(sessionId);
    if (lastTurnUsage) {
      this.pendingLastTurnUsageById.delete(sessionId);
    }

    this.setBoundedMapEntry(this.sessionUsageById, sessionId, {
      used,
      size,
      remaining,
      usedPercent,
      remainingPercent,
      updatedAt: Date.now(),
      ...(lastTurnUsage ? { lastTurnUsage } : {}),
    });
  }

  private recordPromptUsage(sessionId: string, response: acp.PromptResponse): void {
    const rawUsage = (response as unknown as { usage?: unknown }).usage;
    if (!rawUsage || typeof rawUsage !== "object") {
      return;
    }
    const obj = rawUsage as Record<string, unknown>;
    const lastTurnUsage: TurnTokenUsage = {};
    const fields = [
      "inputTokens",
      "outputTokens",
      "cachedReadTokens",
      "cachedWriteTokens",
      "thoughtTokens",
      "totalTokens",
    ] as const;
    let hasAnyField = false;
    for (const key of fields) {
      const value = obj[key];
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        lastTurnUsage[key] = value;
        hasAnyField = true;
      }
    }
    if (!hasAnyField) {
      return;
    }

    const existing = this.sessionUsageById.get(sessionId);
    if (existing) {
      this.setBoundedMapEntry(this.sessionUsageById, sessionId, {
        ...existing,
        lastTurnUsage,
        updatedAt: Date.now(),
      });
      return;
    }

    this.setBoundedMapEntry(this.pendingLastTurnUsageById, sessionId, lastTurnUsage);
  }

  private attachPromptRequest(
    turnState: ActiveTurnState,
    reqId: number,
    requestPromise: Promise<acp.PromptResponse>,
  ): void {
    requestPromise.then(
      (response) => {
        this.recordPromptUsage(turnState.sessionId, response);
        turnState.anyResolved = true;
        turnState.lastStopReason = response.stopReason;
        if (reqId === turnState.latestRequestId) {
          turnState.latestOutcome = { ok: true, stopReason: response.stopReason };
        }
        turnState.inFlightCount -= 1;
        this.settleTurnIfIdle(turnState);
      },
      (err: unknown) => {
        const error = toError(err);
        turnState.lastError = error;
        if (reqId === turnState.latestRequestId) {
          turnState.latestOutcome = { ok: false, error };
        }
        turnState.inFlightCount -= 1;
        this.settleTurnIfIdle(turnState, error);
      },
    );
  }

  async cancel(sessionId: string): Promise<void> {
    if (!this.isRunning() || !this.connection) {
      return;
    }
    await this.connection.agent.notify(acp.methods.agent.session.cancel, {
      sessionId,
    });
  }

  async stop(): Promise<void> {
    const conn = this.connection;
    const proc = this.proc;
    this.connection = null;
    this.proc = null;
    this.initResult = null;
    this.sessionResumeUnsupported = false;
    this.replayingSessions.clear();
    this.sessionPermissionHandlers.clear();
    this.sessionUsageById.clear();
    this.pendingLastTurnUsageById.clear();

    for (const [sid, turn] of this.activeTurns.entries()) {
      this.activeTurns.delete(sid);
      turn.reject(new Error("ACP client stopped"));
    }

    if (conn) {
      conn.close();
    }
    if (proc && proc.exitCode === null) {
      const exited = new Promise<void>((resolve) => {
        proc.once("exit", () => resolve());
        proc.once("error", () => resolve());
      });
      if (!proc.killed) {
        proc.kill();
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        exited,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            if (proc.exitCode === null && process.platform !== "win32") {
              try {
                proc.kill("SIGKILL");
              } catch {
                // ignore
              }
            }
            resolve();
          }, STOP_GRACE_MS);
          timer.unref?.();
        }),
      ]);
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  private async buildPromptBlocks(
    text: string,
    attachments: InboundAttachment[] = [],
  ): Promise<acp.ContentBlock[]> {
    const resolved = await mapWithConcurrency(
      attachments,
      async (att): Promise<{ block?: acp.ContentBlock; note?: string }> => {
        const isImage =
          att.type === "image" || (att.mimeType?.toLowerCase().startsWith("image/") ?? false);

        if (isImage) {
          let buf = att.data;
          if (!buf && att.localPath) {
            try {
              const stat = await fs.stat(att.localPath);
              if (stat.size <= MAX_INLINE_IMAGE_BYTES) {
                buf = await fs.readFile(att.localPath);
              }
            } catch {
              buf = undefined;
            }
          } else if (!buf && att.read) {
            try {
              buf = await att.read();
            } catch {
              buf = undefined;
            }
          }

          if (buf && buf.byteLength <= MAX_INLINE_IMAGE_BYTES) {
            return {
              block: {
                type: "image",
                mimeType: att.mimeType || "image/png",
                data: buf.toString("base64"),
              },
              note: att.localPath
                ? `[Image "${att.name ?? "image"}" also cached at: ${att.localPath}]`
                : undefined,
            };
          }
        }

        const details = [
          att.name ?? att.type,
          att.mimeType,
          att.sizeBytes ? `${att.sizeBytes} bytes` : undefined,
        ]
          .filter(Boolean)
          .join(", ");
        const pathPart = att.localPath ? ` — local path: ${att.localPath}` : "";
        return {
          note: `[Attached ${att.type}: ${details}${pathPart}]`,
        };
      },
    );

    const blocks: acp.ContentBlock[] = [];
    const notes: string[] = [];
    for (const item of resolved) {
      if (item.block) {
        blocks.push(item.block);
      }
      if (item.note) {
        notes.push(item.note);
      }
    }

    const combinedText = [text.trim(), ...notes].filter(Boolean).join("\n\n");
    blocks.push({
      type: "text",
      text: combinedText || " ",
    });

    return blocks;
  }
}
