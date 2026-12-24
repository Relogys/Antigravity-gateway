import * as acp from "@agentclientprotocol/sdk";
import type { GatewayConfig } from "../config.js";
import { redactSecrets } from "../logger.js";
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
  SessionDefaultsSnapshot,
  SessionInfo,
  TurnActivityPhase,
  TurnActivitySnapshot,
} from "../types.js";
import {
  AgyAcpClient,
  type AcpPermissionHandler,
  type NewSessionInfo,
  type SessionConfigOption,
} from "./client.js";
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
  loadSession(sessionId: string, cwd: string): Promise<Partial<NewSessionInfo> | void>;
  resumeSession?(sessionId: string, cwd: string): Promise<Partial<NewSessionInfo> | void>;
  attachSession?(sessionId: string, cwd: string): Promise<Partial<NewSessionInfo> | void>;
  listSessions(cwd?: string): Promise<AcpSessionSummary[]>;
  closeSession?(sessionId: string): Promise<void>;
  setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<SessionConfigOption[] | void>;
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
  ensureCatalogLoaded?(
    cwd: string,
    options?: { forceRefresh?: boolean; timeoutMs?: number },
  ): Promise<ModelCatalogEntry[]>;
  getLastCatalogError?(): string | undefined;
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

/**
 * Built-in preference for genuinely new ACP sessions. It is only applied when
 * the server's own metadata proves both parts are selectable; otherwise the
 * session inherits AGY's selections. Never applied to loaded/resumed sessions.
 */
export const PREFERRED_DEFAULT_MODEL = "gemini-4-hydrogen";
export const PREFERRED_DEFAULT_EFFORT = "medium";

/** Currently reported values for one live ACP session (never persisted). */
export interface ReportedSelection {
  model?: string;
  effort?: string;
  mode?: string;
}

interface RequestedSetting {
  value: string;
  source: "preferred" | "explicit";
  /**
   * Set when the value is a composite `<base>-<effort>` model slug. The
   * encoded effort is part of the request even though no independent
   * `thought_level` option is written.
   */
  composite?: { base: string; effort: string };
}

interface RequestedSelection {
  model?: RequestedSetting;
  effort?: RequestedSetting;
  mode?: RequestedSetting;
}

/**
 * Per-chat snapshot of what a live ACP session actually reported plus what this
 * gateway requested. Kept out of `SessionInfo`/`state.json` so reported or
 * inherited values never become override records or get replayed on recovery.
 */
interface ChatSelectionState {
  reported: ReportedSelection;
  requested: RequestedSelection;
  /** Fields deliberately left to AGY on this live session. */
  inherited: Partial<Record<keyof ReportedSelection, boolean>>;
}

function configOptionById(
  options: SessionConfigOption[] | undefined,
  id: string,
): SessionConfigOption | undefined {
  return options?.find((option) => option.id === id);
}

function selectionFieldForConfigId(configId: string): keyof ReportedSelection | undefined {
  if (configId === "model") {
    return "model";
  }
  if (configId === "thought_level") {
    return "effort";
  }
  if (configId === "mode") {
    return "mode";
  }
  return undefined;
}

