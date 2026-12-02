import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MultiChannelHub } from "../src/channels/hub.js";
import type { GatewayConfig } from "../src/config.js";
import {
  GatewayRouter,
  type ExtendedAgentBackend,
} from "../src/gateway/router.js";
import { LoopScheduler } from "../src/gateway/scheduler.js";
import { GatewayStore } from "../src/gateway/store.js";
import type {
  AcpSessionSummary,
  AgentTurnInput,
  AgentTurnResult,
  ChannelAdapter,
  InboundMessage,
  OutboundMessage,
} from "../src/types.js";

const tempDirs: string[] = [];

async function createTempDir(prefix = "agw-wave17-"): Promise<string> {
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeConfig(
  dataDir: string,
  overrides: Partial<GatewayConfig> = {},
): GatewayConfig {
  return {
    allowedSenders: new Set(["+15550001111", "telegram:1001"]),
    allowGroups: false,
    groupMentionPatterns: ["@agy"],
    agyBin: "agy",
    defaultCwd: dataDir,
    approvalMode: "interactive",
    defaultModel: "gemini-4-neon",
    defaultEffort: "high",
    healthEnabled: false,
    healthHost: "127.0.0.1",
    healthPort: 0,
    quotaWarnThreshold: 0,
    progressSilenceMs: 0,
    sessionStallTimeoutMs: 0,
    toolProgressEditIntervalMs: 0,
    turnMaxRetries: 0,
    ingressDebounceMs: 0,
    autoBootstrapChannelSession: true,
    dataDir,
    logLevel: "info",
    photon: {
      projectId: "test-project-id",
      projectSecret: "test-project-secret",
      readReceipts: false,
      reactions: true,
    },
    ...overrides,
  };
}

function makeInbound(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    id: `msg-${Math.random().toString(36).slice(2, 10)}`,
    channel: "photon",
    chatId: "photon::+15550001111",
    senderId: "+15550001111",
    isGroup: false,
    text: "hello",
    attachments: [],
    timestamp: Date.now(),
    mentionsBot: true,
    ...overrides,
  };
}

function makeTelegramInbound(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return makeInbound({
    channel: "telegram",
    chatId: "telegram::1001",
    senderId: "1001",
    ...overrides,
  });
}

interface SentRecord {
  chatId: string;
  text?: string;
  effect?: string;
  replyToMessageId?: string;
  attachmentPaths: string[];
  at: number;
}

class RecordingAdapter implements ChannelAdapter {
  readonly sent: SentRecord[] = [];
  readonly reactions: Array<{ chatId: string; messageId: string; emoji: string }> = [];
  private seq = 0;

  constructor(readonly name: string) {}

  async start(): Promise<void> {}
  async stop(): Promise<void> {}

  isConnected(): boolean {
    return true;
  }

  async sendMessage(msg: OutboundMessage): Promise<{ messageId?: string }> {
    this.seq += 1;
    const record: SentRecord = {
      chatId: msg.chatId,
      attachmentPaths: (msg.attachments ?? [])
        .map((attachment) => attachment.path)
        .filter((p): p is string => typeof p === "string"),
      at: Date.now(),
    };
    if (msg.text !== undefined) record.text = msg.text;
    if (msg.effect !== undefined) record.effect = msg.effect;
    if (msg.replyToMessageId !== undefined) record.replyToMessageId = msg.replyToMessageId;
    this.sent.push(record);
    return { messageId: `${this.name}-msg-${this.seq}` };
  }

  async react(chatId: string, messageId: string, emoji: string): Promise<void> {
    this.reactions.push({ chatId, messageId, emoji });
  }
}

interface BackgroundCall {
  chatId: string;
  value: string;
  attachment?: { buffer: Buffer; mimeType?: string };
}

/** Adds the Photon-native iMessage surface on top of the recording adapter. */
class FakePhotonAdapter extends RecordingAdapter {
  readonly pollCalls: Array<{ chatId: string; title: string; options: string[] }> = [];
  readonly backgroundCalls: BackgroundCall[] = [];
  readonly contactCardCalls: string[] = [];
  readonly unsendCalls: string[] = [];

  constructor() {
    super("photon");
  }

  async sendPoll(
    chatId: string,
    title: string,
    options: string[],
  ): Promise<{ messageId?: string }> {
    this.pollCalls.push({ chatId, title, options });
    return { messageId: `poll-${this.pollCalls.length}` };
  }

