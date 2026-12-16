import type { ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgyAcpClient,
  type NewSessionInfo,
  type SessionConfigOption,
} from "../src/acp/client.js";
import { AgyAgentBackend } from "../src/acp/sessions.js";
import type { GatewayConfig } from "../src/config.js";

function makeTestConfig(defaultCwd: string): GatewayConfig {
  return {
    allowedSenders: new Set(["+15550001111"]),
    allowGroups: false,
    groupMentionPatterns: ["@agy", "@antigravity"],
    agyBin: "agy",
    defaultCwd,
    approvalMode: "auto",
    healthEnabled: false,
    healthHost: "127.0.0.1",
    healthPort: 18790,
    photon: {
      projectId: "test-project-id",
      projectSecret: "test-project-secret",
      readReceipts: true,
      reactions: true,
    },
    quotaWarnThreshold: 15,
    dataDir: path.join(defaultCwd, "data"),
    logLevel: "info",
  };
}

function sampleSessionMetadata(): Partial<NewSessionInfo> & {
  _meta: Record<string, unknown>;
} {
  const configOptions: SessionConfigOption[] = [
    {
      id: "model",
      name: "Model",
      type: "select",
      currentValue: "gemini-4-hydrogen",
      options: [
        { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      ],
    },
    {
      id: "thought_level",
      name: "Thought Level",
      type: "select",
      currentValue: "high",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
    {
      id: "mode",
      name: "Mode",
      type: "select",
      currentValue: "accept-edits",
      options: [
        { value: "default", name: "Default" },
        { value: "accept-edits", name: "Accept Edits" },
        { value: "plan", name: "Plan" },
      ],
    },
  ];
  return {
    modes: {
      currentModeId: "accept-edits",
      availableModes: [
        { id: "default", name: "Default" },
        { id: "accept-edits", name: "Accept Edits" },
        { id: "plan", name: "Plan" },
      ],
    },
    configOptions,
    _meta: { resumed: true, source: "mock-acp" },
  };
}

interface FakeConnectionHandle {
  requests: Array<{ method: string; params: unknown }>;
  replayingSessions: Set<string>;
  emitUpdate: (notification: acp.SessionNotification) => Promise<void>;
  setRequestHandler: (handler: (method: string, params: unknown) => Promise<unknown>) => void;
  setInitResult: (initResult: acp.InitializeResponse) => void;
  getResumeUnsupported: () => boolean;
}

function attachMockConnection(
  client: AgyAcpClient,
  initResult: acp.InitializeResponse,
  initialHandler: (method: string, params: unknown) => Promise<unknown>,
): FakeConnectionHandle {
  const requests: Array<{ method: string; params: unknown }> = [];
  let handler = initialHandler;

  const internal = client as unknown as {
    proc: ChildProcess | null;
    connection: acp.ClientConnection | null;
    initResult: acp.InitializeResponse | null;
    replayingSessions: Set<string>;
    sessionResumeUnsupported: boolean;
    handleSessionUpdate: (notification: acp.SessionNotification) => Promise<void>;
  };

  internal.proc = {
    exitCode: null,
    killed: false,
    kill: vi.fn(),
    once: vi.fn(),
  } as unknown as ChildProcess;
  internal.initResult = initResult;
  internal.connection = {
    agent: {
      request: vi.fn(async (method: string, params: unknown) => {
        requests.push({ method, params });
        return handler(method, params);
      }),
      notify: vi.fn(async () => {}),
    },
    close: vi.fn(),
    closed: new Promise<void>(() => {}),
  } as unknown as acp.ClientConnection;

  return {
    requests,
    replayingSessions: internal.replayingSessions,
    emitUpdate: (notification) => internal.handleSessionUpdate(notification),
    setRequestHandler: (next) => {
      handler = next;
    },
    setInitResult: (next) => {
      internal.initResult = next;
    },
    getResumeUnsupported: () => internal.sessionResumeUnsupported,
  };
}

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

/**
 * Writes a tiny standalone Node mock ACP server named `acp` inside a temp dir.
 * Spawning `process.execPath` with `args[0] = "acp"` and `cwd = tempDir` runs
 * this script cross-platform (Linux, macOS, Windows) without shell wrappers.
 */
async function createMockAcpServerDir(options: {
  advertiseResume: boolean;
  resumeErrorCode?: number;
  resumeErrorMessage?: string;
  historyNotificationCount?: number;
  historyPayloadBytes?: number;
  emitCommandsOnResume?: boolean;
  emitUsageOnResume?: boolean;
}): Promise<{ dir: string; statsPath: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agygw-mock-acp-"));
  tempDirs.push(dir);
  const statsPath = path.join(dir, "stats.json");
  const configPath = path.join(dir, "config.json");
  await fs.writeFile(configPath, JSON.stringify(options), "utf8");

  const script = `
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, "config.json"), "utf8"));
const statsPath = path.join(__dirname, "stats.json");

const stats = {
  methods: [],
  replayedNotifications: 0,
  bytesWritten: 0,
  starts: 1,
};

function persistStats() {
  const tmpPath = statsPath + ".tmp." + process.pid;
  fs.writeFileSync(tmpPath, JSON.stringify(stats), "utf8");
  fs.renameSync(tmpPath, statsPath);
}

function send(msg) {
  const line = JSON.stringify(msg) + "\\n";
  stats.bytesWritten += Buffer.byteLength(line, "utf8");
  process.stdout.write(line);
}

function sendResponse(msg) {
  const line = JSON.stringify(msg) + "\\n";
  stats.bytesWritten += Buffer.byteLength(line, "utf8");
  persistStats();
  process.stdout.write(line);
}

const sessionMetadata = {
  modes: {
    currentModeId: "accept-edits",
    availableModes: [
      { id: "default", name: "Default" },
      { id: "accept-edits", name: "Accept Edits" },
      { id: "plan", name: "Plan" },
    ],
  },
  configOptions: [
    {
      id: "model",
      name: "Model",
      type: "select",
      currentValue: "gemini-4-hydrogen",
      options: [
        { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      ],
    },
    {
      id: "thought_level",
      name: "Thought Level",
      type: "select",
      currentValue: "high",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
    {
      id: "mode",
      name: "Mode",
      type: "select",
      currentValue: "accept-edits",
      options: [
        { value: "default", name: "Default" },
        { value: "accept-edits", name: "Accept Edits" },
        { value: "plan", name: "Plan" },
      ],
    },
  ],
  _meta: { resumed: true, server: "mock-stdio" },
};

let newSeq = 0;

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  if (!req || typeof req.method !== "string") return;
  stats.methods.push(req.method);

  if (req.method === "initialize") {
    const caps = {
      loadSession: true,
      sessionCapabilities: cfg.advertiseResume ? { resume: {} } : {},
    };
    sendResponse({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: req.params?.protocolVersion ?? 1,
        agentCapabilities: caps,
      },
    });
    return;
  }

  if (req.method === "session/resume") {
    if (cfg.resumeErrorCode !== undefined) {
      sendResponse({
        jsonrpc: "2.0",
        id: req.id,
        error: {
          code: cfg.resumeErrorCode,
          message: cfg.resumeErrorMessage || "resume error",
        },
      });
      return;
    }
    if (cfg.emitCommandsOnResume) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: req.params.sessionId,
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [{ name: "compact", description: "Compact context" }],
          },
        },
      });
    }
    if (cfg.emitUsageOnResume) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: req.params.sessionId,
          update: {
            sessionUpdate: "usage_update",
            used: 12000,
            size: 200000,
          },
        },
      });
    }
    sendResponse({
      jsonrpc: "2.0",
      id: req.id,
      result: sessionMetadata,
    });
    return;
  }

  if (req.method === "session/load") {
    const count = cfg.historyNotificationCount ?? 0;
    const chunkText = "x".repeat(cfg.historyPayloadBytes ?? 512);
    for (let i = 0; i < count; i++) {
      stats.replayedNotifications += 1;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: req.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: chunkText + "-" + i },
          },
        },
      });
    }
    sendResponse({
      jsonrpc: "2.0",
      id: req.id,
      result: sessionMetadata,
    });
    return;
  }

  if (req.method === "session/new") {
    newSeq += 1;
    sendResponse({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        sessionId: "fresh-" + newSeq,
        ...sessionMetadata,
      },
    });
    return;
  }

  if (req.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: req.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "ok:" + req.params.sessionId },
        },
      },
    });
    sendResponse({
      jsonrpc: "2.0",
      id: req.id,
      result: { stopReason: "end_turn" },
    });
    return;
  }

  sendResponse({
    jsonrpc: "2.0",
    id: req.id,
    result: {},
  });
});
`;
  await fs.writeFile(path.join(dir, "acp"), script, "utf8");
  return { dir, statsPath };
}

describe("AgyAcpClient session/resume negotiation and fallback", () => {
  it("uses session/resume when sessionCapabilities.resume is {}, caches & returns metadata, and does not suppress commands/usage updates", async () => {
    const client = new AgyAcpClient({
      agyBin: "agy",
      defaultCwd: "/tmp/workspace",
      approvalMode: "auto",
    });

    const meta = sampleSessionMetadata();
    let replayingDuringResume = true;
    const handle = attachMockConnection(
      client,
      {
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: { sessionCapabilities: { resume: {} } },
      } as acp.InitializeResponse,
      async (method, params) => {
        if (method === acp.methods.agent.session.resume) {
          const sid = (params as { sessionId: string }).sessionId;
          replayingDuringResume = handle.replayingSessions.has(sid);
          await handle.emitUpdate({
            sessionId: sid,
            update: {
              sessionUpdate: "available_commands_update",
              availableCommands: [{ name: "compact", description: "Compact" }],
            },
          } as acp.SessionNotification);
          await handle.emitUpdate({
            sessionId: sid,
            update: {
              sessionUpdate: "usage_update",
              used: 4096,
              size: 128000,
            } as unknown as acp.SessionUpdate,
          });
          return meta;
        }
        throw new Error(`Unexpected method ${method}`);
      },
    );

    const attached = await client.attachSession("sess-resume-1", "/tmp/workspace");

    expect(replayingDuringResume).toBe(false);
    expect(handle.requests.map((r) => r.method)).toEqual([acp.methods.agent.session.resume]);
    expect(attached).toEqual(meta);
    expect((attached as { _meta?: Record<string, unknown> })._meta).toEqual({
      resumed: true,
      source: "mock-acp",
    });
    expect(client.getAvailableBaseModels()).toEqual(["gemini-4-hydrogen", "gemini-4-neon"]);
    expect(client.getAvailableCommands()).toEqual(["compact"]);
    expect(client.getSessionUsage("sess-resume-1")).toMatchObject({
      used: 4096,
      size: 128000,
    });
  });

  it("calls session/load directly when sessionCapabilities.resume is missing or null and preserves replayingSessions cleanup", async () => {
    for (const resumeCap of [undefined, null] as const) {
      const client = new AgyAcpClient({
        agyBin: "agy",
        defaultCwd: "/tmp/workspace",
        approvalMode: "auto",
      });

      const meta = sampleSessionMetadata();
      let replayingDuringLoad = false;
      const handle = attachMockConnection(
        client,
        {
          protocolVersion: acp.PROTOCOL_VERSION,
          agentCapabilities: {
            sessionCapabilities: resumeCap === null ? { resume: null } : {},
          },
        } as unknown as acp.InitializeResponse,
        async (method, params) => {
          if (method === acp.methods.agent.session.load) {
            const sid = (params as { sessionId: string }).sessionId;
            replayingDuringLoad = handle.replayingSessions.has(sid);
            return meta;
          }
          throw new Error(`Unexpected method ${method}`);
        },
      );

      const attached = await client.attachSession("sess-load-1", "/tmp/workspace");
      expect(handle.requests.map((r) => r.method)).toEqual([acp.methods.agent.session.load]);
      expect(replayingDuringLoad).toBe(true);
      expect(handle.replayingSessions.has("sess-load-1")).toBe(false);
      expect(attached).toEqual(meta);

      // Even if loadSession rejects, replayingSessions is cleaned up.
      handle.setRequestHandler(async () => {
        throw new Error("load failed");
      });
      await expect(client.attachSession("sess-load-err", "/tmp/workspace")).rejects.toThrow(
        "load failed",
      );
      expect(handle.replayingSessions.has("sess-load-err")).toBe(false);
    }
  });

  it("falls back to session/load on JSON-RPC -32601, skips session/resume on subsequent attaches, and resets on reconnect", async () => {
    const client = new AgyAcpClient({
      agyBin: "agy",
      defaultCwd: "/tmp/workspace",
      approvalMode: "auto",
    });

    const meta = sampleSessionMetadata();
    const handle = attachMockConnection(
      client,
      {
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: { sessionCapabilities: { resume: {} } },
      } as acp.InitializeResponse,
      async (method) => {
        if (method === acp.methods.agent.session.resume) {
          throw acp.RequestError.methodNotFound(acp.methods.agent.session.resume);
        }
        if (method === acp.methods.agent.session.load) {
          return meta;
        }
        throw new Error(`Unexpected method ${method}`);
      },
    );

    // First attach: tries session/resume -> -32601 -> falls back to session/load.
    const first = await client.attachSession("sess-1", "/tmp/workspace");
    expect(first).toEqual(meta);
    expect(handle.requests.map((r) => r.method)).toEqual([
      acp.methods.agent.session.resume,
      acp.methods.agent.session.load,
    ]);
    expect(handle.getResumeUnsupported()).toBe(true);

    // Second attach on same connection: skips session/resume and calls session/load directly.
    handle.requests.length = 0;
    const second = await client.attachSession("sess-2", "/tmp/workspace");
    expect(second).toEqual(meta);
    expect(handle.requests.map((r) => r.method)).toEqual([acp.methods.agent.session.load]);

    // After disconnect/stop, the unsupported flag is cleared so a new connection can use session/resume.
    await client.stop();
    expect(handle.getResumeUnsupported()).toBe(false);
  });

  it("handles plain JSON-RPC -32601 error objects and propagates -32002 stale-session errors without falling back to session/load", async () => {
    const client = new AgyAcpClient({
      agyBin: "agy",
      defaultCwd: "/tmp/workspace",
      approvalMode: "auto",
    });

    const staleErr = { code: -32002, message: "Session not found: sess-stale" };
    const handle = attachMockConnection(
      client,
      {
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: { sessionCapabilities: { resume: {} } },
      } as acp.InitializeResponse,
      async (method) => {
        if (method === acp.methods.agent.session.resume) {
          throw staleErr;
        }
        throw new Error(`Should not call ${method}`);
      },
    );

    await expect(client.attachSession("sess-stale", "/tmp/workspace")).rejects.toEqual(staleErr);
    expect(handle.requests.map((r) => r.method)).toEqual([acp.methods.agent.session.resume]);
    expect(handle.getResumeUnsupported()).toBe(false);

    // Plain -32601 object still triggers fallback to session/load.
    handle.requests.length = 0;
    handle.setRequestHandler(async (method) => {
      if (method === acp.methods.agent.session.resume) {
        throw { code: -32601, message: "Method not found" };
      }
      if (method === acp.methods.agent.session.load) {
        return sampleSessionMetadata();
      }
      throw new Error(`Unexpected method ${method}`);
    });

    await client.attachSession("sess-plain-32601", "/tmp/workspace");
    expect(handle.requests.map((r) => r.method)).toEqual([
      acp.methods.agent.session.resume,
      acp.methods.agent.session.load,
    ]);
    expect(handle.getResumeUnsupported()).toBe(true);
  });
});

describe("AgyAgentBackend session attachment via AgyAcpClient.attachSession", () => {
  it("uses session/resume on both /resume (attachSession) and post-restart executeTurn, preserving /status metadata", async () => {
    const client = new AgyAcpClient({
      agyBin: "agy",
      defaultCwd: "/tmp/workspace",
      approvalMode: "auto",
    });
    const meta = sampleSessionMetadata();
    const handle = attachMockConnection(
      client,
      {
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: { sessionCapabilities: { resume: {} } },
      } as acp.InitializeResponse,
      async (method, params) => {
        if (method === acp.methods.agent.session.resume) {
          return meta;
        }
        if (method === acp.methods.agent.session.prompt) {
          const sid = (params as { sessionId: string }).sessionId;
          await handle.emitUpdate({
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "resumed reply" },
            },
          } as acp.SessionNotification);
          return { stopReason: "end_turn" };
        }
        throw new Error(`Unexpected method ${method}`);
      },
    );

    const backend = new AgyAgentBackend(makeTestConfig("/tmp/workspace"), { client });

    // 1. /resume path -> AgyAgentBackend.attachSession
    await backend.attachSession("chat-resume", "sess-existing-1", "/tmp/workspace");
    expect(handle.requests.map((r) => r.method)).toEqual([acp.methods.agent.session.resume]);
    expect(backend.getSessionInfo("chat-resume")?.sessionId).toBe("sess-existing-1");
    expect(backend.getSessionDefaults("chat-resume")).toMatchObject({
      live: true,
      model: { value: "gemini-4-hydrogen", source: "reported" },
      effort: { value: "high", source: "reported" },
      mode: { value: "accept-edits", source: "reported" },
    });

    // 2. Post-restart turn path -> AgyAgentBackend.sendTurn / executeTurn with persisted sessionId
    handle.requests.length = 0;
    const turnResult = await backend.sendTurn({
      chatId: "chat-restart",
      text: "hello after restart",
      sessionId: "sess-persisted-2",
      cwd: "/tmp/workspace",
    });
    expect(turnResult.sessionId).toBe("sess-persisted-2");
    expect(turnResult.text).toBe("resumed reply");
    expect(handle.requests.map((r) => r.method)).toEqual([
      acp.methods.agent.session.resume,
      acp.methods.agent.session.prompt,
    ]);
    expect(backend.getSessionDefaults("chat-restart")).toMatchObject({
      live: true,
      model: { value: "gemini-4-hydrogen", source: "reported" },
      effort: { value: "high", source: "reported" },
      mode: { value: "accept-edits", source: "reported" },
    });
  });

  it("propagates -32002 stale-session errors from session/resume so executeTurn heals and attachSession clears stale state without calling session/load", async () => {
    const client = new AgyAcpClient({
      agyBin: "agy",
      defaultCwd: "/tmp/workspace",
      approvalMode: "auto",
    });
    const handle = attachMockConnection(
      client,
      {
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: { sessionCapabilities: { resume: {} } },
      } as acp.InitializeResponse,
      async (method, params) => {
        if (method === acp.methods.agent.session.resume) {
          throw acp.RequestError.sessionNotFound((params as { sessionId: string }).sessionId);
        }
        if (method === acp.methods.agent.session.new) {
          return { sessionId: "fresh-healed-1" };
        }
        if (method === acp.methods.agent.session.prompt) {
          const sid = (params as { sessionId: string }).sessionId;
          await handle.emitUpdate({
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "healed" },
            },
          } as acp.SessionNotification);
          return { stopReason: "end_turn" };
        }
        throw new Error(`Unexpected method ${method}`);
      },
    );

    const backend = new AgyAgentBackend(makeTestConfig("/tmp/workspace"), { client });

    // executeTurn self-heals on -32002 from session/resume
    const turnResult = await backend.sendTurn({
      chatId: "chat-heal",
      text: "continue",
      sessionId: "sess-expired-1",
      cwd: "/tmp/workspace",
    });
    expect(turnResult.sessionId).toBe("fresh-healed-1");
    expect(turnResult.text).toBe("healed");
    expect(handle.requests.map((r) => r.method)).toEqual([
      acp.methods.agent.session.resume,
      acp.methods.agent.session.new,
      acp.methods.agent.session.prompt,
    ]);
    expect(handle.requests.some((r) => r.method === acp.methods.agent.session.load)).toBe(false);

    // attachSession throws formatted stale-session error and clears stale state without falling back to session/load
    handle.requests.length = 0;
    await expect(
      backend.attachSession("chat-stale-attach", "sess-expired-2", "/tmp/workspace"),
    ).rejects.toThrow(/Session not found or expired \(sess-expired\)/);
    expect(handle.requests.map((r) => r.method)).toEqual([acp.methods.agent.session.resume]);
    expect(handle.requests.some((r) => r.method === acp.methods.agent.session.load)).toBe(false);
    expect(backend.getSessionInfo("chat-stale-attach")?.sessionId).toBe("");
  });
});

