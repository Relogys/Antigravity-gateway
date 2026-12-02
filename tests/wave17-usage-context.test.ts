import * as acp from "@agentclientprotocol/sdk";
import { type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgyAcpClient, type NewSessionInfo } from "../src/acp/client.js";
import {
  formatContextUsage,
  formatQuotaSummary,
  formatTokenCount,
} from "../src/acp/quota.js";
import { AgyAgentBackend, type AgyAcpClientLike } from "../src/acp/sessions.js";
import type { GatewayConfig } from "../src/config.js";
import { handleSessionCommand } from "../src/gateway/commands/session.js";
import type { RouterCommandContext } from "../src/gateway/commands/system.js";
import {
  GatewayRouter,
  type ExtendedAgentBackend,
  type ExtendedChannelAdapter,
} from "../src/gateway/router.js";
import { LoopScheduler } from "../src/gateway/scheduler.js";
import { GatewayStore } from "../src/gateway/store.js";
import { HealthServer } from "../src/health.js";
import type {
  AcpSessionSummary,
  AgentTurnInput,
  AgentTurnResult,
  ApprovalMode,
  BusyMode,
  InboundMessage,
  OutboundMessage,
  QuotaSummary,
  SessionContextUsage,
} from "../src/types.js";

const tempDirs: string[] = [];

async function createTempDir(prefix = "agw-usage-test-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTestConfig(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  return {
    allowedSenders: new Set(["+15550001111"]),
    allowGroups: false,
    groupMentionPatterns: ["@agy", "@antigravity"],
    agyBin: "agy",
    defaultCwd: "/tmp/workspace",
    channelDefaultCwds: {},
    approvalMode: "interactive",
    defaultBusyMode: "queue",
    streamIntermediateReplies: true,
    healthEnabled: false,
    healthHost: "127.0.0.1",
    healthPort: 0,
    quotaWarnThreshold: 15,
    progressSilenceMs: 0,
    sessionStallTimeoutMs: 0,
    turnMaxRetries: 0,
    ingressDebounceMs: 0,
    autoBootstrapChannelSession: false,
    dataDir: "/tmp/data",
    logLevel: "info",
    ...overrides,
  };
}

function attachFakeAcpConnection(client: AgyAcpClient): {
  promptRequests: Array<{
    method: string;
    params: { sessionId: string; prompt: acp.ContentBlock[] };
    deferred: Deferred<acp.PromptResponse>;
  }>;
  emitUpdate: (notification: acp.SessionNotification) => Promise<void>;
} {
  const promptRequests: Array<{
    method: string;
    params: { sessionId: string; prompt: acp.ContentBlock[] };
    deferred: Deferred<acp.PromptResponse>;
  }> = [];

  const fakeProc = {
    exitCode: null,
    killed: false,
    kill: vi.fn(),
    once: vi.fn(),
  } as unknown as ChildProcess;

  const fakeConn = {
    agent: {
      request: vi.fn((method: string, params: unknown) => {
        const deferred = createDeferred<acp.PromptResponse>();
        promptRequests.push({
          method,
          params: params as { sessionId: string; prompt: acp.ContentBlock[] },
          deferred,
        });
        return deferred.promise;
      }),
      notify: vi.fn(async () => {}),
    },
    close: vi.fn(),
    closed: new Promise<void>(() => {}),
  } as unknown as acp.ClientConnection;

  const internal = client as unknown as {
    proc: ChildProcess | null;
    connection: acp.ClientConnection | null;
    initResult: acp.InitializeResponse | null;
    handleSessionUpdate: (notification: acp.SessionNotification) => Promise<void>;
  };
  internal.proc = fakeProc;
  internal.connection = fakeConn;
  internal.initResult = {
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: { sessionCapabilities: { close: {} } },
  } as acp.InitializeResponse;

  return {
    promptRequests,
    emitUpdate: (notification) => internal.handleSessionUpdate(notification),
  };
}

