import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const execFileCustomMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const mockedExecFile = Object.assign(
    vi.fn((...args: unknown[]) => {
      const cb = args.at(-1);
      if (typeof cb === "function") {
        void Promise.resolve(execFileCustomMock(...args.slice(0, -1))).then(
          (res) => cb(null, res.stdout, res.stderr),
          (err) => cb(err),
        );
      }
      return undefined;
    }),
    {
      [promisify.custom]: (...args: unknown[]) => execFileCustomMock(...args),
    },
  );
  return {
    ...actual,
    execFile: mockedExecFile,
  };
});

import { clearQuotaCache, fetchAgyQuota } from "../src/acp/quota.js";
import type { GatewayConfig } from "../src/config.js";
import {
  GatewayRouter,
  type ExtendedAgentBackend,
  type ExtendedChannelAdapter,
} from "../src/gateway/router.js";
import { LoopScheduler } from "../src/gateway/scheduler.js";
import { GatewayStore } from "../src/gateway/store.js";
import type {
  AgentTurnInput,
  AgentTurnResult,
  InboundMessage,
  OutboundMessage,
  QuotaSummary,
} from "../src/types.js";

const tempDirs: string[] = [];

async function createTempDir(prefix = "agw-quota-sf-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRawUsageStdout(fiveHourFraction = 0.12): string {
  return JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "/usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: fiveHourFraction,
                reset_time: "2026-12-16T00:00:00Z",
              },
            ],
          },
        ],
      },
    },
  });
}

function makeLowQuota(percent = 12, fetchedAt = Date.now()): QuotaSummary {
  return {
    available: true,
    fetchedAt,
    fiveHourRemainingPercent: percent,
    weeklyRemainingPercent: 70,
    groups: [
      {
        name: "Gemini Models",
        buckets: [
          {
            id: "gemini-5h",
            name: "Five Hour Limit Remaining",
            window: "5h",
            remainingFraction: percent / 100,
            remainingPercent: percent,
            resetTime: "2026-12-16T00:00:00Z",
          },
        ],
      },
    ],
  };
}

function makeConfig(
  dataDir: string,
  defaultCwd: string,
  overrides: Partial<GatewayConfig> = {},
): GatewayConfig {
  return {
    allowedSenders: new Set([
      "+15550001111",
      "+15550002222",
      "+15550003333",
      "+15550004444",
      "+15550005555",
    ]),
    allowGroups: false,
    groupMentionPatterns: ["@agy", "@antigravity"],
    agyBin: "agy",
    defaultCwd,
    approvalMode: "interactive",
    defaultModel: "gemini-4-neon",
    defaultEffort: "high",
    healthEnabled: false,
    healthHost: "127.0.0.1",
    healthPort: 0,
    photon: {
      projectId: "test-project-id",
      projectSecret: "test-project-secret",
      readReceipts: false,
      reactions: false,
    },
    quotaWarnThreshold: 15,
    dataDir,
    logLevel: "info",
    ...overrides,
  };
}

function makeInbound(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    id: `msg-${Math.random().toString(36).slice(2, 8)}`,
    channel: "photon",
    chatId: "+15550001111",
    senderId: "+15550001111",
    isGroup: false,
    text: "hello",
    attachments: [],
    timestamp: Date.now(),
    service: "iMessage",
    mentionsBot: true,
    ...overrides,
  };
}

class TimedMockChannel implements ExtendedChannelAdapter {
  readonly name = "photon";
  sent: Array<{ msg: OutboundMessage; atMs: number }> = [];

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  isConnected(): boolean {
    return true;
  }

  async sendMessage(msg: OutboundMessage): Promise<{ messageId?: string }> {
    this.sent.push({ msg, atMs: performance.now() });
    return { messageId: `out-${this.sent.length}` };
  }
}

class TimedMockBackend implements ExtendedAgentBackend {
  turnDurationMs = 5;
  turnFinishedAt = new Map<string, number>();

  async start(): Promise<void> {}
  async stop(): Promise<void> {}

  async sendTurn(input: AgentTurnInput): Promise<AgentTurnResult> {
    if (this.turnDurationMs > 0) {
      await sleep(this.turnDurationMs);
    }
    this.turnFinishedAt.set(input.chatId, performance.now());
    return {
      sessionId: `sess-${input.chatId}`,
      text: `Reply: ${input.text}`,
      stopReason: "end_turn",
    };
  }

  async cancelTurn(): Promise<boolean> {
    return false;
  }
  async resetSession(): Promise<void> {}
  async setMode(): Promise<void> {}
  async listSessions() {
    return [];
  }
  async attachSession(): Promise<void> {}
}