function currentConfigValue(option: SessionConfigOption | undefined): string | undefined {
  const value = option?.currentValue;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function configOptionValues(option: SessionConfigOption | undefined): string[] {
  return Array.isArray(option?.options) ? option.options.map((entry) => entry.value) : [];
}

/**
 * Splits a current model ID that may be composite (`gemini-4-hydrogen-medium`),
 * while preserving genuine base IDs such as `gpt-oss-120b-medium`. Reuses the
 * single existing splitter instead of a second parser.
 */
function splitCurrentModel(
  model: string,
  knownBaseModels: string[],
  compositeBases: string[] = [],
  advertisedModels: string[] = [],
): { model: string; effort?: string } {
  const match = EFFORT_SUFFIX_RE.exec(model);
  const stripped = match?.[1] ?? model;
  if (!match || !stripped || stripped === model) {
    return { model };
  }
  // Current response metadata supersedes the cached catalog. A requested
  // composite remains evidence even if AGY echoes no model choices.
  const responseBase = advertisedModels.includes(stripped);
  const hasSiblingEffortVariant = advertisedModels.some((entry) => {
    if (entry === model) {
      return false;
    }
    const siblingMatch = EFFORT_SUFFIX_RE.exec(entry);
    return siblingMatch?.[1] === stripped;
  });
  const isKnownCompositeFamily = /^(?:gemini|claude)(?:-[a-z0-9.]+)+$/i.test(stripped);
  const isAdvertisedComposite =
    advertisedModels.includes(model) && (hasSiblingEffortVariant || isKnownCompositeFamily);
  const cachedBase =
    advertisedModels.length === 0 &&
    knownBaseModels.includes(stripped) &&
    !knownBaseModels.includes(model);
  if (!responseBase && !isAdvertisedComposite && !cachedBase && !compositeBases.includes(stripped)) {
    return { model };
  }
  const bases = knownBaseModels.filter((base) => base !== model);
  if (!bases.includes(stripped)) {
    bases.push(stripped);
  }
  return splitModelAndEffort(model, bases);
}

/**
 * Reads current selections from real session metadata, preferring
 * `configOptions[].currentValue` and falling back to legacy
 * `models.currentModelId` / `modes.currentModeId`. A catalog entry alone is
 * never treated as evidence that it was selected.
 */
export function readReportedSelection(
  raw: Partial<NewSessionInfo> | void,
  knownBaseModels: string[] = [],
  compositeBases: string[] = [],
): ReportedSelection {
  if (!raw || typeof raw !== "object") {
    return {};
  }
  const options = Array.isArray(raw.configOptions) ? raw.configOptions : [];
  let model = currentConfigValue(configOptionById(options, "model"));
  let effort = currentConfigValue(configOptionById(options, "thought_level"));
  let mode = currentConfigValue(configOptionById(options, "mode"));

  if (!model && typeof raw.models?.currentModelId === "string") {
    model = raw.models.currentModelId.trim() || undefined;
  }
  if (!mode && typeof raw.modes?.currentModeId === "string") {
    mode = raw.modes.currentModeId.trim() || undefined;
  }

  if (model) {
    const advertisedModels = [
      ...configOptionValues(configOptionById(options, "model")),
      ...(Array.isArray(raw.models?.availableModels)
        ? raw.models.availableModels.map((entry) => entry.modelId)
        : []),
    ];
    const split = splitCurrentModel(model, knownBaseModels, compositeBases, advertisedModels);
    model = split.model;
    if (split.effort) {
      effort = effort ?? split.effort;
    }
  }

  return {
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(mode ? { mode } : {}),
  };
}

/**
 * True only when the session metadata advertises enough to select the
 * built-in pair. A composite option (`gemini-4-hydrogen-medium`) counts as
 * evidence for both; base model + separate medium effort counts too.
 */
function preferredSelection(raw: NewSessionInfo): RequestedSelection {
  const models = configOptionValues(configOptionById(raw.configOptions, "model"));
  const efforts = configOptionValues(configOptionById(raw.configOptions, "thought_level"));
  if (models.includes(PREFERRED_DEFAULT_MODEL) && efforts.includes(PREFERRED_DEFAULT_EFFORT)) {
    return {
      model: { value: PREFERRED_DEFAULT_MODEL, source: "preferred" },
      effort: { value: PREFERRED_DEFAULT_EFFORT, source: "preferred" },
    };
  }
  const composite = `${PREFERRED_DEFAULT_MODEL}-${PREFERRED_DEFAULT_EFFORT}`;
  return models.includes(composite)
    ? {
        model: {
          value: composite,
          source: "preferred",
          composite: {
            base: PREFERRED_DEFAULT_MODEL,
            effort: PREFERRED_DEFAULT_EFFORT,
          },
        },
      }
    : {};
}

const EFFORT_TOKENS = ["low", "medium", "high", "xhigh"] as const;
const MODEL_SLUG_RE = /^[a-z0-9][a-z0-9._-]{1,80}$/i;
const TRANSIENT_TURN_ERROR_RE =
  /timeout|timed out|rate.?limit|429|502|503|504|unavailable|econnreset|etimedout|epipe|overloaded|internal error|transport/i;

export type ModelResolution =
  | { ok: true; model: string; label?: string; effort?: string }
  | { ok: false; reason: "ambiguous"; message: string; candidates: ModelCatalogEntry[] }
  | { ok: false; reason: "invalid"; message: string };

function tokenizeModelText(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[\s\-_.,()[\]/]+/)
    .filter(Boolean);
}

