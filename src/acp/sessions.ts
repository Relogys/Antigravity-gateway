import * as acp from "@agentclientprotocol/sdk";
import type { GatewayConfig } from "../config.js";
import type {
  AcpSessionSummary,
  AgentBackend,
  AgentTurnCallbacks,
  AgentTurnInput,
  AgentTurnResult,
  ApprovalMode,
  BusyMode,
  ConfigApplyStatus,
  InboundAttachment,
  ModelCatalogEntry,
  PendingPermission,
  QueuedPrompt,
  SessionContextUsage,
  SessionInfo,
  TurnActivityPhase,
  TurnActivitySnapshot,
} from "../types.js";
import { AgyAcpClient, type AcpPermissionHandler, type NewSessionInfo } from "./client.js";
import { isSameAcpCwd, normalizeAcpCwd } from "./paths.js";
import {
  PermissionManager,
  type PermissionDecision,
  type PermissionResolveActor,
  type PermissionResolveResult,
} from "./permissions.js";

export { isSameAcpCwd, normalizeAcpCwd } from "./paths.js";

export type { ConfigApplyStatus } from "../types.js";

export interface AgyAcpClientLike {
  ensureStarted(): Promise<unknown>;
  stop(): Promise<void>;
  newSession(cwd: string): Promise<NewSessionInfo>;
  loadSession(sessionId: string, cwd: string): Promise<void>;
  resumeSession?(sessionId: string, cwd: string): Promise<void>;
  listSessions(cwd?: string): Promise<AcpSessionSummary[]>;
  closeSession?(sessionId: string): Promise<void>;
  setConfigOption(sessionId: string, configId: string, value: string): Promise<void>;
  setMode(sessionId: string, modeId: string): Promise<void>;
  prompt(
    sessionId: string,
    input: {
      text: string;
      attachments?: InboundAttachment[];
      callbacks?: AgentTurnCallbacks;
      permissionHandler?: AcpPermissionHandler;
    },
  ): Promise<AgentTurnResult>;
  steer?(
    sessionId: string,
    input: {
      text: string;
      attachments?: InboundAttachment[];
    },
  ): Promise<boolean>;
  cancel(sessionId: string): Promise<void>;
  getAvailableModels(): string[];
  getAvailableBaseModels(): string[];
  getAvailableEfforts(): string[];
  getAvailableModes(): string[];
  getAvailableCommands?(): string[];
  onAvailableCommandsChanged?(listener: (names: string[]) => void): () => void;
  getModelCatalog?(): ModelCatalogEntry[];
  ensureCatalogLoaded?(cwd: string): Promise<ModelCatalogEntry[]>;
  getSessionUsage?(sessionId: string): SessionContextUsage | undefined;
}

export interface AgyAgentBackendOptions {
  client?: AgyAcpClientLike;
  permissionNotifier?: (chatId: string, perm: PendingPermission) => Promise<void> | void;
  permissionManager?: PermissionManager;
  /** Overrides the default `1500 * attempt` ms backoff between transient retries. */
  retryDelayMs?: number;
}

const EFFORT_SUFFIX_RE = /^(.*)-(low|medium|high|xhigh|max)$/i;

/**
 * Splits a composite Antigravity model slug (e.g. `gemini-4-hydrogen-high`)
 * into base model ID (`gemini-4-hydrogen`) + effort (`high`), unless the
 * full string already matches a known base model ID (like `gpt-oss-120b-medium`).
 */
export function splitModelAndEffort(
  modelInput: string,
  knownBaseModels: string[] = [],
): { model: string; effort?: string } {
  const trimmed = modelInput.trim();
  if (!trimmed) {
    return { model: trimmed };
  }
  if (knownBaseModels.includes(trimmed)) {
    return { model: trimmed };
  }
  const match = EFFORT_SUFFIX_RE.exec(trimmed);
  if (match && match[1]) {
    const base = match[1];
    const effort = match[2].toLowerCase();
    // If knownBaseModels is provided and contains base, or if base looks like a model family
    if (knownBaseModels.length === 0 || knownBaseModels.includes(base)) {
      return { model: base, effort };
    }
  }
  return { model: trimmed };
}

const EFFORT_TOKENS = ["low", "medium", "high", "xhigh"] as const;
const TRAILING_EFFORT_RE = /^(.*)-(low|medium|high|xhigh)$/i;
const MODEL_SLUG_RE = /^[a-z0-9][a-z0-9._-]{1,80}$/i;
const TRANSIENT_TURN_ERROR_RE =
  /timeout|timed out|rate.?limit|429|502|503|504|unavailable|econnreset|etimedout|epipe|overloaded|internal error|transport/i;

