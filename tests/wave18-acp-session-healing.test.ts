import * as acp from "@agentclientprotocol/sdk";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgyAcpClient, type NewSessionInfo } from "../src/acp/client.js";
import { isSameAcpCwd, normalizeAcpCwd, resolveCwdInput } from "../src/acp/paths.js";
import {
  AgyAgentBackend,
  conciseReason,
  isStaleSessionError,
  isTransientTurnError,
  type AgyAcpClientLike,
} from "../src/acp/sessions.js";
import { loadConfig, type GatewayConfig } from "../src/config.js";
import { GatewayRouter } from "../src/gateway/router.js";
import { LoopScheduler } from "../src/gateway/scheduler.js";
import { GatewayStore } from "../src/gateway/store.js";
import type {
  AcpSessionSummary,
  AgentTurnCallbacks,
  AgentTurnResult,
  ChannelAdapter,
  InboundAttachment,
  InboundMessage,
  ModelCatalogEntry,
  OutboundMessage,
} from "../src/types.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-w18-heal-"));
  tempDirs.push(dir);
  return dir;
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

function makeConfig(dataDir: string, cwd: string, extra: Record<string, string> = {}): GatewayConfig {
  return loadConfig(
    {
      TELEGRAM_BOT_TOKEN: "123456:test-token",
      TELEGRAM_ALLOWED_USERS: "u1",
      ALLOWED_SENDERS: "telegram:u1",
      DEFAULT_CWD: cwd,
      DATA_DIR: dataDir,
      TURN_MAX_RETRIES: "0",
      PROGRESS_SILENCE_MS: "0",
      SESSION_STALL_TIMEOUT_MS: "0",
      PROMPT_DYNAMIC_HEADER: "false",
      PROMPT_CAPABILITY_HINTS: "false",
      INGRESS_DEBOUNCE_MS: "0",
      ...extra,
    },
    { loadDotenv: false },
  );
}

