import { afterEach, describe, expect, it, vi } from "vitest";
import { AgyAcpClient, type NewSessionInfo, type SessionConfigOption } from "../src/acp/client.js";
import {
  AgyAgentBackend,
  readReportedSelection,
  resolveModelSelection,
  type AgyAcpClientLike,
} from "../src/acp/sessions.js";
import type { GatewayConfig } from "../src/config.js";
import { handleSessionCommand } from "../src/gateway/commands/session.js";
import type { RouterCommandContext } from "../src/gateway/commands/system.js";
import type {
  AcpSessionSummary,
  AgentTurnResult,
  ModelCatalogEntry,
  SessionInfo,
} from "../src/types.js";

function makeConfig(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  return {
    allowedSenders: new Set(["u1"]),
    allowGroups: false,
    groupMentionPatterns: ["@agy"],
    agyBin: "agy",
    defaultCwd: "/tmp/workspace",
    approvalMode: "interactive",
    healthEnabled: false,
    healthHost: "127.0.0.1",
    healthPort: 18790,
    photon: {
      projectId: "proj",
      projectSecret: "sec",
      readReceipts: true,
      reactions: true,
    },
    quotaWarnThreshold: 15,
    dataDir: "/tmp/data",
    logLevel: "info",
    ...overrides,
  };
}

/** Real agy 1.6.0 8-model session/new payload shape. */
const AGY_160_CATALOG: ModelCatalogEntry[] = [
  { id: "gemini-4-neon", name: "Gemini Neon", efforts: ["high", "xhigh", "medium", "low"] },
  { id: "gemini-4-carbon", name: "Gemini Carbon", efforts: ["medium", "high", "low"] },
  { id: "gemini-helium", name: "Gemini Helium", efforts: ["high", "xhigh", "medium", "low"] },
  { id: "gemini-4-hydrogen", name: "Gemini Hydrogen", efforts: ["high", "xhigh", "medium", "low"] },
  { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", efforts: [] },
  { id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)", efforts: [] },
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", efforts: ["low", "medium", "high"] },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", efforts: ["low", "medium", "high"] },
];

const AGY_160_AVAILABLE_MODELS = [
  "gemini-4-neon-high",
  "gemini-4-neon-xhigh",
  "gemini-4-neon-medium",
  "gemini-4-neon-low",
  "gemini-4-carbon-medium",
  "gemini-4-carbon-high",
  "gemini-4-carbon-low",
  "gemini-helium-high",
  "gemini-helium-xhigh",
  "gemini-helium-medium",
  "gemini-helium-low",
  "gemini-4-hydrogen-high",
  "gemini-4-hydrogen-xhigh",
  "gemini-4-hydrogen-medium",
  "gemini-4-hydrogen-low",
  "gemini-pro-orchestrator-neon",
  "gemini-pro-orchestrator",
  "claude-opus-5-5-low",
  "claude-opus-5-5-medium",
  "claude-opus-5-5-high",
  "claude-sonnet-5-5-low",
  "claude-sonnet-5-5-medium",
  "claude-sonnet-5-5-high",
];

function agy160SessionInfo(sessionId = "probe-1"): NewSessionInfo {
  return {
    sessionId,
    models: {
      currentModelId: "gemini-4-hydrogen-medium",
      availableModels: AGY_160_AVAILABLE_MODELS.map((modelId) => ({ modelId })),
    },
    configOptions: [
      {
        id: "model",
        name: "Model",
        type: "select",
        currentValue: "gemini-4-hydrogen",
        options: AGY_160_CATALOG.map((entry) => ({ value: entry.id, name: entry.name })),
      },
      {
        id: "thought_level",
        name: "Effort",
        type: "select",
        currentValue: "medium",
        options: ["low", "medium", "high", "xhigh"].map((v) => ({ value: v, name: v })),
      },
    ],
  };
}

class StubClient implements AgyAcpClientLike {
  catalog: ModelCatalogEntry[] = [];
  availableModels: string[] = [];
  baseModels: string[] = [];
  efforts: string[] = ["low", "medium", "high", "xhigh"];
  setConfigError?: (sessionId: string, configId: string, value: string) => unknown;
  calls: Array<{ method: string; args: unknown[] }> = [];

