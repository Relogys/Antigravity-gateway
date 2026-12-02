import * as acp from "@agentclientprotocol/sdk";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AgyAcpClient,
  type AcpPermissionHandler,
  type NewSessionInfo,
} from "../src/acp/client.js";
import { AgyAgentBackend, type AgyAcpClientLike } from "../src/acp/sessions.js";
import type { GatewayConfig } from "../src/config.js";
import {
  buildChannelCapabilityHint,
  buildDynamicTurnHeader,
  composeOutboundPrompt,
  isNativeSlashPrompt,
  loadPromptFileContent,
  resolvePromptFilePath,
} from "../src/gateway/prompt-context.js";
import type {
  AcpSessionSummary,
  AgentTurnCallbacks,
  AgentTurnResult,
  InboundAttachment,
} from "../src/types.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn() };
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
    approvalMode: "auto",
    defaultBusyMode: "queue",
    streamIntermediateReplies: true,
    healthEnabled: false,
    healthHost: "127.0.0.1",
    healthPort: 18790,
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

interface FakePromptRequestRecord {
  method: string;
  params: { sessionId: string; prompt: acp.ContentBlock[] };
  deferred: Deferred<acp.PromptResponse>;
}

function attachFakeAcpConnection(client: AgyAcpClient): {
  requests: FakePromptRequestRecord[];
  emitUpdate: (notification: acp.SessionNotification) => Promise<void>;
} {
  const requests: FakePromptRequestRecord[] = [];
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
        requests.push({
          method,
          params: params as FakePromptRequestRecord["params"],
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
    handleSessionUpdate: (notification: acp.SessionNotification) => Promise<void>;
  };
  internal.proc = fakeProc;
  internal.connection = fakeConn;

  return {
    requests,
    emitUpdate: (notification) => internal.handleSessionUpdate(notification),
  };
}

function createFakeAgentProcess(): {
  proc: ChildProcess;
  initializeParams: acp.InitializeRequest[];
} {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const initializeParams: acp.InitializeRequest[] = [];
  let buffer = "";

  stdin.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let newlineIdx = buffer.indexOf("\n");
    while (newlineIdx !== -1) {
      const line = buffer.slice(0, newlineIdx).trim();
      buffer = buffer.slice(newlineIdx + 1);
      newlineIdx = buffer.indexOf("\n");
      if (!line) {
        continue;
      }
      const message = JSON.parse(line) as {
        id?: number | string;
        method?: string;
        params?: unknown;
      };
      if (message.method === "initialize" && message.id !== undefined) {
        initializeParams.push(message.params as acp.InitializeRequest);
        stdout.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            result: { protocolVersion: acp.PROTOCOL_VERSION, agentCapabilities: {} },
          })}\n`,
        );
      }
    }
  });

  const exitHandlers: Array<(...args: unknown[]) => void> = [];
  const once = vi.fn((event: string, handler: (...args: unknown[]) => void) => {
    if (event === "exit") {
      exitHandlers.push(handler);
    }
  });

  const proc = {
    stdin,
    stdout,
    stderr,
    exitCode: null as number | null,
    killed: false,
    kill: vi.fn(() => {
      const self = proc as unknown as { exitCode: number | null; killed: boolean };
      if (self.exitCode === null) {
        self.exitCode = 0;
      }
      self.killed = true;
      for (const handler of exitHandlers) {
        handler(0, null);
      }
    }),
    once,
  } as unknown as ChildProcess;

  return { proc, initializeParams };
}

class CompactionMockAcpClient implements AgyAcpClientLike {
  promptHandler?: (
    sessionId: string,
    input: {
      text: string;
      attachments?: InboundAttachment[];
      callbacks?: AgentTurnCallbacks;
      permissionHandler?: AcpPermissionHandler;
    },
  ) => Promise<AgentTurnResult>;

  availableCommands: string[] = ["compact"];

  async ensureStarted(): Promise<void> {}

  async stop(): Promise<void> {}

  async newSession(_cwd: string): Promise<NewSessionInfo> {
    return { sessionId: "sess-1" };
  }

  async loadSession(_sessionId: string, _cwd: string): Promise<void> {}

  async listSessions(_cwd?: string): Promise<AcpSessionSummary[]> {
    return [];
  }

  async setConfigOption(
    _sessionId: string,
    _configId: string,
    _value: string,
  ): Promise<void> {}

  async setMode(_sessionId: string, _modeId: string): Promise<void> {}

  async prompt(
    sessionId: string,
    input: {
      text: string;
      attachments?: InboundAttachment[];
      callbacks?: AgentTurnCallbacks;
      permissionHandler?: AcpPermissionHandler;
    },
  ): Promise<AgentTurnResult> {
    if (this.promptHandler) {
      return this.promptHandler(sessionId, input);
    }
    return { sessionId, text: "ok", stopReason: "end_turn" };
  }

  async cancel(_sessionId: string): Promise<void> {}

  getAvailableModels(): string[] {
    return [];
  }

  getAvailableBaseModels(): string[] {
    return [];
  }

  getAvailableEfforts(): string[] {
    return ["low", "medium", "high", "xhigh"];
  }

  getAvailableModes(): string[] {
    return ["default"];
  }

  getAvailableCommands(): string[] {
    return [...this.availableCommands];
  }
}

let tmpDir = "";

beforeEach(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), "wave17-prompt-"));
});

afterEach(async () => {
  vi.clearAllMocks();
  if (tmpDir) {
    await rm(tmpDir, { recursive: true, force: true });
    tmpDir = "";
  }
});

function makeClient(): AgyAcpClient {
  return new AgyAcpClient({
    agyBin: "agy",
    defaultCwd: "/tmp/workspace",
    approvalMode: "auto",
  });
}

describe("AgyAcpClient native compaction protocol", () => {
  it("advertises session.compaction in the initialize request", async () => {
    const { proc, initializeParams } = createFakeAgentProcess();
    vi.mocked(spawn).mockReturnValue(proc);

    const client = makeClient();
    await client.ensureStarted();
    await vi.waitFor(() => expect(initializeParams).toHaveLength(1));

    const init = initializeParams[0]!;
    expect(init.protocolVersion).toBe(acp.PROTOCOL_VERSION);
    expect(init.clientCapabilities).toMatchObject({
      fs: { readTextFile: false, writeTextFile: false },
      session: { compaction: {} },
    });

    await client.stop();
  });

  it("accumulates compaction summaries, forwards callbacks, and returns fallback text for silent /compact turns", async () => {
    const client = makeClient();
    const { requests, emitUpdate } = attachFakeAcpConnection(client);

    const events: Array<Record<string, unknown>> = [];
    const promptPromise = client.prompt("sess-compact", {
      text: "/compact",
      callbacks: {
        onCompactionUpdate: (event) => {
          events.push({ kind: "update", ...event });
        },
        onCompactionSummaryChunk: (event) => {
          events.push({ kind: "chunk", ...event });
        },
      },
    });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]?.params.prompt).toEqual([{ type: "text", text: "/compact" }]);

    await emitUpdate({
      sessionId: "sess-compact",
      update: {
        sessionUpdate: "compaction_update",
        compactionId: "cmp-1",
        status: "in_progress",
      },
    });
    await emitUpdate({
      sessionId: "sess-compact",
      update: {
        sessionUpdate: "compaction_summary_chunk",
        compactionId: "cmp-1",
        content: { type: "text", text: "Summarized " },
      },
    });
    await emitUpdate({
      sessionId: "sess-compact",
      update: {
        sessionUpdate: "compaction_summary_chunk",
        compactionId: "cmp-1",
        content: { type: "text", text: "12 prior turns." },
      },
    });
    await emitUpdate({
      sessionId: "sess-compact",
      update: {
        sessionUpdate: "compaction_update",
        compactionId: "cmp-1",
        status: "completed",
        summary: [{ type: "text", text: "Summarized 12 prior turns." }],
      },
    });

    requests[0]!.deferred.resolve({ stopReason: "end_turn" });
    const result = await promptPromise;

    expect(events).toEqual([
      { kind: "update", compactionId: "cmp-1", status: "in_progress" },
      { kind: "chunk", compactionId: "cmp-1", text: "Summarized " },
      { kind: "chunk", compactionId: "cmp-1", text: "12 prior turns." },
      {
        kind: "update",
        compactionId: "cmp-1",
        status: "completed",
        summaryText: "Summarized 12 prior turns.",
      },
    ]);
    expect(result.text).toBe("🗜️ Context compacted.\n\nSummarized 12 prior turns.");
    expect(result.stopReason).toBe("end_turn");
  });

  it("clears stored summaries when summary is null and still returns a completed fallback", async () => {
    const client = makeClient();
    const { requests, emitUpdate } = attachFakeAcpConnection(client);

    const updates: Array<{ status: string; summaryText?: string }> = [];
    const promptPromise = client.prompt("sess-clear", {
      text: "/compact",
      callbacks: {
        onCompactionUpdate: (event) => {
          updates.push({ status: event.status, summaryText: event.summaryText });
        },
      },
    });
    await vi.waitFor(() => expect(requests).toHaveLength(1));

    await emitUpdate({
      sessionId: "sess-clear",
      update: {
        sessionUpdate: "compaction_summary_chunk",
        compactionId: "cmp-2",
        content: { type: "text", text: "stale digest" },
      },
    });
    await emitUpdate({
      sessionId: "sess-clear",
      update: {
        sessionUpdate: "compaction_update",
        compactionId: "cmp-2",
        status: "completed",
        summary: null,
      },
    });

    requests[0]!.deferred.resolve({ stopReason: "end_turn" });
    const result = await promptPromise;

    expect(updates).toEqual([{ status: "completed", summaryText: undefined }]);
    expect(result.text).toBe("🗜️ Context compacted.");
  });

  it("reports failed compactions with the agent error instead of an empty reply", async () => {
    const client = makeClient();
    const { requests, emitUpdate } = attachFakeAcpConnection(client);

    const promptPromise = client.prompt("sess-failed", {
      text: "/compact",
    });
    await vi.waitFor(() => expect(requests).toHaveLength(1));

    await emitUpdate({
      sessionId: "sess-failed",
      update: {
        sessionUpdate: "compaction_update",
        compactionId: "cmp-3",
        status: "failed",
        error: "context window exceeded",
      },
    });

    requests[0]!.deferred.resolve({ stopReason: "end_turn" });
    const result = await promptPromise;

    expect(result.text).toBe("⚠️ Compaction failed: context window exceeded");
  });

  it("keeps streamed agent text as the turn result when compaction also reports a summary", async () => {
    const client = makeClient();
    const { requests, emitUpdate } = attachFakeAcpConnection(client);

    const promptPromise = client.prompt("sess-text", {
      text: "/compact",
    });
    await vi.waitFor(() => expect(requests).toHaveLength(1));

    await emitUpdate({
      sessionId: "sess-text",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Compaction skipped (fresh context)." },
      },
    });
    await emitUpdate({
      sessionId: "sess-text",
      update: {
        sessionUpdate: "compaction_update",
        compactionId: "cmp-4",
        status: "completed",
        summary: [{ type: "text", text: "should not replace streamed text" }],
      },
    });

    requests[0]!.deferred.resolve({ stopReason: "end_turn" });
    const result = await promptPromise;

    expect(result.text).toBe("Compaction skipped (fresh context).");
  });

  it("caches available_commands_update emitted before any prompt turn starts", async () => {
    const client = makeClient();
    const { emitUpdate } = attachFakeAcpConnection(client);

    expect(client.getAvailableCommands()).toEqual([]);

    await emitUpdate({
      sessionId: "sess-new",
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: [
          { name: "/compact", description: "Compact the context window" },
          { name: "SWARM", description: "Fan out subagents" },
          { name: "plan", description: "Enter plan mode" },
        ],
      },
    });

    expect(client.getAvailableCommands()).toEqual(["compact", "swarm", "plan"]);
  });
});

describe("AgyAgentBackend compaction forwarding", () => {
  it("forwards compaction callbacks to turn callbacks and keeps turn activity fresh", async () => {
    const client = new CompactionMockAcpClient();
    const backend = new AgyAgentBackend(makeTestConfig(), { client });

    const received: string[] = [];
    const activitySamples: Array<{ phase: string; lastActivityAt: number }> = [];
    const startedAt = Date.now();

    client.promptHandler = async (sessionId, input) => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      await input.callbacks?.onCompactionSummaryChunk?.({
        compactionId: "cmp-1",
        text: "digest",
      });
      const afterChunk = backend.getTurnActivity("chat-compact");
      if (afterChunk) {
        activitySamples.push({
          phase: afterChunk.phase,
          lastActivityAt: afterChunk.lastActivityAt,
        });
      }
      await input.callbacks?.onCompactionUpdate?.({
        compactionId: "cmp-1",
        status: "completed",
        summaryText: "digest",
      });
      const afterUpdate = backend.getTurnActivity("chat-compact");
      if (afterUpdate) {
        activitySamples.push({
          phase: afterUpdate.phase,
          lastActivityAt: afterUpdate.lastActivityAt,
        });
      }
      return {
        sessionId,
        text: "🗜️ Context compacted.\n\ndigest",
        stopReason: "end_turn",
      };
    };

    const result = await backend.sendTurn({
      chatId: "chat-compact",
      cwd: "/tmp/workspace",
      text: "/compact",
      callbacks: {
        onCompactionUpdate: (event) => {
          received.push(
            `update:${event.compactionId}:${event.status}:${event.summaryText ?? ""}`,
          );
        },
        onCompactionSummaryChunk: (event) => {
          received.push(`chunk:${event.compactionId}:${event.text}`);
        },
      },
    });

    expect(received).toEqual(["chunk:cmp-1:digest", "update:cmp-1:completed:digest"]);
    expect(result.text).toContain("Context compacted");
    expect(activitySamples).toHaveLength(2);
    for (const sample of activitySamples) {
      expect(sample.phase).toBe("thinking");
      expect(sample.lastActivityAt).toBeGreaterThan(startedAt);
    }
  });

  it("delegates getAvailableCommands to the client and tolerates clients without it", () => {
    const client = new CompactionMockAcpClient();
    client.availableCommands = ["compact", "swarm"];
    const backend = new AgyAgentBackend(makeTestConfig(), { client });
    expect(backend.getAvailableCommands()).toEqual(["compact", "swarm"]);

    const legacyClient = new CompactionMockAcpClient();
    (legacyClient as unknown as { getAvailableCommands: undefined }).getAvailableCommands =
      undefined;
    const legacyBackend = new AgyAgentBackend(makeTestConfig(), { client: legacyClient });
    expect(legacyBackend.getAvailableCommands()).toEqual([]);
  });
});

async function writePromptFile(name: string, content: string): Promise<string> {
  const filePath = path.join(tmpDir, name);
  await writeFile(filePath, content, "utf8");
  return filePath;
}

describe("resolvePromptFilePath", () => {
  it("strictly overrides the global prompt file for the normalized channel", async () => {
    const globalPath = await writePromptFile("global.md", "global persona");
    const photonPath = await writePromptFile("photon.md", "photon persona");
    const config = makeTestConfig({
      promptFile: globalPath,
      channelPromptFiles: { photon: photonPath },
    });

    expect(resolvePromptFilePath(config, "photon")).toBe(photonPath);
    expect(resolvePromptFilePath(config, "photon-imessage")).toBe(photonPath);
    expect(resolvePromptFilePath(config, "PHOTON")).toBe(photonPath);
    // The override REPLACES the global file: never appended to it.
    expect(resolvePromptFilePath(config, "photon")).not.toBe(globalPath);
  });

  it("falls back to the global prompt file when the channel has no override", () => {
    const config = makeTestConfig({
      promptFile: "/prompts/global.md",
      channelPromptFiles: { telegram: "/prompts/telegram.md" },
    });

    expect(resolvePromptFilePath(config, "telegram")).toBe("/prompts/telegram.md");
    expect(resolvePromptFilePath(config, "discord")).toBe("/prompts/global.md");
    expect(resolvePromptFilePath(config, "Discord")).toBe("/prompts/global.md");
  });

  it("returns undefined when neither a channel nor a global prompt file is configured", () => {
    expect(resolvePromptFilePath(makeTestConfig(), "telegram")).toBeUndefined();
  });
});

describe("loadPromptFileContent", () => {
  it("returns undefined for missing files instead of throwing", async () => {
    await expect(
      loadPromptFileContent(path.join(tmpDir, "does-not-exist.md")),
    ).resolves.toBeUndefined();
  });

  it("trims content and truncates oversized files to the limit", async () => {
    const smallPath = await writePromptFile("small.md", "\n  hello persona  \n");
    await expect(loadPromptFileContent(smallPath)).resolves.toBe("hello persona");

    const bigPath = await writePromptFile("big.md", "x".repeat(50));
    await expect(loadPromptFileContent(bigPath, 10)).resolves.toBe("x".repeat(10));
  });
});

describe("isNativeSlashPrompt", () => {
  it("detects slash commands even with leading whitespace", () => {
    expect(isNativeSlashPrompt("/compact")).toBe(true);
    expect(isNativeSlashPrompt("/swarm foo")).toBe(true);
    expect(isNativeSlashPrompt("   /plan")).toBe(true);
    expect(isNativeSlashPrompt("\n/swarm")).toBe(true);
    expect(isNativeSlashPrompt("hello /plan")).toBe(false);
    expect(isNativeSlashPrompt("")).toBe(false);
  });
});

describe("buildDynamicTurnHeader", () => {
  it("renders channel, group, and timezone metadata with a UTC fallback", () => {
    expect(
      buildDynamicTurnHeader(
        makeTestConfig({ userTimezone: "Europe/Berlin" }),
        "telegram",
        false,
      ),
    ).toBe("[Channel: telegram | Group: false | TZ: Europe/Berlin]");
    expect(
      buildDynamicTurnHeader(
        makeTestConfig({ userTimezone: undefined }),
        "discord",
        true,
      ),
    ).toBe("[Channel: discord | Group: true | TZ: UTC]");
  });
});

describe("buildChannelCapabilityHint", () => {
  it("includes Photon-only Apple effect hints on Photon channels only", () => {
    const photonHint = buildChannelCapabilityHint(
      makeTestConfig({ replySplitMode: "marker" }),
      "photon",
    );
    const iMessageHint = buildChannelCapabilityHint(
      makeTestConfig({ replySplitMode: "marker" }),
      "photon-imessage",
    );
    const telegramHint = buildChannelCapabilityHint(
      makeTestConfig({ replySplitMode: "marker" }),
      "telegram",
    );
    const discordHint = buildChannelCapabilityHint(
      makeTestConfig({ replySplitMode: "marker" }),
      "discord",
    );

    for (const hint of [photonHint, iMessageHint]) {
      expect(hint).toContain("[[effect:<name>]]");
      expect(hint).toContain("confetti");
      expect(hint).toContain("MEDIA:");
      expect(hint.split("\n").length).toBeLessThanOrEqual(6);
    }
    for (const hint of [telegramHint, discordHint]) {
      expect(hint).not.toContain("[[effect:");
      expect(hint).not.toContain("confetti");
      expect(hint).toContain("[[split]]");
      expect(hint).toContain("[[silent]]");
      expect(hint).toContain("[[react:");
      expect(hint).toContain("MEDIA:");
    }
  });

  it("omits the split hint when reply splitting is disabled", () => {
    const hint = buildChannelCapabilityHint(
      makeTestConfig({ replySplitMode: "off" }),
      "telegram",
    );
    expect(hint).not.toContain("[[split]]");
    expect(hint).toContain("[[silent]]");
    expect(hint).toContain("[[react:");
  });
});

describe("composeOutboundPrompt", () => {
  async function makeConfigWithPersona(
    overrides: Partial<GatewayConfig> = {},
  ): Promise<GatewayConfig> {
    const personaPath = await writePromptFile("persona.md", "You are the gateway persona.");
    return makeTestConfig({
      promptFile: personaPath,
      channelPromptFiles: {},
      replySplitMode: "marker",
      userTimezone: "Asia/Shanghai",
      promptDynamicHeader: true,
      promptCapabilityHints: true,
      ...overrides,
    });
  }

  it("injects the prompt file, capability hint, and dynamic header on the first turn only", async () => {
    const config = await makeConfigWithPersona();

    const first = await composeOutboundPrompt({
      text: "Hello there",
      config,
      channel: "telegram",
      isGroup: false,
      includeFirstTurnPreamble: true,
    });

    expect(first.preambleInjected).toBe(true);
    expect(first.text).toContain("<gateway_context>");
    expect(first.text).toContain("</gateway_context>");
    expect(first.text).toContain("You are the gateway persona.");
    expect(first.text).toContain("[[split]]");
    expect(first.text).toContain("[[silent]]");
    expect(first.text).toContain("[[react:");
    expect(first.text).toContain("[Channel: telegram | Group: false | TZ: Asia/Shanghai]");
    expect(first.text.endsWith("Hello there")).toBe(true);

    const second = await composeOutboundPrompt({
      text: "Follow-up",
      config,
      channel: "telegram",
      isGroup: false,
      includeFirstTurnPreamble: false,
    });

    expect(second.preambleInjected).toBe(false);
    expect(second.text).not.toContain("<gateway_context>");
    expect(second.text).not.toContain("You are the gateway persona.");
    expect(second.text).not.toContain("[[split]]");
    expect(second.text).toBe(
      "[Channel: telegram | Group: false | TZ: Asia/Shanghai]\n\nFollow-up",
    );
  });

  it("never prefixes native slash prompts, preserving preambleInjected: false", async () => {
    const config = await makeConfigWithPersona();

    for (const prompt of ["/compact", "/swarm foo", "  /plan"]) {
      const result = await composeOutboundPrompt({
        text: prompt,
        config,
        channel: "photon",
        isGroup: true,
        includeFirstTurnPreamble: true,
      });
      expect(result).toEqual({ text: prompt, preambleInjected: false });
    }
  });

  it("passes scheduled loop prompts through untouched", async () => {
    const config = await makeConfigWithPersona();

    const result = await composeOutboundPrompt({
      text: "nightly health check",
      config,
      channel: "telegram",
      isGroup: false,
      includeFirstTurnPreamble: true,
      isLoop: true,
    });

    expect(result).toEqual({ text: "nightly health check", preambleInjected: false });
  });

  it("omits the capability hint and dynamic header when disabled in config", async () => {
    const config = await makeConfigWithPersona({
      promptCapabilityHints: false,
      promptDynamicHeader: false,
    });

    const result = await composeOutboundPrompt({
      text: "Hello",
      config,
      channel: "telegram",
      isGroup: false,
      includeFirstTurnPreamble: true,
    });

    expect(result.preambleInjected).toBe(true);
    expect(result.text).toContain("You are the gateway persona.");
    expect(result.text).not.toContain("[[split]]");
    expect(result.text).not.toContain("[Channel:");
    expect(result.text.endsWith("Hello")).toBe(true);
  });

  it("uses the Photon capability hint on the first turn for Photon channels", async () => {
    const config = await makeConfigWithPersona();

    const result = await composeOutboundPrompt({
      text: "hi",
      config,
      channel: "photon-imessage",
      isGroup: false,
      includeFirstTurnPreamble: true,
    });

    expect(result.text).toContain("[[effect:<name>]]");
    expect(result.text).toContain("[Channel: photon-imessage | Group: false");
  });
});