function makeSampleQuota(overrides: Partial<QuotaSummary> = {}): QuotaSummary {
  return {
    available: true,
    fetchedAt: Date.now(),
    fiveHourRemainingPercent: 76,
    fiveHourResetTime: "1970-01-01T00:00:00Z",
    weeklyRemainingPercent: 87,
    weeklyResetTime: "1970-01-01T00:00:00Z",
    groups: [
      {
        name: "Gemini Models",
        buckets: [
          {
            id: "g-5h",
            name: "Five Hour Limit Remaining",
            window: "5h",
            remainingFraction: 0.76,
            remainingPercent: 76,
            resetTime: "1970-01-01T00:00:00Z",
          },
          {
            id: "g-weekly",
            name: "Weekly Limit Remaining",
            window: "weekly",
            remainingFraction: 0.87,
            remainingPercent: 87,
            resetTime: "1970-01-01T00:00:00Z",
          },
        ],
      },
    ],
    ...overrides,
  };
}

describe("AgyAcpClient context usage tracking", () => {
  it("captures usage_update before and during turns, merges prompt usage, and preserves lastTurnUsage", async () => {
    const client = new AgyAcpClient({
      agyBin: "agy",
      defaultCwd: "/tmp/workspace",
      approvalMode: "auto",
    });
    const { promptRequests, emitUpdate } = attachFakeAcpConnection(client);

    // 1. Pre-turn usage_update (no active turn)
    await emitUpdate({
      sessionId: "sess-1",
      update: {
        sessionUpdate: "usage_update",
        used: 30038,
        size: 1048576,
      } as unknown as acp.SessionUpdate,
    });

    const preTurn = client.getSessionUsage("sess-1");
    expect(preTurn).toBeDefined();
    expect(preTurn?.used).toBe(30038);
    expect(preTurn?.size).toBe(1048576);
    expect(preTurn?.remaining).toBe(1048576 - 30038);
    expect(preTurn?.usedPercent).toBeCloseTo((30038 / 1048576) * 100, 4);
    expect(preTurn?.remainingPercent).toBeCloseTo(100 - (30038 / 1048576) * 100, 4);
    expect(preTurn?.lastTurnUsage).toBeUndefined();

    // 2. Active turn receives usage_update and prompt response usage
    const turnPromise = client.prompt("sess-1", { text: "hello" });
    await vi.waitFor(() => expect(promptRequests).toHaveLength(1));

    await emitUpdate({
      sessionId: "sess-1",
      update: {
        sessionUpdate: "usage_update",
        used: 40000,
        size: 1048576,
      } as unknown as acp.SessionUpdate,
    });

    promptRequests[0]!.deferred.resolve({
      stopReason: "end_turn",
      usage: {
        inputTokens: 32976,
        outputTokens: 387,
        cachedReadTokens: 27015,
        cachedWriteTokens: 0,
        thoughtTokens: 75,
        totalTokens: 60378,
      },
    } as acp.PromptResponse);

    await turnPromise;

    const afterTurn = client.getSessionUsage("sess-1");
    expect(afterTurn?.used).toBe(40000);
    expect(afterTurn?.lastTurnUsage).toEqual({
      inputTokens: 32976,
      outputTokens: 387,
      cachedReadTokens: 27015,
      cachedWriteTokens: 0,
      thoughtTokens: 75,
      totalTokens: 60378,
    });

    // 3. Subsequent usage_update preserves lastTurnUsage
    await emitUpdate({
      sessionId: "sess-1",
      update: {
        sessionUpdate: "usage_update",
        used: 45000,
        size: 1048576,
      } as unknown as acp.SessionUpdate,
    });

    const subsequent = client.getSessionUsage("sess-1");
    expect(subsequent?.used).toBe(45000);
    expect(subsequent?.lastTurnUsage?.inputTokens).toBe(32976);
    expect(subsequent?.lastTurnUsage?.thoughtTokens).toBe(75);
  });

  it("clears session usage on closeSession, stop, and evicts oldest above 200 entries", async () => {
    const client = new AgyAcpClient({
      agyBin: "agy",
      defaultCwd: "/tmp/workspace",
      approvalMode: "auto",
    });
    const { promptRequests, emitUpdate } = attachFakeAcpConnection(client);

    for (let i = 0; i < 205; i += 1) {
      await emitUpdate({
        sessionId: `sess-${i}`,
        update: {
          sessionUpdate: "usage_update",
          used: 1000 + i,
          size: 100000,
        } as unknown as acp.SessionUpdate,
      });
    }

    // Oldest 5 entries evicted
    expect(client.getSessionUsage("sess-0")).toBeUndefined();
    expect(client.getSessionUsage("sess-4")).toBeUndefined();
    expect(client.getSessionUsage("sess-5")?.used).toBe(1005);
    expect(client.getSessionUsage("sess-204")?.used).toBe(1204);

    // closeSession clears that session's entry
    const closePromise = client.closeSession("sess-204");
    await vi.waitFor(() => expect(promptRequests).toHaveLength(1));
    promptRequests[0]!.deferred.resolve({} as unknown as acp.PromptResponse);
    await closePromise;
    expect(client.getSessionUsage("sess-204")).toBeUndefined();

    // stop clears all remaining entries
    await client.stop();
    expect(client.getSessionUsage("sess-5")).toBeUndefined();
  });
});

