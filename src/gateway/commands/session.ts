import fs from "node:fs";
import type {
  PermissionDecision,
  PermissionResolveActor,
} from "../../acp/permissions.js";
import { normalizeAcpCwd, resolveCwdInput } from "../../acp/paths.js";
import { formatQuotaSummary } from "../../acp/quota.js";
import { extractErrorDetails, isStaleSessionError } from "../../acp/sessions.js";
import { CHANNEL_NAMES, type ChannelName } from "../../config.js";
import type {
  ApprovalMode,
  ConfigApplyStatus,
  ModelCatalogEntry,
  SessionDefaultsSnapshot,
  SessionInfo,
  SessionSettingSnapshot,
} from "../../types.js";
import {
  formatUptime,
  isHelpFlag,
  isListFlag,
  type RouterCommandContext,
} from "./system.js";

const SESSION_COMMANDS = new Set([
  "stop",
  "cancel",
  "new",
  "reset",
  "discard",
  "status",
  "usage",
  "queue",
  "q",
  "steer",
  "s",
  "inject",
  "busy",
  "approve",
  "deny",
  "yolo",
  "retry",
  "model",
  "effort",
  "mode",
  "approvals",
  "sessions",
  "groups",
  "resume",
  "title",
  "compact",
  "compress",
  "cwd",
]);

const PERMISSION_MISMATCH_REPLY = (requester?: string) =>
  `⛔ Only the original requester (${requester}) or a configured admin can approve/deny this group request.`;

function buildActor(ctx: RouterCommandContext): PermissionResolveActor {
  return {
    senderId: ctx.senderId,
    isGroup: ctx.msg.isGroup,
    isAdmin: ctx.isAdminSender(),
  };
}

/**
 * Resolves a pending permission with the actor-aware path when available.
 * Returns `false` only for a group requester mismatch (already replied to).
 */
async function resolvePermission(
  ctx: RouterCommandContext,
  decision: PermissionDecision,
): Promise<{ handled: boolean; resolved: boolean }> {
  const actor = buildActor(ctx);
  const backend = ctx.backend;

  if (backend.resolvePermissionWithResult) {
    const result = backend.resolvePermissionWithResult(ctx.chatId, decision, actor);
    if (!result.ok && result.reason === "requester_mismatch") {
      await ctx.sendReply(
        ctx.chatId,
        PERMISSION_MISMATCH_REPLY(result.requesterSenderId),
        ctx.msg.id,
      );
      return { handled: false, resolved: false };
    }
    return { handled: true, resolved: result.ok };
  }

  const resolved = backend.resolvePermission?.(ctx.chatId, decision, actor) ?? false;
  return { handled: true, resolved };
}

/**
 * C2: a `failed` live apply must never be reported as "set to". `saved` means
 * only the persisted preference changed; no live session received the option.
 * Backends without the status API keep their legacy wording.
 */
function configReply(noun: string, value: string, status: ConfigApplyStatus | void): string {
  if (status === "saved") {
    return `${noun} saved for the next session: ${value} (no live session to apply it to)`;
  }
  if (status === "failed") {
    return `⚠️ Couldn't apply ${noun.toLowerCase()} ${value} to the live session; saved for the next one.`;
  }
  return `${noun} set to: ${value}`;
}

/**
 * `/status` must distinguish a confirmed ACP value from a requested preference
 * or an inherited AGY default. Only `reported` is shown unqualified.
 */
function describeSessionSetting(setting: SessionSettingSnapshot): string {
  switch (setting.source) {
    case "reported":
      return setting.value ?? "not yet reported";
    case "preferred":
      return `${setting.value ?? "not yet reported"} (preferred; not yet reported)`;
    case "explicit":
      return `${setting.value ?? "not yet reported"} (configured; not yet reported)`;
    case "inherited":
      return "AGY default (inherited; not yet reported)";
    default:
      return "not yet reported";
  }
}

/**
 * A persisted override still matters when the backend has no confirmed report
 * yet; a confirmed/reported value always wins over the stored hint.
 */
function mergeStoredSetting(
  setting: SessionSettingSnapshot | undefined,
  storedValue: string | undefined,
): SessionSettingSnapshot {
  if (setting?.source === "reported" || setting?.source === "explicit") {
    return setting;
  }
  if (storedValue) {
    return { value: storedValue, source: "explicit" };
  }
  return setting ?? { source: "unknown" };
}

function formatDefaultsLine(
  defaults: SessionDefaultsSnapshot,
  stored: SessionInfo | undefined,
): string {
  // A stored session id without a live backend state means the gateway has not
  // loaded/reported it yet: do not claim a pre-session preference.
  const unreportedStoredSession = !defaults.live && Boolean(stored?.sessionId);
  const normalize = (
    setting: SessionSettingSnapshot | undefined,
    storedValue: string | undefined,
  ): SessionSettingSnapshot => {
    const merged = mergeStoredSetting(setting, storedValue);
    if (
      unreportedStoredSession &&
      merged.source !== "reported" &&
      merged.source !== "explicit"
    ) {
      return { source: "unknown" };
    }
    return merged;
  };
  return [
    `Model: ${describeSessionSetting(normalize(defaults.model, stored?.model))}`,
    `Effort: ${describeSessionSetting(normalize(defaults.effort, stored?.effort))}`,
    `Mode: ${describeSessionSetting(normalize(defaults.mode, stored?.mode))}`,
  ].join(" | ");
}

