import { normalizeAcpCwd } from "../acp/paths.js";
import { extractErrorDetails } from "../acp/sessions.js";
import { stripIdeFileLinks } from "../channels/format.js";
import { senderKeyFor, type GatewayConfig } from "../config.js";
import {
  buildDefaultMediaAllowDirs,
  buildOutboundMediaPolicy,
  extractOutboundMediaAsync,
} from "../photon/format.js";
import type {
  ApprovalMode,
  BusyMode,
  InboundAttachment,
  InboundMessage,
  OutboundActionButton,
  QueuedPrompt,
  ResolvedChannelCapabilities,
  SessionInfo,
  ToolProgressMode,
} from "../types.js";
import { formatUptime, type VerbosityLevel } from "./commands/system.js";
import { parseOutboundDirectives } from "./directives.js";
import { composeOutboundPrompt, isNativeSlashPrompt } from "./prompt-context.js";
import { LiveProgressTracker, sanitizeToolTitle } from "./progress.js";
import type { ExtendedAgentBackend, ExtendedChannelAdapter } from "./router.js";
import type { GatewayStore } from "./store.js";

/**
 * Native ACP slash commands that can legitimately run far longer than the
 * generic session stall threshold; they are exempt from the stall warning.
 */
const STALL_EXEMPT_SLASH_COMMANDS = new Set(["swarm", "goal", "teamwork", "boost"]);

const BLOCKED_MEDIA_NOTICE =
  "⚠️ Attachment omitted (unsupported by this channel or media policy).";

export interface TurnExecutionOptions {
  overrideCwd?: string;
  isLoop?: boolean;
  loopJobId?: string;
  /** Skip the silence/stall warning for this turn regardless of the command. */
  exemptStallTimeout?: boolean;
}

export interface TurnExecutorHost {
  readonly config: GatewayConfig;
  readonly channel: ExtendedChannelAdapter;
  readonly backend: ExtendedAgentBackend;
  readonly store: GatewayStore;
  readonly typingIntervalMs: number;
  readonly progressPollIntervalMs: number;

  rememberLastPrompt(chatId: string, prompt: string): void;
  withReplyQuote(msg: InboundMessage, text: string): string;
  getSessionGeneration(chatId: string): number;
  consumeStopDrain(chatId: string): boolean;
  consumeUserCancel(chatId: string): boolean;
  shiftChatQueue(chatId: string): QueuedPrompt | undefined;
  reactionsEnabled(channelName: string): boolean;
  resolveDefaultCwd(chatId: string): string;
  resolveChannelGroup(chatId: string): string;
  getChatApprovalMode(chatId: string): ApprovalMode;
  getChatBusyMode(chatId: string): BusyMode;
  getChatVerbosity(chatId: string): VerbosityLevel;
  getChatToolProgressMode(chatId: string): ToolProgressMode;
  getChatToolProgressKeep(chatId: string): boolean;
  shouldUseLiveProgressEdit(chatId: string, channelName: string): boolean;
  /** Resolved live adapter surface; optional so lightweight test hosts keep working. */
  getChannelCapabilities?(
    chatId: string,
    channelName: string,
  ): ResolvedChannelCapabilities | undefined;
  ensureSessionRecord(chatId: string, patch?: Partial<SessionInfo>): Promise<SessionInfo>;
  maybeGetLowQuotaNotice(): Promise<string>;
  recordError(message: string): void;
  sendReply(
    chatId: string,
    text: string,
    replyToMessageId?: string,
    mediaPaths?: string[],
    actions?: OutboundActionButton[],
    options?: { effect?: string; split?: boolean },
  ): Promise<void>;
}

function isCancellationError(err: unknown): boolean {
  const msg = extractErrorDetails(err).combined;
  return /\b(cancel|cancelled|canceled|aborted)\b/i.test(msg);
}

/**
 * Coordinates single-turn and queued-turn execution, typing keep-alive, live
 * tool-call progress cards, silence/stall watchdogs, isolated scheduled-loop
 * sessions, and outbound reply assembly.
 */
export class TurnExecutor {
  private readonly activeTurnChats = new Set<string>();
  private readonly activeTurnCleanups = new Set<() => void>();
  private readonly activeTurnFlushers = new Map<string, () => Promise<void>>();

  constructor(private readonly host: TurnExecutorHost) {}

  isChatActive(chatId: string): boolean {
    return this.activeTurnChats.has(chatId);
  }

  activeTurnCount(): number {
    return this.activeTurnChats.size;
  }