describe("End-to-end stdio mock ACP server: session/resume vs session/load benchmark & reconnect", () => {
  it("transfers zero replayed notifications and far fewer bytes on session/resume than session/load with 500 replayed history notifications", async () => {
    const resumeServer = await createMockAcpServerDir({
      advertiseResume: true,
      historyNotificationCount: 500,
      historyPayloadBytes: 1024,
      emitCommandsOnResume: true,
      emitUsageOnResume: true,
    });
    const loadServer = await createMockAcpServerDir({
      advertiseResume: false,
      historyNotificationCount: 500,
      historyPayloadBytes: 1024,
    });

    const resumeClient = new AgyAcpClient({
      agyBin: process.execPath,
      defaultCwd: resumeServer.dir,
      approvalMode: "interactive",
    });
    const loadClient = new AgyAcpClient({
      agyBin: process.execPath,
      defaultCwd: loadServer.dir,
      approvalMode: "interactive",
    });

    try {
      // Warm up both connections so attach timing measures session attachment only.
      await resumeClient.ensureStarted();
      await loadClient.ensureStarted();

      const resumeBackend = new AgyAgentBackend(makeTestConfig(resumeServer.dir), {
        client: resumeClient,
      });
      const loadBackend = new AgyAgentBackend(makeTestConfig(loadServer.dir), {
        client: loadClient,
      });

      const t0 = performance.now();
      await resumeBackend.attachSession("chat-bench-resume", "sess-long-500", resumeServer.dir);
      const resumeAttachMs = performance.now() - t0;

      const t1 = performance.now();
      await loadBackend.attachSession("chat-bench-load", "sess-long-500", loadServer.dir);
      const loadAttachMs = performance.now() - t1;

      // Also verify post-restart executeTurn uses session/resume (never session/load).
      const turnRes = await resumeBackend.sendTurn({
        chatId: "chat-bench-turn",
        text: "ping",
        sessionId: "sess-long-501",
        cwd: resumeServer.dir,
      });
      expect(turnRes.text).toBe("ok:sess-long-501");

      const resumeStats = JSON.parse(await fs.readFile(resumeServer.statsPath, "utf8")) as {
        methods: string[];
        replayedNotifications: number;
        bytesWritten: number;
      };
      const loadStats = JSON.parse(await fs.readFile(loadServer.statsPath, "utf8")) as {
        methods: string[];
        replayedNotifications: number;
        bytesWritten: number;
      };

      // Zero replayed notifications on resume path; 500 on load path.
      expect(resumeStats.replayedNotifications).toBe(0);
      expect(loadStats.replayedNotifications).toBe(500);

      // Resume path called session/resume twice (attachSession + executeTurn) and never session/load.
      expect(resumeStats.methods.filter((m) => m === "session/resume")).toHaveLength(2);
      expect(resumeStats.methods.filter((m) => m === "session/load")).toHaveLength(0);

      // Load path called session/load once and never session/resume.
      expect(loadStats.methods.filter((m) => m === "session/load")).toHaveLength(1);
      expect(loadStats.methods.filter((m) => m === "session/resume")).toHaveLength(0);

      // Resume path transfers dramatically fewer bytes than loading 500 x 1 KB history notifications.
      expect(loadStats.bytesWritten).toBeGreaterThan(500_000);
      expect(resumeStats.bytesWritten).toBeLessThan(10_000);
      expect(resumeStats.bytesWritten).toBeLessThan(loadStats.bytesWritten / 50);

      // Non-replay notifications during session/resume were preserved.
      expect(resumeClient.getAvailableCommands()).toEqual(["compact"]);
      expect(resumeClient.getSessionUsage("sess-long-500")).toMatchObject({
        used: 12000,
        size: 200000,
      });

      // Downstream /status metadata is populated identically.
      expect(resumeBackend.getSessionInfo("chat-bench-resume")?.sessionId).toBe("sess-long-500");
      expect(resumeBackend.getSessionDefaults("chat-bench-resume")).toMatchObject({
        live: true,
        model: { value: "gemini-4-hydrogen", source: "reported" },
        effort: { value: "high", source: "reported" },
        mode: { value: "accept-edits", source: "reported" },
      });

      // Log benchmark numbers for visibility in test output.
      console.info(
        `[bench] attachSession: resume=${resumeAttachMs.toFixed(2)}ms (${resumeStats.bytesWritten}B, ${resumeStats.replayedNotifications} replay) vs load=${loadAttachMs.toFixed(2)}ms (${loadStats.bytesWritten}B, ${loadStats.replayedNotifications} replay)`,
      );
    } finally {
      await resumeClient.stop();
      await loadClient.stop();
    }
  });

  it("resets the connection-level -32601 fallback flag inside handleDisconnect when the subprocess exits", async () => {
    const server = await createMockAcpServerDir({
      advertiseResume: true,
      resumeErrorCode: -32601,
      resumeErrorMessage: "Method not found",
      historyNotificationCount: 5,
      historyPayloadBytes: 64,
    });

    const client = new AgyAcpClient({
      agyBin: process.execPath,
      defaultCwd: server.dir,
      approvalMode: "interactive",
    });

    try {
      // First connection: session/resume returns -32601 -> falls back to session/load.
      await client.attachSession("sess-fallback-1", server.dir);
      // Second attach on same connection: skips session/resume.
      await client.attachSession("sess-fallback-2", server.dir);

      const beforeStats = JSON.parse(await fs.readFile(server.statsPath, "utf8")) as {
        methods: string[];
      };
      expect(beforeStats.methods.filter((m) => m === "session/resume")).toHaveLength(1);
      expect(beforeStats.methods.filter((m) => m === "session/load")).toHaveLength(2);

      // Now simulate an upgraded agent after process crash/exit: remove the -32601 error from config.
      await fs.writeFile(
        path.join(server.dir, "config.json"),
        JSON.stringify({
          advertiseResume: true,
          historyNotificationCount: 5,
          historyPayloadBytes: 64,
        }),
        "utf8",
      );

      // Kill the underlying subprocess directly (without calling stop()) to exercise handleDisconnect.
      const proc = (client as unknown as { proc: ChildProcess | null }).proc;
      expect(proc).not.toBeNull();
      const exited = new Promise<void>((resolve) => {
        proc!.once("exit", () => resolve());
      });
      proc!.kill();
      await exited;
      // Allow handleDisconnect microtasks to settle.
      await new Promise((resolve) => setTimeout(resolve, 25));

      // Next attach spawns a fresh process and uses session/resume cleanly without session/load.
      await client.attachSession("sess-after-reconnect", server.dir);
      const afterStats = JSON.parse(await fs.readFile(server.statsPath, "utf8")) as {
        methods: string[];
      };
      expect(afterStats.methods.filter((m) => m === "session/resume")).toHaveLength(1);
      expect(afterStats.methods.filter((m) => m === "session/load")).toHaveLength(0);
    } finally {
      await client.stop();
    }
  });
});