beforeEach(() => {
  clearQuotaCache();
  execFileCustomMock.mockReset();
});

afterEach(async () => {
  clearQuotaCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("fetchAgyQuota single-flight deduplication", () => {
  it("deduplicates 5 concurrent non-forced calls for the same cacheKey into 1 subprocess", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let spawnCount = 0;

    execFileCustomMock.mockImplementation(async () => {
      spawnCount += 1;
      await gate;
      return { stdout: makeRawUsageStdout(0.42), stderr: "" };
    });

    const env = { PATH: process.env.PATH ?? "" };
    const promises = Array.from({ length: 5 }, () =>
      fetchAgyQuota("agy-test-bin", { env }),
    );

    // Wait a tick to ensure all 5 calls have entered fetchAgyQuota
    await Promise.resolve();
    expect(spawnCount).toBe(1);

    release();
    const results = await Promise.all(promises);

    expect(spawnCount).toBe(1);
    for (const res of results) {
      expect(res).toBe(results[0]);
      expect(res.available).toBe(true);
      expect(res.fiveHourRemainingPercent).toBe(42);
    }

    // Cache hit after completion still spawns 0 additional subprocesses
    const cached = await fetchAgyQuota("agy-test-bin", { env });
    expect(cached).toBe(results[0]);
    expect(spawnCount).toBe(1);

    // Clearing cache clears both quotaCache and in-flight state
    clearQuotaCache();
    execFileCustomMock.mockImplementationOnce(async () => {
      spawnCount += 1;
      return { stdout: makeRawUsageStdout(0.35), stderr: "" };
    });
    const refreshed = await fetchAgyQuota("agy-test-bin", { env });
    expect(spawnCount).toBe(2);
    expect(refreshed.fiveHourRemainingPercent).toBe(35);
  });

  it("preserves forceRefresh: true bypassing quotaCache while updating it on completion", async () => {
    let calls = 0;
    execFileCustomMock.mockImplementation(async () => {
      calls += 1;
      return {
        stdout: makeRawUsageStdout(calls === 1 ? 0.5 : 0.25),
        stderr: "",
      };
    });

    const env = { PATH: process.env.PATH ?? "" };
    const first = await fetchAgyQuota("agy-force-bin", { env });
    expect(first.fiveHourRemainingPercent).toBe(50);
    expect(calls).toBe(1);

    // Forced refresh bypasses warm cache and updates cache with new result
    const forced = await fetchAgyQuota("agy-force-bin", {
      env,
      forceRefresh: true,
    });
    expect(forced.fiveHourRemainingPercent).toBe(25);
    expect(calls).toBe(2);

    // Subsequent non-forced call reads the updated cache entry
    const cachedAfterForce = await fetchAgyQuota("agy-force-bin", { env });
    expect(cachedAfterForce.fiveHourRemainingPercent).toBe(25);
    expect(calls).toBe(2);
  });

  it("prevents an in-flight fetch invalidated by clearQuotaCache() from repopulating the cache or overwriting a newer result", async () => {
    let releaseOld!: () => void;
    const oldGate = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    let calls = 0;

    execFileCustomMock.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        await oldGate;
        return { stdout: makeRawUsageStdout(0.1), stderr: "" };
      }
      return { stdout: makeRawUsageStdout(0.85), stderr: "" };
    });

    const env = { PATH: process.env.PATH ?? "" };
    const stalePromise = fetchAgyQuota("agy-race-bin", { env });
    await Promise.resolve();
    expect(calls).toBe(1);

    // Invalidate while the first fetch is still in-flight
    clearQuotaCache();

    // Start and complete a newer fetch before the stale one resolves
    const freshResult = await fetchAgyQuota("agy-race-bin", { env });
    expect(calls).toBe(2);
    expect(freshResult.fiveHourRemainingPercent).toBe(85);

    // Now let the stale fetch finish; it should resolve for its own caller
    // but must NOT overwrite the newer cached entry
    releaseOld();
    const staleResult = await stalePromise;
    expect(staleResult.fiveHourRemainingPercent).toBe(10);

    const cached = await fetchAgyQuota("agy-race-bin", { env });
    expect(calls).toBe(2);
    expect(cached.fiveHourRemainingPercent).toBe(85);
  });

  it("prevents invalidated in-flight fetches (success and error paths) from repopulating an empty cache", async () => {
    const env = { PATH: process.env.PATH ?? "" };

    // 1. Success path
    let releaseSuccess!: () => void;
    const successGate = new Promise<void>((resolve) => {
      releaseSuccess = resolve;
    });
    let calls = 0;
    execFileCustomMock.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        await successGate;
        return { stdout: makeRawUsageStdout(0.2), stderr: "" };
      }
      return { stdout: makeRawUsageStdout(0.9), stderr: "" };
    });

    const staleSuccess = fetchAgyQuota("agy-empty-bin", { env });
    await Promise.resolve();
    clearQuotaCache();
    releaseSuccess();
    expect((await staleSuccess).fiveHourRemainingPercent).toBe(20);

    // Cache must still be empty, so next call spawns a fresh fetch
    const afterSuccess = await fetchAgyQuota("agy-empty-bin", { env });
    expect(calls).toBe(2);
    expect(afterSuccess.fiveHourRemainingPercent).toBe(90);

    // 2. Error with JSON stdout path & fallback error path
    for (const errPayload of [
      Object.assign(new Error("exit 2"), {
        code: 2,
        stdout: JSON.stringify({ status: "ERROR", error: "stale json error" }),
      }),
      Object.assign(new Error("boom"), { stderr: "stale stderr error" }),
    ]) {
      clearQuotaCache();
      let releaseErr!: () => void;
      const errGate = new Promise<void>((resolve) => {
        releaseErr = resolve;
      });
      let errCalls = 0;
      execFileCustomMock.mockImplementation(async () => {
        errCalls += 1;
        if (errCalls === 1) {
          await errGate;
          throw errPayload;
        }
        return { stdout: makeRawUsageStdout(0.77), stderr: "" };
      });

      const staleErr = fetchAgyQuota("agy-err-bin", { env });
      await Promise.resolve();
      clearQuotaCache();
      releaseErr();
      expect((await staleErr).available).toBe(false);

      const freshAfterErr = await fetchAgyQuota("agy-err-bin", { env });
      expect(errCalls).toBe(2);
      expect(freshAfterErr.available).toBe(true);
      expect(freshAfterErr.fiveHourRemainingPercent).toBe(77);
    }
  });
});