class HealingMockAcpClient implements AgyAcpClientLike {
  sessionSeq = 0;
  calls: Array<{ method: string; args: unknown[] }> = [];
  loadSessionError?: unknown;
  setConfigError?: (sessionId: string, configId: string, value: string) => unknown;
  /** Optional hold before `setConfigOption` answers, to interleave a concurrent heal. */
  setConfigGate?: (sessionId: string, configId: string, value: string) => Promise<void> | undefined;
  promptHandler?: (
    sessionId: string,
    input: {
      text: string;
      attachments?: InboundAttachment[];
      callbacks?: AgentTurnCallbacks;
    },
  ) => Promise<AgentTurnResult>;
  catalog: ModelCatalogEntry[] = [
    { id: "gemini-4-neon", name: "Gemini 4 Neon" },
    { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
  ];
  sessions: AcpSessionSummary[] = [];

  async ensureStarted(): Promise<void> {}
  async stop(): Promise<void> {}

  async newSession(cwd: string): Promise<NewSessionInfo> {
    this.sessionSeq += 1;
    const sessionId = `fresh-${this.sessionSeq}`;
    this.calls.push({ method: "newSession", args: [cwd, sessionId] });
    return { sessionId };
  }

  async loadSession(sessionId: string, cwd: string): Promise<void> {
    this.calls.push({ method: "loadSession", args: [sessionId, cwd] });
    if (this.loadSessionError !== undefined) {
      throw this.loadSessionError;
    }
  }

  async listSessions(cwd?: string): Promise<AcpSessionSummary[]> {
    this.calls.push({ method: "listSessions", args: [cwd] });
    return this.sessions;
  }

  async closeSession(sessionId: string): Promise<void> {
    this.calls.push({ method: "closeSession", args: [sessionId] });
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<void> {
    this.calls.push({ method: "setConfigOption", args: [sessionId, configId, value] });
    await this.setConfigGate?.(sessionId, configId, value);
    const err = this.setConfigError?.(sessionId, configId, value);
    if (err !== undefined) {
      throw err;
    }
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    this.calls.push({ method: "setMode", args: [sessionId, modeId] });
  }

  async prompt(
    sessionId: string,
    input: {
      text: string;
      attachments?: InboundAttachment[];
      callbacks?: AgentTurnCallbacks;
    },
  ): Promise<AgentTurnResult> {
    this.calls.push({ method: "prompt", args: [sessionId, input.text] });
    if (this.promptHandler) {
      return this.promptHandler(sessionId, input);
    }
    return { sessionId, text: `ok:${sessionId}:${input.text}`, stopReason: "end_turn" };
  }

  async cancel(sessionId: string): Promise<void> {
    this.calls.push({ method: "cancel", args: [sessionId] });
  }

  getAvailableModels(): string[] {
    return ["gemini-4-neon-high", "gemini-4-hydrogen-high"];
  }

  getAvailableBaseModels(): string[] {
    return ["gemini-4-neon", "gemini-4-hydrogen"];
  }

  getAvailableEfforts(): string[] {
    return ["low", "medium", "high", "xhigh"];
  }

  getAvailableModes(): string[] {
    return ["default", "accept-edits", "auto", "plan"];
  }

  getModelCatalog(): ModelCatalogEntry[] {
    return [...this.catalog];
  }
}

describe("Wave 18 ACP error classification and formatting", () => {
  it("detects stale sessions for Error instances, SDK RequestError, and plain JSON-RPC objects", () => {
    expect(isStaleSessionError(new Error("Session not found: sess-1"))).toBe(true);
    expect(isStaleSessionError(new Error("unknown session"))).toBe(true);
    expect(isStaleSessionError(acp.RequestError.sessionNotFound("sess-1"))).toBe(true);
    expect(
      isStaleSessionError({ code: -32002, message: "Resource not found", data: { sessionId: "s1" } }),
    ).toBe(true);
    expect(
      isStaleSessionError({ error: { code: -32002, message: "Session not found: s1" } }),
    ).toBe(true);
    expect(isStaleSessionError({ code: "NOT_FOUND", message: "missing" })).toBe(true);
    expect(
      isStaleSessionError({ code: 500, message: "error", data: "session expired" }),
    ).toBe(true);

    expect(isStaleSessionError(new Error("ValidationError: bad model"))).toBe(false);
    expect(isStaleSessionError({ code: -32602, message: "Invalid params" })).toBe(false);
  });

  it("extracts readable conciseReason and transient status from plain JSON-RPC objects", () => {
    expect(conciseReason({ code: -32002, message: "Session not found: abc\nstack" })).toBe(
      "Session not found: abc",
    );
    expect(conciseReason({ code: -32002 })).toBe("RPC error -32002");
    expect(conciseReason(acp.RequestError.sessionNotFound("abc"))).toBe("Resource not found");

    expect(isTransientTurnError({ code: 503, message: "Service Unavailable" })).toBe(true);
    expect(isTransientTurnError({ code: -32603, message: "Internal error" })).toBe(true);
    expect(isTransientTurnError({ code: -32602, message: "Invalid params" })).toBe(false);
  });
});

describe("Wave 18 executeTurn stale-session recovery in setConfigOption", () => {
  it("self-heals when in-memory session is stale during setConfigOption('model') and replays model, effort, and mode", async () => {
    const root = createTempDir();
    const client = new HealingMockAcpClient();
    const backend = new AgyAgentBackend(
      makeConfig(path.join(root, "data"), root),
      { client },
    );

    // Turn 1 creates fresh-1 and sets mode=plan
    const first = await backend.sendTurn({
      chatId: "chat-1",
      cwd: root,
      text: "hello",
      model: "gemini-4-neon",
      effort: "medium",
    });
    expect(first.sessionId).toBe("fresh-1");
    await backend.setMode("chat-1", "plan");

    // Simulate agy acp restart/eviction of fresh-1 while state.info.sessionId === "fresh-1".
    // Turn 2 passes the same sessionId so loadSession is skipped, and setConfigOption("model") fails.
    client.setConfigError = (sid, cfg) => {
      if (sid === "fresh-1" && cfg === "model") {
        return { code: -32002, message: "Session not found: fresh-1" };
      }
      return undefined;
    };

    const second = await backend.sendTurn({
      chatId: "chat-1",
      sessionId: "fresh-1",
      cwd: root,
      text: "after restart",
      model: "gemini-4-hydrogen",
      effort: "xhigh",
    });

    expect(second.sessionId).toBe("fresh-2");
    expect(second.text).toBe("ok:fresh-2:after restart");
    expect(client.calls).toContainEqual({
      method: "setConfigOption",
      args: ["fresh-2", "model", "gemini-4-hydrogen"],
    });
    expect(client.calls).toContainEqual({
      method: "setConfigOption",
      args: ["fresh-2", "thought_level", "xhigh"],
    });
    expect(client.calls).toContainEqual({
      method: "setConfigOption",
      args: ["fresh-2", "mode", "plan"],
    });
  });

  it("self-heals when setConfigOption('thought_level') fails with SDK RequestError.sessionNotFound", async () => {
    const root = createTempDir();
    const client = new HealingMockAcpClient();
    const backend = new AgyAgentBackend(
      makeConfig(path.join(root, "data"), root),
      { client },
    );

    await backend.sendTurn({
      chatId: "chat-2",
      cwd: root,
      text: "init",
      model: "gemini-4-neon",
      effort: "low",
    });

    client.setConfigError = (sid, cfg) => {
      if (sid === "fresh-1" && cfg === "thought_level") {
        return acp.RequestError.sessionNotFound("fresh-1");
      }
      return undefined;
    };

    const res = await backend.sendTurn({
      chatId: "chat-2",
      sessionId: "fresh-1",
      cwd: root,
      text: "next",
      model: "gemini-4-hydrogen",
      effort: "high",
    });

    expect(res.sessionId).toBe("fresh-2");
    expect(res.text).toBe("ok:fresh-2:next");
    expect(client.calls).toContainEqual({
      method: "setConfigOption",
      args: ["fresh-2", "model", "gemini-4-hydrogen"],
    });
    expect(client.calls).toContainEqual({
      method: "setConfigOption",
      args: ["fresh-2", "thought_level", "high"],
    });
  });

  it("self-heals when loadSession succeeds and subsequent setConfigOption fails with stale session error", async () => {
    const root = createTempDir();
    const client = new HealingMockAcpClient();
    const backend = new AgyAgentBackend(
      makeConfig(path.join(root, "data"), root),
      { client },
    );

    client.setConfigError = (sid, cfg) => {
      if (sid === "persisted-sess-9" && cfg === "model") {
        return new Error("Session expired: persisted-sess-9");
      }
      return undefined;
    };

    const res = await backend.sendTurn({
      chatId: "chat-3",
      sessionId: "persisted-sess-9",
      cwd: root,
      text: "resume and configure",
      model: "gemini-4-neon",
      effort: "xhigh",
    });

    expect(client.calls).toContainEqual({
      method: "loadSession",
      args: ["persisted-sess-9", normalizeAcpCwd(root)],
    });
    expect(res.sessionId).toBe("fresh-1");
    expect(res.text).toBe("ok:fresh-1:resume and configure");
    expect(client.calls).toContainEqual({
      method: "setConfigOption",
      args: ["fresh-1", "model", "gemini-4-neon"],
    });
    expect(client.calls).toContainEqual({
      method: "setConfigOption",
      args: ["fresh-1", "thought_level", "xhigh"],
    });
  });

  it("rethrows non-stale errors from setConfigOption without recreating the session", async () => {
    const root = createTempDir();
    const client = new HealingMockAcpClient();
    const backend = new AgyAgentBackend(
      makeConfig(path.join(root, "data"), root),
      { client },
    );

    await backend.sendTurn({ chatId: "chat-err", cwd: root, text: "hi" });
    client.setConfigError = () => new Error("Invalid params: unknown model");

    await expect(
      backend.sendTurn({
        chatId: "chat-err",
        sessionId: "fresh-1",
        cwd: root,
        text: "go",
        model: "gemini-4-neon",
      }),
    ).rejects.toThrow(/unknown model/i);
    expect(client.sessionSeq).toBe(1);
  });
});

describe("Wave 18 stale session healing in setModel, setEffort, setMode, setConfigOption, and /resume", () => {
  it("heals stale in-memory session on setModel, setEffort, setMode, setConfigOption and applies on next turn", async () => {
    const root = createTempDir();
    const client = new HealingMockAcpClient();
    const backend = new AgyAgentBackend(
      makeConfig(path.join(root, "data"), root),
      { client },
    );

    await backend.sendTurn({ chatId: "chat-cfg", cwd: root, text: "boot" });
    expect(backend.getSessionInfo("chat-cfg")?.sessionId).toBe("fresh-1");

    client.setConfigError = (sid) => {
      if (sid === "fresh-1") {
        return { code: -32002, message: "Session not found: fresh-1" };
      }
      return undefined;
    };

    const modelRes = await backend.setModel("chat-cfg", "hydrogen");
    expect(modelRes.model).toBe("gemini-4-hydrogen");
    expect(backend.getSessionInfo("chat-cfg")?.sessionId).toBe("");

    await backend.setEffort("chat-cfg", "xhigh");
    await backend.setMode("chat-cfg", "plan");
    await backend.setConfigOption("chat-cfg", "thought_level", "high");

    const info = backend.getSessionInfo("chat-cfg");
    expect(info?.model).toBe("gemini-4-hydrogen");
    expect(info?.effort).toBe("high");
    expect(info?.mode).toBe("plan");

    const next = await backend.sendTurn({ chatId: "chat-cfg", cwd: root, text: "run" });
    expect(next.sessionId).toBe("fresh-2");
    expect(client.calls).toContainEqual({
      method: "setConfigOption",
      args: ["fresh-2", "model", "gemini-4-hydrogen"],
    });
    expect(client.calls).toContainEqual({
      method: "setConfigOption",
      args: ["fresh-2", "thought_level", "high"],
    });
    expect(client.calls).toContainEqual({
      method: "setConfigOption",
      args: ["fresh-2", "mode", "plan"],
    });
  });

  it("handles /model, /effort, /mode, /resume cleanly over GatewayRouter and persists healed sessionId via TurnExecutor", async () => {
    const root = createTempDir();
    const dataDir = path.join(root, "data");
    const client = new HealingMockAcpClient();
    const config = makeConfig(dataDir, root, { DEFAULT_MODEL: "gemini-4-neon" });
    const backend = new AgyAgentBackend(config, { client });
    const store = new GatewayStore(dataDir);
    await store.load();

    const sent: OutboundMessage[] = [];
    const channel: ChannelAdapter = {
      name: "telegram",
      start: async () => {},
      stop: async () => {},
      isConnected: () => true,
      sendMessage: async (msg) => {
        sent.push(msg);
        return { messageId: `m-${sent.length}` };
      },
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

    const msg = (text: string): InboundMessage => ({
      id: `in-${Date.now()}-${Math.random()}`,
      channel: "telegram",
      chatId: "telegram::chat-heal",
      senderId: "u1",
      isGroup: false,
      text,
      attachments: [],
      timestamp: Date.now(),
    });

    // 1. Initial turn creates fresh-1 and persists it
    await router.handleInbound(msg("hello"));
    expect(store.getSession("telegram::chat-heal")?.sessionId).toBe("fresh-1");

    // 2. Simulate ACP subprocess restart: fresh-1 is now stale
    client.setConfigError = (sid) =>
      sid === "fresh-1" ? { code: -32002, message: "Session not found: fresh-1" } : undefined;

    await router.handleInbound(msg("/model hydrogen"));
    expect(sent.at(-1)?.text).toContain("Gemini 4 Hydrogen (gemini-4-hydrogen)");
    expect(store.getSession("telegram::chat-heal")?.model).toBe("gemini-4-hydrogen");
    expect(store.getSession("telegram::chat-heal")?.sessionId).toBe("");

    await router.handleInbound(msg("/effort xhigh"));
    expect(sent.at(-1)?.text).toBe("Effort set to: xhigh");
    expect(store.getSession("telegram::chat-heal")?.effort).toBe("xhigh");

    await router.handleInbound(msg("/mode plan"));
    expect(sent.at(-1)?.text).toBe("Mode set to: plan");
    expect(store.getSession("telegram::chat-heal")?.mode).toBe("plan");

    // 3. Next user prompt recreates fresh-2 and persists fresh-2 in state.json
    await router.handleInbound(msg("continue"));
    expect(sent.at(-1)?.text).toBe("ok:fresh-2:continue");
    expect(store.getSession("telegram::chat-heal")?.sessionId).toBe("fresh-2");
    expect(client.calls).toContainEqual({
      method: "setConfigOption",
      args: ["fresh-2", "model", "gemini-4-hydrogen"],
    });
    expect(client.calls).toContainEqual({
      method: "setConfigOption",
      args: ["fresh-2", "thought_level", "xhigh"],
    });
    expect(client.calls).toContainEqual({
      method: "setConfigOption",
      args: ["fresh-2", "mode", "plan"],
    });

    // Reload store from disk to verify state.json persistence
    const reloadedStore = new GatewayStore(dataDir);
    await reloadedStore.load();
    expect(reloadedStore.getSession("telegram::chat-heal")?.sessionId).toBe("fresh-2");

    // 4. Subsequent turn when fresh-2 goes stale during setConfigOption heals to fresh-3 and persists fresh-3
    client.setConfigError = (sid, cfg) =>
      sid === "fresh-2" && cfg === "model"
        ? { code: -32002, message: "Session not found: fresh-2" }
        : undefined;
    await router.handleInbound(msg("next after crash"));
    expect(sent.at(-1)?.text).toBe("ok:fresh-3:next after crash");
    expect(store.getSession("telegram::chat-heal")?.sessionId).toBe("fresh-3");

    // 5. /resume with a non-existent session replies cleanly without clobbering stored session
    client.loadSessionError = acp.RequestError.sessionNotFound("missing-id");
    await router.handleInbound(msg("/resume missing-id"));
    expect(sent.at(-1)?.text).toContain("Couldn't resume session missing-id");
    expect(store.getSession("telegram::chat-heal")?.sessionId).toBe("fresh-3");
  });

  it("syncs cleared stale sessionId to store even if prompt fails after stale config clear", async () => {
    const root = createTempDir();
    const dataDir = path.join(root, "data");
    const client = new HealingMockAcpClient();
    const config = makeConfig(dataDir, root, { DEFAULT_MODEL: "gemini-4-neon" });
    const backend = new AgyAgentBackend(config, { client });
    const store = new GatewayStore(dataDir);
    await store.load();

    const sent: OutboundMessage[] = [];
    const channel: ChannelAdapter = {
      name: "telegram",
      start: async () => {},
      stop: async () => {},
      isConnected: () => true,
      sendMessage: async (msg) => {
        sent.push(msg);
        return { messageId: `m-${sent.length}` };
      },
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

    const msg = (text: string): InboundMessage => ({
      id: `in-${Date.now()}-${Math.random()}`,
      channel: "telegram",
      chatId: "telegram::chat-sync-err",
      senderId: "u1",
      isGroup: false,
      text,
      attachments: [],
      timestamp: Date.now(),
    });

    await router.handleInbound(msg("first"));
    expect(store.getSession("telegram::chat-sync-err")?.sessionId).toBe("fresh-1");

    // fresh-1 is stale on setConfigOption -> creates fresh-2 -> then prompt fails with non-stale error
    client.setConfigError = (sid) =>
      sid === "fresh-1" ? { code: -32002, message: "Session not found: fresh-1" } : undefined;
    client.promptHandler = async (sid) => {
      if (sid === "fresh-2") {
        throw { code: 400, message: "Model quota exhausted" };
      }
      return { sessionId: sid, text: "ok", stopReason: "end_turn" };
    };

    await router.handleInbound(msg("second"));
    expect(sent.at(-1)?.text).toContain("Error: Model quota exhausted");
    expect(store.getSession("telegram::chat-sync-err")?.sessionId).toBe("fresh-2");
  });
});

describe("Wave 18 stale setConfigOption answers racing a replacement session", () => {
  function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
    const start = Date.now();
    while (!check()) {
      if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  it("does not clear a replacement session when a stale answer for the old one arrives late", async () => {
    const root = createTempDir();
    const client = new HealingMockAcpClient();
    const backend = new AgyAgentBackend(makeConfig(path.join(root, "data"), root), { client });

    await backend.sendTurn({ chatId: "chat-race", cwd: root, text: "boot" });
    expect(backend.getSessionInfo("chat-race")?.sessionId).toBe("fresh-1");

    const hold = deferred();
    client.setConfigGate = (sid) => (sid === "fresh-1" ? hold.promise : undefined);
    client.setConfigError = (sid) =>
      sid === "fresh-1" ? { code: -32002, message: "Session not found: fresh-1" } : undefined;

    const pending = backend.setMode("chat-race", "plan");
    await new Promise((r) => setTimeout(r, 0));
    // While the request for fresh-1 is in flight the chat moves to a replacement.
    await backend.attachSession("chat-race", "replacement-1", root);
    expect(backend.getSessionInfo("chat-race")?.sessionId).toBe("replacement-1");

    hold.resolve();
    await pending;
    expect(backend.getSessionInfo("chat-race")?.sessionId).toBe("replacement-1");
    expect(backend.getSessionInfo("chat-race")?.mode).toBe("plan");

    // Without a replacement the stale session is still cleared as before.
    client.setConfigGate = undefined;
    client.setConfigError = (sid) =>
      sid === "replacement-1"
        ? { code: -32002, message: "Session not found: replacement-1" }
        : undefined;
    await backend.setMode("chat-race", "auto");
    expect(backend.getSessionInfo("chat-race")?.sessionId).toBe("");
  });

  it("re-applies a successful late config RPC to the replacement session", async () => {
    const root = createTempDir();
    const client = new HealingMockAcpClient();
    const backend = new AgyAgentBackend(makeConfig(path.join(root, "data"), root), { client });

    await backend.sendTurn({ chatId: "chat-race-ok", cwd: root, text: "boot" });
    expect(backend.getSessionInfo("chat-race-ok")?.sessionId).toBe("fresh-1");

    const hold = deferred();
    client.setConfigGate = (sid) => (sid === "fresh-1" ? hold.promise : undefined);

    const pending = backend.setMode("chat-race-ok", "plan");
    await new Promise((r) => setTimeout(r, 0));
    const beforeReplace = client.calls.filter((c) => c.method === "setConfigOption").length;
    expect(beforeReplace).toBe(1);

    // The chat switches to session B while the RPC for session A is in flight.
    await backend.attachSession("chat-race-ok", "replacement-1", root);
    hold.resolve();
    await pending;

    // The option must land on B as well, not just be reported as applied to A.
    const optionCalls = client.calls.filter(
      (c) => c.method === "setConfigOption" && c.args[1] === "mode",
    );
    expect(optionCalls.map((c) => c.args[0])).toEqual(["fresh-1", "replacement-1"]);
    expect(backend.getSessionInfo("chat-race-ok")?.sessionId).toBe("replacement-1");
  });

  it("keeps re-applying across repeated session replacements and never claims a stale success", async () => {
    const root = createTempDir();
    const client = new HealingMockAcpClient();
    const backend = new AgyAgentBackend(makeConfig(path.join(root, "data"), root), { client });

    await backend.sendTurn({ chatId: "chat-multi-race", cwd: root, text: "boot" });
    expect(backend.getSessionInfo("chat-multi-race")?.sessionId).toBe("fresh-1");

    // Replace the session *during* every RPC, twice in a row. A single
    // post-await recheck would apply to B while the live session is already C.
    const gates = new Map<string, ReturnType<typeof deferred>>();
    client.setConfigGate = (sid) => {
      if (!gates.has(sid)) gates.set(sid, deferred());
      return gates.get(sid)!.promise;
    };

    const pending = backend.setMode("chat-multi-race", "plan");
    await new Promise((r) => setTimeout(r, 0));
    await backend.attachSession("chat-multi-race", "replacement-1", root);
    gates.get("fresh-1")!.resolve();

    await waitFor(() => client.calls.some((c) => c.method === "setConfigOption" && c.args[0] === "replacement-1"));
    await backend.attachSession("chat-multi-race", "replacement-2", root);
    gates.get("replacement-1")!.resolve();

    await waitFor(() => client.calls.some((c) => c.method === "setConfigOption" && c.args[0] === "replacement-2"));
    gates.get("replacement-2")!.resolve();
    await pending;

    const applied = client.calls
      .filter((c) => c.method === "setConfigOption" && c.args[1] === "mode")
      .map((c) => c.args[0]);
    expect(applied).toEqual(["fresh-1", "replacement-1", "replacement-2"]);
    expect(backend.getSessionInfo("chat-multi-race")?.sessionId).toBe("replacement-2");
  });

  it("does not persist an empty sessionId over a replacement stored while /mode was awaiting ACP", async () => {
    const root = createTempDir();
    const dataDir = path.join(root, "data");
    const client = new HealingMockAcpClient();
    const config = makeConfig(dataDir, root, { DEFAULT_MODEL: "gemini-4-neon" });
    const backend = new AgyAgentBackend(config, { client });
    const store = new GatewayStore(dataDir);
    await store.load();
    const sent: OutboundMessage[] = [];
    const channel: ChannelAdapter = {
      name: "telegram",
      start: async () => {},
      stop: async () => {},
      isConnected: () => true,
      sendMessage: async (msg) => {
        sent.push(msg);
        return { messageId: `m-${sent.length}` };
      },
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
    const chatId = "telegram::chat-race-store";
    const msg = (text: string): InboundMessage => ({
      id: `in-${Date.now()}-${Math.random()}`,
      channel: "telegram",
      chatId,
      senderId: "u1",
      isGroup: false,
      text,
      attachments: [],
      timestamp: Date.now(),
    });

    await router.handleInbound(msg("hello"));
    expect(store.getSession(chatId)?.sessionId).toBe("fresh-1");

    const hold = deferred();
    client.setConfigGate = (sid) => (sid === "fresh-1" ? hold.promise : undefined);
    client.setConfigError = (sid) =>
      sid === "fresh-1" ? { code: -32002, message: "Session not found: fresh-1" } : undefined;

    const pending = router.handleInbound(msg("/mode plan"));
    await new Promise((r) => setTimeout(r, 0));
    // A replacement lands live and in state.json while /mode is still waiting.
    await backend.attachSession(chatId, "replacement-1", root);
    const existing = store.getSession(chatId)!;
    await store.upsertSession({ ...existing, sessionId: "replacement-1" });

    hold.resolve();
    await pending;
    expect(sent.at(-1)?.text).toBe("Mode set to: plan");
    expect(backend.getSessionInfo(chatId)?.sessionId).toBe("replacement-1");
    expect(store.getSession(chatId)?.sessionId).toBe("replacement-1");
    expect(store.getSession(chatId)?.mode).toBe("plan");
  });
});

describe("Wave 18 Windows cwd path normalization & store persistence", () => {
  it("normalizes Windows drive, URL-pathname, and UNC paths without breaking POSIX paths", () => {
    expect(normalizeAcpCwd("/C:/Users/example/repo/", "win32")).toBe("C:\\Users\\example\\repo");
    expect(normalizeAcpCwd("c:/Users/example/repo\\", "win32")).toBe("C:\\Users\\example\\repo");
    expect(normalizeAcpCwd("C:\\Users\\example\\repo\\", "win32")).toBe("C:\\Users\\example\\repo");
    expect(normalizeAcpCwd("/C:/", "win32")).toBe("C:\\");
    expect(normalizeAcpCwd("/c:", "win32")).toBe("C:\\");
    expect(normalizeAcpCwd("//server/share/folder/", "win32")).toBe("\\\\server\\share\\folder");
    expect(normalizeAcpCwd("//server/share/", "win32")).toBe("\\\\server\\share\\");

    // POSIX paths stay POSIX
    expect(normalizeAcpCwd("/home/alice/repo/", "linux")).toBe("/home/alice/repo");
    expect(normalizeAcpCwd("/", "linux")).toBe("/");
    expect(normalizeAcpCwd("/C/not-a-drive/", "linux")).toBe("/C/not-a-drive");

    // A trailing space is a legal POSIX directory name character: trimming it
    // would silently retarget a persisted cwd. Blank input still maps to "".
    expect(normalizeAcpCwd("/tmp/workspace ", "linux")).toBe("/tmp/workspace ");
    expect(isSameAcpCwd("/tmp/workspace ", "/tmp/workspace", "linux")).toBe(false);
    expect(normalizeAcpCwd("   ", "linux")).toBe("");
    expect(normalizeAcpCwd("", "win32")).toBe("");

    expect(isSameAcpCwd("/C:/Users/example/repo/", "c:\\users\\example\\repo", "win32")).toBe(true);
    expect(isSameAcpCwd("/home/alice/repo/", "/home/alice/repo", "linux")).toBe(true);
    expect(isSameAcpCwd("/home/Alice/repo", "/home/alice/repo", "linux")).toBe(false);

    expect(resolveCwdInput("/C:/Users/example/repo/", "E:\\Workspace", "win32")).toBe(
      "C:\\Users\\example\\repo",
    );
  });

  it("normalizes Windows cwd across executeTurn, attachSession, listSessions, and store persistence", async () => {
    const client = new HealingMockAcpClient();
    const defaultCwd =
      process.platform === "win32" ? "C:\\Users\\example\\repo" : "/home/alice/repo";
    const altCwd =
      process.platform === "win32" ? "/c:/Users/example/repo/" : "/home/alice/repo/";

    const backend = new AgyAgentBackend(
      makeConfig(createTempDir(), defaultCwd),
      { client },
    );

    const t1 = await backend.sendTurn({ chatId: "chat-cwd", cwd: defaultCwd, text: "one" });
    const t2 = await backend.sendTurn({ chatId: "chat-cwd", cwd: altCwd, text: "two" });
    // Equivalent normalized cwd must reuse the existing session instead of recreating it
    expect(t1.sessionId).toBe("fresh-1");
    expect(t2.sessionId).toBe("fresh-1");
    expect(client.sessionSeq).toBe(1);

    await backend.attachSession("chat-cwd", "sess-att", altCwd);
    expect(backend.getSessionInfo("chat-cwd")?.cwd).toBe(normalizeAcpCwd(defaultCwd));
    expect(client.calls).toContainEqual({
      method: "loadSession",
      args: ["sess-att", normalizeAcpCwd(defaultCwd)],
    });

    await backend.listSessions(altCwd);
    expect(client.calls).toContainEqual({
      method: "listSessions",
      args: [normalizeAcpCwd(defaultCwd)],
    });
  });

  it("normalizes listSessions output cwd and preserves store workspaces across reload", async () => {
    const dir = createTempDir();
    const store = new GatewayStore(dir);
    await store.load();
    const sampleCwd =
      process.platform === "win32" ? "/C:/Users/example/proj/" : "/home/alice/proj/";
    const expectedCwd = normalizeAcpCwd(sampleCwd);

    await store.setWorkspace("proj", sampleCwd);
    await store.upsertSession({
      chatId: "telegram::1",
      sessionId: "s-1",
      cwd: sampleCwd,
      approvalMode: "interactive",
      busyMode: "steer",
      createdAt: 1,
      updatedAt: 2,
    });

    const reloaded = new GatewayStore(dir);
    await reloaded.load();
    expect(reloaded.getWorkspace("proj")).toBe(expectedCwd);
    expect(reloaded.getSession("telegram::1")?.cwd).toBe(expectedCwd);
  });
});

describe("Wave 18 AgyAcpClient disconnect cleanup and plain JSON-RPC errors", () => {
  it("preserves code, message, and data for plain JSON-RPC errors in prompt and normalizes listSessions cwds", async () => {
    const client = new AgyAcpClient({
      agyBin: "agy",
      defaultCwd: process.platform === "win32" ? "/C:/Users/example/repo/" : "/tmp/workspace/",
      approvalMode: "auto",
    });

    const requests: Array<{ method: string; params: unknown }> = [];
    const internal = client as unknown as {
      proc: ChildProcess | null;
      connection: acp.ClientConnection | null;
      initResult: acp.InitializeResponse | null;
      sessionUsageById: Map<string, unknown>;
    };
    internal.proc = { exitCode: null, killed: false, kill: vi.fn(), once: vi.fn() } as unknown as ChildProcess;
    internal.initResult = {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: { sessionCapabilities: { list: {} } },
    } as acp.InitializeResponse;
    internal.connection = {
      agent: {
        request: vi.fn(async (method: string, params: unknown) => {
          requests.push({ method, params });
          if (method === acp.methods.agent.session.list) {
            return {
              sessions: [
                {
                  sessionId: "s-win",
                  cwd: process.platform === "win32" ? "/C:/Users/example/repo/" : "/home/alice/repo/",
                  title: "Win",
                },
              ],
            };
          }
          if (method === acp.methods.agent.session.prompt) {
            throw { code: -32002, message: "Session not found: s-win", data: { sessionId: "s-win" } };
          }
          return {};
        }),
        notify: vi.fn(async () => {}),
      },
      close: vi.fn(),
      closed: new Promise<void>(() => {}),
    } as unknown as acp.ClientConnection;

    const listed = await client.listSessions(
      process.platform === "win32" ? "c:/Users/example/repo" : "/home/alice/repo/",
    );
    expect(listed[0]?.cwd).toBe(
      process.platform === "win32" ? "C:\\Users\\example\\repo" : "/home/alice/repo",
    );

    let caught: unknown;
    try {
      await client.prompt("s-win", { text: "hello" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("Session not found: s-win");
    expect((caught as { code?: unknown }).code).toBe(-32002);
    expect(isStaleSessionError(caught)).toBe(true);
  });
});