function primaryModelName(name: string): string {
  return name.replace(/\([^)]*\)/g, " ").trim();
}

function stripVersionTokens(tokens: string[]): string[] {
  return tokens.filter((t) => !/^\d+$/.test(t));
}

function validateModelEffort(
  entry: ModelCatalogEntry,
  effort: string | undefined,
): ModelResolution {
  if (effort !== undefined && Array.isArray(entry.efforts)) {
    if (entry.efforts.length === 0) {
      return {
        ok: false,
        reason: "invalid",
        message: `Model "${entry.name}" (${entry.id}) does not support a separate effort level.`,
      };
    }
    const lowerEfforts = entry.efforts.map((e) => e.toLowerCase());
    if (!lowerEfforts.includes(effort.toLowerCase())) {
      return {
        ok: false,
        reason: "invalid",
        message: `Model "${entry.name}" does not support effort "${effort}". Supported: ${entry.efforts.join(", ")}.`,
      };
    }
  }
  return { ok: true, model: entry.id, label: entry.name, effort };
}

function disambiguatePrimaryName(
  matches: ModelCatalogEntry[],
  queryTokens: string[],
): ModelCatalogEntry[] {
  if (matches.length <= 1 || queryTokens.length === 0) {
    return matches;
  }
  const primaryMatches = matches.filter((entry) => {
    const primaryTokens = tokenizeModelText(primaryModelName(entry.name));
    return queryTokens.every((token) => primaryTokens.includes(token));
  });
  return primaryMatches.length === 1 ? primaryMatches : matches;
}

function resolveCatalogCandidates(
  query: string,
  matches: ModelCatalogEntry[],
  catalog: ModelCatalogEntry[],
  effort: string | undefined,
): ModelResolution | undefined {
  if (matches.length === 1) {
    return validateModelEffort(matches[0]!, effort);
  }
  if (matches.length > 1) {
    const lines = matches.map((m) => {
      const idx = catalog.findIndex((entry) => entry.id === m.id);
      const num = idx >= 0 ? `${idx + 1}. ` : "- ";
      const label = m.name !== m.id ? `${m.name} (${m.id})` : m.id;
      return `${num}${label}`;
    });
    return {
      ok: false,
      reason: "ambiguous",
      message: `Model "${query}" is ambiguous. Reply with /model <number>:\n${lines.join("\n")}`,
      candidates: matches,
    };
  }
  return undefined;
}