describe("AgyAgentBackend.getSessionContextUsage", () => {
  it("resolves active sessionId for chatId and returns client usage", async () => {
    const usageBySession = new Map<string, SessionContextUsage>([
      [
        "acp-sess-1",
        {
          used: 30038,
          size: 1048576,
          remaining: 1018538,
          usedPercent: (30038 / 1048576) * 100,
          remainingPercent: 100 - (30038 / 1048576) * 100,
          updatedAt: 1000,
          lastTurnUsage: { inputTokens: 32976, outputTokens: 387 },
        },
      ],
    ]);

    const fakeClient: AgyAcpClientLike = {
      ensureStarted: async () => undefined,
      stop: async () => undefined,
      newSession: async (cwd): Promise<NewSessionInfo> => ({ sessionId: "acp-sess-1" }),
      loadSession: async () => undefined,
      listSessions: async (): Promise<AcpSessionSummary[]> => [],
      closeSession: async (sessionId) => {
        usageBySession.delete(sessionId);
      },
      setConfigOption: async () => undefined,
      setMode: async () => undefined,
      prompt: async () => ({ sessionId: "acp-sess-1", text: "ok", stopReason: "end_turn" }),
      cancel: async () => undefined,
      getAvailableModels: () => [],
      getAvailableBaseModels: () => [],
      getAvailableEfforts: () => [],
      getAvailableModes: () => [],
      getSessionUsage: (sessionId) => usageBySession.get(sessionId),
    };

    const backend = new AgyAgentBackend(makeTestConfig(), { client: fakeClient });
    expect(backend.getSessionContextUsage("chat-1")).toBeUndefined();

    await backend.sendTurn({
      chatId: "chat-1",
      cwd: "/tmp/workspace",
      text: "hi",
    });

    const usage = backend.getSessionContextUsage("chat-1");
    expect(usage?.used).toBe(30038);
    expect(usage?.size).toBe(1048576);
    expect(usage?.lastTurnUsage?.inputTokens).toBe(32976);

    await backend.resetSession("chat-1");
    expect(backend.getSessionContextUsage("chat-1")).toBeUndefined();
  });
});