/**
 * Returns `{ sessionId: "" }` if a live in-memory session was cleared due to a
 * stale-session error during config update, so `state.json` stops feeding the
 * dead session ID on future turns.
 */
function clearedStaleSessionPatch(
  ctx: RouterCommandContext,
  chatId: string,
  prevSessionId: string | undefined,
): Partial<SessionInfo> {
  if (!prevSessionId || ctx.backend.getSessionInfo?.(chatId)?.sessionId !== "") {
    return {};
  }
  // Only erase the stored id when it is still the one that went stale (or
  // already empty). A replacement session persisted while the command was
  // awaiting ACP must survive a late stale answer about the old session.
  const stored = ctx.store.getSession(chatId)?.sessionId;
  if (stored && stored !== prevSessionId) {
    return {};
  }
  return { sessionId: "" };
}

const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];

function sortEfforts(a: string, b: string): number {
  const ai = EFFORT_ORDER.indexOf(a.toLowerCase());
  const bi = EFFORT_ORDER.indexOf(b.toLowerCase());
  if (ai === -1 && bi === -1) {
    return a.localeCompare(b);
  }
  if (ai === -1) {
    return 1;
  }
  if (bi === -1) {
    return -1;
  }
  return ai - bi;
}

function buildModelHints(catalog: ModelCatalogEntry[]): string[] {
  if (catalog.length === 0) {
    return [
      "Refresh live catalog: /model refresh",
      "Switch by full ID: /model gemini-helium-high",
      "Change effort only: /effort [low|medium|high|xhigh]",
    ];
  }

  const numExample = Math.min(4, catalog.length);
  const keywordEntry =
    catalog.find((m) => m.id.toLowerCase().includes("hydrogen")) ??
    catalog.find((m) => Array.isArray(m.efforts) && m.efforts.length > 0) ??
    catalog[0]!;
  const keyword = keywordEntry.id.toLowerCase().includes("hydrogen")
    ? "hydrogen"
    : (keywordEntry.name
        .toLowerCase()
        .replace(/\([^)]*\)/g, " ")
        .split(/[\s\-_.]+/)
        .filter((t) => t && !/^\d+$/.test(t))
        .pop() ?? keywordEntry.id);
  const keywordEffort =
    Array.isArray(keywordEntry.efforts) && keywordEntry.efforts.length > 0
      ? keywordEntry.efforts.includes("xhigh")
        ? "xhigh"
        : [...keywordEntry.efforts].sort(sortEfforts).at(-1)!
      : "xhigh";

  const fullEntry = catalog[0]!;
  const fullExample =
    Array.isArray(fullEntry.efforts) && fullEntry.efforts.length > 0
      ? fullEntry.efforts.includes("high")
        ? `${fullEntry.id}-high`
        : `${fullEntry.id}-${fullEntry.efforts[0]}`
      : fullEntry.id;

  return [
    `Switch by number: /model ${numExample}`,
    `Switch by keyword + effort: /model ${keyword} ${keywordEffort}`,
    `Switch by full ID: /model ${fullExample}`,
    "Change effort only: /effort [low|medium|high|xhigh]",
    "Refresh live catalog: /model refresh",
  ];
}