  async ensureStarted(): Promise<void> {}
  async stop(): Promise<void> {}
  async newSession(cwd: string): Promise<NewSessionInfo> {
    this.calls.push({ method: "newSession", args: [cwd] });
    return { sessionId: "sess-1" };
  }
  async loadSession(sessionId: string, cwd: string): Promise<void> {
    this.calls.push({ method: "loadSession", args: [sessionId, cwd] });
  }
  async listSessions(): Promise<AcpSessionSummary[]> {
    return [];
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
  }
  async setMode(): Promise<void> {}
  async prompt(sessionId: string): Promise<AgentTurnResult> {
    return { sessionId, text: "ok", stopReason: "end_turn" };
  }
  async cancel(): Promise<void> {}
  getAvailableModels(): string[] {
    return [...this.availableModels];
  }
  getAvailableBaseModels(): string[] {
    return [...this.baseModels];
  }
  getAvailableEfforts(): string[] {
    return [...this.efforts];
  }
  getAvailableModes(): string[] {
    return ["default", "plan"];
  }
  getModelCatalog(): ModelCatalogEntry[] {
    return [...this.catalog];
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("AgyAcpClient.ensureCatalogLoaded and effort discovery", () => {
  it("records a redacted error and warns on timeout without hanging", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const client = new AgyAcpClient({
      agyBin: "agy",
      defaultCwd: "/tmp/workspace",
      approvalMode: "interactive",
    });

    vi.spyOn(client, "ensureStarted").mockResolvedValue({} as never);
    vi.spyOn(client, "newSession").mockImplementation(() => new Promise<NewSessionInfo>(() => {}));

    const result = await client.ensureCatalogLoaded("/tmp/workspace", { timeoutMs: 25 });
    expect(result).toEqual([]);
    expect(client.getLastCatalogError()).toContain("timed out after 25ms");
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("[acp] Failed to load model catalog:"),
    );
  });

  it("redacts secrets in hydration errors and clears lastCatalogError on forceRefresh success", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const client = new AgyAcpClient({
      agyBin: "agy",
      defaultCwd: "/tmp/workspace",
      approvalMode: "interactive",
    });

    vi.spyOn(client, "ensureStarted").mockResolvedValue({} as never);
    const newSessionSpy = vi
      .spyOn(client, "newSession")
      .mockRejectedValueOnce(new Error("auth failed Bearer sk-secret-token-1234567890"))
      .mockResolvedValueOnce(agy160SessionInfo("probe-2"));
    const closeSpy = vi.spyOn(client, "closeSession").mockResolvedValue(undefined);

    expect(await client.ensureCatalogLoaded("/tmp/workspace")).toEqual([]);
    expect(client.getLastCatalogError()).toContain("Bearer ***");
    expect(client.getLastCatalogError()).not.toContain("sk-secret-token");
    expect(warnSpy).toHaveBeenCalledTimes(1);

    const refreshed = await client.ensureCatalogLoaded("/tmp/workspace", { forceRefresh: true });
    expect(refreshed).toHaveLength(8);
    expect(client.getLastCatalogError()).toBeUndefined();
    expect(closeSpy).toHaveBeenCalledWith("probe-2");

    // Non-force call uses cache; forceRefresh re-probes.
    await client.ensureCatalogLoaded("/tmp/workspace");
    expect(newSessionSpy).toHaveBeenCalledTimes(2);
    await client.ensureCatalogLoaded("/tmp/workspace", { forceRefresh: true });
    expect(newSessionSpy).toHaveBeenCalledTimes(3);

    // Orchestrator models appear exact with no effort variants -> efforts: []
    const orchestratorNeon = refreshed.find((m) => m.id === "gemini-pro-orchestrator-neon");
    const orchestratorCarbon = refreshed.find((m) => m.id === "gemini-pro-orchestrator");
    expect(orchestratorNeon?.efforts).toEqual([]);
    expect(orchestratorCarbon?.efforts).toEqual([]);

    const helium = refreshed.find((m) => m.id === "gemini-helium");
    expect(helium?.efforts).toEqual(["high", "xhigh", "medium", "low"]);
  });
});