describe("Quota & context window formatting", () => {
  it("formats token counts cleanly across magnitudes", () => {
    expect(formatTokenCount(0)).toBe("0");
    expect(formatTokenCount(850)).toBe("850");
    expect(formatTokenCount(30038)).toBe("30.0k");
    expect(formatTokenCount(32976)).toBe("33.0k");
    expect(formatTokenCount(1048576)).toBe("1.05M");
  });

  it("formats context usage with bar, percentages, lastTurnUsage, and unavailable placeholder", () => {
    expect(formatContextUsage(undefined)).toBe(
      "Context Window: unavailable (no turn data in current session yet)",
    );

    const formatted = formatContextUsage({
      used: 30038,
      size: 1048576,
      remaining: 1018538,
      usedPercent: 2.8646469,
      remainingPercent: 97.135353,
      updatedAt: 1234,
      lastTurnUsage: {
        inputTokens: 32976,
        cachedReadTokens: 27015,
        cachedWriteTokens: 0,
        outputTokens: 387,
        thoughtTokens: 75,
        totalTokens: 60378,
      },
    });

    expect(formatted).toContain("Context Window:");
    expect(formatted).toContain("░░░░░░░░░░ 30.0k / 1.05M (2.9% used · 97.1% left)");
    expect(formatted).toContain("Last turn: in 33.0k · cached 27.0k · out 387 · thought 75");

    const halfFull = formatContextUsage({
      used: 524288,
      size: 1048576,
      remaining: 524288,
      usedPercent: 50,
      remainingPercent: 50,
      updatedAt: 1234,
    });
    expect(halfFull).toContain("█████░░░░░ 524.3k / 1.05M (50.0% used · 50.0% left)");
    expect(halfFull).not.toContain("Last turn:");
  });

  it("preserves backward-compatible formatQuotaSummary without options and supports dual-section with options", () => {
    const quota = makeSampleQuota();

    const legacy = formatQuotaSummary(quota);
    expect(legacy.startsWith("Antigravity Quota:")).toBe(true);
    expect(legacy).not.toContain("Context Window");

    const withContext = formatQuotaSummary(quota, {
      includeContextSection: true,
      contextUsage: {
        used: 30038,
        size: 1048576,
        remaining: 1018538,
        usedPercent: 2.86,
        remainingPercent: 97.14,
        updatedAt: 1234,
      },
    });
    expect(withContext).toContain("Context Window:\n░░░░░░░░░░ 30.0k / 1.05M");
    expect(withContext).toContain("\n\nAntigravity Quota:");

    const withoutUsageYet = formatQuotaSummary(quota, { includeContextSection: true });
    expect(withoutUsageYet).toContain(
      "Context Window: unavailable (no turn data in current session yet)\n\nAntigravity Quota:",
    );
  });
});

