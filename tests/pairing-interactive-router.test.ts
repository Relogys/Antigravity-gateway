import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MultiChannelHub } from "../src/channels/hub.js";
import { runPairCommand } from "../src/cli.js";
import { loadConfig, type GatewayConfig } from "../src/config.js";
import { GatewayRouter } from "../src/gateway/router.js";
import { LoopScheduler } from "../src/gateway/scheduler.js";
import { GatewayStore } from "../src/gateway/store.js";
import type {
  AgentBackend,
  ChannelAdapter,
  InboundMessage,
  OutboundMessage,
} from "../src/types.js";

const dirs: string[] = [];
const routers: GatewayRouter[] = [];

afterEach(async () => {
  for (const router of routers.splice(0)) router.stop();
  vi.restoreAllMocks();
  await Promise.all(
    dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

class FakeAdapter implements ChannelAdapter {
  connected = false;
  sent: OutboundMessage[] = [];

  constructor(readonly name: string) {}

  async start(): Promise<void> {
    this.connected = true;
  }
  async stop(): Promise<void> {
    this.connected = false;
  }
  isConnected(): boolean {
    return this.connected;
  }
  async sendMessage(msg: OutboundMessage): Promise<{ messageId?: string }> {
    this.sent.push(msg);
    return { messageId: `${this.name}-${this.sent.length}` };
  }
}

class EchoBackend implements AgentBackend {
  turns: string[] = [];
  async stop(): Promise<void> {}
  async sendTurn(input: { text: string }) {
    this.turns.push(input.text);
    return {
      sessionId: "sess-1",
      text: `Echo: ${input.text}`,
      stopReason: "end_turn" as const,
    };
  }
  async cancelTurn(): Promise<boolean> {
    return false;
  }
  async resetSession(): Promise<void> {}
  async listSessions(): Promise<[]> {
    return [];
  }
}

function makeConfig(dataDir: string): GatewayConfig {
  const config = loadConfig(
    {
      DATA_DIR: dataDir,
      DEFAULT_CWD: dataDir,
      QUOTA_WARN_THRESHOLD: "0",
      PROMPT_DYNAMIC_HEADER: "false",
      PROMPT_CAPABILITY_HINTS: "false",
      INGRESS_DEBOUNCE_MS: "0",
    },
    { loadDotenv: false },
  );
  // No env allowlist and no channel allowlist: every DM is unauthorized until
  // the operator approves the pending request from the terminal menu.
  config.allowedSenders = new Set<string>();
  config.adminSenders = new Set<string>();
  return config;
}

function inbound(
  channel: string,
  overrides: Partial<InboundMessage> = {},
): InboundMessage {
  return {
    id: `msg-${Math.random().toString(36).slice(2, 8)}`,
    channel,
    chatId: `${channel}::dm`,
    senderId: "unknown",
    isGroup: false,
    text: "hello",
    attachments: [],
    timestamp: Date.now(),
    mentionsBot: true,
    ...overrides,
  };
}

async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agw-pair-router-"));
  dirs.push(dir);
  const config = makeConfig(dir);
  const store = new GatewayStore(config.dataDir);
  await store.load();

  const telegram = new FakeAdapter("telegram");
  const discord = new FakeAdapter("discord");
  const hub = new MultiChannelHub([telegram, discord], { log: () => {} });
  const backend = new EchoBackend();
  const router = new GatewayRouter({
    config,
    channel: hub,
    backend,
    store,
    scheduler: new LoopScheduler({ store, channel: hub }),
    quotaFetcher: async () => ({
      available: false,
      fetchedAt: Date.now(),
      groups: [],
    }),
  });
  router.markReady();
  routers.push(router);
  await hub.start((msg) => router.handleInbound(msg));
  return { dir, store, telegram, discord, backend, router };
}

describe("interactive pairing across channels", () => {
  it("collects unauthorized Discord and Telegram requests, then lets only the confirmed one through", async () => {
    const { dir, store, telegram, discord, backend, router } = await setup();

    await router.handleInbound(
      inbound("discord", {
        chatId: "discord::dm-9001",
        senderId: "9001",
        text: "hello from discord",
      }),
    );
    await router.handleInbound(
      inbound("telegram", {
        chatId: "telegram::dm-9002",
        senderId: "9002",
        text: "hello from telegram",
      }),
    );

    // Neither unauthorized DM reached the agent; both requests are pending.
    expect(backend.turns).toEqual([]);
    expect((await store.listPendingPairings()).map((entry) => entry.senderId)).toEqual([
      "discord:9001",
      "telegram:9002",
    ]);
    expect(discord.sent.at(-1)?.text).toContain("agygw pair");
    expect(telegram.sent.at(-1)?.text).toContain("agygw pair");
    for (const message of [discord.sent.at(-1)?.text ?? "", telegram.sent.at(-1)?.text ?? ""]) {
      // The menu is the primary path and agygw is the advertised entry point;
      // the long name and the code are retained only as labelled legacy fallbacks.
      expect(message).not.toContain("share pairing code");
      expect(message.indexOf("agygw pair")).toBeLessThan(
        message.indexOf("antigravity-gateway pair"),
      );
      expect(message.indexOf("antigravity-gateway pair")).toBeLessThan(
        message.indexOf("pairing code"),
      );
    }

    // The menu shows both channel identities without exposing the pairing codes.
    const pending = await store.listPendingPairings();
    const printed: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => {
      printed.push(args.join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...args) => {
      printed.push(args.join(" "));
    });
    const telegramChoice = String(
      pending.findIndex((entry) => entry.senderId === "telegram:9002") + 1,
    );
    expect(
      await runPairCommand([], dir, async (prompt) =>
        prompt.includes("Select request number") ? telegramChoice : "y",
      ),
    ).toBe(0);
    const menuText = printed.join("\n");
    expect(menuText).toContain("discord:9001");
    expect(menuText).toContain("telegram:9002");
    for (const entry of pending) expect(menuText).not.toContain(entry.code);

    // Only the confirmed Telegram sender is approved, and the next DM reaches the agent.
    expect(await store.isApprovedSender("telegram:9002")).toBe(true);
    expect(await store.isApprovedSender("discord:9001")).toBe(false);
    await router.handleInbound(
      inbound("telegram", {
        chatId: "telegram::dm-9002",
        senderId: "9002",
        text: "hello again",
      }),
    );
    expect(backend.turns).toEqual(["hello again"]);
    expect(telegram.sent.at(-1)?.text).toContain("Echo: hello again");

    // A Telegram approval never authorizes the same id on Discord.
    await router.handleInbound(
      inbound("discord", {
        chatId: "discord::dm-9002",
        senderId: "9002",
        text: "cross-channel",
      }),
    );
    expect(backend.turns).toEqual(["hello again"]);
    expect(await store.isApprovedSender("discord:9002")).toBe(false);
  });

  it("keeps the old permission boundary: unapproved group senders stay silent", async () => {
    const { telegram, backend, router } = await setup();
    const before = telegram.sent.length;

    await router.handleInbound(
      inbound("telegram", {
        chatId: "telegram::group-7",
        senderId: "9003",
        isGroup: true,
        mentionsBot: true,
        text: "@agy hello group",
      }),
    );

    expect(backend.turns).toEqual([]);
    expect(telegram.sent).toHaveLength(before);
  });
});