  /**
   * Flushes any buffered pre-tool / pre-interjection text for an active turn
   * before a live steering prompt is injected so bubbles stay cleanly separated.
   */
  async flushPendingOutput(chatId: string): Promise<void> {
    const flusher = this.activeTurnFlushers.get(chatId);
    if (flusher) {
      await flusher();
    }
  }

  /** Force-clear all active typing and progress intervals during shutdown. */
  stop(): void {
    for (const cleanup of [...this.activeTurnCleanups]) {
      try {
        cleanup();
      } catch {
        // Best-effort shutdown cleanup.
      }
    }
    this.activeTurnCleanups.clear();
    this.activeTurnFlushers.clear();
  }

  async executeTurn(
    msg: InboundMessage,
    text: string,
    attachments: InboundAttachment[],
    options: TurnExecutionOptions = {},
  ): Promise<void> {
    const { chatId } = msg;
    const isLoop = options.isLoop === true;
    if (!isLoop) {
      this.host.rememberLastPrompt(chatId, text);
      this.activeTurnChats.add(chatId);
    }

    try {
      let currentMsg = msg;
      let currentText = isLoop || isNativeSlashPrompt(text) ? text : this.host.withReplyQuote(msg, text);
      let currentAttachments = attachments;
      let currentOptions = options;

      while (true) {
        const turnGeneration = this.host.getSessionGeneration(chatId);
        await this.runSingleTurn(
          currentMsg,
          currentText,
          currentAttachments,
          turnGeneration,
          currentOptions,
        );

        if (isLoop) {
          break;
        }
        if (this.host.consumeStopDrain(chatId)) {
          break;
        }
        const nextPrompt = this.host.shiftChatQueue(chatId);
        if (!nextPrompt || (!nextPrompt.text.trim() && nextPrompt.attachments.length === 0)) {
          break;
        }
        currentMsg = nextPrompt.msg;
        currentText = isNativeSlashPrompt(nextPrompt.text)
          ? nextPrompt.text
          : this.host.withReplyQuote(nextPrompt.msg, nextPrompt.text);
        currentAttachments = nextPrompt.attachments;
        currentOptions = {};
        this.host.rememberLastPrompt(chatId, nextPrompt.text);
      }
    } finally {
      if (!isLoop) {
        this.activeTurnChats.delete(chatId);
      }
    }
  }