export type ModelResolution =
  | { ok: true; model: string; label?: string; effort?: string }
  | { ok: false; reason: "ambiguous"; message: string; candidates: ModelCatalogEntry[] }
  | { ok: false; reason: "invalid"; message: string };

/**
 * Resolves fuzzy / numbered / exact user model input against the live catalog.
 *
 * Accepts: a 1-based catalog index ("4"), index + effort ("4 xhigh"), a
 * `<query> <effort>` pair ("hydrogen xhigh"), an exact catalog id / available
 * slug ("gemini-4-neon-medium"), or a case-insensitive substring ("neon").
 * Ambiguous and unknown inputs are rejected explicitly so flags like "-h" are
 * never silently treated as model names.
 */
export function resolveModelSelection(
  input: string,
  catalog: ModelCatalogEntry[],
  availableModels: string[],
  availableEfforts: string[],
): ModelResolution {
  const trimmed = input.trim();
  if (!trimmed) {
    return {
      ok: false,
      reason: "invalid",
      message: "Provide a model name, number, or exact ID.",
    };
  }

  const effortSet = new Set<string>([
    ...EFFORT_TOKENS,
    ...availableEfforts.map((e) => e.toLowerCase()),
  ]);
  const tokens = trimmed.split(/\s+/);
  let effort: string | undefined;
  let query = trimmed;
  if (tokens.length >= 2) {
    const last = tokens[tokens.length - 1]!.toLowerCase();
    if (effortSet.has(last)) {
      effort = last;
      query = tokens.slice(0, -1).join(" ");
    }
  }

  // Reject CLI-style flags up front (e.g. "-h", "--help") so they are never
  // mistaken for a model; otherwise "-h" would substring-match "-hydrogen".
  if (query.startsWith("-")) {
    return {
      ok: false,
      reason: "invalid",
      message: `"${query}" is not a valid model name.`,
    };
  }

  // (a) 1-based numeric index into the catalog.
  if (/^\d+$/.test(query)) {
    const index = Number(query);
    if (catalog.length === 0) {
      return {
        ok: false,
        reason: "invalid",
        message: `No model catalog is available to resolve number "${query}".`,
      };
    }
    if (index >= 1 && index <= catalog.length) {
      const entry = catalog[index - 1]!;
      return { ok: true, model: entry.id, label: entry.name, effort };
    }
    return {
      ok: false,
      reason: "invalid",
      message: `Model number ${index} is out of range (1-${catalog.length}).`,
    };
  }

  // (b) exact catalog id.
  const exactEntry = catalog.find((e) => e.id === query);
  if (exactEntry) {
    return { ok: true, model: exactEntry.id, label: exactEntry.name, effort };
  }

  // (b) exact availableModels slug, splitting a trailing effort suffix.
  const exactSlug = availableModels.find((m) => m === query);
  if (exactSlug) {
    const split = TRAILING_EFFORT_RE.exec(exactSlug);
    if (split && split[1] && split[2]) {
      const base = split[1];
      const suffix = split[2].toLowerCase();
      const entry = catalog.find((e) => e.id === base);
      return {
        ok: true,
        model: entry?.id ?? base,
        label: entry?.name ?? base,
        effort: effort ?? suffix,
      };
    }
    const splitEntry = catalog.find((e) => e.id === exactSlug);
    return { ok: true, model: exactSlug, label: splitEntry?.name ?? exactSlug, effort };
  }

  // (d) case-insensitive substring match against catalog id or name.
  const needle = query.toLowerCase();
  const matches = catalog.filter(
    (e) =>
      e.id.toLowerCase().includes(needle) || e.name.toLowerCase().includes(needle),
  );
  if (matches.length === 1) {
    const entry = matches[0]!;
    return { ok: true, model: entry.id, label: entry.name, effort };
  }
  if (matches.length > 1) {
    const candidates = matches.map((m) => `${m.id} (${m.name})`).join(", ");
    return {
      ok: false,
      reason: "ambiguous",
      message: `Model "${query}" is ambiguous. Did you mean one of: ${candidates}?`,
      candidates: matches,
    };
  }

  if (catalog.length > 0) {
    const preview = catalog.slice(0, 10).map((m) => m.id).join(", ");
    const more = catalog.length > 10 ? `, +${catalog.length - 10} more` : "";
    return {
      ok: false,
      reason: "invalid",
      message: `Unknown model "${query}". Available: ${preview}${more}.`,
    };
  }

  // Empty catalog (e.g. offline / bare unit mocks): accept a plausible slug only,
  // which rejects flags such as "-h".
  if (!MODEL_SLUG_RE.test(query)) {
    return {
      ok: false,
      reason: "invalid",
      message: `"${query}" is not a valid model name.`,
    };
  }
  const split = splitModelAndEffort(query, []);
  return { ok: true, model: split.model, effort: effort ?? split.effort };
}