describe("readReportedSelection / splitCurrentModel generalization", () => {
  it("splits composite slugs for gemini-helium, claude-opus-5-5, and future gemini-5-foo", () => {
    expect(
      readReportedSelection({
        models: {
          currentModelId: "gemini-helium-high",
          availableModels: [{ modelId: "gemini-helium-high" }],
        },
      }),
    ).toEqual({ model: "gemini-helium", effort: "high" });

    expect(
      readReportedSelection({
        models: {
          currentModelId: "claude-opus-5-5-medium",
          availableModels: [{ modelId: "claude-opus-5-5-medium" }],
        },
      }),
    ).toEqual({ model: "claude-opus-5-5", effort: "medium" });

    expect(
      readReportedSelection({
        models: {
          currentModelId: "gemini-5-foo-xhigh",
          availableModels: [{ modelId: "gemini-5-foo-xhigh" }],
        },
      }),
    ).toEqual({ model: "gemini-5-foo", effort: "xhigh" });
  });

  it("preserves genuine base model IDs ending in an effort token", () => {
    expect(
      readReportedSelection(
        {
          models: {
            currentModelId: "gpt-oss-120b-medium",
            availableModels: [{ modelId: "gpt-oss-120b-medium" }],
          },
          configOptions: [
            {
              id: "model",
              name: "Model",
              type: "select",
              currentValue: "gpt-oss-120b-medium",
              options: [{ value: "gpt-oss-120b-medium", name: "GPT OSS 120B Medium" }],
            },
          ],
        },
        ["gpt-oss-120b"],
      ),
    ).toEqual({ model: "gpt-oss-120b-medium" });
  });
});

describe("AgyAgentBackend atomic config updates", () => {
  it("does not mutate state.info on non-stale ACP rejection in setModel or setConfigOption", async () => {
    const client = new StubClient();
    client.catalog = AGY_160_CATALOG;
    client.availableModels = AGY_160_AVAILABLE_MODELS;
    client.baseModels = AGY_160_CATALOG.map((m) => m.id);

    const backend = new AgyAgentBackend(makeConfig(), { client });
    await backend.sendTurn({ chatId: "chat-1", cwd: "/tmp/workspace", text: "hi" });
    await backend.setModel("chat-1", "gemini-4-neon high");
    await backend.setMode("chat-1", "plan");

    client.setConfigError = (_sid, configId, value) => {
      if (configId === "model" && value === "gemini-helium") {
        return new Error("Unknown model ID: gemini-helium");
      }
      if (configId === "thought_level" && value === "xhigh") {
        return new Error("Unsupported thought_level: xhigh");
      }
      if (configId === "mode" && value === "auto") {
        return new Error("Mode rejected");
      }
      return undefined;
    };

    await expect(backend.setModel("chat-1", "helium medium")).rejects.toThrow("Unknown model ID");
    expect(backend.getSessionInfo("chat-1")?.model).toBe("gemini-4-neon");
    expect(backend.getSessionInfo("chat-1")?.effort).toBe("high");

    await expect(backend.setEffort("chat-1", "xhigh")).rejects.toThrow("Unsupported thought_level");
    expect(backend.getSessionInfo("chat-1")?.effort).toBe("high");

    await expect(backend.setMode("chat-1", "auto")).rejects.toThrow("Mode rejected");
    expect(backend.getSessionInfo("chat-1")?.mode).toBe("plan");

    // Partial failure: model succeeds, effort rejected -> model updates, effort stays unchanged.
    await expect(backend.setModel("chat-1", "hydrogen xhigh")).rejects.toThrow(
      "Unsupported thought_level",
    );
    expect(backend.getSessionInfo("chat-1")?.model).toBe("gemini-4-hydrogen");
    expect(backend.getSessionInfo("chat-1")?.effort).toBe("high");
  });
});

describe("resolveModelSelection against real agy 1.6.0 catalog", () => {
  const resolve = (input: string) =>
    resolveModelSelection(
      input,
      AGY_160_CATALOG,
      AGY_160_AVAILABLE_MODELS,
      ["low", "medium", "high", "xhigh"],
    );

  it("matches version-relaxed, normalized, and primary-label queries", () => {
    expect(resolve("gemini-4-helium-high")).toEqual({
      ok: true,
      model: "gemini-helium",
      label: "Gemini Helium",
      effort: "high",
    });
    expect(resolve("helium high")).toEqual({
      ok: true,
      model: "gemini-helium",
      label: "Gemini Helium",
      effort: "high",
    });
    expect(resolve("neon xhigh")).toEqual({
      ok: true,
      model: "gemini-4-neon",
      label: "Gemini Neon",
      effort: "xhigh",
    });
    expect(resolve("carbon high")).toEqual({
      ok: true,
      model: "gemini-4-carbon",
      label: "Gemini Carbon",
      effort: "high",
    });
    expect(resolve("orchestrator neon")).toEqual({
      ok: true,
      model: "gemini-pro-orchestrator-neon",
      label: "Orchestrator (Neon)",
    });
  });

  it("validates per-model supported efforts and reports numbered ambiguous candidates", () => {
    const opusXhigh = resolve("opus xhigh");
    expect(opusXhigh.ok).toBe(false);
    if (!opusXhigh.ok) {
      expect(opusXhigh.message).toContain('Model "Claude Opus 5.5"');
      expect(opusXhigh.message).toContain("low, medium, high");
    }

    const orchEffort = resolve("orchestrator neon high");
    expect(orchEffort.ok).toBe(false);
    if (!orchEffort.ok) {
      expect(orchEffort.message).toContain("does not support a separate effort level");
    }

    const ambiguous = resolve("orchestrator");
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok && ambiguous.reason === "ambiguous") {
      expect(ambiguous.message).toContain("5. Orchestrator (Neon)");
      expect(ambiguous.message).toContain("6. Orchestrator (Carbon)");
    } else {
      throw new Error("expected ambiguous orchestrator result");
    }
  });

  it("rejects bare keywords when the live catalog is empty", () => {
    const res = resolveModelSelection("helium", [], [], ["low", "medium", "high", "xhigh"]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.message).toContain("/model refresh");
      expect(res.message).toContain("gemini-helium");
    }
  });
});