describe("/usage command output", () => {
  it("returns help text when /usage --help is passed", async () => {
    const dir = await createTempDir();
    const store = new GatewayStore(dir);
    await store.load();
    const replies: string[] = [];

    const ctx: RouterCommandContext = {
      config: makeTestConfig({ dataDir: dir }),
      store,
      backend: {} as ExtendedAgentBackend,
      scheduler: {} as LoopScheduler,
      msg: {
        id: "m1",
        channel: "photon",
        chatId: "chat-1",
        senderId: "+15550001111",
        isGroup: false,
        text: "/usage --help",
        attachments: [],
        timestamp: Date.now(),
      },
      chatId: "chat-1",
      senderId: "+15550001111",
      cmd: "usage",
      args: "--help",
      busy: false,
      version: "0.4.3",
      startedAt: Date.now(),
      sendReply: async (_chatId, text) => {
        replies.push(text);
      },
      handleUserPrompt: async () => undefined,
      steerActiveTurn: async () => false,
      isChannelConnected: () => true,
      getChannelStatuses: () => ({}),
      resolveAuthSource: () => "env",
      resolveNativeAdapter: () => ({ adapter: undefined, rawChatId: "chat-1" }),
      isAdminSender: () => true,
      getVerbosity: () => "brief",
      setVerbosity: () => undefined,
      getToolProgressMode: () => "off",
      setToolProgressMode: () => undefined,
      getToolProgressKeep: () => false,
      setToolProgressKeep: () => undefined,
      shouldUseLiveProgressEdit: () => false,
      getApprovalMode: () => "interactive",
      setApprovalMode: async () => undefined,
      getBusyMode: () => "queue",
      setBusyMode: async () => undefined,
      isBusy: () => false,
      getQueue: () => [],
      enqueuePrompt: () => 0,
      clearQueue: () => 0,
      getPendingPermission: () => undefined,
      getHealthSnapshot: () => ({
        status: "ok",
        startedAt: Date.now(),
        uptimeMs: 100,
        channelConnected: true,
        activeSessions: 0,
        activeTurns: 0,
        pendingPermissions: 0,
        activeLoops: 0,
      }),
      getLastPrompt: () => undefined,
      resolveChannelGroup: () => "photon:chat-1",
      resolveChannelGroupFor: () => "photon:chat-1",
      resolveDefaultCwd: () => dir,
      ensureSessionRecord: async () => {
        throw new Error("not used");
      },
      bumpSessionGeneration: () => 1,
      forgetChatState: () => undefined,
      markCancelled: () => undefined,
      unmarkCancelled: () => undefined,
      markStopDrain: () => undefined,
      unmarkStopDrain: () => undefined,
      getCachedSessionList: () => undefined,
      cacheSessionList: () => undefined,
      fetchQuota: async () => makeSampleQuota(),
    };

    const handled = await handleSessionCommand(ctx, "usage");
    expect(handled).toBe(true);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain("context window usage");
    expect(replies[0]).toContain("quota");
  });

  it("displays both context window usage and remaining quota via GatewayRouter /usage", async () => {
    const dir = await createTempDir();
    const store = new GatewayStore(dir);
    await store.load();

    const sent: OutboundMessage[] = [];
    const channel: ExtendedChannelAdapter = {
      name: "photon",
      start: async () => undefined,
      stop: async () => undefined,
      sendMessage: async (msg) => {
        sent.push(msg);
        return { messageId: `out-${sent.length}` };
      },
      isConnected: () => true,
    };

    let currentUsage: SessionContextUsage | undefined = {
      used: 30038,
      size: 1048576,
      remaining: 1018538,
      usedPercent: (30038 / 1048576) * 100,
      remainingPercent: 100 - (30038 / 1048576) * 100,
      updatedAt: Date.now(),
      lastTurnUsage: {
        inputTokens: 32976,
        cachedReadTokens: 27015,
        outputTokens: 387,
        thoughtTokens: 75,
        totalTokens: 60378,
      },
    };

    const backend: ExtendedAgentBackend = {
      stop: async () => undefined,
      sendTurn: async (input: AgentTurnInput): Promise<AgentTurnResult> => ({
        sessionId: input.sessionId ?? "sess-1",
        text: "ok",
        stopReason: "end_turn",
      }),
      cancelTurn: async () => false,
      resetSession: async () => undefined,
      listSessions: async () => [],
      getSessionContextUsage: () => currentUsage,
    };

    const config = makeTestConfig({ dataDir: dir, defaultCwd: dir });
    const scheduler = new LoopScheduler(store, async () => undefined);
    const health = new HealthServer({ host: "127.0.0.1", port: 0 }, () => ({
      status: "ok",
      startedAt: Date.now(),
      uptimeMs: 1,
      channelConnected: true,
      activeSessions: 0,
      activeTurns: 0,
      pendingPermissions: 0,
      activeLoops: 0,
    }));

    const router = new GatewayRouter({
      config,
      channel,
      backend,
      store,
      scheduler,
      health,
      quotaFetcher: async () => makeSampleQuota(),
    });

    const makeMsg = (text: string): InboundMessage => ({
      id: `in-${Math.random().toString(36).slice(2, 8)}`,
      channel: "photon",
      chatId: "+15550001111",
      senderId: "+15550001111",
      isGroup: false,
      text,
      attachments: [],
      timestamp: Date.now(),
      mentionsBot: true,
    });

    await router.handleInbound(makeMsg("/usage"));
    const replyWithData = sent.at(-1)?.text ?? "";
    expect(replyWithData).toContain("Context Window:");
    expect(replyWithData).toContain("30.0k / 1.05M (2.9% used · 97.1% left)");
    expect(replyWithData).toContain("Last turn: in 33.0k · cached 27.0k · out 387 · thought 75");
    expect(replyWithData).toContain("Antigravity Quota:");
    expect(replyWithData).toContain("5h: 76% remaining");
    expect(replyWithData).toContain("Weekly: 87% remaining");

    // When session has no turn data yet, /usage still renders both sections cleanly
    currentUsage = undefined;
    await router.handleInbound(makeMsg("/usage"));
    const replyWithoutData = sent.at(-1)?.text ?? "";
    expect(replyWithoutData).toContain(
      "Context Window: unavailable (no turn data in current session yet)",
    );
    expect(replyWithoutData).toContain("Antigravity Quota:");
    expect(replyWithoutData).toContain("5h: 76% remaining");
  });
});