  private async runSingleTurn(
    msg: InboundMessage,
    text: string,
    attachments: InboundAttachment[],
    turnGeneration: number,
    options: TurnExecutionOptions = {},
  ): Promise<void> {
    const { chatId } = msg;
    const isLoop = options.isLoop === true;
    const backendChatId = isLoop
      ? `${chatId}::loop:${options.loopJobId ?? "job"}`
      : chatId;

    const nativeSlashCmd = /^\/([a-zA-Z0-9_-]+)/.exec(text.trimStart())?.[1]?.toLowerCase();
    const isCompactTurn = nativeSlashCmd === "compact";
    const exemptStall =
      options.exemptStallTimeout === true ||
      (nativeSlashCmd !== undefined && STALL_EXEMPT_SLASH_COMMANDS.has(nativeSlashCmd));

    if (
      this.host.reactionsEnabled(msg.channel) &&
      this.host.channel.react &&
      !isLoop
    ) {
      this.host.channel.react(chatId, msg.id, "👀").catch(() => {});
    }

    let typingTimer: ReturnType<typeof setInterval> | undefined;
    let progressTimer: ReturnType<typeof setInterval> | undefined;
    let typingActive = false;
    const stopTyping = () => {
      if (typingTimer) {
        clearInterval(typingTimer);
        typingTimer = undefined;
      }
      if (typingActive) {
        typingActive = false;
        this.host.channel.sendTyping?.(chatId, false).catch(() => {});
      }
    };
    const cleanupTurnTimers = () => {
      if (progressTimer) {
        clearInterval(progressTimer);
        progressTimer = undefined;
      }
      stopTyping();
    };
    this.activeTurnCleanups.add(cleanupTurnTimers);

    if (this.host.channel.sendTyping && !isLoop) {
      typingActive = true;
      this.host.channel.sendTyping(chatId, true).catch(() => {});
      if (this.host.typingIntervalMs > 0) {
        typingTimer = setInterval(() => {
          void this.host.channel.sendTyping?.(chatId, true).catch(() => {});
        }, this.host.typingIntervalMs);
        typingTimer.unref?.();
      }
    }

    const stored = this.host.store.getSession(chatId);
    const cwd = normalizeAcpCwd(options.overrideCwd ?? this.host.resolveDefaultCwd(chatId));
    const approvalMode = this.host.getChatApprovalMode(chatId);
    // Per-turn overrides come only from an explicit chat/session choice. A
    // deployment default is applied by the backend at session creation and
    // read from live config there; sending it as a turn override would both
    // duplicate the call and replay a value that a hot-reload removed.
    const model = stored?.model;
    const effort = stored?.effort;
    const modelLabel = model ?? this.host.config.defaultModel;

    const useLiveProgress =
      !isLoop && this.host.shouldUseLiveProgressEdit(chatId, msg.channel);
    const toolProgressMode = this.host.getChatToolProgressMode(chatId);
    const liveProgress = useLiveProgress
      ? new LiveProgressTracker({
          chatId,
          modelLabel: model ?? "default",
          channel: this.host.channel,
          keepOnComplete: this.host.getChatToolProgressKeep(chatId),
          editIntervalMs: this.host.config.toolProgressEditIntervalMs ?? 1500,
          verbosity: this.host.getChatVerbosity(chatId),
          replyToMessageId: msg.id,
        })
      : undefined;

    let sessionPersistPromise: Promise<void> | undefined;
    let progressFinishPromise: Promise<void> | undefined;

    try {
      // Silence progress & stall watchdog (interactive turns only).
      if (
        !isLoop &&
        (this.host.config.progressSilenceMs > 0 ||
          this.host.config.sessionStallTimeoutMs > 0)
      ) {
        const verbosity = this.host.getChatVerbosity(chatId);
        const turnStartedAt = Date.now();
        let lastProgressNotifyAt = turnStartedAt;
        let stallNotified = false;
        progressTimer = setInterval(() => {
          try {
            const now = Date.now();
            const activity = this.host.backend.getTurnActivity?.(chatId);
            const elapsed = formatUptime(now - turnStartedAt);
            const label = activity?.model ?? modelLabel ?? "default";
            const lastActivityAt = activity?.lastActivityAt ?? turnStartedAt;

            if (
              this.host.config.sessionStallTimeoutMs > 0 &&
              !exemptStall &&
              !stallNotified &&
              now - lastActivityAt >= this.host.config.sessionStallTimeoutMs
            ) {
              stallNotified = true;
              lastProgressNotifyAt = now;
              const silentFor = formatUptime(now - lastActivityAt);
              void this.host
                .sendReply(
                  chatId,
                  `⚠️ 当前会话已静默 ${silentFor} 无模型/工具活动（模型：${label}）。发送 /stop 可取消当前任务，或 /new 开启新会话。`,
                )
                .catch(() => {});
              return;
            }

            if (verbosity === "off" || toolProgressMode === "off" || useLiveProgress) {
              return;
            }

            if (
              this.host.config.progressSilenceMs > 0 &&
              now - lastProgressNotifyAt >= this.host.config.progressSilenceMs
            ) {
              lastProgressNotifyAt = now;
              let progressText: string;
              if (activity?.phase === "retrying") {
                const reason = activity.lastRetryReason
                  ? `（${activity.lastRetryReason}）`
                  : "";
                progressText = `⏳ [${label}] 遇到临时异常，正在第 ${activity.retryCount}/${activity.maxRetries} 次重试${reason}，已耗时 ${elapsed}…`;
              } else if (activity?.phase === "tool" && activity.currentTool) {
                const toolTitle = sanitizeToolTitle(activity.currentTool, 48);
                progressText = `⏳ [${label}] 处理中（已耗时 ${elapsed}）：正在执行工具「${toolTitle}」（已调用 ${activity.toolCount} 次）。发送 /stop 可取消。`;
              } else {
                const toolNote = activity?.toolCount
                  ? `，已调用 ${activity.toolCount} 次工具`
                  : "";
                const retryNote = activity?.retryCount
                  ? `，已重试 ${activity.retryCount} 次`
                  : "";
                progressText = `⏳ [${label}] 思考/处理中（已耗时 ${elapsed}${toolNote}${retryNote}）。发送 /stop 可取消。`;
              }
              if (verbosity === "full") {
                const detail = [
                  `模型 ${label}`,
                  activity?.effort ? `effort ${activity.effort}` : "",
                  `阶段 ${activity?.phase ?? "thinking"}`,
                  `工具 ${activity?.toolCount ?? 0} 次`,
                  `重试 ${activity?.retryCount ?? 0}/${activity?.maxRetries ?? 0}`,
                ]
                  .filter(Boolean)
                  .join(" | ");
                progressText += `\n📊 ${detail}`;
              }
              void this.host.sendReply(chatId, progressText).catch(() => {});
            }
          } catch {
            // Sampling must never break the turn.
          }
        }, this.host.progressPollIntervalMs);
        progressTimer.unref?.();
      }

      const requesterSenderId = isLoop
        ? undefined
        : senderKeyFor(
            msg.channel || this.host.channel.name,
            msg.senderId || msg.rawSenderId || "",
          ) || undefined;

      const streamIntermediate =
        !isLoop && this.host.config.streamIntermediateReplies !== false;
      const extraMediaRoots = buildDefaultMediaAllowDirs(
        this.host.config.dataDir,
        this.host.config.outboundMediaAllowDirs,
        this.host.config.outboundMediaAllowBrain,
      );
      const channelCapabilities = this.host.getChannelCapabilities?.(
        chatId,
        msg.channel || this.host.channel.name,
      );
      const mediaPolicy = channelCapabilities
        ? buildOutboundMediaPolicy(channelCapabilities, this.host.config)
        : undefined;
      let pendingSegment = "";
      let sawTextDelta = false;
      let flushedSegmentCount = 0;
      let firstBubbleSent = false;
      let flushChain: Promise<void> = Promise.resolve();
      let sawCompactionCompleted = false;
      let turnSilent = false;
      let turnReaction: string | undefined;
      let turnEffect: string | undefined;

      const flushPendingSegment = (): Promise<void> => {
        if (!streamIntermediate) {
          return flushChain;
        }
        if (this.host.getSessionGeneration(chatId) !== turnGeneration) {
          pendingSegment = "";
          return flushChain;
        }
        if (!pendingSegment.trim()) {
          // Drop whitespace-only pre-tool buffers so post-tool bubbles don't inherit leading blank lines.
          pendingSegment = "";
          return flushChain;
        }

        const rawSegment = pendingSegment;
        pendingSegment = "";

        const task = flushChain.then(async () => {
          if (this.host.getSessionGeneration(chatId) !== turnGeneration) {
            return;
          }
          const dir = parseOutboundDirectives(rawSegment);
          if (dir.silent) {
            turnSilent = true;
          }
          if (dir.reaction) {
            turnReaction = dir.reaction;
          }
          if (dir.effect) {
            turnEffect = dir.effect;
          }
          const { cleanText, mediaPaths, blockedCount, blockedReasons } =
            await extractOutboundMediaAsync(
              dir.cleanText,
              cwd,
              extraMediaRoots,
              mediaPolicy,
            );
          if (blockedCount > 0) {
            console.warn(
              `[turn-executor] Blocked ${blockedCount} outbound media attachment(s): ${blockedReasons.join(", ")}`,
            );
          }
          const strippedText = stripIdeFileLinks(cleanText);
          if (
            (dir.silent && mediaPaths.length === 0) ||
            (!strippedText && mediaPaths.length === 0)
          ) {
            if (!dir.silent && blockedCount > 0 && !strippedText) {
              try {
                await this.host.sendReply(
                  chatId,
                  BLOCKED_MEDIA_NOTICE,
                  firstBubbleSent ? undefined : msg.id,
                  [],
                  undefined,
                  { split: true },
                );
                firstBubbleSent = true;
                flushedSegmentCount += 1;
              } catch (noticeErr) {
                this.host.recordError(
                  `Blocked-media notice failed: ${extractErrorDetails(noticeErr).message || String(noticeErr)}`,
                );
              }
            }
            return;
          }
          try {
            await this.host.sendReply(
              chatId,
              strippedText,
              firstBubbleSent ? undefined : msg.id,
              mediaPaths,
              undefined,
              { effect: dir.effect, split: true },
            );
            firstBubbleSent = true;
            flushedSegmentCount += 1;
            // Sending an outbound message clears typing indicators on iMessage/Telegram;
            // re-arm typing immediately so the user sees activity while tools run.
            if (typingActive) {
              this.host.channel.sendTyping?.(chatId, true).catch(() => {});
            }
          } catch (flushErr) {
            // Preserve the segment so the final turn reply can still deliver it.
            pendingSegment = rawSegment + pendingSegment;
            const errMsg = extractErrorDetails(flushErr).message || String(flushErr);
            this.host.recordError(`Intermediate reply flush failed: ${errMsg}`);
          }
        });
        flushChain = task.catch(() => {});
        return task;
      };

      if (!isLoop) {
        this.activeTurnFlushers.set(chatId, flushPendingSegment);
      }

      const promptContextConfigured =
        this.host.config.promptDynamicHeader === true ||
        this.host.config.promptCapabilityHints === true ||
        Boolean(this.host.config.promptFile) ||
        Boolean(
          this.host.config.channelPromptFiles &&
            Object.keys(this.host.config.channelPromptFiles).length > 0,
        ) ||
        Boolean(this.host.config.userTimezone);
      let outboundPromptText = text;
      let preambleInjected = false;
      if (!isLoop && promptContextConfigured) {
        const composed = await composeOutboundPrompt({
          text,
          config: this.host.config,
          channel: msg.channel || this.host.channel.name,
          isGroup: msg.isGroup,
          includeFirstTurnPreamble: !stored?.promptInjected,
          isLoop,
          channelCapabilities,
        });
        outboundPromptText = composed.text;
        preambleInjected = composed.preambleInjected;
      }

      const result = await this.host.backend.sendTurn({
        chatId: backendChatId,
        sessionId: isLoop ? undefined : stored?.sessionId || undefined,
        cwd,
        text: outboundPromptText,
        attachments,
        model,
        effort,
        approvalMode,
        requesterSenderId,
        callbacks:
          streamIntermediate || liveProgress || isCompactTurn
            ? {
                ...(streamIntermediate
                  ? {
                      onTextDelta: (delta: string) => {
                        sawTextDelta = true;
                        pendingSegment += delta;
                      },
                    }
                  : {}),
                onToolCall: async (event) => {
                  if (streamIntermediate) {
                    await flushPendingSegment();
                  }
                  if (liveProgress) {
                    await liveProgress.onToolCall(event);
                  }
                },
                onCompactionUpdate: (event) => {
                  if (event.status === "completed") {
                    sawCompactionCompleted = true;
                  }
                },
              }
            : undefined,
      });

      await flushChain;

      const wasResetDuringTurn =
        !isLoop && this.host.getSessionGeneration(chatId) !== turnGeneration;
      const wasUserCancelled =
        !isLoop &&
        (this.host.consumeUserCancel(chatId) || result.stopReason === "cancelled");

      if (wasResetDuringTurn) {
        await liveProgress?.finish("cancelled");
        return;
      }

      const isFirstCompleted = !isLoop && !stored?.onboarded && !wasUserCancelled;

      if (!isLoop) {
        try {
          sessionPersistPromise = Promise.resolve(
            this.host.ensureSessionRecord(chatId, {
              sessionId: result.sessionId,
              cwd,
              approvalMode,
              busyMode: this.host.getChatBusyMode(chatId),
              ...(isFirstCompleted ? { onboarded: true } : {}),
              ...(!wasUserCancelled && (isCompactTurn || sawCompactionCompleted)
                ? { promptInjected: false }
                : !wasUserCancelled && preambleInjected
                  ? { promptInjected: true }
                  : {}),
            }),
          ).then(
            () => {},
            (persistErr) => {
              const errMsg =
                extractErrorDetails(persistErr).message || String(persistErr);
              this.host.recordError(`Session persistence failed: ${errMsg}`);
            },
          );
        } catch (persistErr) {
          const errMsg =
            extractErrorDetails(persistErr).message || String(persistErr);
          this.host.recordError(`Session persistence failed: ${errMsg}`);
        }
      }

      const reactionsOn =
        this.host.reactionsEnabled(msg.channel) &&
        Boolean(this.host.channel.react) &&
        !isLoop;

      const finalRawText =
        sawTextDelta && flushedSegmentCount > 0 ? pendingSegment : result.text;

      if (wasUserCancelled && !finalRawText.trim() && flushedSegmentCount === 0) {
        progressFinishPromise = liveProgress?.finish("cancelled");
        await Promise.all([sessionPersistPromise, progressFinishPromise]);
        if (reactionsOn) {
          this.host.channel.react!(chatId, msg.id, "🛑").catch(() => {});
        }
        return;
      }

      const dir = parseOutboundDirectives(finalRawText);
      const effectiveReaction = dir.reaction ?? turnReaction;
      const effectiveEffect = dir.effect ?? turnEffect;
      const {
        cleanText,
        mediaPaths,
        blockedCount: finalBlockedCount,
        blockedReasons: finalBlockedReasons,
      } = await extractOutboundMediaAsync(
        dir.cleanText,
        cwd,
        extraMediaRoots,
        mediaPolicy,
      );
      if (finalBlockedCount > 0) {
        console.warn(
          `[turn-executor] Blocked ${finalBlockedCount} outbound media attachment(s): ${finalBlockedReasons.join(", ")}`,
        );
      }
      const strippedText = stripIdeFileLinks(cleanText);
      const effectiveSilent =
        dir.silent || (turnSilent && !strippedText && mediaPaths.length === 0);
      const suppressFooters =
        effectiveSilent ||
        (Boolean(effectiveReaction) && !strippedText && mediaPaths.length === 0);
      const quotaNotice = suppressFooters ? "" : await this.host.maybeGetLowQuotaNotice();
      const onboardingFooter =
        !suppressFooters && isFirstCompleted && mediaPaths.length === 0
          ? `💡 已自动建立 [${this.host.resolveChannelGroup(chatId)}] 分组会话；发 /model 切换模型，发 /help 查看全部指令。`
          : "";
      const combinedText = [strippedText, quotaNotice, onboardingFooter]
        .filter(Boolean)
        .join("\n\n");
      const emptyResult = !combinedText && mediaPaths.length === 0;

      cleanupTurnTimers();

      progressFinishPromise = liveProgress?.finish(
        wasUserCancelled ? "cancelled" : "completed",
      );
      if (liveProgress) {
        await liveProgress.waitForInitialSend();
      }

      const replyPromise = (async () => {
        if (!effectiveSilent && !emptyResult) {
          await this.host.sendReply(
            chatId,
            combinedText,
            isLoop || firstBubbleSent ? undefined : msg.id,
            mediaPaths,
            undefined,
            { effect: effectiveEffect, split: true },
          );
        } else if (
          !effectiveSilent &&
          emptyResult &&
          finalBlockedCount > 0 &&
          flushedSegmentCount === 0
        ) {
          await this.host.sendReply(
            chatId,
            BLOCKED_MEDIA_NOTICE,
            isLoop || firstBubbleSent ? undefined : msg.id,
            [],
            undefined,
            { split: true },
          );
        }

        if (!isLoop && this.host.channel.react) {
          if (effectiveReaction) {
            this.host.channel.react(chatId, msg.id, effectiveReaction).catch(() => {});
          } else if (!effectiveSilent && reactionsOn) {
            this.host.channel
              .react!(
                chatId,
                msg.id,
                wasUserCancelled || (emptyResult && flushedSegmentCount === 0) ? "🛑" : "👍",
              )
              .catch(() => {});
          }
        }
      })();

      await Promise.all([replyPromise, progressFinishPromise, sessionPersistPromise]);
    } catch (err) {
      const wasResetDuringTurn =
        !isLoop && this.host.getSessionGeneration(chatId) !== turnGeneration;
      const wasUserCancelled =
        !isLoop && this.host.consumeUserCancel(chatId) && isCancellationError(err);

      if (wasResetDuringTurn || wasUserCancelled) {
        await liveProgress?.finish("cancelled");
      }

      if (!wasResetDuringTurn && !wasUserCancelled) {
        if (!isLoop && stored?.sessionId) {
          const liveSession = this.host.backend.getSessionInfo?.(chatId);
          if (liveSession && liveSession.sessionId !== stored.sessionId) {
            await this.host
              .ensureSessionRecord(chatId, { sessionId: liveSession.sessionId })
              .catch(() => {});
          }
        }
        const message = extractErrorDetails(err).message || String(err);
        await liveProgress?.finish("failed", message);
        this.host.recordError(message);
        if (
          this.host.reactionsEnabled(msg.channel) &&
          this.host.channel.react &&
          !isLoop
        ) {
          this.host.channel.react(chatId, msg.id, "👎").catch(() => {});
        }
        await this.host
          .sendReply(
            chatId,
            `Error: ${message.slice(0, 600)}`,
            isLoop ? undefined : msg.id,
          )
          .catch(() => {});
      }
    } finally {
      await Promise.allSettled([sessionPersistPromise, progressFinishPromise]);
      if (!isLoop) {
        this.activeTurnFlushers.delete(chatId);
      }
      this.activeTurnCleanups.delete(cleanupTurnTimers);
      cleanupTurnTimers();
      if (isLoop) {
        await this.host.backend.resetSession(backendChatId).catch(() => {});
      }
    }
  }
}