/**
 * Resolves fuzzy / numbered / exact user model input against the live catalog.
 *
 * Accepts: a 1-based catalog index ("4"), index + effort ("4 xhigh"), a
 * `<query> <effort>` pair ("hydrogen xhigh"), an exact catalog id / available
 * slug ("gemini-4-neon-medium"), normalized/token queries ("orchestrator neon",
 * "gemini-4-helium-high"), or a case-insensitive substring ("neon").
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
      return validateModelEffort(catalog[index - 1]!, effort);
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
    return validateModelEffort(exactEntry, effort);
  }

  // (b) exact availableModels slug, splitting a trailing effort suffix.
  const exactSlug = availableModels.find((m) => m === query);
  if (exactSlug) {
    const split = EFFORT_SUFFIX_RE.exec(exactSlug);
    if (split && split[1] && split[2] && effortSet.has(split[2].toLowerCase())) {
      const base = split[1];
      const suffix = split[2].toLowerCase();
      const entry = catalog.find((e) => e.id === base);
      const effectiveEffort = effort ?? suffix;
      if (entry) {
        return validateModelEffort(entry, effectiveEffort);
      }
      return { ok: true, model: base, label: base, effort: effectiveEffort };
    }
    const splitEntry = catalog.find((e) => e.id === exactSlug);
    if (splitEntry) {
      return validateModelEffort(splitEntry, effort);
    }
    return { ok: true, model: exactSlug, label: exactSlug, effort };
  }

  // (c) smart catalog matching when catalog is non-empty.
  if (catalog.length > 0) {
    let baseQuery = query;
    let effectiveEffort = effort;
    if (effectiveEffort === undefined) {
      const trailing = EFFORT_SUFFIX_RE.exec(query);
      if (trailing?.[1] && trailing[2] && effortSet.has(trailing[2].toLowerCase())) {
        baseQuery = trailing[1];
        effectiveEffort = trailing[2].toLowerCase();
      }
    }

    const queryTokens = tokenizeModelText(baseQuery);
    const queryKey = queryTokens.join(" ");

    if (queryTokens.length > 0) {
      // (c1) exact normalized id or name match (e.g. "gemini helium", "claude opus 5.5").
      const exactNormalized = catalog.filter(
        (e) =>
          tokenizeModelText(e.id).join(" ") === queryKey ||
          tokenizeModelText(e.name).join(" ") === queryKey,
      );
      const exactResolved = resolveCatalogCandidates(
        baseQuery,
        exactNormalized,
        catalog,
        effectiveEffort,
      );
      if (exactResolved) {
        return exactResolved;
      }

      // (c2) all-token match with primary-vs-parenthesized disambiguation.
      const tokenMatches = catalog.filter((e) => {
        const idTokens = tokenizeModelText(e.id);
        const nameTokens = tokenizeModelText(e.name);
        return queryTokens.every(
          (token) => idTokens.includes(token) || nameTokens.includes(token),
        );
      });
      const tokenResolved = resolveCatalogCandidates(
        baseQuery,
        disambiguatePrimaryName(tokenMatches, queryTokens),
        catalog,
        effectiveEffort,
      );
      if (tokenResolved) {
        return tokenResolved;
      }
    }

    // (c3) case-insensitive substring match (e.g. partial token like "hydro").
    const needle = baseQuery.toLowerCase();
    const substringMatches = catalog.filter(
      (e) =>
        e.id.toLowerCase().includes(needle) || e.name.toLowerCase().includes(needle),
    );
    const substringResolved = resolveCatalogCandidates(
      baseQuery,
      disambiguatePrimaryName(substringMatches, queryTokens),
      catalog,
      effectiveEffort,
    );
    if (substringResolved) {
      return substringResolved;
    }

    // (c4) version-relaxed family fallback (e.g. "gemini-4-helium" -> "gemini-helium").
    const coreQueryTokens = stripVersionTokens(queryTokens);
    if (coreQueryTokens.length > 0 && coreQueryTokens.length < queryTokens.length) {
      const coreKey = coreQueryTokens.join(" ");
      const versionMatches = catalog.filter((entry) => {
        const idCore = stripVersionTokens(tokenizeModelText(entry.id));
        const nameCore = stripVersionTokens(tokenizeModelText(entry.name));
        return (
          idCore.join(" ") === coreKey ||
          nameCore.join(" ") === coreKey ||
          coreQueryTokens.every((t) => idCore.includes(t) || nameCore.includes(t))
        );
      });
      const exactCoreMatches = versionMatches.filter(
        (entry) =>
          stripVersionTokens(tokenizeModelText(entry.id)).join(" ") === coreKey ||
          stripVersionTokens(tokenizeModelText(entry.name)).join(" ") === coreKey,
      );
      const narrowed =
        exactCoreMatches.length === 1
          ? exactCoreMatches
          : disambiguatePrimaryName(versionMatches, coreQueryTokens);
      const versionResolved = resolveCatalogCandidates(
        baseQuery,
        narrowed,
        catalog,
        effectiveEffort,
      );
      if (versionResolved) {
        return versionResolved;
      }
    }

    const preview = catalog.slice(0, 10).map((m) => m.id).join(", ");
    const more = catalog.length > 10 ? `, +${catalog.length - 10} more` : "";
    return {
      ok: false,
      reason: "invalid",
      message: `Unknown model "${query}". Available: ${preview}${more}.`,
    };
  }

  // Empty catalog (e.g. offline / bare unit mocks): accept a plausible slug only,
  // rejecting flags such as "-h" and bare single-word keywords such as "helium".
  if (!MODEL_SLUG_RE.test(query)) {
    return {
      ok: false,
      reason: "invalid",
      message: `"${query}" is not a valid model name.`,
    };
  }
  if (!/[-./\d]/.test(query)) {
    return {
      ok: false,
      reason: "invalid",
      message: `Live model catalog is unavailable, so keyword "${query}" cannot be resolved. Try /model refresh or provide a full model ID (e.g. gemini-helium).`,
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
  /** Per-chat reported/requested selection snapshots for `/status` (never persisted). */
  private readonly sessionSelections = new Map<string, ChatSelectionState>();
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
        onStderr: (line) => {
          console.warn("[acp stderr]", redactSecrets(line));
        },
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
    this.sessionSelections.clear();
    await this.client.stop();
  }

  private getOrCreateChatState(chatId: string, cwd?: string): ChatSessionState {
    let state = this.chats.get(chatId);
    if (!state) {
      const now = Date.now();
      // Deployment defaults are deliberately NOT copied into SessionInfo here:
      // they are not user choices, and a later config hot-reload to blank/`agy`
      // must not keep re-sending a stale value. They are read from the live
      // config each time a new ACP session is created instead.
      state = {
        info: {
          chatId,
          sessionId: "",
          cwd: normalizeAcpCwd(cwd ?? this.config.defaultCwd),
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

  /**
   * Truthful status snapshot without opening/loading a session or doing any
   * inference: reported values come from the last real session metadata, and
   * every other value is labelled preferred / explicit / inherited / unknown.
   */
  getSessionDefaults(chatId: string): SessionDefaultsSnapshot {
    const state = this.chats.get(chatId);
    const info = state?.info;
    const live = Boolean(info?.sessionId);
    const selection = this.sessionSelections.get(chatId);

    const explicitValue = (field: keyof ReportedSelection): string | undefined => {
      if (field === "mode") {
        return info?.mode;
      }
      if (field === "model") {
        return info?.model ?? this.config.defaultModel;
      }
      return info?.effort ?? this.config.defaultEffort;
    };

    const resolve = (field: keyof ReportedSelection) => {
      const reported = selection?.reported[field];
      if (reported) {
        return { value: reported, source: "reported" as const };
      }
      const requested = selection?.requested[field];
      if (requested) {
        return { value: requested.value, source: requested.source };
      }
      const explicit = explicitValue(field);
      if (explicit) {
        return { value: explicit, source: "explicit" as const };
      }
      if (live) {
        return selection?.inherited[field]
          ? { source: "inherited" as const }
          : { source: "unknown" as const };
      }
      if (field === "model" && !this.config.defaultModelInherit) {
        return this.builtInPreferenceEnabled()
          ? { value: PREFERRED_DEFAULT_MODEL, source: "preferred" as const }
          : { source: "inherited" as const };
      }
      if (field === "effort" && !this.config.defaultEffortInherit) {
        return this.builtInPreferenceEnabled()
          ? { value: PREFERRED_DEFAULT_EFFORT, source: "preferred" as const }
          : { source: "inherited" as const };
      }
      return { source: "inherited" as const };
    };

    return {
      live,
      model: resolve("model"),
      effort: resolve("effort"),
      mode: resolve("mode"),
    };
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

  async getModelCatalog(options?: { forceRefresh?: boolean }): Promise<ModelCatalogEntry[]> {
    if (this.client.ensureCatalogLoaded) {
      try {
        return await this.client.ensureCatalogLoaded(
          normalizeAcpCwd(this.config.defaultCwd),
          options,
        );
      } catch (err) {
        console.warn(
          `[acp] Failed to load model catalog: ${redactSecrets(conciseReason(err))}`,
        );
        return this.client.getModelCatalog?.() ?? [];
      }
    }
    return this.client.getModelCatalog?.() ?? [];
  }

  getLastCatalogError(): string | undefined {
    return this.client.getLastCatalogError?.();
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

  /**
   * Blank `DEFAULT_MODEL`/`DEFAULT_EFFORT` leave room for the built-in pair.
   * Any explicit value, including the `agy` inherit sentinel, suppresses it.
   * The pair is all-or-nothing: either `agy` inherits both parts, because a
   * composite model carries its effort and no independently writable effort
   * option is assumed.
   */
  private builtInPreferenceEnabled(): boolean {
    return (
      !this.config.defaultModel &&
      !this.config.defaultEffort &&
      !this.config.defaultModelInherit &&
      !this.config.defaultEffortInherit
    );
  }

  private resetSelectionState(chatId: string): ChatSelectionState {
    const state: ChatSelectionState = { reported: {}, requested: {}, inherited: {} };
    this.sessionSelections.set(chatId, state);
    return state;
  }

  /** Merge values AGY actually reported; never overwrite absent fields. */
  private recordReportedSelection(chatId: string, reported: ReportedSelection): void {
    const state = this.sessionSelections.get(chatId) ?? this.resetSelectionState(chatId);
    for (const field of ["model", "effort", "mode"] as const) {
      const value = reported[field];
      if (!value) {
        continue;
      }
      state.reported[field] = value;
      delete state.requested[field];
      delete state.inherited[field];
    }
  }

  /** Remember a selection the gateway sent when AGY returned no current values. */
  private recordRequestedSelection(
    chatId: string,
    configId: string,
    value: string,
    source: "preferred" | "explicit",
  ): void {
    const field = selectionFieldForConfigId(configId);
    if (!field) {
      return;
    }
    const state = this.sessionSelections.get(chatId) ?? this.resetSelectionState(chatId);
    state.requested[field] = { value, source };
    delete state.reported[field];
    delete state.inherited[field];
  }

  private markInherited(chatId: string, field: keyof ReportedSelection): void {
    const state = this.sessionSelections.get(chatId) ?? this.resetSelectionState(chatId);
    state.inherited[field] = true;
  }

  /**
   * Precedence for a freshly created ACP session: explicit chat/session values
   * first, then the current deployment config (read live, never seeded into
   * SessionInfo), then the built-in Hydrogen + medium pair only when the
   * server proves both are selectable. Otherwise nothing is pushed and the
   * session keeps AGY's own selections. Mode only follows an explicit choice.
   *
   * Either deployment `agy` sentinel disables the entire built-in pair
   * (see `builtInPreferenceEnabled`); there is no separate writable effort
   * option to inherit independently of the model.
   */
  private resolveNewSessionSelection(
    state: ChatSessionState,
    metadata: NewSessionInfo,
    hasTurnOverride: boolean,
  ): RequestedSelection {
    const selection: RequestedSelection = {};
    // `info.model` / `info.effort` only ever hold an explicit chat/session/turn
    // choice now. Deployment defaults join only at this point, from the live
    // config, so a hot reload to blank or `agy` takes effect on the next
    // session instead of replaying the previous value.
    const explicitModel = state.info.model?.trim();
    const explicitEffort = state.info.effort?.trim();
    const deploymentModel = this.config.defaultModel?.trim();
    const deploymentEffort = this.config.defaultEffortInherit
      ? undefined
      : this.config.defaultEffort?.trim();
    const modelInput = explicitModel || deploymentModel;
    const effortInput = explicitEffort || deploymentEffort;

    if (modelInput) {
      const split = splitModelAndEffort(modelInput, this.client.getAvailableBaseModels());
      selection.model = { value: split.model, source: "explicit" };
      const effort = effortInput ?? (this.config.defaultEffortInherit ? undefined : split.effort);
      if (effort) {
        selection.effort = { value: effort, source: "explicit" };
      }
    } else if (effortInput) {
      selection.effort = { value: effortInput, source: "explicit" };
    } else if (!hasTurnOverride && this.builtInPreferenceEnabled()) {
      Object.assign(selection, preferredSelection(metadata));
    }

    if (state.info.mode?.trim()) {
      selection.mode = { value: state.info.mode.trim(), source: "explicit" };
    }
    return selection;
  }

  private async applySessionSelection(
    chatId: string,
    sessionId: string,
    configId: string,
    setting: RequestedSetting,
  ): Promise<void> {
    const result = await this.client.setConfigOption(sessionId, configId, setting.value);
    const compositeBases = setting.composite ? [setting.composite.base] : [];
    let reported: ReportedSelection | undefined;
    if (Array.isArray(result) && result.length > 0) {
      reported = readReportedSelection(
        { configOptions: result },
        this.client.getAvailableBaseModels(),
        compositeBases,
      );
      if (Object.keys(reported).length > 0) {
        this.recordReportedSelection(chatId, reported);
      }
    }
    const field = selectionFieldForConfigId(configId);
    if (field && !reported?.[field]) {
      // Report the composite as its base model; the encoded effort is recorded
      // separately below so `/status` never shows an opaque full slug.
      this.recordRequestedSelection(
        chatId,
        configId,
        setting.composite?.base ?? setting.value,
        setting.source,
      );
    }
    // A composite model slug encodes its own effort. When AGY did not report
    // that effort back (no `thought_level`, no echoed composite), it is still
    // the requested effort — not an inherited one. If AGY reported a different
    // model, its report wins and the stale effort must not become a request.
    if (setting.composite && !reported?.effort) {
      if (!reported?.model || reported.model === setting.composite.base) {
        this.recordRequestedSelection(
          chatId,
          "thought_level",
          setting.composite.effort,
          setting.source,
        );
      } else {
        this.markInherited(chatId, "effort");
      }
    }
  }

  private async createAndConfigureSession(
    state: ChatSessionState,
    cwd: string,
    hasTurnOverride = false,
    allowPreferenceRetry = true,
  ): Promise<void> {
    const normalizedCwd = normalizeAcpCwd(cwd);
    const created = await this.client.newSession(normalizedCwd);
    state.info.sessionId = created.sessionId;
    state.info.cwd = normalizedCwd;

    const chatId = state.info.chatId;
    this.resetSelectionState(chatId);
    this.recordReportedSelection(
      chatId,
      readReportedSelection(created, this.client.getAvailableBaseModels()),
    );

    const desired = this.resolveNewSessionSelection(state, created, hasTurnOverride);
    // Track exactly which request failed: an explicit chat/deployment choice
    // must surface its error, while a built-in preference may fall back once.
    let failedSetting: RequestedSetting | undefined;
    try {
      if (desired.model) {
        failedSetting = desired.model;
        await this.applySessionSelection(chatId, created.sessionId, "model", desired.model);
      } else {
        this.markInherited(chatId, "model");
      }
      if (desired.effort) {
        failedSetting = desired.effort;
        await this.applySessionSelection(chatId, created.sessionId, "thought_level", desired.effort);
      } else if (!desired.model?.composite) {
        this.markInherited(chatId, "effort");
      }
      failedSetting = undefined;
    } catch (error) {
      if (!allowPreferenceRetry || failedSetting?.source !== "preferred") {
        throw error;
      }
      // The preference is only a preference: any failure (invalid params,
      // stale -32002, internal error, ...) may have left the session partially
      // configured. Close it, discard the partial state, and rebuild once
      // inheriting AGY's own pair before prompting. Explicit choices above
      // never reach this branch, and the retry call disables the preference,
      // so this cannot loop.
      console.warn(
        `[acp] Preferred default rejected for ${created.sessionId.slice(0, 12)} (${conciseReason(error)}); recreating without it.`,
      );
      state.info.sessionId = "";
      this.sessionSelections.delete(chatId);
      await this.client.closeSession?.(created.sessionId).catch(() => undefined);
      return this.createAndConfigureSession(state, cwd, true, false);
    }
    if (desired.mode) {
      await this.applySessionSelection(chatId, created.sessionId, "mode", desired.mode);
    } else {
      this.markInherited(chatId, "mode");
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
        await this.applySessionSelection(state.info.chatId, state.info.sessionId, "model", {
          value: desiredModel,
          source: "explicit",
        });
        state.info.model = desiredModel;
      }
      if (needsEffortUpdate && desiredEffort !== undefined) {
        await this.applySessionSelection(state.info.chatId, state.info.sessionId, "thought_level", {
          value: desiredEffort,
          source: "explicit",
        });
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

  private attachClientSession(
    sessionId: string,
    cwd: string,
  ): Promise<Partial<NewSessionInfo> | void> {
    return this.client.attachSession
      ? this.client.attachSession(sessionId, cwd)
      : this.client.loadSession(sessionId, cwd);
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
          const loaded = await this.attachClientSession(input.sessionId, cwd);
          state.info.sessionId = input.sessionId;
          state.info.cwd = cwd;
          this.resetSelectionState(input.chatId);
          this.recordReportedSelection(
            input.chatId,
            readReportedSelection(loaded, this.client.getAvailableBaseModels()),
          );
        } catch (err) {
          if (!isStaleSessionError(err)) {
            throw err;
          }
          console.warn(
            `[acp] Session ${input.sessionId.slice(0, 12)} unavailable (${conciseReason(err)}); creating a fresh session.`,
          );
          state.info.sessionId = "";
          await this.createAndConfigureSession(state, cwd, Boolean(input.model || input.effort));
          createdFreshSession = true;
        }
      } else if (!state.info.sessionId || !isSameAcpCwd(state.info.cwd, cwd)) {
        state.info.sessionId = "";
        await this.createAndConfigureSession(state, cwd, Boolean(input.model || input.effort));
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

  async resetSession(chatId: string, options?: { clearModelAndEffort?: boolean }): Promise<void> {
    const state = this.chats.get(chatId);
    if (!state) {
      return;
    }
    await enqueue(state, async () => {
      this.permissions.cancelAllForChat(chatId);
      state.queuedPrompts.length = 0;
      const prevSessionId = state.info.sessionId;
      state.info.sessionId = "";
      if (options?.clearModelAndEffort) {
        delete state.info.model;
        delete state.info.effort;
      }
      state.info.updatedAt = Date.now();
      this.sessionSelections.delete(chatId);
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
        const loaded = await this.attachClientSession(sessionId, normalizedCwd);
        state.info.sessionId = sessionId;
        state.info.cwd = normalizedCwd;
        state.info.updatedAt = Date.now();
        this.resetSelectionState(chatId);
        this.recordReportedSelection(
          chatId,
          readReportedSelection(loaded, this.client.getAvailableBaseModels()),
        );
      } catch (err) {
        if (isStaleSessionError(err)) {
          if (state.info.sessionId === sessionId) {
            state.info.sessionId = "";
          }
          this.sessionSelections.delete(chatId);
          throw new Error(
            `Session not found or expired (${sessionId.slice(0, 12)}): ${conciseReason(err)}`,
          );
        }
        if (err instanceof Error) {
          throw err;
        }
        throw new Error(conciseReason(err));
      }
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
      await this.applySessionSelection(state.info.chatId, sessionId, configId, {
        value,
        source: "explicit",
      });
      return "applied";
    } catch (err) {
      if (!isStaleSessionError(err)) {
        throw err;
      }
      console.warn(
        `[acp] Session ${sessionId.slice(0, 12)} stale during setConfigOption(${configId}); clearing for fresh session on next turn (${conciseReason(err)}).`,
      );
      state.info.sessionId = "";
      this.sessionSelections.delete(state.info.chatId);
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
      const status = await this.applyLiveConfigOption(state, configId, value);
      if (configId === "model") {
        state.info.model = value;
      } else if (configId === "thought_level") {
        state.info.effort = value;
      } else if (configId === "mode") {
        state.info.mode = value;
      }
      state.info.updatedAt = Date.now();
      return status;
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

      const status = await this.applyLiveConfigOption(state, "model", resolved.model);
      state.info.model = resolved.model;
      state.info.updatedAt = Date.now();

      if (resolved.effort) {
        if (status === "applied") {
          const effortStatus = await this.applyLiveConfigOption(
            state,
            "thought_level",
            resolved.effort,
          );
          state.info.effort = resolved.effort;
          state.info.updatedAt = Date.now();
          if (effortStatus !== "applied") {
            return {
              model: resolved.model,
              effort: resolved.effort,
              ...(resolved.label && resolved.label !== resolved.model
                ? { label: resolved.label }
                : {}),
              status: effortStatus,
            };
          }
        } else {
          // "saved" (no live session) or "failed" (stale session cleared for next turn)
          state.info.effort = resolved.effort;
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