interface ExtractedErrorDetails {
  message: string;
  code?: string | number;
  dataText: string;
  combined: string;
}

function serializeErrorData(data: unknown): string {
  if (data === undefined || data === null) {
    return "";
  }
  if (typeof data === "string") {
    return data;
  }
  try {
    return JSON.stringify(data);
  } catch {
    return String(data);
  }
}

export function extractErrorDetails(error: unknown): ExtractedErrorDetails {
  if (error instanceof Error) {
    const record = error as Error & { code?: unknown; data?: unknown };
    const code =
      typeof record.code === "number" || typeof record.code === "string"
        ? record.code
        : undefined;
    const dataText = serializeErrorData(record.data);
    const message = error.message || (code !== undefined ? `RPC error ${code}` : "");
    const combined = [code !== undefined ? String(code) : "", message, dataText]
      .filter(Boolean)
      .join(" ");
    return { message, code, dataText, combined };
  }

  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    const nested =
      record.error && typeof record.error === "object"
        ? (record.error as Record<string, unknown>)
        : undefined;
    const rawCode = record.code !== undefined ? record.code : nested?.code;
    const code =
      typeof rawCode === "number" || typeof rawCode === "string" ? rawCode : undefined;
    const rawMsg =
      typeof record.message === "string"
        ? record.message
        : typeof nested?.message === "string"
          ? nested.message
          : "";
    const rawData = record.data !== undefined ? record.data : nested?.data;
    const dataText = serializeErrorData(rawData);
    const message =
      rawMsg ||
      (code !== undefined ? `RPC error ${code}` : serializeErrorData(error)) ||
      String(error);
    const combined = [code !== undefined ? String(code) : "", message, dataText]
      .filter(Boolean)
      .join(" ");
    return { message, code, dataText, combined };
  }

  const message = String(error);
  return { message, dataText: "", combined: message };
}

export function isTransientTurnError(error: unknown): boolean {
  return TRANSIENT_TURN_ERROR_RE.test(extractErrorDetails(error).combined);
}

export function isStaleSessionError(error: unknown): boolean {
  const details = extractErrorDetails(error);
  if (details.code === -32002 || String(details.code) === "-32002") {
    return true;
  }
  if (typeof details.code === "string" && details.code.toLowerCase() === "not_found") {
    return true;
  }
  const combined = details.combined.toLowerCase();
  return (
    combined.includes("session not found") ||
    combined.includes("unknown session") ||
    combined.includes("invalid session") ||
    combined.includes("session closed") ||
    combined.includes("session expired") ||
    combined.includes("not_found") ||
    combined.includes("-32002")
  );
}

function isCancellationLike(error: unknown): boolean {
  return /\b(cancel|cancelled|canceled|aborted)\b/i.test(
    extractErrorDetails(error).combined,
  );
}

export function conciseReason(error: unknown): string {
  const { message, dataText } = extractErrorDetails(error);
  const base = message || dataText;
  return base.split(/\r?\n/)[0]?.trim().slice(0, 200) || "unknown error";
}

function delayWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

interface ChatSessionState {
  info: SessionInfo;
  busyMode: BusyMode;
  activeTurn: boolean;
  queuedPrompts: QueuedPrompt[];
  turnChain: Promise<void>;
  /**
   * C1: every operation that reads then writes `info.sessionId` runs on this
   * queue — `attachSession`, `resetSession`, all config commands, each turn's
   * session preparation / per-turn config application, and stale-session
   * healing. A replacement can never land while an RPC is in flight, so there
   * is no captured-id comparison or re-apply loop. Only the prompt itself
   * stays off the queue, so a long turn does not block `/model`.
   */
  mutationChain: Promise<void>;
}

