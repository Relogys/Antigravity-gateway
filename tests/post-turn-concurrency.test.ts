import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { LiveProgressTracker } from "../src/gateway/progress.js";
import { GatewayRouter, type ExtendedAgentBackend } from "../src/gateway/router.js";
import { LoopScheduler } from "../src/gateway/scheduler.js";
import { GatewayStore } from "../src/gateway/store.js";
import { TurnExecutor, type TurnExecutorHost } from "../src/gateway/turn-executor.js";
import type {
  AgentTurnResult,
  ChannelAdapter,
  InboundMessage,
  OutboundMessage,
  QueuedPrompt,
  SessionInfo,
} from "../src/types.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-post-turn-"));
  tempDirs.push(dir);
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeInbound(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    id: "msg-1",
    channel: "telegram",
    chatId: "telegram::chat-1",
    senderId: "alice",
    isGroup: false,
    mentionsBot: false,
    text: "hello",
    attachments: [],
    timestamp: Date.now(),
    ...overrides,
  };
}

function makeHost(overrides: {
  sendTurn: TurnExecutorHost["backend"]["sendTurn"];
  ensureSessionRecord?: TurnExecutorHost["ensureSessionRecord"];
  sendReply?: TurnExecutorHost["sendReply"];
  channel?: Partial<TurnExecutorHost["channel"]>;
  useLiveProgress?: boolean;
  shiftChatQueue?: TurnExecutorHost["shiftChatQueue"];
  store?: GatewayStore;
}) {
  const dir = createTempDir();
  const config = loadConfig(
    {
      DATA_DIR: dir,
      DEFAULT_CWD: dir,
      PROGRESS_SILENCE_MS: "0",
      SESSION_STALL_TIMEOUT_MS: "0",
      STREAM_INTERMEDIATE_REPLIES: "false",
    },
    { loadDotenv: false },
  );

  const sentReplies: Array<{ chatId: string; text: string }> = [];
  const recordedErrors: string[] = [];
  const reactions: Array<{ chatId: string; messageId: string; emoji: string }> = [];

  const sessionRecord: SessionInfo = {
    chatId: "telegram::chat-1",
    sessionId: "sess-1",
    cwd: dir,
    approvalMode: config.approvalMode,
    busyMode: "queue",
    onboarded: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  const channel: TurnExecutorHost["channel"] = {
    name: "telegram",
    start: async () => {},
    stop: async () => {},
    isConnected: () => true,
    sendMessage: async () => ({ messageId: "progress-1" }),
    editMessage: async () => {},
    deleteMessage: async () => {},
    react: async (chatId, messageId, emoji) => {
      reactions.push({ chatId, messageId, emoji });
    },
    ...overrides.channel,
  };

  const backend: TurnExecutorHost["backend"] = {
    stop: async () => {},
    sendTurn: overrides.sendTurn,
    cancelTurn: async () => false,
    resetSession: async () => {},
    listSessions: async () => [],
  };

  const store =
    overrides.store ??
    ({
      getSession: () => sessionRecord,
    } as unknown as GatewayStore);

  const host: TurnExecutorHost = {
    config,
    channel,
    backend,
    store,
    typingIntervalMs: 0,
    progressPollIntervalMs: 60_000,
    rememberLastPrompt: () => {},
    withReplyQuote: (_msg, text) => text,
    getSessionGeneration: () => 0,
    consumeStopDrain: () => false,
    consumeUserCancel: () => false,
    shiftChatQueue: overrides.shiftChatQueue ?? (() => undefined),
    reactionsEnabled: () => true,
    resolveDefaultCwd: () => dir,
    resolveChannelGroup: () => "telegram",
    getChatApprovalMode: () => config.approvalMode,
    getChatBusyMode: () => "queue",
    getChatVerbosity: () => "brief",
    getChatToolProgressMode: () => (overrides.useLiveProgress ? "live" : "off"),
    getChatToolProgressKeep: () => false,
    shouldUseLiveProgressEdit: () => overrides.useLiveProgress === true,
    ensureSessionRecord:
      overrides.ensureSessionRecord ??
      (async (_chatId, patch) => ({
        ...sessionRecord,
        ...patch,
      })),
    maybeGetLowQuotaNotice: async () => "",
    recordError: (message) => {
      recordedErrors.push(message);
    },
    sendReply:
      overrides.sendReply ??
      (async (chatId, text) => {
        sentReplies.push({ chatId, text });
      }),
  };

  return {
    executor: new TurnExecutor(host),
    host,
    sentReplies,
    recordedErrors,
    reactions,
    sessionRecord,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Post-turn concurrency and reply-first delivery", () => {
  it("starts sendReply before delayed ensureSessionRecord and liveProgress.finish settle, and overlaps their duration", async () => {
    const events: string[] = [];
    let turnResolvedAt = 0;
    let sendReplyStartedAt = 0;
    let persistFinished = false;
    let deleteFinished = false;

    const persistDelayMs = 140;
    const deleteDelayMs = 140;
    const replyDelayMs = 40;

    const { executor, sentReplies } = makeHost({
      useLiveProgress: true,
      channel: {
        sendMessage: async () => {
          events.push("progress:send");
          return { messageId: "prog-1" };
        },
        deleteMessage: async () => {
          events.push("progress:delete:start");
          await sleep(deleteDelayMs);
          deleteFinished = true;
          events.push("progress:delete:end");
        },
      },
      sendTurn: async (input): Promise<AgentTurnResult> => {
        await input.callbacks?.onToolCall?.({
          toolCallId: "t1",
          title: "Read file",
          status: "in_progress",
        });
        // Let the initial progress card send settle during the turn.
        await sleep(10);
        turnResolvedAt = performance.now();
        return {
          sessionId: "sess-1",
          text: "Final answer!",
          stopReason: "end_turn",
        };
      },
      ensureSessionRecord: async (_chatId, patch) => {
        events.push("persist:start");
        await sleep(persistDelayMs);
        persistFinished = true;
        events.push("persist:end");
        return {
          chatId: "telegram::chat-1",
          sessionId: patch?.sessionId ?? "sess-1",
          cwd: patch?.cwd ?? "/tmp",
          approvalMode: "auto",
          busyMode: "queue",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
      },
      sendReply: async (chatId, text) => {
        sendReplyStartedAt = performance.now();
        events.push("reply:start");
        expect(persistFinished).toBe(false);
        expect(deleteFinished).toBe(false);
        await sleep(replyDelayMs);
        sentReplies.push({ chatId, text });
        events.push("reply:end");
      },
    });

    await executor.executeTurn(makeInbound(), "hello", []);
    const totalPostTurnMs = performance.now() - turnResolvedAt;
    const timeToReplyStartMs = sendReplyStartedAt - turnResolvedAt;

    expect(sentReplies).toEqual([{ chatId: "telegram::chat-1", text: "Final answer!" }]);
    expect(persistFinished).toBe(true);
    expect(deleteFinished).toBe(true);
    // sendReply must start immediately after backend.sendTurn resolves (not behind 140ms waits).
    expect(timeToReplyStartMs).toBeLessThan(80);
    // Total post-turn duration should match the slowest task (~140ms), not the serial sum (320ms).
    expect(totalPostTurnMs).toBeLessThan(persistDelayMs + deleteDelayMs - 40);
    expect(events.indexOf("reply:start")).toBeLessThan(events.indexOf("persist:end"));
    expect(events.indexOf("reply:start")).toBeLessThan(events.indexOf("progress:delete:end"));
  });

  it("awaits ensureSessionRecord and liveProgress.finish before starting a queued follow-up turn", async () => {
    const events: string[] = [];
    const queue: QueuedPrompt[] = [
      {
        msg: makeInbound({ id: "msg-2", text: "second prompt" }),
        text: "second prompt",
        attachments: [],
        enqueuedAt: Date.now(),
      },
    ];
    let turnCount = 0;

    const { executor } = makeHost({
      useLiveProgress: true,
      shiftChatQueue: () => queue.shift(),
      channel: {
        sendMessage: async () => ({ messageId: `prog-${turnCount}` }),
        deleteMessage: async () => {
          const current = turnCount;
          await sleep(60);
          events.push(`turn${current}:delete:done`);
        },
      },
      sendTurn: async (input): Promise<AgentTurnResult> => {
        turnCount += 1;
        const current = turnCount;
        events.push(`turn${current}:start`);
        if (current === 1) {
          await input.callbacks?.onToolCall?.({
            toolCallId: "t1",
            title: "Tool 1",
            status: "in_progress",
          });
          await sleep(10);
        }
        return {
          sessionId: `sess-${current}`,
          text: `Reply ${current}`,
          stopReason: "end_turn",
        };
      },
      ensureSessionRecord: async (_chatId, patch) => {
        const current = turnCount;
        await sleep(60);
        events.push(`turn${current}:persist:done`);
        return {
          chatId: "telegram::chat-1",
          sessionId: patch?.sessionId ?? "sess-1",
          cwd: patch?.cwd ?? "/tmp",
          approvalMode: "auto",
          busyMode: "queue",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
      },
    });

    await executor.executeTurn(makeInbound(), "first prompt", []);

    expect(events.indexOf("turn1:persist:done")).toBeLessThan(events.indexOf("turn2:start"));
    expect(events.indexOf("turn1:delete:done")).toBeLessThan(events.indexOf("turn2:start"));
  });

  it("invokes GatewayStore.save once on a first-time channel binding and updates in-memory state synchronously", async () => {
    const dir = createTempDir();
    const sent: OutboundMessage[] = [];
    const channel: ChannelAdapter = {
      name: "telegram",
      start: async () => {},
      stop: async () => {},
      isConnected: () => true,
      sendMessage: async (m) => {
        sent.push(m);
        return { messageId: `m-${sent.length}` };
      },
    };

    const config = loadConfig(
      {
        TELEGRAM_BOT_TOKEN: "123456:test-token",
        ALLOWED_SENDERS: "telegram:alice",
        INGRESS_DEBOUNCE_MS: "0",
        DEFAULT_CWD: dir,
        DATA_DIR: path.join(dir, "data"),
        STREAM_INTERMEDIATE_REPLIES: "false",
      },
      { loadDotenv: false },
    );

    const store = new GatewayStore(config.dataDir);
    await store.load();
    await store.setHomeChatId("photon::home");

    let inMemorySessionDuringSave: SessionInfo | undefined;
    let inMemoryBindingsDuringSave: string[] = [];
    const originalSave = store.save.bind(store);
    const saveSpy = vi.spyOn(store, "save").mockImplementation(async () => {
      inMemorySessionDuringSave = store.getSession("telegram::9001");
      inMemoryBindingsDuringSave = store.getBoundChannels().map((b) => b.channel);
      return originalSave();
    });

    const backend: ExtendedAgentBackend = {
      stop: async () => {},
      sendTurn: async (): Promise<AgentTurnResult> => ({
        sessionId: "sess-first-9001",
        text: "Welcome!",
        stopReason: "end_turn",
      }),
      cancelTurn: async () => false,
      resetSession: async () => {},
      listSessions: async () => [],
    };

    const scheduler = new LoopScheduler({ store, channel });
    const router = new GatewayRouter({
      config,
      channel,
      backend,
      store,
      scheduler,
      quotaFetcher: async () => ({ available: false, fetchedAt: Date.now(), groups: [] }),
    });

    await router.handleInbound(
      makeInbound({
        channel: "telegram",
        chatId: "telegram::9001",
        senderId: "alice",
        text: "first hello",
      }),
    );

    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(inMemorySessionDuringSave).toMatchObject({
      chatId: "telegram::9001",
      sessionId: "sess-first-9001",
      onboarded: true,
    });
    expect(inMemoryBindingsDuringSave).toContain("telegram");

    // Verify both session and channel binding were durably written to state.json.
    const reloaded = new GatewayStore(config.dataDir);
    await reloaded.load();
    expect(reloaded.getSession("telegram::9001")?.sessionId).toBe("sess-first-9001");
    expect(reloaded.getSession("telegram::9001")?.onboarded).toBe(true);
    expect(reloaded.getBoundChannels().map((b) => b.channel)).toContain("telegram");

    router.stop();
  });

  it("waits for an in-flight initial progress sendMessage before sendReply so the card never lands below the final answer", async () => {
    const events: string[] = [];
    const initialSendStarted = makeDeferred<void>();
    const releaseInitialSend = makeDeferred<void>();
    const releaseDelete = makeDeferred<void>();

    const { executor, sentReplies } = makeHost({
      useLiveProgress: true,
      channel: {
        sendMessage: async () => {
          events.push("progress:send:start");
          initialSendStarted.resolve();
          await releaseInitialSend.promise;
          events.push("progress:send:end");
          return { messageId: "prog-slow-1" };
        },
        deleteMessage: async () => {
          events.push("progress:delete:start");
          await releaseDelete.promise;
          events.push("progress:delete:end");
        },
      },
      sendTurn: async (input): Promise<AgentTurnResult> => {
        await input.callbacks?.onToolCall?.({
          toolCallId: "t1",
          title: "Quick tool",
          status: "in_progress",
        });
        // Ensure channel.sendMessage has started and is in-flight when sendTurn resolves.
        await initialSendStarted.promise;
        return {
          sessionId: "sess-1",
          text: "Fast final answer",
          stopReason: "end_turn",
        };
      },
      sendReply: async (chatId, text) => {
        events.push("reply:start");
        sentReplies.push({ chatId, text });
        events.push("reply:end");
      },
    });

    const turnPromise = executor.executeTurn(makeInbound(), "hello", []);

    // Give the event loop a moment: sendReply MUST NOT have started while initial sendMessage is in flight.
    await sleep(30);
    expect(events).toEqual(["progress:send:start"]);
    expect(sentReplies).toHaveLength(0);

    // Release the initial progress send: now sendReply should run immediately WITHOUT waiting for deleteMessage.
    releaseInitialSend.resolve();
    await vi.waitFor(() => expect(sentReplies).toHaveLength(1), { timeout: 1000 });
    expect(events.indexOf("progress:send:end")).toBeLessThan(events.indexOf("reply:start"));
    expect(events).not.toContain("progress:delete:end");

    // Release deleteMessage so the turn can finish cleanly.
    releaseDelete.resolve();
    await turnPromise;
    expect(events).toContain("progress:delete:end");
  });

  it("cancels a queued-but-unstarted initial progress send if finish is called before sendMessage begins", async () => {
    const sends: OutboundMessage[] = [];
    const tracker = new LiveProgressTracker({
      chatId: "telegram::chat-1",
      modelLabel: "test",
      keepOnComplete: false,
      channel: {
        sendMessage: async (msg) => {
          sends.push(msg);
          return { messageId: "prog-never" };
        },
        deleteMessage: async () => {},
      },
    });

    tracker.onToolCall({ toolCallId: "t1", title: "Fast tool", status: "in_progress" });
    const finishPromise = tracker.finish("completed");
    await tracker.waitForInitialSend();
    await finishPromise;

    expect(sends).toHaveLength(0);
    expect(tracker.getMessageId()).toBeUndefined();
  });

  it("records ensureSessionRecord failures via host.recordError while still delivering the user reply", async () => {
    const { executor, sentReplies, recordedErrors } = makeHost({
      sendTurn: async (): Promise<AgentTurnResult> => ({
        sessionId: "sess-1",
        text: "Delivered despite disk error",
        stopReason: "end_turn",
      }),
      ensureSessionRecord: async () => {
        await sleep(20);
        throw new Error("Timed out waiting for state.json.lock");
      },
    });

    await expect(executor.executeTurn(makeInbound(), "hello", [])).resolves.toBeUndefined();

    expect(sentReplies).toEqual([
      { chatId: "telegram::chat-1", text: "Delivered despite disk error" },
    ]);
    expect(recordedErrors).toHaveLength(1);
    expect(recordedErrors[0]).toContain("Timed out waiting for state.json.lock");
  });
});