describe("/model and /model refresh formatting", () => {
  function makeCommandCtx(opts: {
    args: string;
    catalog: ModelCatalogEntry[];
    lastError?: string;
    setModelImpl?: (chatId: string, model: string) => Promise<{ model: string; status: "applied" }>;
  }) {
    const replies: string[] = [];
    const getModelCatalog = vi.fn(async () => opts.catalog);
    const stored: SessionInfo = {
      chatId: "chat-1",
      sessionId: "sess-1",
      cwd: "/tmp/workspace",
      approvalMode: "interactive",
      busyMode: "steer",
      createdAt: 1,
      updatedAt: 1,
    };
    const ctx = {
      chatId: "chat-1",
      senderId: "u1",
      args: opts.args,
      busy: false,
      msg: {
        id: "m1",
        channel: "telegram",
        chatId: "chat-1",
        senderId: "u1",
        isGroup: false,
        text: `/model ${opts.args}`.trim(),
        attachments: [],
        timestamp: 1,
      },
      config: makeConfig(),
      backend: {
        getSessionInfo: () => stored,
        getModelCatalog,
        getLastCatalogError: () => opts.lastError,
        getAvailableModels: () => [],
        setModel: opts.setModelImpl,
      },
      store: {
        getSession: () => stored,
      },
      sendReply: async (_chatId: string, text: string) => {
        replies.push(text);
      },
      ensureSessionRecord: async () => stored,
    } as unknown as RouterCommandContext;

    return { ctx, replies, getModelCatalog };
  }

  it("lists per-model efforts on /model and forces refresh on /model refresh", async () => {
    const { ctx, replies, getModelCatalog } = makeCommandCtx({
      args: "refresh",
      catalog: AGY_160_CATALOG,
    });

    expect(await handleSessionCommand(ctx, "model")).toBe(true);
    expect(getModelCatalog).toHaveBeenCalledWith({ forceRefresh: true });
    const text = replies[0] ?? "";
    expect(text).toContain("Refreshed model list");
    expect(text).toContain("3. Gemini Helium (gemini-helium) [low/medium/high/xhigh]");
    expect(text).toContain("5. Orchestrator (Neon) (gemini-pro-orchestrator-neon)");
    expect(text).not.toContain("Orchestrator (Neon) (gemini-pro-orchestrator-neon) [");
    expect(text).toContain("7. Claude Opus 5.5 (claude-opus-5-5) [low/medium/high]");
    expect(text).toContain("/model refresh");
  });

  it("shows explicit empty-catalog notice and refresh hint when ACP catalog fails", async () => {
    const { ctx, replies } = makeCommandCtx({
      args: "",
      catalog: [],
      lastError: "model catalog probe timed out after 15000ms",
    });

    expect(await handleSessionCommand(ctx, "model")).toBe(true);
    const text = replies[0] ?? "";
    expect(text).toContain("Could not load the live model list from ACP");
    expect(text).toContain("timed out after 15000ms");
    expect(text).toContain("/model refresh");

    const failCtx = makeCommandCtx({
      args: "helium",
      catalog: [],
      lastError: "offline",
      setModelImpl: async () => {
        throw new Error(
          'Live model catalog is unavailable, so keyword "helium" cannot be resolved. Try /model refresh or provide a full model ID (e.g. gemini-helium).',
        );
      },
    });
    expect(await handleSessionCommand(failCtx.ctx, "model")).toBe(true);
    expect(failCtx.replies[0]).toContain("Try /model refresh to reload the live model list from ACP.");
  });
});