/** C1: serialize the operation for one chat; failures never wedge the queue. */
function enqueue<T>(state: ChatSessionState, op: () => Promise<T>): Promise<T> {
  const run = state.mutationChain.then(op, op);
  state.mutationChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export class AgyAgentBackend implements AgentBackend {
  private readonly client: AgyAcpClientLike;
  private readonly permissions: PermissionManager;
  private readonly permissionNotifier?: (
    chatId: string,
    perm: PendingPermission,
  ) => Promise<void> | void;
  private readonly chats = new Map<string, ChatSessionState>();
  private readonly activeTurnActivities = new Map<string, TurnActivitySnapshot>();
  private readonly turnAbortControllers = new Map<string, AbortController>();
  private readonly retryDelayMs?: number;

  constructor(
    private readonly config: GatewayConfig,
    options: AgyAgentBackendOptions = {},
  ) {
    this.client =
      options.client ??
      new AgyAcpClient({
        agyBin: config.agyBin,
        defaultCwd: config.defaultCwd,
        approvalMode: config.approvalMode,
        geminiApiKey: config.geminiApiKey,
        passthroughEnv: config.agyPassthroughEnv,
      });
    this.permissions = options.permissionManager ?? new PermissionManager();
    this.permissionNotifier = options.permissionNotifier;
    this.retryDelayMs = options.retryDelayMs;
  }

  async start(): Promise<void> {
    await this.client.ensureStarted();
  }

  async stop(): Promise<void> {
    this.permissions.cancelAll();
    await this.client.stop();
  }

  private getOrCreateChatState(chatId: string, cwd?: string): ChatSessionState {
    let state = this.chats.get(chatId);
    if (!state) {
      const now = Date.now();
      const initialModel = this.config.defaultModel
        ? splitModelAndEffort(
            this.config.defaultModel,
            this.client.getAvailableBaseModels(),
          )
        : undefined;
      state = {
        info: {
          chatId,
          sessionId: "",
          cwd: normalizeAcpCwd(cwd ?? this.config.defaultCwd),
          model: initialModel?.model,
          effort: this.config.defaultEffort ?? initialModel?.effort,
          approvalMode: this.config.approvalMode,
          busyMode: this.config.defaultBusyMode ?? "steer",
          createdAt: now,
          updatedAt: now,
        },
        busyMode: this.config.defaultBusyMode ?? "steer",
        activeTurn: false,
        queuedPrompts: [],
        turnChain: Promise.resolve(),
        mutationChain: Promise.resolve(),
      };
      this.chats.set(chatId, state);
    }
    return state;
  }

  getSessionInfo(chatId: string): SessionInfo | undefined {
    const state = this.chats.get(chatId);
    return state ? { ...state.info } : undefined;
  }

  getSessionContextUsage(chatId: string): SessionContextUsage | undefined {
    const sessionId = this.chats.get(chatId)?.info.sessionId;
    if (!sessionId) {
      return undefined;
    }
    return this.client.getSessionUsage?.(sessionId);
  }

  isBusy(chatId: string): boolean {
    return this.chats.get(chatId)?.activeTurn ?? false;
  }

  getBusyMode(chatId: string): BusyMode {
    return this.getOrCreateChatState(chatId).busyMode;
  }

  setBusyMode(chatId: string, mode: BusyMode): void {
    const state = this.getOrCreateChatState(chatId);
    state.busyMode = mode;
    state.info.busyMode = mode;
    state.info.updatedAt = Date.now();
  }

  getQueue(chatId: string): QueuedPrompt[] {
    return [...(this.chats.get(chatId)?.queuedPrompts ?? [])];
  }

  enqueuePrompt(chatId: string, prompt: QueuedPrompt): number {
    const state = this.getOrCreateChatState(chatId);
    state.queuedPrompts.push(prompt);
    return state.queuedPrompts.length;
  }

  shiftQueuedPrompt(chatId: string): QueuedPrompt | undefined {
    return this.chats.get(chatId)?.queuedPrompts.shift();
  }

  clearQueue(chatId: string): number {
    const state = this.chats.get(chatId);
    if (!state) {
      return 0;
    }
    const count = state.queuedPrompts.length;
    state.queuedPrompts.length = 0;
    return count;
  }

  setApprovalMode(chatId: string, mode: ApprovalMode): void {
    const state = this.getOrCreateChatState(chatId);
    state.info.approvalMode = mode;
    state.info.updatedAt = Date.now();
  }

  getApprovalMode(chatId: string): ApprovalMode {
    return this.getOrCreateChatState(chatId).info.approvalMode;
  }

  getPendingPermission(chatId: string): PendingPermission | undefined {
    return this.permissions.getPending(chatId);
  }

  resolvePermission(
    chatId: string,
    decision: PermissionDecision,
    actor?: PermissionResolveActor,
  ): boolean {
    return this.permissions.resolve(chatId, decision, actor);
  }

  resolvePermissionWithResult(
    chatId: string,
    decision: PermissionDecision,
    actor?: PermissionResolveActor,
  ): PermissionResolveResult {
    return this.permissions.resolveWithResult(chatId, decision, actor);
  }

  getAvailableModels(): string[] {
    return this.client.getAvailableModels();
  }

  getAvailableEfforts(): string[] {
    return this.client.getAvailableEfforts();
  }

  getAvailableModes(): string[] {
    return this.client.getAvailableModes();
  }

  /** Slash command names advertised by the ACP agent (lowercased, no leading `/`). */
  getAvailableCommands(): string[] {
    return this.client.getAvailableCommands?.() ?? [];
  }

  /** Forward ACP `available_commands_update` changes (e.g. to refresh Discord's slash picker). */
  onAvailableCommandsChanged(listener: (names: string[]) => void): () => void {
    return this.client.onAvailableCommandsChanged?.(listener) ?? (() => {});
  }

  async getModelCatalog(): Promise<ModelCatalogEntry[]> {
    if (this.client.ensureCatalogLoaded) {
      try {
        return await this.client.ensureCatalogLoaded(normalizeAcpCwd(this.config.defaultCwd));
      } catch {
        return this.client.getModelCatalog?.() ?? [];
      }
    }
    return this.client.getModelCatalog?.() ?? [];
  }

  getTurnActivity(chatId: string): TurnActivitySnapshot | undefined {
    const snapshot = this.activeTurnActivities.get(chatId);
    return snapshot ? { ...snapshot } : undefined;
  }

  private touchActivity(chatId: string, phase: TurnActivityPhase): void {
    const activity = this.activeTurnActivities.get(chatId);
    if (activity) {
      activity.phase = phase;
      activity.lastActivityAt = Date.now();
    }
  }

  getStats(): {
    activeSessions: number;
    activeTurns: number;
    pendingPermissions: number;
  } {
    let activeSessions = 0;
    let activeTurns = 0;
    for (const state of this.chats.values()) {
      if (state.info.sessionId) {
        activeSessions++;
      }
      if (state.activeTurn) {
        activeTurns++;
      }
    }
    return {
      activeSessions,
      activeTurns,
      pendingPermissions: this.permissions.pendingCount(),
    };
  }

  async sendTurn(input: AgentTurnInput): Promise<AgentTurnResult> {
    const state = this.getOrCreateChatState(input.chatId, input.cwd);

    const run = state.turnChain.then(async () => {
      state.activeTurn = true;
      const abort = new AbortController();
      this.turnAbortControllers.set(input.chatId, abort);
      const maxRetries = Math.max(0, this.config.turnMaxRetries ?? 2);
      const now = Date.now();
      const activity: TurnActivitySnapshot = {
        chatId: input.chatId,
        startedAt: now,
        lastActivityAt: now,
        phase: "starting",
        model: input.model ?? state.info.model,
        effort: input.effort ?? state.info.effort,
        toolCount: 0,
        retryCount: 0,
        maxRetries,
      };
      this.activeTurnActivities.set(input.chatId, activity);
      try {
        return await this.executeTurn(state, input, activity, abort.signal);
      } finally {
        this.activeTurnActivities.delete(input.chatId);
        if (this.turnAbortControllers.get(input.chatId) === abort) {
          this.turnAbortControllers.delete(input.chatId);
        }
        state.activeTurn = false;
        state.info.updatedAt = Date.now();
      }
    });

    // Keep the chain alive even if an individual turn rejects
    state.turnChain = run.then(
      () => undefined,
      () => undefined,
    );

    return run;
  }

  private async createAndConfigureSession(
    state: ChatSessionState,
    cwd: string,
  ): Promise<void> {
    const normalizedCwd = normalizeAcpCwd(cwd);
    const created = await this.client.newSession(normalizedCwd);
    state.info.sessionId = created.sessionId;
    state.info.cwd = normalizedCwd;

    if (state.info.model) {
      await this.client.setConfigOption(
        created.sessionId,
        "model",
        state.info.model,
      );
    }
    if (state.info.effort) {
      await this.client.setConfigOption(
        created.sessionId,
        "thought_level",
        state.info.effort,
      );
    }
    if (state.info.mode) {
      await this.client.setConfigOption(
        created.sessionId,
        "mode",
        state.info.mode,
      );
    }
  }

  private async applyTurnConfigWithSelfHeal(
    state: ChatSessionState,
    input: AgentTurnInput,
    cwd: string,
    createdFreshSession: boolean,
  ): Promise<void> {
    let desiredModel: string | undefined;
    let desiredEffort: string | undefined;
    if (input.model) {
      const split = splitModelAndEffort(
        input.model,
        this.client.getAvailableBaseModels(),
      );
      desiredModel = split.model;
      desiredEffort = input.effort ?? split.effort;
    } else if (input.effort) {
      desiredEffort = input.effort;
    }

    if (desiredModel === undefined && desiredEffort === undefined) {
      return;
    }

    const needsModelUpdate =
      desiredModel !== undefined &&
      (!createdFreshSession || state.info.model !== desiredModel);
    const needsEffortUpdate =
      desiredEffort !== undefined &&
      (!createdFreshSession || state.info.effort !== desiredEffort);

    if (!needsModelUpdate && !needsEffortUpdate) {
      return;
    }

    try {
      if (needsModelUpdate && desiredModel !== undefined) {
        await this.client.setConfigOption(state.info.sessionId, "model", desiredModel);
        state.info.model = desiredModel;
      }
      if (needsEffortUpdate && desiredEffort !== undefined) {
        await this.client.setConfigOption(
          state.info.sessionId,
          "thought_level",
          desiredEffort,
        );
        state.info.effort = desiredEffort;
      }
    } catch (err) {
      if (!isStaleSessionError(err)) {
        throw err;
      }
      // C1 guarantees the session id cannot change during the RPC above, so a
      // stale error always refers to the live session: clearing and recreating
      // it here is safe. No snapshot comparison is needed.
      const deadId = state.info.sessionId;
      console.warn(
        `[acp] Session ${deadId.slice(0, 12)} stale during config update (${conciseReason(err)}); creating a fresh session.`,
      );
      state.info.sessionId = "";
      if (desiredModel !== undefined) {
        state.info.model = desiredModel;
      }
      if (desiredEffort !== undefined) {
        state.info.effort = desiredEffort;
      }
      await this.createAndConfigureSession(state, cwd);
    }
  }

  private async executeTurn(
    state: ChatSessionState,
    input: AgentTurnInput,
    activity: TurnActivitySnapshot,
    abortSignal: AbortSignal,
  ): Promise<AgentTurnResult> {
    const cwd = normalizeAcpCwd(input.cwd || state.info.cwd || this.config.defaultCwd);
    let createdFreshSession = false;
    // C1: every session-id read/modify/write (including the self-heal paths)
    // runs on the same queue as config commands. The prompt itself stays off
    // the queue so a long turn does not block `/model`.
    await enqueue(state, async () => {
      if (input.approvalMode) {
        state.info.approvalMode = input.approvalMode;
      }

      if (input.sessionId && input.sessionId !== state.info.sessionId) {
        try {
          await this.client.loadSession(input.sessionId, cwd);
          state.info.sessionId = input.sessionId;
          state.info.cwd = cwd;
        } catch (err) {
          if (!isStaleSessionError(err)) {
            throw err;
          }
          console.warn(
            `[acp] Session ${input.sessionId.slice(0, 12)} unavailable (${conciseReason(err)}); creating a fresh session.`,
          );
          state.info.sessionId = "";
          await this.createAndConfigureSession(state, cwd);
          createdFreshSession = true;
        }
      } else if (!state.info.sessionId || !isSameAcpCwd(state.info.cwd, cwd)) {
        state.info.sessionId = "";
        await this.createAndConfigureSession(state, cwd);
        createdFreshSession = true;
      }

      // Per-turn model/effort application also reads and writes the session id
      // (including its stale-session self-heal), so it belongs in the same
      // critical section rather than racing a concurrent /resume.
      if (input.model || input.effort) {
        await this.applyTurnConfigWithSelfHeal(state, input, cwd, createdFreshSession);
      }
    });

    const permissionHandler: AcpPermissionHandler = async (req) => {
      const reqInfo = {
        sessionId: req.sessionId,
        toolCallId: req.toolCall.toolCallId,
        title: req.toolCall.title ?? req.toolCall.toolCallId,
        kind: req.toolCall.kind ?? undefined,
        requesterSenderId: input.requesterSenderId,
        options: req.options.map((o) => ({
          optionId: o.optionId,
          name: o.name,
          kind: o.kind,
        })),
      };

      let selectedId: string | null;
      if (input.callbacks?.onPermissionRequest) {
        selectedId = await input.callbacks.onPermissionRequest(reqInfo);
      } else {
        selectedId = await this.permissions.handlePermissionRequest(
          input.chatId,
          state.info.approvalMode,
          reqInfo,
          this.permissionNotifier
            ? (perm) => this.permissionNotifier!(input.chatId, perm)
            : undefined,
        );
      }

      if (selectedId) {
        return {
          outcome: {
            outcome: "selected",
            optionId: selectedId,
          },
        };
      }
      return {
        outcome: {
          outcome: "cancelled",
        },
      };
    };

    let hasStreamedText = false;
    const wrappedCallbacks: AgentTurnCallbacks = {
      onPermissionRequest: input.callbacks?.onPermissionRequest,
      onThoughtDelta: async (delta) => {
        activity.phase = "thinking";
        activity.lastActivityAt = Date.now();
        await input.callbacks?.onThoughtDelta?.(delta);
      },
      onToolCall: async (event) => {
        activity.phase = "tool";
        activity.currentTool = event.title;
        activity.toolCount += 1;
        activity.lastActivityAt = Date.now();
        await input.callbacks?.onToolCall?.(event);
      },
      onTextDelta: async (delta) => {
        activity.phase = "streaming";
        hasStreamedText = true;
        activity.lastActivityAt = Date.now();
        await input.callbacks?.onTextDelta?.(delta);
      },
      // Context compaction can be silent for a long time; keep the stall
      // watchdog fed so it never false-triggers mid-compaction.
      onCompactionUpdate: async (event) => {
        this.touchActivity(input.chatId, "thinking");
        await input.callbacks?.onCompactionUpdate?.(event);
      },
      onCompactionSummaryChunk: async (event) => {
        this.touchActivity(input.chatId, "thinking");
        await input.callbacks?.onCompactionSummaryChunk?.(event);
      },
    };

    const maxRetries = activity.maxRetries;
    let attempt = 0;
    let recoveredStaleSession = false;
    for (;;) {
      // The prompt itself is outside the mutation queue. Capture the id it
      // actually uses so recovery can distinguish it from a replacement that
      // landed while the prompt was in flight.
      const promptSessionId = state.info.sessionId;
      try {
        const result = await this.client.prompt(promptSessionId, {
          text: input.text,
          attachments: input.attachments,
          callbacks: wrappedCallbacks,
          permissionHandler,
        });
        return {
          ...result,
          sessionId: result.sessionId || state.info.sessionId,
        };
      } catch (error) {
        const aborted = abortSignal.aborted;
        if (
          !hasStreamedText &&
          !aborted &&
          !recoveredStaleSession &&
          isStaleSessionError(error)
        ) {
          // Active in-memory session was evicted/pruned upstream before any output streamed:
          // recreate the session once and retry seamlessly instead of wedging the chat.
          recoveredStaleSession = true;
          const deadId = promptSessionId;
          console.warn(
            `[acp] Active session ${deadId.slice(0, 12)} became stale (${conciseReason(error)}); recreating and retrying once.`,
          );
          await enqueue(state, async () => {
            // A config command may have queued behind this turn's mutation.
            // If it already replaced the dead id, retry on that live session
            // instead of creating (and leaking) a second replacement. A
            // `/stop` may also have arrived while we waited for our turn: do
            // not recreate a session for a prompt that must never be sent.
            if (abortSignal.aborted || state.info.sessionId !== deadId) {
              return;
            }
            state.info.sessionId = "";
            await this.createAndConfigureSession(state, cwd);
          });
          // Cancellation can also land while the queued recovery is running.
          // Re-check immediately before retrying so no second prompt is sent.
          if (abortSignal.aborted) {
            throw new Error(`Turn cancelled: ${conciseReason(error)}`);
          }
          continue;
        }
        const canRetry =
          !hasStreamedText &&
          !aborted &&
          !isCancellationLike(error) &&
          isTransientTurnError(error) &&
          attempt < maxRetries;

        if (!canRetry) {
          if (aborted) {
            throw new Error(`Turn cancelled: ${conciseReason(error)}`);
          }
          throw error;
        }

        attempt += 1;
        activity.retryCount = attempt;
        activity.phase = "retrying";
        activity.lastRetryReason = conciseReason(error);
        activity.lastActivityAt = Date.now();

        await delayWithAbort(this.retryDelayMs ?? 1500 * attempt, abortSignal);
        if (abortSignal.aborted) {
          throw new Error(`Turn cancelled: ${conciseReason(error)}`);
        }
        activity.phase = "retrying";
      }
    }
  }

  async steerTurn(
    chatId: string,
    text: string,
    attachments?: InboundAttachment[],
  ): Promise<boolean> {
    const state = this.chats.get(chatId);
    if (!state || !state.activeTurn || !state.info.sessionId || !this.client.steer) {
      return false;
    }
    const steered = await this.client.steer(state.info.sessionId, {
      text,
      attachments,
    });
    if (steered) {
      const activity = this.activeTurnActivities.get(chatId);
      if (activity) {
        activity.lastActivityAt = Date.now();
      }
    }
    return steered;
  }

  async cancelTurn(chatId: string): Promise<boolean> {
    this.turnAbortControllers.get(chatId)?.abort();
    const state = this.chats.get(chatId);
    if (!state || !state.info.sessionId || !state.activeTurn) {
      return false;
    }
    this.permissions.cancelAllForChat(chatId);
    await this.client.cancel(state.info.sessionId);
    return true;
  }

  async resetSession(chatId: string): Promise<void> {
    const state = this.chats.get(chatId);
    if (!state) {
      return;
    }
    await enqueue(state, async () => {
      this.permissions.cancelAllForChat(chatId);
      state.queuedPrompts.length = 0;
      const prevSessionId = state.info.sessionId;
      state.info.sessionId = "";
      state.info.updatedAt = Date.now();
      if (prevSessionId && this.client.closeSession) {
        await this.client.closeSession(prevSessionId).catch(() => undefined);
      }
    });
  }

  async listSessions(cwd?: string): Promise<AcpSessionSummary[]> {
    return this.client.listSessions(normalizeAcpCwd(cwd ?? this.config.defaultCwd));
  }

  async attachSession(chatId: string, sessionId: string, cwd: string): Promise<void> {
    const normalizedCwd = normalizeAcpCwd(cwd);
    const state = this.getOrCreateChatState(chatId, normalizedCwd);
    await enqueue(state, async () => {
      this.permissions.cancelAllForChat(chatId);
      try {
        await this.client.loadSession(sessionId, normalizedCwd);
      } catch (err) {
        if (isStaleSessionError(err)) {
          if (state.info.sessionId === sessionId) {
            state.info.sessionId = "";
          }
          throw new Error(
            `Session not found or expired (${sessionId.slice(0, 12)}): ${conciseReason(err)}`,
          );
        }
        if (err instanceof Error) {
          throw err;
        }
        throw new Error(conciseReason(err));
      }
      state.info.sessionId = sessionId;
      state.info.cwd = normalizedCwd;
      state.info.updatedAt = Date.now();
    });
  }

  /**
   * C1 + C2: apply one config option to the live session. Called only from
   * inside `enqueue(state, ...)`, so `state.info.sessionId` cannot change
   * while the RPC is in flight — no captured id, no re-apply, no stale-error
   * identity comparison. The result is always reported to the caller.
   */
  private async applyLiveConfigOption(
    state: ChatSessionState,
    configId: string,
    value: string,
  ): Promise<ConfigApplyStatus> {
    const sessionId = state.info.sessionId;
    if (!sessionId) {
      return "saved";
    }
    try {
      await this.client.setConfigOption(sessionId, configId, value);
      return "applied";
    } catch (err) {
      if (!isStaleSessionError(err)) {
        throw err;
      }
      console.warn(
        `[acp] Session ${sessionId.slice(0, 12)} stale during setConfigOption(${configId}); clearing for fresh session on next turn (${conciseReason(err)}).`,
      );
      state.info.sessionId = "";
      return "failed";
    }
  }

  async setConfigOption(
    chatId: string,
    configId: string,
    value: string,
  ): Promise<ConfigApplyStatus> {
    const state = this.getOrCreateChatState(chatId);
    return enqueue(state, async () => {
      if (configId === "model") {
        state.info.model = value;
      } else if (configId === "thought_level") {
        state.info.effort = value;
      } else if (configId === "mode") {
        state.info.mode = value;
      }
      state.info.updatedAt = Date.now();
      return this.applyLiveConfigOption(state, configId, value);
    });
  }

  async setMode(chatId: string, modeId: string): Promise<ConfigApplyStatus> {
    return this.setConfigOption(chatId, "mode", modeId);
  }

  async setModel(
    chatId: string,
    modelInput: string,
  ): Promise<{
    model: string;
    effort?: string;
    label?: string;
    status: ConfigApplyStatus;
  }> {
    const state = this.getOrCreateChatState(chatId);
    return enqueue(state, async () => {
      let catalog = this.client.getModelCatalog?.() ?? [];
      if (catalog.length === 0 && this.client.ensureCatalogLoaded) {
        catalog = await this.client
          .ensureCatalogLoaded(normalizeAcpCwd(this.config.defaultCwd))
          .catch(() => []);
      }

      const resolved = resolveModelSelection(
        modelInput,
        catalog,
        this.client.getAvailableModels(),
        this.client.getAvailableEfforts(),
      );
      if (!resolved.ok) {
        throw new Error(resolved.message);
      }

      state.info.model = resolved.model;
      if (resolved.effort) {
        state.info.effort = resolved.effort;
      }
      state.info.updatedAt = Date.now();

      const status = await this.applyLiveConfigOption(state, "model", resolved.model);
      if (status === "applied" && resolved.effort) {
        const effortStatus = await this.applyLiveConfigOption(
          state,
          "thought_level",
          resolved.effort,
        );
        if (effortStatus !== "applied") {
          return {
            model: resolved.model,
            ...(resolved.effort ? { effort: resolved.effort } : {}),
            ...(resolved.label && resolved.label !== resolved.model
              ? { label: resolved.label }
              : {}),
            status: effortStatus,
          };
        }
      }

      return {
        model: resolved.model,
        ...(resolved.effort ? { effort: resolved.effort } : {}),
        ...(resolved.label && resolved.label !== resolved.model
          ? { label: resolved.label }
          : {}),
        status,
      };
    });
  }

  async setEffort(chatId: string, effort: string): Promise<ConfigApplyStatus> {
    return this.setConfigOption(chatId, "thought_level", effort);
  }
}