  async setBackground(
    chatId: string,
    presetOrClear: string,
    attachment?: { buffer: Buffer; mimeType?: string },
  ): Promise<void> {
    const call: BackgroundCall = { chatId, value: presetOrClear };
    if (attachment) call.attachment = attachment;
    this.backgroundCalls.push(call);
  }

  async shareContactCard(chatId: string): Promise<void> {
    this.contactCardCalls.push(chatId);
  }

  async unsendLastMessage(chatId: string): Promise<{ ok: boolean; messageId?: string }> {
    this.unsendCalls.push(chatId);
    return { ok: true };
  }
}

class RecordingBackend implements ExtendedAgentBackend {
  turnCalls: AgentTurnInput[] = [];
  availableCommands: string[] = [];
  turnHandler?: (input: AgentTurnInput) => Promise<AgentTurnResult>;

  async stop(): Promise<void> {}

  async sendTurn(input: AgentTurnInput): Promise<AgentTurnResult> {
    this.turnCalls.push(input);
    if (this.turnHandler) {
      return this.turnHandler(input);
    }
    return { sessionId: "sess-1", text: `Echo: ${input.text}`, stopReason: "end_turn" };
  }

  async cancelTurn(): Promise<boolean> {
    return false;
  }

  async resetSession(): Promise<void> {}

  async listSessions(): Promise<AcpSessionSummary[]> {
    return [];
  }

  getAvailableCommands(): string[] {
    return [...this.availableCommands];
  }
}

interface SetupOptions {
  config?: Partial<GatewayConfig>;
  backend?: RecordingBackend;
}

async function setupRouter(
  adapters: ChannelAdapter[],
  options: SetupOptions = {},
): Promise<{
  dataDir: string;
  store: GatewayStore;
  hub: MultiChannelHub;
  backend: RecordingBackend;
  config: GatewayConfig;
  router: GatewayRouter;
}> {
  const dataDir = await createTempDir();
  const store = new GatewayStore(dataDir);
  await store.load();
  const hub = new MultiChannelHub(adapters, { log: () => {} });
  const backend = options.backend ?? new RecordingBackend();
  const config = makeConfig(dataDir, options.config);
  const scheduler = new LoopScheduler({ store, channel: hub });
  const router = new GatewayRouter({
    config,
    channel: hub,
    backend,
    store,
    scheduler,
    progressPollIntervalMs: 5,
    quotaFetcher: async () => ({ available: false, fetchedAt: Date.now(), groups: [] }),
  });
  router.markReady();
  await hub.start(() => {});
  return { dataDir, store, hub, backend, config, router };
}