describe("GatewayRouter non-blocking stale-while-revalidate quota cache", () => {
  async function setupRouter(options: {
    quotaFetcher: () => Promise<QuotaSummary>;
    configOverrides?: Partial<GatewayConfig>;
    turnDurationMs?: number;
  }) {
    const rootDir = await createTempDir();
    const dataDir = path.join(rootDir, "data");
    const cwdDir = path.join(rootDir, "workspace");
    await fs.mkdir(dataDir, { recursive: true });
    await fs.mkdir(cwdDir, { recursive: true });

    const config = makeConfig(dataDir, cwdDir, options.configOverrides);
    const store = new GatewayStore(dataDir);
    await store.load();
    const channel = new TimedMockChannel();
    const backend = new TimedMockBackend();
    backend.turnDurationMs = options.turnDurationMs ?? 5;
    const scheduler = new LoopScheduler(store, async () => {});

    const router = new GatewayRouter({
      config,
      channel,
      backend,
      store,
      scheduler,
      quotaFetcher: options.quotaFetcher,
      typingIntervalMs: 0,
    });
    router.markReady();

    return { config, channel, backend, router, store };
  }

  it("does not delay sendReply past 100 ms with a 500 ms quotaFetcher and deduplicates 5 concurrent turns to 1 fetch", async () => {
    let activeFetches = 0;
    let peakConcurrentFetches = 0;
    let totalFetches = 0;

    const { channel, backend, router } = await setupRouter({
      turnDurationMs: 5,
      quotaFetcher: async () => {
        totalFetches += 1;
        activeFetches += 1;
        peakConcurrentFetches = Math.max(peakConcurrentFetches, activeFetches);
        try {
          await sleep(500);
          return makeLowQuota(12);
        } finally {
          activeFetches -= 1;
        }
      },
    });

    const chats = [
      "+15550001111",
      "+15550002222",
      "+15550003333",
      "+15550004444",
      "+15550005555",
    ];

    await Promise.all(
      chats.map((chatId, idx) =>
        router.handleInbound(
          makeInbound({
            id: `concurrent-${idx}`,
            chatId,
            senderId: chatId,
            text: `ping ${idx}`,
          }),
        ),
      ),
    );

    expect(channel.sent).toHaveLength(5);
    expect(peakConcurrentFetches).toBe(1);
    expect(totalFetches).toBe(1);

    for (const entry of channel.sent) {
      const turnEnd = backend.turnFinishedAt.get(entry.msg.chatId);
      expect(turnEnd).toBeDefined();
      const postTurnDelayMs = entry.atMs - turnEnd!;
      expect(postTurnDelayMs).toBeLessThan(100);
    }

    // Wait for the background 500 ms fetch to settle so subsequent turns see the cached low quota
    await sleep(550);
    await router.handleInbound(
      makeInbound({
        id: "after-refresh",
        chatId: "+15550001111",
        senderId: "+15550001111",
        text: "follow-up",
      }),
    );
    expect(channel.sent.at(-1)?.msg.text).toContain(
      "[Notice: 5h Antigravity quota at 12% remaining]",
    );
    expect(totalFetches).toBe(1);
  });

  it("includes low-quota notice on the first cold turn when turn-start prefetch completes during the turn", async () => {
    let fetchCalls = 0;
    const { channel, router } = await setupRouter({
      turnDurationMs: 60,
      quotaFetcher: async () => {
        fetchCalls += 1;
        await sleep(10);
        return makeLowQuota(12);
      },
    });

    await router.handleInbound(
      makeInbound({
        id: "cold-turn-1",
        text: "slow model turn",
      }),
    );

    expect(fetchCalls).toBe(1);
    expect(channel.sent).toHaveLength(1);
    expect(channel.sent[0]?.msg.text).toContain("Reply: slow model turn");
    expect(channel.sent[0]?.msg.text).toContain(
      "[Notice: 5h Antigravity quota at 12% remaining]",
    );
  });

  it("shares an in-flight background refresh with /usage instead of spawning a duplicate fetch", async () => {
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    let fetchCalls = 0;

    const { channel, router } = await setupRouter({
      turnDurationMs: 5,
      quotaFetcher: async () => {
        fetchCalls += 1;
        await fetchGate;
        return makeLowQuota(12);
      },
    });

    // First fast turn triggers background refresh and finishes immediately
    await router.handleInbound(makeInbound({ id: "fast-turn", text: "quick" }));
    expect(fetchCalls).toBe(1);
    expect(channel.sent).toHaveLength(1);

    // /usage runs while the background refresh is still in-flight
    const usagePromise = router.handleInbound(
      makeInbound({ id: "usage-cmd", text: "/usage" }),
    );
    await Promise.resolve();
    expect(fetchCalls).toBe(1);

    releaseFetch();
    await usagePromise;

    expect(fetchCalls).toBe(1);
    expect(channel.sent.at(-1)?.msg.text).toContain("5h: 12% remaining");
  });

  it("suppresses rejecting quotaFetcher errors without unhandled rejections and retries cleanly on the next stale check", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      let attempt = 0;
      const { channel, router } = await setupRouter({
        turnDurationMs: 10,
        quotaFetcher: async () => {
          attempt += 1;
          if (attempt === 1) {
            await sleep(5);
            throw new Error("simulated agy /usage crash");
          }
          await sleep(5);
          return makeLowQuota(11);
        },
      });

      // First turn triggers attempt 1 which rejects
      await router.handleInbound(
        makeInbound({ id: "turn-fail", text: "first turn" }),
      );
      expect(channel.sent.at(-1)?.msg.text).toContain("Reply: first turn");
      expect(channel.sent.at(-1)?.msg.text).not.toContain("Antigravity quota");

      // Wait for rejection to settle and verify no unhandledRejection fired
      await sleep(30);
      expect(unhandled).toHaveLength(0);

      // Next turn retries cleanly and populates cachedQuota (turnDurationMs=30 > 5ms fetch)
      await router.handleInbound(
        makeInbound({ id: "turn-retry", text: "second turn" }),
      );
      await sleep(30);
      await router.handleInbound(
        makeInbound({ id: "turn-cached", text: "third turn" }),
      );

      expect(attempt).toBe(2);
      expect(channel.sent.at(-1)?.msg.text).toContain(
        "[Notice: 5h Antigravity quota at 11% remaining]",
      );
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("respects quotaWarnThreshold <= 0 short-circuiting and live hot-reload", async () => {
    let fetchCalls = 0;
    const { config, channel, router } = await setupRouter({
      turnDurationMs: 30,
      configOverrides: { quotaWarnThreshold: 0 },
      quotaFetcher: async () => {
        fetchCalls += 1;
        await sleep(5);
        return makeLowQuota(10);
      },
    });

    await router.handleInbound(makeInbound({ id: "disabled-turn", text: "hi" }));
    expect(fetchCalls).toBe(0);
    expect(channel.sent.at(-1)?.msg.text).not.toContain("Antigravity quota");

    // Hot-reload quotaWarnThreshold to 15
    config.quotaWarnThreshold = 15;
    await router.handleInbound(makeInbound({ id: "enabled-turn", text: "hi again" }));
    expect(fetchCalls).toBe(1);
    expect(channel.sent.at(-1)?.msg.text).toContain(
      "[Notice: 5h Antigravity quota at 10% remaining]",
    );
  });
});