/** Handles session, model, permission, and queue commands. Returns `true` when consumed. */
export async function handleSessionCommand(
  ctx: RouterCommandContext,
  cmd: string,
): Promise<boolean> {
  if (!SESSION_COMMANDS.has(cmd)) {
    return false;
  }

  const { chatId, msg, args, busy } = ctx;

  switch (cmd) {
    case "stop":
    case "cancel": {
      ctx.markCancelled();
      ctx.markStopDrain();
      const stopped = await ctx.backend.cancelTurn(chatId);
      if (!stopped) {
        ctx.unmarkCancelled();
        ctx.unmarkStopDrain();
      }
      await ctx.sendReply(
        chatId,
        stopped ? "⏹️ Stopped active turn." : "No active turn is running.",
        msg.id,
      );
      return true;
    }

    case "new":
    case "reset": {
      if (isHelpFlag(args)) {
        await ctx.sendReply(
          chatId,
          "Usage: /new [title] — Start a fresh session, optionally titled within this channel group.\n/new --defaults (or /reset --defaults) — Start a fresh session and restore deployment model/effort defaults.",
          msg.id,
        );
        return true;
      }
      ctx.bumpSessionGeneration();
      ctx.clearQueue();
      ctx.unmarkStopDrain();
      if (busy) {
        ctx.markCancelled();
        await ctx.backend.cancelTurn(chatId);
      }
      const prev = ctx.store.getSession(chatId);
      const clearDefaults = args.trim() === "--defaults";
      if (clearDefaults) {
        await ctx.backend.resetSession(chatId, { clearModelAndEffort: true });
        await ctx.ensureSessionRecord({
          sessionId: "",
          model: undefined,
          effort: undefined,
          promptInjected: false,
        });
        await ctx.sendReply(chatId, "🆕 Started a fresh session with deployment model/effort defaults.", msg.id);
        return true;
      }
      await ctx.backend.resetSession(chatId);
      const freshTitle = args.trim()
        ? `[${ctx.resolveChannelGroup()}] ${args.trim()}`
        : undefined;
      await ctx.store.batch(async () => {
        await ctx.store.deleteSession(chatId);
        if (freshTitle) {
          await ctx.ensureSessionRecord({
            sessionId: "",
            promptInjected: false,
            ...(prev
              ? {
                  cwd: prev.cwd,
                  model: prev.model,
                  effort: prev.effort,
                  mode: prev.mode,
                  approvalMode: prev.approvalMode,
                  busyMode: prev.busyMode,
                }
              : {}),
            title: freshTitle,
          });
        } else if (prev && prev.cwd !== ctx.config.defaultCwd) {
          await ctx.ensureSessionRecord({
            sessionId: "",
            cwd: prev.cwd,
            model: prev.model,
            effort: prev.effort,
            mode: prev.mode,
            approvalMode: prev.approvalMode,
            busyMode: prev.busyMode,
            title: undefined,
            promptInjected: false,
          });
        }
      });
      await ctx.sendReply(
        chatId,
        freshTitle ? `🆕 Started a fresh session: ${freshTitle}` : "🆕 Started a fresh session.",
        msg.id,
      );
      return true;
    }

    case "discard": {
      ctx.bumpSessionGeneration();
      ctx.clearQueue();
      ctx.unmarkStopDrain();
      ctx.forgetChatState();
      if (busy) {
        ctx.markCancelled();
        await ctx.backend.cancelTurn(chatId);
      }
      await ctx.backend.resetSession(chatId);
      await ctx.store.deleteSession(chatId);
      await ctx.sendReply(chatId, "🗑️ Discarded session and queue.", msg.id);
      return true;
    }

    case "status": {
      const stored = ctx.store.getSession(chatId);
      const live = ctx.backend.getSessionInfo?.(chatId);
      const defaults = ctx.backend.getSessionDefaults?.(chatId);
      const sessionId = live?.sessionId || stored?.sessionId || "(none)";
      const legacyModel =
        live?.model || stored?.model || ctx.config.defaultModel || "default";
      const legacyEffort =
        live?.effort || stored?.effort || ctx.config.defaultEffort || "default";
      const legacyMode = live?.mode || stored?.mode || "default";
      const settingsLine = defaults
        ? formatDefaultsLine(defaults, stored)
        : `Model: ${legacyModel} | Effort: ${legacyEffort} | Mode: ${legacyMode}`;
      const cwd = live?.cwd || stored?.cwd || ctx.config.defaultCwd;
      const queueLen = ctx.getQueue().length;
      const pendingPerm = ctx.getPendingPermission();
      const snap = ctx.getHealthSnapshot();
      await ctx.sendReply(
        chatId,
        [
          `Status: ${snap.status} (uptime ${formatUptime(snap.uptimeMs)})`,
          `Turn: ${busy ? "busy" : "idle"} | Queue: ${queueLen}`,
          `Session: ${sessionId === "(none)" ? "(none)" : sessionId.slice(0, 12)}`,
          stored?.title ? `Title: ${stored.title}` : undefined,
          settingsLine,
          `Approvals: ${ctx.getApprovalMode()} | Busy policy: ${ctx.getBusyMode()}`,
          `CWD: ${cwd}`,
          `Active loops: ${snap.activeLoops}${pendingPerm ? ` | Pending approval: ${pendingPerm.title}` : ""}`,
        ]
          .filter(Boolean)
          .join("\n"),
        msg.id,
      );
      return true;
    }

    case "usage": {
      if (isHelpFlag(args)) {
        await ctx.sendReply(
          chatId,
          "Usage: /usage — Show current session context window usage and remaining Antigravity quota.",
          msg.id,
        );
        return true;
      }
      const summary = await ctx.fetchQuota();
      const contextUsage = ctx.backend.getSessionContextUsage?.(chatId);
      await ctx.sendReply(
        chatId,
        formatQuotaSummary(summary, {
          contextUsage,
          includeContextSection: true,
        }),
        msg.id,
      );
      return true;
    }

    case "queue":
    case "q": {
      if (isHelpFlag(args)) {
        await ctx.sendReply(
          chatId,
          "Usage: /queue [list|clear] or /queue <prompt> — inspect, clear, or enqueue prompts.",
          msg.id,
        );
        return true;
      }
      if (!args || args.toLowerCase() === "list") {
        const q = ctx.getQueue();
        if (q.length === 0) {
          await ctx.sendReply(chatId, "Queue is empty.", msg.id);
        } else {
          const lines = q.map((item, idx) => `${idx + 1}. ${item.slice(0, 120)}`);
          await ctx.sendReply(chatId, `Queued prompts (${q.length}):\n${lines.join("\n")}`, msg.id);
        }
        return true;
      }
      if (args.toLowerCase() === "clear") {
        const cleared = ctx.clearQueue();
        await ctx.sendReply(chatId, `Cleared ${cleared} queued prompt(s).`, msg.id);
        return true;
      }
      if (busy) {
        const pos = ctx.enqueuePrompt(args);
        await ctx.sendReply(chatId, `Queued at #${pos}.`, msg.id);
      } else {
        await ctx.handleUserPrompt(msg, args, []);
      }
      return true;
    }

    case "steer":
    case "s":
    case "inject": {
      if (isHelpFlag(args)) {
        await ctx.sendReply(
          chatId,
          "Usage: /steer (/s, /inject) <prompt> — Inject a live mid-turn interjection into the active turn (falls back to cancelling & redirecting if the backend does not support in-flight steering).",
          msg.id,
        );
        return true;
      }
      if (!args) {
        await ctx.sendReply(chatId, "Usage: /steer (/s, /inject) <prompt>", msg.id);
        return true;
      }
      if (!busy) {
        await ctx.handleUserPrompt(msg, args, msg.attachments ?? []);
        return true;
      }
      const steered = await ctx.steerActiveTurn(args, msg.attachments);
      if (steered) {
        await ctx.sendReply(
          chatId,
          "💬 Injected into active turn (in-flight).",
          msg.id,
        );
        return true;
      }
      if (!ctx.isBusy()) {
        await ctx.handleUserPrompt(msg, args, msg.attachments ?? []);
        return true;
      }
      ctx.clearQueue();
      ctx.enqueuePrompt(args);
      ctx.markCancelled();
      await ctx.backend.cancelTurn(chatId);
      await ctx.sendReply(chatId, "↪️ Redirecting active turn...", msg.id);
      return true;
    }

    case "busy": {
      if (isHelpFlag(args)) {
        await ctx.sendReply(
          chatId,
          [
            "Usage: /busy [steer|queue|interrupt] — Set the busy-turn policy.",
            "steer — live mid-turn interjection without cancelling (default)",
            "queue — FIFO wait queue drained after the active turn finishes",
            "interrupt — cancel the active turn and replace it with the new prompt",
          ].join("\n"),
          msg.id,
        );
        return true;
      }
      if (!args) {
        await ctx.sendReply(
          chatId,
          `Current busy mode: ${ctx.getBusyMode()} (options: steer [default], queue, interrupt)`,
          msg.id,
        );
        return true;
      }
      const next = args.toLowerCase();
      if (next !== "queue" && next !== "interrupt" && next !== "steer") {
        await ctx.sendReply(
          chatId,
          "Invalid busy mode. Use: /busy [steer|queue|interrupt]",
          msg.id,
        );
        return true;
      }
      await ctx.setBusyMode(next);
      await ctx.sendReply(chatId, `Busy mode set to: ${next}`, msg.id);
      return true;
    }

    case "approve": {
      const arg = (args || "once").toLowerCase();
      if (arg !== "once" && arg !== "session" && arg !== "always") {
        await ctx.sendReply(chatId, "Usage: /approve [once|session|always]", msg.id);
        return true;
      }
      const result = await resolvePermission(ctx, arg);
      if (!result.handled) {
        return true;
      }
      await ctx.sendReply(
        chatId,
        result.resolved ? `✅ Approved (${arg}).` : "No pending permission request.",
        msg.id,
      );
      return true;
    }

    case "deny": {
      const result = await resolvePermission(ctx, "deny");
      if (!result.handled) {
        return true;
      }
      await ctx.sendReply(
        chatId,
        result.resolved
          ? `❌ Denied${args ? `: ${args}` : "."}`
          : "No pending permission request.",
        msg.id,
      );
      return true;
    }

    case "yolo": {
      if (msg.isGroup && !ctx.isAdminSender()) {
        await ctx.sendReply(
          chatId,
          "⛔ /yolo in group chats is restricted to configured ADMIN_SENDERS.",
          msg.id,
        );
        return true;
      }
      const current = ctx.getApprovalMode();
      const next: ApprovalMode = current === "auto" ? "interactive" : "auto";
      await ctx.setApprovalMode(next);
      await ctx.sendReply(
        chatId,
        next === "auto"
          ? "⚡ Approval mode set to auto (YOLO enabled for this chat)."
          : "🛡️ Approval mode restored to interactive.",
        msg.id,
      );
      return true;
    }

    case "retry": {
      if (isHelpFlag(args)) {
        await ctx.sendReply(
          chatId,
          "Usage: /retry — Re-run the last prompt sent in this chat.",
          msg.id,
        );
        return true;
      }
      const lastPrompt = ctx.getLastPrompt();
      if (!lastPrompt) {
        await ctx.sendReply(chatId, "No previous prompt to retry in this chat.", msg.id);
        return true;
      }
      await ctx.handleUserPrompt(msg, lastPrompt, []);
      return true;
    }

    case "model": {
      const liveInfo = ctx.backend.getSessionInfo?.(chatId);
      const current =
        liveInfo?.model ??
        ctx.store.getSession(chatId)?.model ??
        ctx.config.defaultModel ??
        "(server default)";
      const currentEffort =
        liveInfo?.effort ??
        ctx.store.getSession(chatId)?.effort ??
        ctx.config.defaultEffort ??
        "default";

      const lowerArg = args.trim().toLowerCase();
      const isRefresh = lowerArg === "refresh" || lowerArg === "reload";
      if (!args || isHelpFlag(args) || isListFlag(args) || isRefresh) {
        let catalog: ModelCatalogEntry[];
        const live = await ctx.backend.getModelCatalog?.(
          isRefresh ? { forceRefresh: true } : undefined,
        );
        if (live && live.length > 0) {
          catalog = live;
        } else {
          catalog = (ctx.backend.getAvailableModels?.() ?? []).map((id) => ({
            id,
            name: id,
          }));
        }

        const currentEntry = catalog.find((m) => m.id === current);
        const currentLabel =
          currentEntry && currentEntry.name !== currentEntry.id
            ? `${currentEntry.name} (${current})`
            : current;

        const lines: string[] = [
          `🧠 Current model: ${currentLabel} | effort: ${currentEffort}`,
        ];
        if (isRefresh && catalog.length > 0) {
          lines.push("🔄 Refreshed model list.");
        }
        if (catalog.length > 0) {
          lines.push("", `Available models (${catalog.length}):`);
          catalog.forEach((m, idx) => {
            const label = m.name !== m.id ? `${m.name} (${m.id})` : m.id;
            const effortSuffix =
              Array.isArray(m.efforts) && m.efforts.length > 0
                ? ` [${[...m.efforts].sort(sortEfforts).join("/")}]`
                : "";
            lines.push(`${idx + 1}. ${label}${effortSuffix}`);
          });
        } else {
          const lastError = ctx.backend.getLastCatalogError?.();
          const detail = lastError ? ` (${lastError})` : "";
          lines.push(
            "",
            `⚠️ Could not load the live model list from ACP${detail}. Try /model refresh.`,
          );
        }
        lines.push("", ...buildModelHints(catalog));
        await ctx.sendReply(chatId, lines.join("\n"), msg.id);
        return true;
      }

      try {
        const prevSessionId = ctx.backend.getSessionInfo?.(chatId)?.sessionId;
        if (ctx.backend.setModel) {
          const updated = await ctx.backend.setModel(chatId, args);
          await ctx.ensureSessionRecord({
            model: updated.model,
            ...(updated.effort ? { effort: updated.effort } : {}),
            ...clearedStaleSessionPatch(ctx, chatId, prevSessionId),
          });
          const hasLabel = Boolean(updated.label) && updated.label !== updated.model;
          const detail = hasLabel
            ? `${updated.label} (${updated.model})${updated.effort ? ` | effort: ${updated.effort}` : ""}`
            : `${updated.model}${updated.effort ? ` (effort: ${updated.effort})` : ""}`;
          await ctx.sendReply(
            chatId,
            updated.status && updated.status !== "applied"
              ? configReply("Model", detail, updated.status)
              : `Model set to: ${detail}`,
            msg.id,
          );
        } else if (ctx.backend.setConfigOption) {
          const status = await ctx.backend.setConfigOption(chatId, "model", args);
          await ctx.ensureSessionRecord({
            model: args,
            ...clearedStaleSessionPatch(ctx, chatId, prevSessionId),
          });
          await ctx.sendReply(chatId, configReply("Model", args, status), msg.id);
        } else {
          await ctx.ensureSessionRecord({ model: args });
          await ctx.sendReply(chatId, `Model set to: ${args}`, msg.id);
        }
      } catch (err) {
        const reason = extractErrorDetails(err).message || String(err);
        const catalogUnavailable =
          reason.includes("Live model catalog is unavailable") ||
          reason.includes("No model catalog is available") ||
          ((ctx.backend.getAvailableModels?.().length ?? 0) === 0 &&
            Boolean(ctx.backend.getLastCatalogError?.()));
        const hint = catalogUnavailable
          ? "Try /model refresh to reload the live model list from ACP."
          : "Send /model to see the numbered list.";
        await ctx.sendReply(
          chatId,
          `⚠️ Couldn't switch model: ${reason}\n${hint}`,
          msg.id,
        );
      }
      return true;
    }

    case "effort": {
      const current =
        ctx.backend.getSessionInfo?.(chatId)?.effort ??
        ctx.store.getSession(chatId)?.effort ??
        ctx.config.defaultEffort ??
        "(default)";
      if (isHelpFlag(args)) {
        await ctx.sendReply(
          chatId,
          `Usage: /effort [low|medium|high|xhigh] — Set reasoning effort. Current: ${current}`,
          msg.id,
        );
        return true;
      }
      if (!args) {
        const available = ctx.backend.getAvailableEfforts?.() ?? [
          "low",
          "medium",
          "high",
          "xhigh",
        ];
        await ctx.sendReply(
          chatId,
          `Current effort: ${current}\nAvailable: ${available.join(", ")}`,
          msg.id,
        );
        return true;
      }
      const level = args.toLowerCase();
      if (!["low", "medium", "high", "xhigh"].includes(level)) {
        await ctx.sendReply(
          chatId,
          "Invalid effort. Use: /effort [low|medium|high|xhigh]",
          msg.id,
        );
        return true;
      }
      try {
        const prevSessionId = ctx.backend.getSessionInfo?.(chatId)?.sessionId;
        const status = ctx.backend.setEffort
          ? await ctx.backend.setEffort(chatId, level)
          : ctx.backend.setConfigOption
            ? await ctx.backend.setConfigOption(chatId, "thought_level", level)
            : undefined;
        await ctx.ensureSessionRecord({
          effort: level,
          ...clearedStaleSessionPatch(ctx, chatId, prevSessionId),
        });
        await ctx.sendReply(chatId, configReply("Effort", level, status), msg.id);
      } catch (err) {
        const reason = extractErrorDetails(err).message || String(err);
        await ctx.sendReply(chatId, `⚠️ Couldn't set effort: ${reason}`, msg.id);
      }
      return true;
    }

    case "mode": {
      const current =
        ctx.backend.getSessionInfo?.(chatId)?.mode ??
        ctx.store.getSession(chatId)?.mode ??
        "default";
      if (isHelpFlag(args)) {
        await ctx.sendReply(
          chatId,
          `Usage: /mode [default|accept-edits|auto|plan] — Set ACP mode. Current: ${current}`,
          msg.id,
        );
        return true;
      }
      if (!args) {
        const available = ctx.backend.getAvailableModes?.() ?? [
          "default",
          "accept-edits",
          "auto",
          "plan",
        ];
        await ctx.sendReply(
          chatId,
          `Current mode: ${current}\nAvailable: ${available.join(", ")}`,
          msg.id,
        );
        return true;
      }
      const nextMode = args.toLowerCase();
      if (!["default", "accept-edits", "auto", "plan"].includes(nextMode)) {
        await ctx.sendReply(
          chatId,
          "Invalid mode. Use: /mode [default|accept-edits|auto|plan]",
          msg.id,
        );
        return true;
      }
      try {
        const prevSessionId = ctx.backend.getSessionInfo?.(chatId)?.sessionId;
        const status = ctx.backend.setMode
          ? await ctx.backend.setMode(chatId, nextMode)
          : ctx.backend.setConfigOption
            ? await ctx.backend.setConfigOption(chatId, "mode", nextMode)
            : undefined;
        await ctx.ensureSessionRecord({
          mode: nextMode,
          ...clearedStaleSessionPatch(ctx, chatId, prevSessionId),
        });
        await ctx.sendReply(chatId, configReply("Mode", nextMode, status), msg.id);
      } catch (err) {
        const reason = extractErrorDetails(err).message || String(err);
        await ctx.sendReply(chatId, `⚠️ Couldn't set mode: ${reason}`, msg.id);
      }
      return true;
    }

    case "approvals": {
      if (isHelpFlag(args)) {
        await ctx.sendReply(
          chatId,
          "Usage: /approvals [auto|interactive|sandbox] — Set permission mode.",
          msg.id,
        );
        return true;
      }
      if (!args) {
        await ctx.sendReply(
          chatId,
          `Current approval mode: ${ctx.getApprovalMode()} (options: auto, interactive, sandbox)`,
          msg.id,
        );
        return true;
      }
      const next = args.toLowerCase();
      if (next !== "auto" && next !== "interactive" && next !== "sandbox") {
        await ctx.sendReply(
          chatId,
          "Invalid approval mode. Use: /approvals [auto|interactive|sandbox]",
          msg.id,
        );
        return true;
      }
      await ctx.setApprovalMode(next);
      await ctx.sendReply(chatId, `Approval mode set to: ${next}`, msg.id);
      return true;
    }

    case "groups": {
      if (isHelpFlag(args)) {
        await ctx.sendReply(
          chatId,
          "Usage: /groups — Summarize every IM channel session group and its session count.",
          msg.id,
        );
        return true;
      }
      const currentGroup = ctx.resolveChannelGroup().toLowerCase();
      const counts = ctx.store.countSessionsByChannelGroup();
      const groups = new Set<string>();
      for (const record of ctx.store.getBoundChannels()) {
        groups.add((record.groupName || record.channel).toLowerCase());
      }
      for (const group of counts.keys()) {
        groups.add(group);
      }
      groups.add(currentGroup);

      const lines = [...groups].sort().map((group) => {
        const count = counts.get(group.trim()) ?? 0;
        const cwd = ctx.config.channelDefaultCwds?.[group as ChannelName];
        const cwdHint = cwd ? ` | cwd: ${cwd}` : "";
        const marker = group === currentGroup ? " (this channel)" : "";
        return `📂 ${group}${marker} — ${count} session(s)${cwdHint}`;
      });
      await ctx.sendReply(chatId, ["Session groups:", ...lines].join("\n"), msg.id);
      return true;
    }

    case "sessions": {
      if (isHelpFlag(args)) {
        await ctx.sendReply(
          chatId,
          "Usage: /sessions [channel|all] — List saved sessions (defaults to this channel's group; 'all' lists every group).",
          msg.id,
        );
        return true;
      }
      const currentGroup = ctx.resolveChannelGroup().toLowerCase();
      const cwd = normalizeAcpCwd(ctx.resolveDefaultCwd());
      const list = await ctx.backend.listSessions(cwd);
      const sliced = list.slice(0, 10);
      ctx.cacheSessionList(sliced);

      const argLower = args.trim().toLowerCase();
      const knownGroups = new Set<string>();
      for (const record of ctx.store.getBoundChannels()) {
        knownGroups.add((record.groupName || record.channel).toLowerCase());
      }
      for (const session of ctx.store.listSessions()) {
        knownGroups.add(
          (session.channelGroup ??
            ctx.resolveChannelGroupFor(session.chatId)).toLowerCase(),
        );
      }

      const lines: string[] = [];
      const appendStored = (sessions: SessionInfo[]) => {
        for (const session of sessions) {
          const title = session.title ? ` — ${session.title}` : "";
          lines.push(`  • ${session.chatId}${title}`);
        }
      };
      const appendAcp = () => {
        if (sliced.length === 0) {
          return;
        }
        if (lines.length > 0) {
          lines.push("");
        }
        lines.push("ACP sessions (use /resume <index|id>):");
        sliced.forEach((s, idx) => {
          const shortId = s.sessionId.slice(0, 10);
          const label = s.title ? ` — ${s.title}` : "";
          lines.push(`${idx + 1}. ${shortId}${label}`);
        });
      };

      if (!argLower) {
        const stored = ctx.store.listSessionsByChannel(currentGroup);
        if (stored.length === 0) {
          lines.push(`📂 ${currentGroup}: no sessions yet.`);
        } else {
          lines.push(`📂 ${currentGroup}`);
          appendStored(stored);
        }
        appendAcp();
        lines.push(
          "",
          "Use /sessions all to list all channel groups, or /groups for summary.",
        );
      } else if (argLower === "all") {
        const stored = ctx.store.listSessions();
        if (stored.length === 0) {
          lines.push("No gateway sessions yet.");
        } else {
          const grouped = new Map<string, SessionInfo[]>();
          for (const session of stored) {
            const group = (
              session.channelGroup ??
              ctx.resolveChannelGroupFor(session.chatId)
            ).toLowerCase();
            const bucket = grouped.get(group);
            if (bucket) {
              bucket.push(session);
            } else {
              grouped.set(group, [session]);
            }
          }
          for (const [group, sessions] of grouped) {
            lines.push(`📂 ${group}`);
            appendStored(sessions);
          }
        }
        appendAcp();
      } else {
        const target = argLower;
        const isKnown =
          (CHANNEL_NAMES as readonly string[]).includes(target) ||
          knownGroups.has(target);
        if (!isKnown) {
          await ctx.sendReply(
            chatId,
            `Unknown channel group: ${args}. Send /groups to see available groups.`,
            msg.id,
          );
          return true;
        }
        const stored = ctx.store.listSessionsByChannel(target);
        lines.push(`📂 ${target}`);
        if (stored.length === 0) {
          lines.push("  (no sessions)");
        } else {
          appendStored(stored);
        }
        if (target === currentGroup) {
          appendAcp();
        }
      }

      await ctx.sendReply(chatId, lines.join("\n"), msg.id);
      return true;
    }

    case "resume": {
      if (isHelpFlag(args)) {
        await ctx.sendReply(
          chatId,
          "Usage: /resume <id|index> — Resume a saved session (send /sessions to list).",
          msg.id,
        );
        return true;
      }
      if (!args) {
        await ctx.sendReply(chatId, "Usage: /resume <id|index>", msg.id);
        return true;
      }
      const cwd = normalizeAcpCwd(ctx.resolveDefaultCwd());
      let targetId = args;
      let targetCwd = cwd;
      let targetTitle: string | undefined;

      try {
        if (/^\d+$/.test(args)) {
          let cached = ctx.getCachedSessionList();
          if (!cached) {
            cached = (await ctx.backend.listSessions(cwd)).slice(0, 10);
            ctx.cacheSessionList(cached);
          }
          const idx = Number.parseInt(args, 10) - 1;
          const picked = cached[idx];
          if (!picked) {
            await ctx.sendReply(chatId, `Session index ${args} not found.`, msg.id);
            return true;
          }
          targetId = picked.sessionId;
          targetCwd = normalizeAcpCwd(picked.cwd || cwd);
          targetTitle = picked.title;
        }

        if (ctx.backend.attachSession) {
          await ctx.backend.attachSession(chatId, targetId, targetCwd);
        }
        await ctx.ensureSessionRecord({
          sessionId: targetId,
          cwd: targetCwd,
          ...(targetTitle ? { title: targetTitle } : {}),
        });
        await ctx.sendReply(chatId, `Resumed session ${targetId.slice(0, 12)}.`, msg.id);
      } catch (err) {
        if (
          isStaleSessionError(err) &&
          ctx.store.getSession(chatId)?.sessionId === targetId
        ) {
          await ctx.ensureSessionRecord({ sessionId: "" }).catch(() => {});
        }
        const reason = extractErrorDetails(err).message || String(err);
        await ctx.sendReply(
          chatId,
          `⚠️ Couldn't resume session ${targetId.slice(0, 12)}: ${reason}`,
          msg.id,
        );
      }
      return true;
    }

    case "title": {
      if (isHelpFlag(args)) {
        await ctx.sendReply(
          chatId,
          "Usage: /title [name] — View or rename this session.",
          msg.id,
        );
        return true;
      }
      const stored = ctx.store.getSession(chatId);
      if (!args) {
        await ctx.sendReply(
          chatId,
          stored?.title ? `Session title: ${stored.title}` : "No session title set.",
          msg.id,
        );
        return true;
      }
      await ctx.ensureSessionRecord({ title: args });
      await ctx.sendReply(chatId, `Session title updated: ${args}`, msg.id);
      return true;
    }

    case "compact":
    case "compress": {
      if (isHelpFlag(args)) {
        await ctx.sendReply(
          chatId,
          "Usage: /compact [instructions] (/compress) — Compact active session context natively via ACP.",
          msg.id,
        );
        return true;
      }
      const stored = ctx.store.getSession(chatId);
      if (!stored?.sessionId) {
        await ctx.sendReply(chatId, "No active session to compact.", msg.id);
        return true;
      }
      const nativePrompt = args ? `/compact ${args}` : "/compact";
      await ctx.handleUserPrompt(msg, nativePrompt, msg.attachments ?? []);
      return true;
    }

    case "cwd": {
      const mergedWorkspaces = (): Record<string, string> => ({
        ...(ctx.config.workspaceAliases ?? {}),
        ...ctx.store.getWorkspaces(),
      });
      const formatBookmarks = (bookmarks: Record<string, string>): string => {
        const entries = Object.entries(bookmarks).sort(([a], [b]) => a.localeCompare(b));
        if (entries.length === 0) {
          return "No saved workspaces yet. Save one with: /cwd save <alias> [path]";
        }
        return [
          "Saved workspaces:",
          ...entries.map(([alias, dir]) => `• @${alias} -> ${dir}`),
        ].join("\n");
      };

      if (isHelpFlag(args)) {
        await ctx.sendReply(
          chatId,
          [
            "Usage:",
            "  /cwd                  — Show current working directory & saved bookmarks",
            "  /cwd <path|@alias>    — Switch working directory (starts a clean session)",
            "  /cwd save <alias> [path] — Bookmark current (or given) directory",
            "  /cwd rm <alias>       — Remove a saved workspace bookmark",
            "  /cwd list             — List all workspace bookmarks",
          ].join("\n"),
          msg.id,
        );
        return true;
      }

      const currentCwd = normalizeAcpCwd(ctx.resolveDefaultCwd());
      const bookmarks = mergedWorkspaces();
      if (!args) {
        const extra =
          Object.keys(bookmarks).length > 0 ? `\n\n${formatBookmarks(bookmarks)}` : "";
        await ctx.sendReply(
          chatId,
          `Current working directory: ${currentCwd}${extra}`,
          msg.id,
        );
        return true;
      }

      const tokens = args.trim().split(/\s+/);
      const sub = (tokens[0] ?? "").toLowerCase();
      if (sub === "list" || sub === "ls") {
        await ctx.sendReply(chatId, formatBookmarks(bookmarks), msg.id);
        return true;
      }

      if (sub === "save" || sub === "add") {
        const rawAlias = (tokens[1] ?? "").trim().replace(/^@+/, "").toLowerCase();
        if (!rawAlias || !/^[a-z0-9._-]+$/.test(rawAlias)) {
          await ctx.sendReply(
            chatId,
            "Usage: /cwd save <alias> [path] (alias uses letters, digits, ., _, -)",
            msg.id,
          );
          return true;
        }
        const rawTarget = args.trim().slice(tokens[0].length).trim().slice((tokens[1] ?? "").length).trim();
        const targetDir = rawTarget
          ? resolveCwdInput(rawTarget, currentCwd)
          : currentCwd;
        try {
          const stat = fs.statSync(targetDir);
          if (!stat.isDirectory()) {
            await ctx.sendReply(chatId, `Not a directory: ${targetDir}`, msg.id);
            return true;
          }
        } catch {
          await ctx.sendReply(chatId, `Directory does not exist: ${targetDir}`, msg.id);
          return true;
        }
        await ctx.store.setWorkspace(rawAlias, targetDir);
        await ctx.sendReply(
          chatId,
          `📌 Saved workspace @${rawAlias} -> ${targetDir}`,
          msg.id,
        );
        return true;
      }

      if (sub === "rm" || sub === "del" || sub === "delete" || sub === "remove") {
        const rawAlias = (tokens[1] ?? "").trim().replace(/^@+/, "").toLowerCase();
        if (!rawAlias) {
          await ctx.sendReply(chatId, "Usage: /cwd rm <alias>", msg.id);
          return true;
        }
        const removed = await ctx.store.deleteWorkspace(rawAlias);
        await ctx.sendReply(
          chatId,
          removed
            ? `Removed saved workspace @${rawAlias}.`
            : `Workspace @${rawAlias} not found in saved bookmarks.`,
          msg.id,
        );
        return true;
      }

      const trimmedArg = args.trim();
      let resolved: string;
      let usedAlias: string | undefined;
      if (trimmedArg.startsWith("@")) {
        const key = trimmedArg.slice(1).toLowerCase();
        const mapped = bookmarks[key];
        if (!mapped) {
          await ctx.sendReply(
            chatId,
            `Unknown workspace alias @${key}.\n${formatBookmarks(bookmarks)}`,
            msg.id,
          );
          return true;
        }
        resolved = mapped;
        usedAlias = key;
      } else if (
        bookmarks[trimmedArg.toLowerCase()] &&
        !fs.existsSync(resolveCwdInput(trimmedArg, currentCwd))
      ) {
        usedAlias = trimmedArg.toLowerCase();
        resolved = normalizeAcpCwd(bookmarks[usedAlias]);
      } else {
        resolved = resolveCwdInput(trimmedArg, currentCwd);
      }

      try {
        const stat = fs.statSync(resolved);
        if (!stat.isDirectory()) {
          await ctx.sendReply(chatId, `Not a directory: ${resolved}`, msg.id);
          return true;
        }
      } catch {
        await ctx.sendReply(chatId, `Directory does not exist: ${resolved}`, msg.id);
        return true;
      }
      ctx.bumpSessionGeneration();
      await ctx.ensureSessionRecord({ cwd: resolved, sessionId: "" });
      await ctx.backend.resetSession(chatId);
      const aliasTag = usedAlias ? ` (@${usedAlias})` : "";
      await ctx.sendReply(
        chatId,
        `Working directory set to: ${resolved}${aliasTag} (new session will start here).`,
        msg.id,
      );
      return true;
    }
  }

  return false;
}