/** Marks a session as already onboarded so onboarding footers never pollute assertions. */
async function seedOnboardedSession(
  store: GatewayStore,
  chatId: string,
  cwd: string,
): Promise<void> {
  await store.upsertSession({
    chatId,
    sessionId: "sess-seed",
    cwd,
    approvalMode: "interactive",
    busyMode: "steer",
    onboarded: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
}

// ------------------------------------------------- native /compact passthrough

describe("Native /compact passthrough", () => {
  it("forwards /compact and /compress verbatim with args & attachments, never the legacy summary prompt", async () => {
    const photon = new FakePhotonAdapter();
    const { router, backend, store } = await setupRouter([photon]);

    await router.handleInbound(makeInbound({ text: "prime the session" }));
    expect(backend.turnCalls.at(-1)?.text).toBe("prime the session");
    expect(store.getSession("photon::+15550001111")?.sessionId).toBe("sess-1");

    const photo = Buffer.from("photo-bytes");
    await router.handleInbound(
      makeInbound({
        text: "/compact keep decisions",
        attachments: [{ type: "image", mimeType: "image/png", data: photo }],
      }),
    );
    const compactCall = backend.turnCalls.at(-1);
    expect(compactCall?.text).toBe("/compact keep decisions");
    expect(compactCall?.attachments).toHaveLength(1);
    expect(compactCall?.attachments?.[0]?.data).toEqual(photo);
    expect(store.getSession("photon::+15550001111")?.promptInjected).toBe(false);

    // /compress is a gateway alias for the canonical native /compact command.
    await router.handleInbound(makeInbound({ text: "/compress tighten bullets" }));
    expect(backend.turnCalls.at(-1)?.text).toBe("/compact tighten bullets");

    // Reply-quote context is never prepended to native slash commands.
    await router.handleInbound(
      makeInbound({
        text: "/compact",
        replyToText: "an older assistant reply",
        replyToIsOwnMessage: true,
      }),
    );
    expect(backend.turnCalls.at(-1)?.text).toBe("/compact");

    expect(
      backend.turnCalls.every((call) => !call.text.includes("Concisely summarize")),
    ).toBe(true);
  });

  it("reports usage on -h and refuses to compact when no session is active", async () => {
    const photon = new FakePhotonAdapter();
    const { router, backend } = await setupRouter([photon]);

    await router.handleInbound(makeInbound({ text: "/compact -h" }));
    expect(photon.sent.at(-1)?.text).toContain(
      "Usage: /compact [instructions] (/compress) — Compact active session context natively via ACP.",
    );
    expect(backend.turnCalls).toHaveLength(0);

    await router.handleInbound(makeInbound({ text: "/compact" }));
    expect(photon.sent.at(-1)?.text).toBe("No active session to compact.");
    expect(backend.turnCalls).toHaveLength(0);
  });
});

// ------------------------------------------------- ACP slash-command passthrough

describe("Native ACP slash-command passthrough", () => {
  it("forwards configured and advertised commands raw, while unknown commands stay rejected", async () => {
    const photon = new FakePhotonAdapter();
    const backend = new RecordingBackend();
    backend.availableCommands = ["custom-skill", "another-dynamic"];
    const promptDir = await createTempDir("agw-wave17-persona-");
    const personaPath = path.join(promptDir, "persona.md");
    await fs.writeFile(personaPath, "TEST PERSONA INSTRUCTIONS");

    const { router } = await setupRouter([photon], {
      backend,
      config: {
        promptFile: personaPath,
        promptDynamicHeader: true,
        userTimezone: "UTC",
      },
    });

    await router.handleInbound(
      makeInbound({
        text: "/swarm build X",
        replyToText: "prior conversation context",
      }),
    );
    expect(backend.turnCalls.at(-1)?.text).toBe("/swarm build X");

    await router.handleInbound(makeInbound({ text: "/plan audit" }));
    expect(backend.turnCalls.at(-1)?.text).toBe("/plan audit");

    await router.handleInbound(makeInbound({ text: "/custom-skill arg" }));
    expect(backend.turnCalls.at(-1)?.text).toBe("/custom-skill arg");

    for (const call of backend.turnCalls) {
      expect(call.text.startsWith("/")).toBe(true);
      expect(call.text).not.toContain("<gateway_context>");
      expect(call.text).not.toContain("[Replying to");
    }

    const before = backend.turnCalls.length;
    await router.handleInbound(makeInbound({ text: "/definitely-not-a-cmd" }));
    expect(backend.turnCalls).toHaveLength(before);
    expect(photon.sent.at(-1)?.text).toContain(
      "Unknown command: /definitely-not-a-cmd",
    );
  });

  it("honors an explicit ACP_PASSTHROUGH_COMMANDS allowlist and blocks advertised commands when restricted or disabled", async () => {
    const photon = new FakePhotonAdapter();
    const backend = new RecordingBackend();
    backend.availableCommands = ["advertised-skill"];
    const { router } = await setupRouter([photon], {
      backend,
      config: { acpPassthroughCommands: new Set(["my-tool"]) },
    });

    await router.handleInbound(makeInbound({ text: "/my-tool run fast" }));
    expect(backend.turnCalls.at(-1)?.text).toBe("/my-tool run fast");

    const before = backend.turnCalls.length;
    await router.handleInbound(makeInbound({ text: "/swarm build X" }));
    expect(backend.turnCalls).toHaveLength(before);
    expect(photon.sent.at(-1)?.text).toContain("Unknown command: /swarm");

    // Explicit allowlist without "*" must NOT forward unapproved advertised commands.
    await router.handleInbound(makeInbound({ text: "/advertised-skill run" }));
    expect(backend.turnCalls).toHaveLength(before);
    expect(photon.sent.at(-1)?.text).toContain("Unknown command: /advertised-skill");

    // Empty set (ACP_PASSTHROUGH_COMMANDS=none) disables ALL passthrough including advertised commands.
    const disabledPhoton = new FakePhotonAdapter();
    const disabledBackend = new RecordingBackend();
    disabledBackend.availableCommands = ["swarm", "advertised-skill"];
    const { router: disabledRouter } = await setupRouter([disabledPhoton], {
      backend: disabledBackend,
      config: { acpPassthroughCommands: new Set() },
    });
    await disabledRouter.handleInbound(makeInbound({ text: "/swarm build" }));
    await disabledRouter.handleInbound(makeInbound({ text: "/advertised-skill run" }));
    expect(disabledBackend.turnCalls).toHaveLength(0);
    expect(disabledPhoton.sent.at(-1)?.text).toContain("Unknown command: /advertised-skill");
  });
});

// ------------------------------------------------------ stall-timeout exemption

describe("Stall-timeout exemption for long native ACP commands", () => {
  it("suppresses the stall warning for /swarm but still warns on an ordinary silent prompt", async () => {
    const photon = new FakePhotonAdapter();
    const backend = new RecordingBackend();
    backend.turnHandler = async () => {
      await delay(220);
      return { sessionId: "sess-1", text: "slow turn finished", stopReason: "end_turn" };
    };

    const { router } = await setupRouter([photon], {
      backend,
      config: { sessionStallTimeoutMs: 40, progressSilenceMs: 0 },
    });

    await router.handleInbound(makeInbound({ text: "/swarm deep analysis" }));
    expect(
      photon.sent.filter((record) => (record.text ?? "").includes("当前会话已静默")),
    ).toHaveLength(0);
    expect(photon.sent.some((record) => (record.text ?? "").includes("slow turn finished"))).toBe(
      true,
    );

    await router.handleInbound(makeInbound({ text: "ordinary long task" }));
    expect(
      photon.sent.filter((record) => (record.text ?? "").includes("当前会话已静默")),
    ).toHaveLength(1);
  });
});

// -------------------------------------------------------- multi-bubble splitting

describe("Multi-bubble reply splitting", () => {
  it("splits on [[split]] and applies replyToMessageId & effect to the first bubble", async () => {
    const photon = new FakePhotonAdapter();
    const backend = new RecordingBackend();
    backend.turnHandler = async () => ({
      sessionId: "sess-1",
      text: "[[effect:invisible]]\nFirst\n[[split]]\nSecond",
      stopReason: "end_turn",
    });

    const { router, dataDir, store } = await setupRouter([photon], {
      backend,
      config: { replySplitMode: "marker", replySplitDelayMs: 0 },
    });
    await seedOnboardedSession(store, "photon::+15550001111", dataDir);

    const inbound = makeInbound({ text: "split please" });
    await router.handleInbound(inbound);

    expect(photon.sent).toHaveLength(2);
    expect(photon.sent[0]?.text).toBe("First");
    expect(photon.sent[0]?.effect).toBe("invisible");
    expect(photon.sent[0]?.replyToMessageId).toBe(inbound.id);
    expect(photon.sent[1]?.text).toBe("Second");
    expect(photon.sent[1]?.effect).toBeUndefined();
    expect(photon.sent[1]?.replyToMessageId).toBeUndefined();
    // replySplitDelayMs: 0 disables pacing.
    expect((photon.sent[1]?.at ?? 0) - (photon.sent[0]?.at ?? 0)).toBeLessThan(25);
  });

  it("splits on --- rules, attaches media to the last bubble, and paces bubbles when a delay is set", async () => {
    const photon = new FakePhotonAdapter();
    const backend = new RecordingBackend();
    backend.turnHandler = async () => ({
      sessionId: "sess-1",
      text: "Here is the chart\n---\nReport\nMEDIA:chart.png",
      stopReason: "end_turn",
    });

    const { router, dataDir, store } = await setupRouter([photon], {
      backend,
      config: { replySplitMode: "marker", replySplitDelayMs: 40 },
    });
    await fs.writeFile(path.join(dataDir, "chart.png"), "png-bytes");
    await seedOnboardedSession(store, "photon::+15550001111", dataDir);

    const inbound = makeInbound({ text: "chart split" });
    await router.handleInbound(inbound);

    expect(photon.sent).toHaveLength(2);
    expect(photon.sent[0]?.text).toBe("Here is the chart");
    expect(photon.sent[0]?.replyToMessageId).toBe(inbound.id);
    expect(photon.sent[1]?.text).toBe("Report");
    expect(photon.sent[1]?.attachmentPaths).toEqual([path.resolve(dataDir, "chart.png")]);
    expect(photon.sent[1]?.replyToMessageId).toBeUndefined();
    // Non-zero replySplitDelayMs introduces real pacing between bubbles.
    expect((photon.sent[1]?.at ?? 0) - (photon.sent[0]?.at ?? 0)).toBeGreaterThanOrEqual(25);
  });

  it("never splits inside fenced code blocks", async () => {
    const photon = new FakePhotonAdapter();
    const backend = new RecordingBackend();
    backend.turnHandler = async () => ({
      sessionId: "sess-1",
      text: "Before\n```md\n---\n[[split]]\nstill code\n```\nAfter",
      stopReason: "end_turn",
    });

    const { router, dataDir, store } = await setupRouter([photon], {
      backend,
      config: { replySplitMode: "marker", replySplitDelayMs: 0 },
    });
    await seedOnboardedSession(store, "photon::+15550001111", dataDir);

    await router.handleInbound(makeInbound({ text: "code split" }));

    expect(photon.sent).toHaveLength(1);
    const text = photon.sent[0]?.text ?? "";
    expect(text).toContain("still code");
    expect(text).toContain("---");
  });
});

// ---------------------------------------------------- outbound directives E2E

describe("Outbound directives end-to-end", () => {
  it("[[silent]] sends nothing and never reacts 🛑 or 👍", async () => {
    const photon = new FakePhotonAdapter();
    const backend = new RecordingBackend();
    backend.turnHandler = async () => ({
      sessionId: "sess-1",
      text: "All finished.\n[[silent]]",
      stopReason: "end_turn",
    });
    const { router } = await setupRouter([photon], { backend });

    await router.handleInbound(makeInbound({ text: "finish quietly" }));

    expect(photon.sent).toHaveLength(0);
    const emojis = photon.reactions.map((reaction) => reaction.emoji);
    expect(emojis).not.toContain("🛑");
    expect(emojis).not.toContain("👍");
  });

  it("[[react:love]] alone is react-only: no outbound message, no footer, no stop icon", async () => {
    const photon = new FakePhotonAdapter();
    const backend = new RecordingBackend();
    backend.turnHandler = async () => ({
      sessionId: "sess-1",
      text: "[[react:love]]",
      stopReason: "end_turn",
    });
    const { router } = await setupRouter([photon], { backend });

    await router.handleInbound(makeInbound({ text: "just react" }));

    expect(photon.sent).toHaveLength(0);
    const emojis = photon.reactions.map((reaction) => reaction.emoji);
    expect(emojis).toContain("❤️");
    expect(emojis).not.toContain("🛑");
    expect(emojis).not.toContain("👍");
  });

  it("[[react:laugh]] before text sends the clean text and reacts 😂", async () => {
    const photon = new FakePhotonAdapter();
    const backend = new RecordingBackend();
    backend.turnHandler = async () => ({
      sessionId: "sess-1",
      text: "[[react:laugh]] That was great",
      stopReason: "end_turn",
    });
    const { router, dataDir, store } = await setupRouter([photon], { backend });
    await seedOnboardedSession(store, "photon::+15550001111", dataDir);

    await router.handleInbound(makeInbound({ text: "tell me a joke" }));

    expect(photon.sent).toHaveLength(1);
    expect(photon.sent[0]?.text).toBe("That was great");
    expect(photon.reactions.map((reaction) => reaction.emoji)).toContain("😂");
    expect(photon.reactions.map((reaction) => reaction.emoji)).not.toContain("🛑");
  });

  it("[[effect:invisible]] before text sends the clean text with the effect applied", async () => {
    const photon = new FakePhotonAdapter();
    const backend = new RecordingBackend();
    backend.turnHandler = async () => ({
      sessionId: "sess-1",
      text: "[[effect:invisible]] Secret",
      stopReason: "end_turn",
    });
    const { router, dataDir, store } = await setupRouter([photon], { backend });
    await seedOnboardedSession(store, "photon::+15550001111", dataDir);

    await router.handleInbound(makeInbound({ text: "an effect please" }));

    expect(photon.sent).toHaveLength(1);
    expect(photon.sent[0]?.text).toBe("Secret");
    expect(photon.sent[0]?.effect).toBe("invisible");
  });

  it("directives inside fenced code blocks stay literal and never trigger", async () => {
    const photon = new FakePhotonAdapter();
    const backend = new RecordingBackend();
    backend.turnHandler = async () => ({
      sessionId: "sess-1",
      text: "Intro\n```\n[[silent]]\n[[react:love]]\n[[effect:invisible]]\n```\nOutro",
      stopReason: "end_turn",
    });
    const { router, dataDir, store } = await setupRouter([photon], { backend });
    await seedOnboardedSession(store, "photon::+15550001111", dataDir);

    await router.handleInbound(makeInbound({ text: "show literal directives" }));

    expect(photon.sent).toHaveLength(1);
    expect(photon.sent[0]?.text).toContain("[[silent]]");
    expect(photon.sent[0]?.effect).toBeUndefined();
    const emojis = photon.reactions.map((reaction) => reaction.emoji);
    expect(emojis).not.toContain("❤️");
    expect(emojis).toContain("👍");
  });
});

// ---------------------------------------------- per-channel prompt-file override

describe("Per-channel prompt-file override end-to-end", () => {
  it("injects the channel persona once, keeps the dynamic header, and re-injects after /new and /compact", async () => {
    const promptDir = await createTempDir("agw-wave17-prompts-");
    const globalPrompt = path.join(promptDir, "global.md");
    const photonPrompt = path.join(promptDir, "photon.md");
    await fs.writeFile(globalPrompt, "GLOBAL PERSONA RULES");
    await fs.writeFile(photonPrompt, "PHOTON PERSONA RULES");

    const photon = new FakePhotonAdapter();
    const telegram = new RecordingAdapter("telegram");
    const backend = new RecordingBackend();
    const { router, store } = await setupRouter([photon, telegram], {
      backend,
      config: {
        promptFile: globalPrompt,
        channelPromptFiles: { photon: photonPrompt },
        promptDynamicHeader: true,
        promptCapabilityHints: true,
        userTimezone: "Asia/Shanghai",
      },
    });

    // First photon turn: channel override wins and the dynamic header is present.
    await router.handleInbound(makeInbound({ text: "first photon prompt" }));
    const firstText = backend.turnCalls.at(-1)?.text ?? "";
    expect(firstText).toContain("<gateway_context>");
    expect(firstText).toContain("PHOTON PERSONA RULES");
    expect(firstText).not.toContain("GLOBAL PERSONA RULES");
    expect(firstText).toContain("[Channel: photon | Group: false | TZ: Asia/Shanghai]");
    expect(firstText).toContain("first photon prompt");
    expect(store.getSession("photon::+15550001111")?.promptInjected).toBe(true);

    // Second photon turn: preamble omitted, header kept.
    await router.handleInbound(makeInbound({ text: "second photon prompt" }));
    const secondText = backend.turnCalls.at(-1)?.text ?? "";
    expect(secondText).not.toContain("<gateway_context>");
    expect(secondText).not.toContain("PHOTON PERSONA RULES");
    expect(secondText).toContain("[Channel: photon | Group: false | TZ: Asia/Shanghai]");
    expect(secondText).toContain("second photon prompt");

    // Telegram has no override: the global prompt file applies.
    await router.handleInbound(makeTelegramInbound({ text: "hello from telegram" }));
    const telegramText = backend.turnCalls.at(-1)?.text ?? "";
    expect(telegramText).toContain("<gateway_context>");
    expect(telegramText).toContain("GLOBAL PERSONA RULES");
    expect(telegramText).not.toContain("PHOTON PERSONA RULES");
    expect(telegramText).toContain("[Channel: telegram | Group: false | TZ: Asia/Shanghai]");

    // /new resets the session so the next ordinary turn re-injects the preamble.
    await router.handleInbound(makeInbound({ text: "/new" }));
    await router.handleInbound(makeInbound({ text: "after a fresh session" }));
    const afterNewText = backend.turnCalls.at(-1)?.text ?? "";
    expect(afterNewText).toContain("<gateway_context>");
    expect(afterNewText).toContain("PHOTON PERSONA RULES");

    // /compact resets promptInjected without touching the native slash prompt.
    await router.handleInbound(makeInbound({ text: "/compact keep decisions" }));
    expect(backend.turnCalls.at(-1)?.text).toBe("/compact keep decisions");
    expect(store.getSession("photon::+15550001111")?.promptInjected).toBe(false);

    await router.handleInbound(makeInbound({ text: "after compaction" }));
    const afterCompactText = backend.turnCalls.at(-1)?.text ?? "";
    expect(afterCompactText).toContain("<gateway_context>");
    expect(afterCompactText).toContain("PHOTON PERSONA RULES");
    expect(afterCompactText).toContain("[Channel: photon | Group: false | TZ: Asia/Shanghai]");
  });

  it("still injects capability hints and timezone header even when no PROMPT_FILE is set", async () => {
    const photon = new FakePhotonAdapter();
    const backend = new RecordingBackend();
    const { router } = await setupRouter([photon], {
      backend,
      config: {
        promptDynamicHeader: true,
        promptCapabilityHints: true,
        userTimezone: "Asia/Shanghai",
      },
    });

    await router.handleInbound(makeInbound({ text: "hello without persona file" }));
    const turn1 = backend.turnCalls.at(-1)?.text ?? "";
    expect(turn1).toContain("<gateway_context>");
    expect(turn1).toContain("[Gateway reply capabilities]");
    expect(turn1).toContain("[[split]]");
    expect(turn1).toContain("[[effect:<name>]]");
    expect(turn1).toContain("[Channel: photon | Group: false | TZ: Asia/Shanghai]");
    expect(turn1).toContain("hello without persona file");

    await router.handleInbound(makeInbound({ text: "second plain turn" }));
    const turn2 = backend.turnCalls.at(-1)?.text ?? "";
    expect(turn2).not.toContain("<gateway_context>");
    expect(turn2).toBe("[Channel: photon | Group: false | TZ: Asia/Shanghai]\n\nsecond plain turn");
  });
});

// -------------------------------------------------- expanded MEDIA: allowlist

describe("Expanded MEDIA allowlist end-to-end", () => {
  it("sends files from outboundMediaAllowDirs but blocks secrets and transcripts inside them", async () => {
    const photon = new FakePhotonAdapter();
    const backend = new RecordingBackend();
    const mediaDir = await createTempDir("agw-wave17-media-");
    const transcriptDir = path.join(mediaDir, ".system_generated", "logs");
    await fs.mkdir(transcriptDir, { recursive: true });
    const chartPath = path.join(mediaDir, "chart.png");
    await fs.writeFile(chartPath, "png");
    await fs.writeFile(path.join(mediaDir, ".env"), "SECRET=1");
    await fs.writeFile(
      path.join(transcriptDir, "transcript.jsonl"),
      `${JSON.stringify({ role: "user" })}\n`,
    );

    const { router, dataDir, store } = await setupRouter([photon], {
      backend,
      config: { outboundMediaAllowDirs: [mediaDir], outboundMediaAllowBrain: false },
    });
    await seedOnboardedSession(store, "photon::+15550001111", dataDir);

    backend.turnHandler = async () => ({
      sessionId: "sess-1",
      text: [
        "Chart rendered",
        `MEDIA:${chartPath}`,
        `MEDIA:${path.join(mediaDir, ".env")}`,
        `MEDIA:${path.join(transcriptDir, "transcript.jsonl")}`,
      ].join("\n"),
      stopReason: "end_turn",
    });

    await router.handleInbound(makeInbound({ text: "render the chart" }));

    expect(photon.sent).toHaveLength(1);
    const sent = photon.sent[0];
    expect(sent?.text).toBe("Chart rendered");
    expect(sent?.attachmentPaths).toEqual([chartPath]);
    expect(sent?.text).not.toContain(".env");
    expect(sent?.text).not.toContain("transcript");
  });
});

// --------------------------------------------------------- /bg photo attachment

describe("/bg with an inbound photo attachment", () => {
  it("forwards the attachment through the router into Photon setBackground", async () => {
    const photon = new FakePhotonAdapter();
    const { router } = await setupRouter([photon]);
    const photo = Buffer.from("fake-photo-bytes");

    await router.handleInbound(
      makeInbound({
        text: "/bg",
        attachments: [{ type: "image", mimeType: "image/png", data: photo }],
      }),
    );

    const call = photon.backgroundCalls.at(-1);
    expect(call?.chatId).toBe("+15550001111");
    expect(call?.value).toBe("attachment");
    expect(call?.attachment?.buffer).toEqual(photo);
    expect(call?.attachment?.mimeType).toBe("image/png");
    expect(photon.sent.at(-1)?.text).toContain(
      "🎨 Chat background updated from your photo.",
    );
  });
});
