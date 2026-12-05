import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  NewSessionInfo,
  SessionConfigOption,
} from "../src/acp/client.js";
import { AgyAgentBackend, type AgyAcpClientLike } from "../src/acp/sessions.js";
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
  SessionInfo,
} from "../src/types.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-session-defaults-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function selectOption(
  id: string,
  values: string[],
  currentValue: string,
): SessionConfigOption {
  return {
    id,
    name: id,
    type: "select",
    currentValue,
    options: values.map((value) => ({ value, name: value })),
  };
}

/** Metadata where the server demonstrably advertises Hydrogen and medium. */
function supportedInfo(): Partial<NewSessionInfo> {
  return {
    models: {
      currentModelId: "gemini-4-neon",
      availableModels: [
        { modelId: "gemini-4-neon-high" },
        { modelId: "gemini-4-hydrogen-medium" },
      ],
    },
    modes: {
      currentModeId: "default",
      availableModes: [{ id: "default" }, { id: "plan" }],
    },
    configOptions: [
      selectOption("model", ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"], "gemini-4-neon"),
      selectOption("thought_level", ["low", "medium", "high", "xhigh"], "high"),
      selectOption("mode", ["default", "plan"], "default"),
    ],
  };
}

/** Metadata that lacks Hydrogen and medium entirely. */
function unsupportedInfo(): Partial<NewSessionInfo> {
  return {
    models: {
      currentModelId: "gemini-4-neon",
      availableModels: [{ modelId: "gemini-4-neon-high" }],
    },
    modes: { currentModeId: "default", availableModes: [{ id: "default" }] },
    configOptions: [
      selectOption("model", ["gemini-4-neon", "gemini-4-carbon"], "gemini-4-neon"),
      selectOption("thought_level", ["low", "high"], "high"),
      selectOption("mode", ["default"], "default"),
    ],
  };
}

/**
 * The real AGY shape when effort is not a separate writable option: the model
 * option only advertises composite slugs. `getAvailableBaseModels` therefore
 * contains the composite itself, not a bare `gemini-4-hydrogen` entry.
 */
function compositeOnlyInfo(
  composite = "gemini-4-hydrogen-medium",
): Partial<NewSessionInfo> {
  return {
    models: {
      currentModelId: "gemini-4-neon",
      availableModels: [{ modelId: "gemini-4-neon" }, { modelId: composite }],
    },
    modes: { currentModeId: "default", availableModes: [{ id: "default" }] },
    configOptions: [
      selectOption("model", ["gemini-4-neon", composite], "gemini-4-neon"),
      selectOption("mode", ["default"], "default"),
    ],
  };
}

/** Metadata for an already-restored conversation with its own selections. */
function observedInfo(): Partial<NewSessionInfo> {
  return {
    models: {
      currentModelId: "gemini-4-neon",
      availableModels: [{ modelId: "gemini-4-neon-high" }],
    },
    modes: { currentModeId: "plan", availableModes: [{ id: "default" }, { id: "plan" }] },
    configOptions: [
      selectOption("model", ["gemini-4-neon", "gemini-4-carbon"], "gemini-4-neon"),
      selectOption("thought_level", ["low", "medium", "high"], "high"),
      selectOption("mode", ["default", "plan"], "plan"),
    ],
  };
}

class DefaultsFixtureClient implements AgyAcpClientLike {
  sessionSeq = 0;
  calls: Array<{ method: string; args: unknown[] }> = [];
  newSessionInfo: Partial<NewSessionInfo> = supportedInfo();
  loadSessionInfo: Partial<NewSessionInfo> | void = observedInfo();
  returnConfigOptions = true;
  setConfigError?: (sessionId: string, configId: string, value: string) => unknown;
  /**
   * Lets a test simulate AGY accepting the call but reporting a different
   * current selection (or no updated options at all).
   */
  setConfigResultOverride?: (
    sessionId: string,
    configId: string,
    value: string,
    updated: SessionConfigOption[],
  ) => SessionConfigOption[] | void;
  promptHandler?: (
    sessionId: string,
    input: { text: string; attachments?: InboundAttachment[]; callbacks?: AgentTurnCallbacks },
  ) => Promise<AgentTurnResult>;
  catalog: ModelCatalogEntry[] = [
    { id: "gemini-4-neon", name: "Gemini 4 Neon" },
    { id: "gemini-4-carbon", name: "Gemini 4 Carbon" },
    { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
  ];
  /**
   * Mirrors the real client: base "models" are the values of the `model`
   * config option, which can be composite slugs such as
   * `gemini-4-hydrogen-medium` when AGY has no separate effort option.
   */
  baseModels: string[] = ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"];
  private readonly sessionOptions = new Map<string, SessionConfigOption[]>();

  async ensureStarted(): Promise<void> {}

  async stop(): Promise<void> {}

  async newSession(cwd: string): Promise<NewSessionInfo> {
    this.sessionSeq += 1;
    const sessionId = `fresh-${this.sessionSeq}`;
    this.calls.push({ method: "newSession", args: [cwd, sessionId] });
    const info: NewSessionInfo = {
      sessionId,
      ...structuredClone(this.newSessionInfo),
    };
    if (Array.isArray(info.configOptions)) {
      this.sessionOptions.set(sessionId, structuredClone(info.configOptions));
    }
    return info;
  }

  async loadSession(sessionId: string, cwd: string): Promise<Partial<NewSessionInfo> | void> {
    this.calls.push({ method: "loadSession", args: [sessionId, cwd] });
    if (!this.loadSessionInfo) {
      return;
    }
    const info = structuredClone(this.loadSessionInfo);
    if (Array.isArray(info.configOptions)) {
      this.sessionOptions.set(sessionId, structuredClone(info.configOptions));
    }
    return { sessionId, ...info };
  }

  async listSessions(cwd?: string): Promise<AcpSessionSummary[]> {
    this.calls.push({ method: "listSessions", args: [cwd] });
    return [];
  }

  async closeSession(sessionId: string): Promise<void> {
    this.calls.push({ method: "closeSession", args: [sessionId] });
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<SessionConfigOption[] | void> {
    this.calls.push({ method: "setConfigOption", args: [sessionId, configId, value] });
    const err = this.setConfigError?.(sessionId, configId, value);
    if (err !== undefined) {
      throw err;
    }
    const options = this.sessionOptions.get(sessionId) ?? [];
    const next = options.map((option) =>
      option.id === configId ? { ...option, currentValue: value } : option,
    );
    this.sessionOptions.set(sessionId, next);
    const overridden = this.setConfigResultOverride?.(
      sessionId,
      configId,
      value,
      structuredClone(next),
    );
    if (overridden !== undefined) {
      return overridden;
    }
    return this.returnConfigOptions ? structuredClone(next) : undefined;
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    this.calls.push({ method: "setMode", args: [sessionId, modeId] });
  }

  async prompt(
    sessionId: string,
    input: { text: string; attachments?: InboundAttachment[]; callbacks?: AgentTurnCallbacks },
  ): Promise<AgentTurnResult> {
    this.calls.push({ method: "prompt", args: [sessionId, input.text] });
    if (this.promptHandler) {
      return this.promptHandler(sessionId, input);
    }
    return { sessionId, text: `ok:${input.text}`, stopReason: "end_turn" };
  }

  async cancel(sessionId: string): Promise<void> {
    this.calls.push({ method: "cancel", args: [sessionId] });
  }

  getAvailableModels(): string[] {
    return ["gemini-4-neon-high", "gemini-4-hydrogen-medium"];
  }

  getAvailableBaseModels(): string[] {
    return [...this.baseModels];
  }

  getAvailableEfforts(): string[] {
    return ["low", "medium", "high", "xhigh"];
  }

  getAvailableModes(): string[] {
    return ["default", "plan"];
  }

  getModelCatalog(): ModelCatalogEntry[] {
    return [...this.catalog];
  }
}

function makeConfig(
  dataDir: string,
  cwd: string,
  extra: Record<string, string> = {},
): GatewayConfig {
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

function makeHarness(root: string, extra: Record<string, string> = {}) {
  const dataDir = path.join(root, "data");
  const client = new DefaultsFixtureClient();
  const config = makeConfig(dataDir, root, extra);
  const backend = new AgyAgentBackend(config, { client });
  const store = new GatewayStore(dataDir);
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
  const router = new GatewayRouter({
    config,
    channel,
    backend,
    store,
    scheduler: new LoopScheduler({ store, channel }),
    quotaFetcher: async () => ({ available: false, fetchedAt: Date.now(), groups: [] }),
  });
  const chatId = "telegram::chat-defaults";
  const send = async (text: string) => {
    await router.handleInbound(
      {
        id: `in-${Math.random()}`,
        channel: "telegram",
        chatId,
        senderId: "u1",
        isGroup: false,
        text,
        attachments: [],
        timestamp: Date.now(),
      } as InboundMessage,
    );
  };
  const status = async () => {
    await send("/status");
    return sent.at(-1)?.text ?? "";
  };
  const configSets = () => client.calls.filter((call) => call.method === "setConfigOption");
  return { client, config, backend, store, router, sent, chatId, send, status, configSets, load: () => store.load() };
}

describe("AGY session defaults: capability-driven selection", () => {
  it("keeps the first reply usable when AGY rejects an advertised preference", async () => {
    const ctx = makeHarness(createTempDir());
    await ctx.load();
    ctx.client.setConfigError = (_id, key) => key === "thought_level"
      ? Object.assign(new Error("Invalid params"), { code: -32602 })
      : undefined;

    await ctx.send("hello");

    expect(ctx.client.calls).toContainEqual({ method: "closeSession", args: ["fresh-1"] });
    expect(ctx.store.getSession(ctx.chatId)?.sessionId).toBe("fresh-2");
    expect(await ctx.status()).toContain("Model: gemini-4-neon | Effort: high");
  });

  it("falls back once when the advertised preference hits a stale session id", async () => {
    const ctx = makeHarness(createTempDir());
    await ctx.load();
    ctx.client.newSessionInfo = supportedInfo();
    ctx.client.setConfigError = (sessionId, key) =>
      sessionId === "fresh-1" && key === "thought_level"
        ? { code: -32002, message: "Session not found: fresh-1" }
        : undefined;

    await ctx.send("hello");

    expect(ctx.client.calls.filter((call) => call.method === "newSession")).toHaveLength(2);
    expect(ctx.client.calls.filter((call) => call.method === "closeSession")).toEqual([
      { method: "closeSession", args: ["fresh-1"] },
    ]);
    expect(ctx.backend.getSessionInfo(ctx.chatId)?.sessionId).toBe("fresh-2");
    expect(ctx.client.calls).toContainEqual({ method: "prompt", args: ["fresh-2", "hello"] });
    const text = await ctx.status();
    expect(text).toContain("Model: gemini-4-neon | Effort: high");
  });

  it("falls back once when the advertised preference hits an internal error", async () => {
    const ctx = makeHarness(createTempDir());
    await ctx.load();
    ctx.client.newSessionInfo = supportedInfo();
    ctx.client.setConfigError = (sessionId, key) =>
      sessionId === "fresh-1" && key === "model"
        ? { code: -32603, message: "Internal error" }
        : undefined;

    await ctx.send("hello");

    expect(ctx.client.calls.filter((call) => call.method === "newSession")).toHaveLength(2);
    expect(ctx.client.calls).toContainEqual({ method: "closeSession", args: ["fresh-1"] });
    expect(ctx.backend.getSessionInfo(ctx.chatId)?.sessionId).toBe("fresh-2");
    expect(ctx.client.calls).toContainEqual({ method: "prompt", args: ["fresh-2", "hello"] });
    // The rebuilt session pushes no preference at all.
    expect(ctx.configSets().filter((call) => call.args[0] === "fresh-2")).toHaveLength(0);
  });

  it("never swallows an explicit deployment setting failure", async () => {
    const ctx = makeHarness(createTempDir(), { DEFAULT_MODEL: "gemini-4-carbon" });
    await ctx.load();
    ctx.client.newSessionInfo = supportedInfo();
    ctx.client.setConfigError = (sessionId, key) =>
      sessionId === "fresh-1" && key === "model"
        ? { code: -32602, message: "Invalid params" }
        : undefined;

    await ctx.send("hello");

    expect(ctx.client.calls.filter((call) => call.method === "newSession")).toHaveLength(1);
    expect(ctx.client.calls.some((call) => call.method === "closeSession")).toBe(false);
    expect(ctx.sent.at(-1)?.text).toContain("Error:");
    expect(ctx.sent.at(-1)?.text).toContain("Invalid params");
  });

  it("selects Hydrogen and medium before the first prompt only when both are advertised", async () => {
    const root = createTempDir();
    const ctx = makeHarness(root);
    await ctx.load();
    ctx.client.newSessionInfo = supportedInfo();

    await ctx.send("hello");

    expect(ctx.configSets()).toEqual([
      { method: "setConfigOption", args: ["fresh-1", "model", "gemini-4-hydrogen"] },
      { method: "setConfigOption", args: ["fresh-1", "thought_level", "medium"] },
    ]);
    const promptIndex = ctx.client.calls.findIndex((call) => call.method === "prompt");
    const lastSetIndex = ctx.client.calls.findLastIndex((call) => call.method === "setConfigOption");
    expect(promptIndex).toBeGreaterThan(lastSetIndex);

    // A preference must not be written into the persisted override record.
    expect(ctx.store.getSession(ctx.chatId)?.model).toBeUndefined();
    expect(ctx.store.getSession(ctx.chatId)?.effort).toBeUndefined();

    const text = await ctx.status();
    expect(text).toContain("Model: gemini-4-hydrogen");
    expect(text).toContain("Effort: medium");
    expect(text).not.toContain("preferred");
    expect(text).not.toContain("Model: default");
  });

  it("sends the advertised composite model without inventing an effort option", async () => {
    const root = createTempDir();
    const ctx = makeHarness(root);
    await ctx.load();
    ctx.client.newSessionInfo = {
      models: {
        currentModelId: "gemini-4-neon",
        availableModels: [{ modelId: "gemini-4-hydrogen-medium" }],
      },
      modes: { currentModeId: "default", availableModes: [{ id: "default" }] },
      configOptions: [
        selectOption(
          "model",
          ["gemini-4-neon", "gemini-4-hydrogen-medium"],
          "gemini-4-neon",
        ),
      ],
    };
    // Real catalog shape: the composite slug is the only Hydrogen entry.
    ctx.client.baseModels = ["gemini-4-neon", "gemini-4-hydrogen-medium"];

    await ctx.send("hello");
    expect(ctx.configSets()).toEqual([
      { method: "setConfigOption", args: ["fresh-1", "model", "gemini-4-hydrogen-medium"] },
    ]);
    const text = await ctx.status();
    expect(text).toContain("Model: gemini-4-hydrogen | Effort: medium");
  });

  it("records the effort encoded in a composite request as requested, not inherited, when AGY echoes nothing", async () => {
    const ctx = makeHarness(createTempDir());
    await ctx.load();
    ctx.client.newSessionInfo = compositeOnlyInfo();
    ctx.client.baseModels = ["gemini-4-neon", "gemini-4-hydrogen-medium"];
    ctx.client.returnConfigOptions = false;

    await ctx.send("hello");

    expect(ctx.configSets()).toEqual([
      { method: "setConfigOption", args: ["fresh-1", "model", "gemini-4-hydrogen-medium"] },
    ]);
    const text = await ctx.status();
    expect(text).toContain("Model: gemini-4-hydrogen (preferred; not yet reported)");
    expect(text).toContain("Effort: medium (preferred; not yet reported)");
    expect(text).not.toContain("Effort: AGY default");
  });

  it("shows Hydrogen/medium when AGY echoes the composite currentValue", async () => {
    const ctx = makeHarness(createTempDir());
    await ctx.load();
    ctx.client.newSessionInfo = compositeOnlyInfo();
    ctx.client.baseModels = ["gemini-4-neon", "gemini-4-hydrogen-medium"];

    await ctx.send("hello");

    expect(ctx.configSets()).toEqual([
      { method: "setConfigOption", args: ["fresh-1", "model", "gemini-4-hydrogen-medium"] },
    ]);
    const text = await ctx.status();
    expect(text).toContain("Model: gemini-4-hydrogen | Effort: medium");
  });

  it("reports AGY's actually selected level instead of pretending the composite request applied", async () => {
    const ctx = makeHarness(createTempDir());
    await ctx.load();
    ctx.client.newSessionInfo = compositeOnlyInfo();
    ctx.client.baseModels = ["gemini-4-neon", "gemini-4-hydrogen-medium"];
    ctx.client.setConfigResultOverride = (_sessionId, configId, _value, updated) => {
      if (configId !== "model") {
        return undefined;
      }
      return [
        selectOption(
          "model",
          ["gemini-4-neon", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-high"],
          "gemini-4-hydrogen-high",
        ),
        ...updated.filter((option) => option.id !== "model"),
      ];
    };

    await ctx.send("hello");

    const text = await ctx.status();
    expect(text).toContain("Model: gemini-4-hydrogen | Effort: high");
    expect(text).not.toContain("Effort: medium");
  });

  it("reports AGY's unrelated model report and does not claim the requested effort", async () => {
    const ctx = makeHarness(createTempDir());
    await ctx.load();
    ctx.client.newSessionInfo = compositeOnlyInfo();
    ctx.client.baseModels = ["gemini-4-neon", "gemini-4-hydrogen-medium"];
    ctx.client.setConfigResultOverride = (_sessionId, configId, _value, updated) => {
      if (configId !== "model") {
        return undefined;
      }
      return [
        selectOption("model", ["gemini-4-neon", "gemini-4-hydrogen-medium"], "gemini-4-neon"),
        ...updated.filter((option) => option.id !== "model"),
      ];
    };

    await ctx.send("hello");

    const text = await ctx.status();
    expect(text).toContain("Model: gemini-4-neon");
    expect(text).not.toContain("gemini-4-hydrogen");
    expect(text).not.toContain("Effort: medium");
    expect(text).toContain("Effort: AGY default (inherited");
  });

  it("does not force a partial or absent catalog; it keeps AGY's selections", async () => {
    const root = createTempDir();
    const ctx = makeHarness(root);
    await ctx.load();
    ctx.client.newSessionInfo = unsupportedInfo();

    await ctx.send("hello");
    expect(ctx.configSets()).toHaveLength(0);
    const text = await ctx.status();
    expect(text).toContain("Model: gemini-4-neon");
    expect(text).toContain("Effort: high");
    expect(text).not.toContain("hydrogen");

    // Absent metadata proves nothing, so the gateway must not guess either.
    const root2 = createTempDir();
    const ctx2 = makeHarness(root2);
    await ctx2.load();
    ctx2.client.newSessionInfo = {};
    await ctx2.send("hello");
    expect(ctx2.configSets()).toHaveLength(0);
    const text2 = await ctx2.status();
    expect(text2).not.toContain("gemini-4-hydrogen");
    expect(text2).toContain("not yet reported");
  });

  it("lets explicit deployment model/effort win over the built-in preference", async () => {
    const root = createTempDir();
    const ctx = makeHarness(root, {
      DEFAULT_MODEL: "gemini-4-carbon",
      DEFAULT_EFFORT: "high",
    });
    await ctx.load();
    ctx.client.newSessionInfo = supportedInfo();

    await ctx.send("hello");

    expect(ctx.configSets()).toEqual([
      { method: "setConfigOption", args: ["fresh-1", "model", "gemini-4-carbon"] },
      { method: "setConfigOption", args: ["fresh-1", "thought_level", "high"] },
    ]);
    const text = await ctx.status();
    expect(text).toContain("Model: gemini-4-carbon");
    expect(text).not.toContain("hydrogen");
  });

  it("does not persist deployment defaults; a hot reload to blank re-enables the preference", async () => {
    const root = createTempDir();
    const ctx = makeHarness(root, {
      DEFAULT_MODEL: "gemini-4-carbon",
      DEFAULT_EFFORT: "high",
    });
    await ctx.load();
    ctx.client.newSessionInfo = supportedInfo();

    await ctx.send("hello");
    expect(ctx.configSets()).toEqual([
      { method: "setConfigOption", args: ["fresh-1", "model", "gemini-4-carbon"] },
      { method: "setConfigOption", args: ["fresh-1", "thought_level", "high"] },
    ]);
    // Deployment values are not a chat choice: neither the persisted record nor
    // the in-memory SessionInfo may hold them.
    expect(ctx.store.getSession(ctx.chatId)?.model).toBeUndefined();
    expect(ctx.store.getSession(ctx.chatId)?.effort).toBeUndefined();
    expect(ctx.backend.getSessionInfo(ctx.chatId)?.model).toBeUndefined();
    expect(ctx.backend.getSessionInfo(ctx.chatId)?.effort).toBeUndefined();

    // Simulate the shared-config hot reload (.env now blank).
    ctx.config.defaultModel = undefined;
    ctx.config.defaultEffort = undefined;

    await ctx.send("/new");
    await ctx.send("hello");

    expect(
      ctx.configSets().filter((call) => call.args[0] === "fresh-2").map((call) => call.args),
    ).toEqual([
      ["fresh-2", "model", "gemini-4-hydrogen"],
      ["fresh-2", "thought_level", "medium"],
    ]);
    const text = await ctx.status();
    expect(text).toContain("Model: gemini-4-hydrogen");
    expect(text).not.toContain("gemini-4-carbon");
  });

  it("stops sending the old deployment default after a hot reload to agy", async () => {
    const ctx = makeHarness(createTempDir(), {
      DEFAULT_MODEL: "gemini-4-carbon",
      DEFAULT_EFFORT: "high",
    });
    await ctx.load();
    ctx.client.newSessionInfo = supportedInfo();
    await ctx.send("hello");

    ctx.config.defaultModel = undefined;
    ctx.config.defaultEffort = undefined;
    ctx.config.defaultModelInherit = true;
    ctx.config.defaultEffortInherit = true;

    await ctx.send("/new");
    await ctx.send("hello");

    expect(ctx.configSets().filter((call) => call.args[0] === "fresh-2")).toHaveLength(0);
    const text = await ctx.status();
    expect(text).toContain("Model: gemini-4-neon");
    expect(text).toContain("Effort: high");
    expect(text).not.toContain("gemini-4-carbon");
    expect(text).not.toContain("gemini-4-hydrogen");
  });

  it("keeps an existing manual /model override after a hot reload", async () => {
    const ctx = makeHarness(createTempDir());
    await ctx.load();
    ctx.client.newSessionInfo = supportedInfo();
    await ctx.send("/model gemini-4-neon");
    await ctx.send("hello");

    ctx.config.defaultModel = "gemini-4-carbon";
    ctx.config.defaultEffort = "high";
    await ctx.send("/new");
    await ctx.send("hello");

    const fresh2Sets = ctx.configSets().filter((call) => call.args[0] === "fresh-2");
    expect(
      fresh2Sets.filter((call) => call.args[1] === "model").map((call) => call.args),
    ).toEqual([["fresh-2", "model", "gemini-4-neon"]]);
    expect(fresh2Sets.some((call) => call.args[2] === "gemini-4-carbon")).toBe(false);
    // `/new` drops the persisted record, but the live backend keeps the manual
    // model and re-applies it to the next session.
    expect(ctx.backend.getSessionInfo(ctx.chatId)?.model).toBe("gemini-4-neon");
  });

  it("suppresses the whole built-in pair when only DEFAULT_EFFORT=agy is set", async () => {
    const ctx = makeHarness(createTempDir(), { DEFAULT_EFFORT: "agy" });
    await ctx.load();
    ctx.client.newSessionInfo = supportedInfo();

    await ctx.send("hello");

    // There is no independent writable effort option to inherit alone, so no
    // half-pair (Hydrogen without medium) is pushed either.
    expect(ctx.configSets()).toHaveLength(0);
    const text = await ctx.status();
    expect(text).toContain("Model: gemini-4-neon");
    expect(text).toContain("Effort: high");
    expect(text).not.toContain("gemini-4-hydrogen");
  });

  it("inherits AGY when DEFAULT_MODEL=agy, suppressing the built-in preference", async () => {
    const root = createTempDir();
    const ctx = makeHarness(root, { DEFAULT_MODEL: "agy" });
    expect(ctx.config.defaultModel).toBeUndefined();
    expect(ctx.config.defaultModelInherit).toBe(true);
    await ctx.load();

    // Before any session: inherited, never a guessed preference.
    const before = await ctx.status();
    expect(ctx.client.calls).toHaveLength(0);
    expect(before).toContain("AGY default (inherited; not yet reported)");
    expect(before).not.toContain("preferred");

    ctx.client.newSessionInfo = supportedInfo();
    await ctx.send("hello");
    expect(ctx.configSets()).toHaveLength(0);
    const after = await ctx.status();
    expect(after).toContain("Model: gemini-4-neon");
    expect(after).toContain("Effort: high");
    expect(after).not.toContain("gemini-4-hydrogen");
    expect(ctx.store.getSession(ctx.chatId)?.model).toBeUndefined();
  });

  it("inherits AGY effort when DEFAULT_EFFORT=agy and honors an explicit model", async () => {
    const root = createTempDir();
    const ctx = makeHarness(root, {
      DEFAULT_MODEL: "gemini-4-carbon",
      DEFAULT_EFFORT: "agy",
    });
    expect(ctx.config.defaultEffort).toBeUndefined();
    expect(ctx.config.defaultEffortInherit).toBe(true);
    await ctx.load();
    ctx.client.newSessionInfo = supportedInfo();

    await ctx.send("hello");
    expect(ctx.configSets()).toEqual([
      { method: "setConfigOption", args: ["fresh-1", "model", "gemini-4-carbon"] },
    ]);
    const text = await ctx.status();
    expect(text).toContain("Model: gemini-4-carbon");
    // The effort line is AGY's reported value, not a gateway-requested medium.
    expect(text).toContain("Effort: high");
    expect(text).not.toContain("medium");
  });

  it("uses an explicit chat /model choice instead of the built-in preference", async () => {
    const root = createTempDir();
    const ctx = makeHarness(root);
    await ctx.load();
    ctx.client.newSessionInfo = supportedInfo();

    // Saved before any live session exists, then applied when one is created.
    await ctx.send("/model gemini-4-carbon");
    await ctx.send("hello");

    expect(ctx.configSets()).toEqual([
      { method: "setConfigOption", args: ["fresh-1", "model", "gemini-4-carbon"] },
    ]);
    const text = await ctx.status();
    expect(text).toContain("Model: gemini-4-carbon");
    expect(text).not.toContain("gemini-4-hydrogen");
  });

  it("replays explicit settings on stale recovery but never pushes an inherited mode", async () => {
    const root = createTempDir();
    const ctx = makeHarness(root);
    await ctx.load();
    ctx.client.newSessionInfo = supportedInfo();
    await ctx.send("/mode plan");

    let prompts = 0;
    ctx.client.promptHandler = async (sessionId, input) => {
      prompts += 1;
      if (prompts === 1) {
        throw { code: -32002, message: "Session not found: fresh-1" };
      }
      return { sessionId, text: `ok:${input.text}`, stopReason: "end_turn" };
    };

    await ctx.send("hello");
    expect(ctx.backend.getSessionInfo(ctx.chatId)?.sessionId).toBe("fresh-2");
    // The explicit mode is replayed; mode was never automatically selected.
    expect(
      ctx.configSets().filter((call) => call.args[1] === "mode").map((call) => call.args),
    ).toEqual([
      ["fresh-1", "mode", "plan"],
      ["fresh-2", "mode", "plan"],
    ]);
    expect(ctx.backend.getApprovalMode(ctx.chatId)).toBe("interactive");
  });

  it("reports AGY's actual mode without touching the approval policy", async () => {
    const root = createTempDir();
    const ctx = makeHarness(root);
    await ctx.load();
    ctx.client.newSessionInfo = {
      ...supportedInfo(),
      modes: { currentModeId: "plan", availableModes: [{ id: "default" }, { id: "plan" }] },
      configOptions: [
        selectOption("model", ["gemini-4-neon", "gemini-4-hydrogen"], "gemini-4-hydrogen"),
        selectOption("thought_level", ["low", "medium"], "medium"),
        selectOption("mode", ["default", "plan"], "plan"),
      ],
    };

    await ctx.send("hello");
    // Mode is inherited from AGY, not pushed by the gateway.
    expect(ctx.configSets().filter((call) => call.args[1] === "mode")).toHaveLength(0);
    expect(ctx.backend.getApprovalMode(ctx.chatId)).toBe("interactive");

    const text = await ctx.status();
    expect(text).toContain("Mode: plan");
    expect(text).toContain("Approvals: interactive");
  });
});

describe("AGY session defaults: new vs loaded sessions", () => {
  it.each(["new", "reset"])("opts a legacy record into deployment defaults with /%s --defaults", async (command) => {
    const root = createTempDir();
    const ctx = makeHarness(root, { DEFAULT_MODEL: "gemini-4-carbon", DEFAULT_EFFORT: "high" });
    await ctx.load();
    const record: SessionInfo = {
      chatId: ctx.chatId, sessionId: "persisted-1", cwd: root,
      model: "gemini-4-neon", effort: "low", mode: "plan",
      approvalMode: "auto", busyMode: "queue", title: "Legacy title",
      channelGroup: "telegram", onboarded: true, promptInjected: true, createdAt: 1, updatedAt: 2,
    };
    await ctx.store.upsertSession(record);
    await ctx.send("/resume persisted-1");
    expect(ctx.store.getSession(ctx.chatId)).toMatchObject({ model: record.model, effort: record.effort });
    expect(ctx.configSets()).toHaveLength(0);
    await ctx.send("/model gemini-4-neon");
    await ctx.send("/effort low");
    const setsBeforeReset = ctx.configSets().length;

    await ctx.send(`/${command} --defaults`);

    expect(ctx.configSets()).toHaveLength(setsBeforeReset);
    expect(ctx.backend.getSessionInfo(ctx.chatId)?.sessionId).toBe("");
    expect(ctx.backend.getSessionInfo(ctx.chatId)?.model).toBeUndefined();
    expect(ctx.backend.getSessionInfo(ctx.chatId)?.effort).toBeUndefined();
    expect(ctx.store.getSession(ctx.chatId)?.model).toBeUndefined();
    expect(ctx.store.getSession(ctx.chatId)?.effort).toBeUndefined();
    expect(ctx.store.getSession(ctx.chatId)).toMatchObject({
      chatId: record.chatId, cwd: record.cwd, mode: record.mode, approvalMode: record.approvalMode,
      busyMode: record.busyMode, title: record.title, channelGroup: record.channelGroup,
      onboarded: true, createdAt: 1, sessionId: "", promptInjected: false,
    });
    await ctx.send("hello again");
    expect(ctx.configSets().filter((call) => call.args[0] === "fresh-1").map((call) => call.args)).toEqual([
      ["fresh-1", "model", "gemini-4-carbon"],
      ["fresh-1", "thought_level", "high"],
    ]);
  });

  it("reserves only the complete --defaults argument and keeps other titles unchanged", async () => {
    const ctx = makeHarness(createTempDir());
    await ctx.load();
    await ctx.send("/model gemini-4-neon");
    await ctx.send("/effort low");
    await ctx.send("/new --defaults old title");
    expect(ctx.store.getSession(ctx.chatId)).toMatchObject({
      title: "[telegram] --defaults old title", model: "gemini-4-neon", effort: "low",
    });
    await ctx.send("/new --help");
    expect(ctx.sent.at(-1)?.text).toContain("/new --defaults");
    expect(ctx.sent.at(-1)?.text).toContain("fresh session");
    expect(ctx.sent.at(-1)?.text).toContain("deployment model/effort defaults");
  });

  it("never applies automatic defaults to a loaded session and reports its current metadata", async () => {
    const root = createTempDir();
    const ctx = makeHarness(root, { DEFAULT_MODEL: "gemini-4-carbon" });
    await ctx.load();
    ctx.client.loadSessionInfo = observedInfo();

    await ctx.send("/resume attached-1");
    expect(ctx.configSets()).toHaveLength(0);
    expect(ctx.client.calls).toContainEqual({
      method: "loadSession",
      args: ["attached-1", ctx.store.getSession(ctx.chatId)?.cwd],
    });

    const text = await ctx.status();
    expect(text).toContain("Model: gemini-4-neon");
    expect(text).toContain("Effort: high");
    expect(text).toContain("Mode: plan");
    expect(text).not.toContain("gemini-4-carbon");
  });

  it.each([
    { current: "gemini-4-carbon-medium", advertised: ["gemini-4-carbon-medium"], cached: ["gemini-4-neon"], expected: "Model: gemini-4-carbon | Effort: medium" },
    { current: "gpt-oss-120b-medium", advertised: ["gpt-oss-120b-medium"], cached: ["gpt-oss-120b"], expected: "Model: gpt-oss-120b-medium" },
    { current: "gpt-oss-120b-medium", advertised: ["gpt-oss-120b", "gpt-oss-120b-medium"], cached: ["gemini-4-neon"], expected: "Model: gpt-oss-120b | Effort: medium" },
  ])("reports loaded model $current using current response evidence", async ({ current, advertised, cached, expected }) => {
    const root = createTempDir();
    const ctx = makeHarness(root);
    await ctx.load();
    ctx.client.baseModels = cached;
    ctx.client.loadSessionInfo = {
      models: { currentModelId: current, availableModels: advertised.map((modelId) => ({ modelId })) },
      configOptions: [selectOption("model", advertised, current)],
    };

    await ctx.send("/resume attached-1");

    expect(ctx.configSets()).toHaveLength(0);
    expect(await ctx.status()).toContain(expected);
  });

  it("shows a loaded composite currentValue as Hydrogen/medium without pushing defaults", async () => {
    const root = createTempDir();
    const ctx = makeHarness(root);
    await ctx.load();
    ctx.client.baseModels = ["gemini-4-neon", "gemini-4-hydrogen-medium"];
    ctx.client.loadSessionInfo = {
      models: {
        currentModelId: "gemini-4-hydrogen-medium",
        availableModels: [
          { modelId: "gemini-4-neon" },
          { modelId: "gemini-4-hydrogen-medium" },
        ],
      },
      modes: { currentModeId: "default", availableModes: [{ id: "default" }] },
      configOptions: [
        selectOption(
          "model",
          ["gemini-4-neon", "gemini-4-hydrogen-medium"],
          "gemini-4-hydrogen-medium",
        ),
        selectOption("mode", ["default"], "default"),
      ],
    };

    await ctx.send("/resume attached-1");

    expect(ctx.configSets()).toHaveLength(0);
    const text = await ctx.status();
    expect(text).toContain("Model: gemini-4-hydrogen | Effort: medium");
  });

  it("loads a persisted session during a turn without applying the built-in preference", async () => {
    const root = createTempDir();
    const ctx = makeHarness(root);
    await ctx.load();
    ctx.client.loadSessionInfo = observedInfo();
    const record: SessionInfo = {
      chatId: ctx.chatId,
      sessionId: "persisted-1",
      cwd: root,
      approvalMode: "interactive",
      busyMode: "steer",
      createdAt: 1,
      updatedAt: 2,
    };
    await ctx.store.upsertSession(record);

    await ctx.send("hello");

    expect(ctx.client.calls).toContainEqual({
      method: "loadSession",
      args: ["persisted-1", root],
    });
    expect(ctx.configSets()).toHaveLength(0);
    const text = await ctx.status();
    expect(text).toContain("Model: gemini-4-neon");
    expect(text).toContain("Mode: plan");
  });

  it("drops stale reported values when a live config apply finds the session gone", async () => {
    const root = createTempDir();
    const ctx = makeHarness(root);
    await ctx.load();
    ctx.client.newSessionInfo = unsupportedInfo();

    await ctx.send("hello");
    expect((await ctx.status())).toContain("Model: gemini-4-neon");

    ctx.client.setConfigError = (sessionId) =>
      sessionId === "fresh-1"
        ? { code: -32002, message: "Session not found: fresh-1" }
        : undefined;
    await ctx.send("/model gemini-4-hydrogen");
    expect(ctx.backend.getSessionInfo(ctx.chatId)?.sessionId).toBe("");

    const text = await ctx.status();
    // The dead session's report must not survive as an effective value.
    expect(text).not.toContain("Mode: default");
    expect(text).not.toContain("Model: gemini-4-neon");
    expect(text).toContain("(configured; not yet reported)");
  });

  it("clears reported values on reset so stale metadata is never shown", async () => {
    const root = createTempDir();
    const ctx = makeHarness(root);
    await ctx.load();
    ctx.client.newSessionInfo = unsupportedInfo();

    await ctx.send("hello");
    expect((await ctx.status())).toContain("Model: gemini-4-neon");

    await ctx.send("/new");
    const text = await ctx.status();
    expect(text).toContain("preferred");
    expect(text).toContain("gemini-4-hydrogen");
    expect(text).not.toContain("gemini-4-neon");
  });
});

describe("AGY session defaults: /status truthfulness", () => {
  it("labels the built-in preference as preferred before any ACP session exists", async () => {
    const root = createTempDir();
    const ctx = makeHarness(root);
    await ctx.load();

    const text = await ctx.status();
    expect(ctx.client.calls).toHaveLength(0);
    expect(text).toContain("Model: gemini-4-hydrogen (preferred;");
    expect(text).toContain("Effort: medium (preferred;");
    expect(text).toContain("Mode: AGY default (inherited;");
    expect(text).not.toContain("Model: default");
  });

  it("labels a requested preference as not yet reported when AGY returns no current values", async () => {
    const root = createTempDir();
    const ctx = makeHarness(root);
    await ctx.load();
    ctx.client.newSessionInfo = supportedInfo();
    ctx.client.returnConfigOptions = false;

    await ctx.send("hello");
    expect(ctx.configSets()).toHaveLength(2);
    const text = await ctx.status();
    expect(text).toContain("Model: gemini-4-hydrogen (preferred; not yet reported)");
    expect(text).toContain("Effort: medium (preferred; not yet reported)");
    expect(text).not.toContain("Model: default");
  });

  it("labels unknown live metadata as not yet reported instead of an effective value", async () => {
    const root = createTempDir();
    const ctx = makeHarness(root);
    await ctx.load();
    ctx.client.newSessionInfo = {};

    await ctx.send("hello");
    const text = await ctx.status();
    expect(text).toContain("Model: AGY default (inherited; not yet reported)");
    expect(text).toContain("not yet reported");
  });
});
