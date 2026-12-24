import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { MultiChannelHub } from "../src/channels/hub.js";
import { formatHelpText } from "../src/gateway/commands/system.js";
import {
  GatewayRouter,
  type ExtendedAgentBackend,
} from "../src/gateway/router.js";
import { LoopScheduler } from "../src/gateway/scheduler.js";
import { GatewayStore } from "../src/gateway/store.js";
import {
  RESTART_EXIT_CODE,
  RESTART_REQUEST_TTL_MS,
  consumeRestartRequest,
  detectRestartStrategy,
  getRestartRequestPath,
  writeRestartRequest,
} from "../src/restart.js";
import type {
  AgentTurnInput,
  AgentTurnResult,
  ChannelAdapter,
  InboundMessage,
  OutboundMessage,
} from "../src/types.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agw-restart-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

class MockAdapter implements ChannelAdapter {
  readonly name = "photon";
  readonly sent: OutboundMessage[] = [];
  onSend?: (msg: OutboundMessage) => void;

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  isConnected(): boolean {
    return true;
  }
  async sendMessage(msg: OutboundMessage): Promise<{ messageId?: string }> {
    this.sent.push(msg);
    this.onSend?.(msg);
    return { messageId: `m-${this.sent.length}` };
  }
}

class StubBackend implements ExtendedAgentBackend {
  activeTurns = 0;

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  isRunning(): boolean {
    return true;
  }
  async sendTurn(input: AgentTurnInput): Promise<AgentTurnResult> {
    return { sessionId: input.sessionId || "s1", text: "ok", stopReason: "end_turn" };
  }
  async cancelTurn(): Promise<void> {}
  async resetSession(): Promise<void> {}
  async listSessions() {
    return [];
  }
  async listModels() {
    return [];
  }
  getPendingPermission() {
    return undefined;
  }
  resolvePermission() {
    return false;
  }
  isBusy() {
    return this.activeTurns > 0;
  }
  getStats() {
    return {
      activeSessions: 1,
      activeTurns: this.activeTurns,
      pendingPermissions: 0,
    };
  }
}

function makeMessage(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    id: `in-${Math.random().toString(36).slice(2, 8)}`,
    channel: "photon",
    chatId: "photon::chat-1",
    senderId: "+15550001111",
    rawSenderId: "+15550001111",
    isGroup: false,
    text: "/restart",
    attachments: [],
    timestamp: Date.now(),
    ...overrides,
  };
}

async function createRouterFixture(
  envOverrides: Record<string, string>,
  requestRestart?: ConstructorParameters<typeof GatewayRouter>[0]["requestRestart"],
) {
  const dir = await makeTempDir();
  const config = loadConfig(
    { DATA_DIR: path.join(dir, "data"), ...envOverrides },
    { loadDotenv: false },
  );
  const store = new GatewayStore(config.dataDir);
  await store.load();
  const adapter = new MockAdapter();
  const hub = new MultiChannelHub([adapter], { defaultChannel: "photon" });
  const backend = new StubBackend();
  const scheduler = new LoopScheduler({ store, channel: hub });
  const router = new GatewayRouter({
    config,
    channel: hub,
    backend,
    store,
    scheduler,
    requestRestart,
  });
  return { dir, config, store, adapter, backend, router };
}

describe("detectRestartStrategy", () => {
  it("detects supervised environments and Windows non-TTY fallback", () => {
    expect(RESTART_EXIT_CODE).toBe(75);
    expect(detectRestartStrategy({ AGYGW_SUPERVISED: "1" }, true, "linux")).toBe("supervised");
    expect(detectRestartStrategy({ INVOCATION_ID: "abc-123" }, false, "linux")).toBe("supervised");
    expect(
      detectRestartStrategy({ XPC_SERVICE_NAME: "com.antigravity.gateway" }, false, "darwin"),
    ).toBe("supervised");
    expect(detectRestartStrategy({ LAUNCH_JOB_LABEL: "com.example.gw" }, false, "darwin")).toBe(
      "supervised",
    );
    expect(detectRestartStrategy({}, false, "win32")).toBe("supervised");
  });

  it("detects detached CLI daemons and rejects interactive foreground runs", () => {
    expect(detectRestartStrategy({ AGYGW_LAUNCHED_BY: "cli" }, false, "win32")).toBe("detached");
    expect(detectRestartStrategy({ AGYGW_LAUNCHED_BY: "cli" }, false, "darwin")).toBe("detached");
    expect(detectRestartStrategy({}, true, "win32")).toBe("unsupported");
    expect(detectRestartStrategy({}, true, "darwin")).toBe("unsupported");
    expect(detectRestartStrategy({}, false, "linux")).toBe("unsupported");
  });
});

describe("restart request marker", () => {
  it("writes, consumes, and always removes valid markers", async () => {
    const dir = await makeTempDir();
    const now = Date.now();
    await writeRestartRequest(dir, { chatId: "photon::chat-1", requestedAt: now, pid: 1234 });

    const consumed = await consumeRestartRequest(dir, now + 1000);
    expect(consumed).toEqual({ chatId: "photon::chat-1", requestedAt: now, pid: 1234 });

    await expect(fs.access(getRestartRequestPath(dir))).rejects.toThrow();
    expect(await consumeRestartRequest(dir, now + 1000)).toBeNull();
  });

  it("drops expired or malformed markers", async () => {
    const dir = await makeTempDir();
    const now = Date.now();

    await writeRestartRequest(dir, {
      chatId: "photon::chat-1",
      requestedAt: now - RESTART_REQUEST_TTL_MS - 1,
      pid: 1234,
    });
    expect(await consumeRestartRequest(dir, now)).toBeNull();
    await expect(fs.access(getRestartRequestPath(dir))).rejects.toThrow();

    await fs.writeFile(getRestartRequestPath(dir), "{not-json", "utf8");
    expect(await consumeRestartRequest(dir, now)).toBeNull();
    await expect(fs.access(getRestartRequestPath(dir))).rejects.toThrow();
  });
});

describe("Router /restart command", () => {
  it("lists /restart in help and handles --help and invalid args", async () => {
    expect(formatHelpText()).toContain("/restart [--force]");

    const requestRestart = vi.fn(async () => ({ ok: true, mode: "supervised" as const }));
    const { adapter, router } = await createRouterFixture(
      { ALLOWED_SENDERS: "+15550001111" },
      requestRestart,
    );

    await router.handleInbound(makeMessage({ text: "/restart --help" }));
    expect(adapter.sent.at(-1)?.text).toContain("Usage: /restart [--force]");

    await router.handleInbound(makeMessage({ text: "/restart --bogus" }));
    expect(adapter.sent.at(-1)?.text).toContain("Invalid option: --bogus");
    expect(requestRestart).not.toHaveBeenCalled();

    router.stop();
  });

  it("enforces admin gating for DMs and groups", async () => {
    // DM without ADMIN_SENDERS is allowed
    const openCall = vi.fn(async ({ sendAck }: { sendAck?: (t: string) => Promise<void> }) => {
      await sendAck?.("🔄 Restarting Antigravity Gateway...");
      return { ok: true, mode: "supervised" as const };
    });
    const open = await createRouterFixture(
      { ALLOWED_SENDERS: "+15550001111", ALLOW_GROUPS: "true", GROUP_MENTION_PATTERNS: "@bot" },
      openCall,
    );
    await open.router.handleInbound(
      makeMessage({ isGroup: true, mentionsBot: true, text: "@bot /restart" }),
    );
    expect(open.adapter.sent.at(-1)?.text).toContain("restricted to configured ADMIN_SENDERS");
    expect(openCall).not.toHaveBeenCalled();

    await open.router.handleInbound(makeMessage({ text: "/restart" }));
    expect(openCall).toHaveBeenCalledTimes(1);
    open.router.stop();

    // With ADMIN_SENDERS set, non-admin DMs are blocked and admins succeed
    const gatedCall = vi.fn(async () => ({ ok: true, mode: "supervised" as const }));
    const gated = await createRouterFixture(
      { ALLOWED_SENDERS: "+15550001111,+15550009999", ADMIN_SENDERS: "+15550001111" },
      gatedCall,
    );
    await gated.router.handleInbound(
      makeMessage({ senderId: "+15550009999", rawSenderId: "+15550009999", text: "/restart" }),
    );
    expect(gated.adapter.sent.at(-1)?.text).toContain("restricted to configured ADMIN_SENDERS");
    expect(gatedCall).not.toHaveBeenCalled();

    await gated.router.handleInbound(makeMessage({ text: "/restart" }));
    expect(gatedCall).toHaveBeenCalledTimes(1);
    gated.router.stop();
  });

  it("reports unavailable and unsupported errors without sending a restarting ack", async () => {
    const unwired = await createRouterFixture({ ALLOWED_SENDERS: "+15550001111" });
    await unwired.router.handleInbound(makeMessage({ text: "/restart" }));
    expect(unwired.adapter.sent.at(-1)?.text).toContain("unavailable in this deployment");
    unwired.router.stop();

    const unsupported = await createRouterFixture(
      { ALLOWED_SENDERS: "+15550001111" },
      async () => ({ ok: false, message: "interactive foreground mode" }),
    );
    await unsupported.router.handleInbound(makeMessage({ text: "/restart" }));
    expect(unsupported.adapter.sent).toHaveLength(1);
    expect(unsupported.adapter.sent[0]?.text).toContain("Restart unavailable: interactive foreground mode");
    unsupported.router.stop();
  });

  it("guards active turns unless --force is passed and flushes ack before shutdown", async () => {
    const events: string[] = [];
    const requestRestart = vi.fn(
      async ({
        force,
        sendAck,
      }: {
        chatId: string;
        force: boolean;
        sendAck?: (text: string) => Promise<void>;
      }) => {
        events.push(`start:force=${force}`);
        await sendAck?.("🔄 Restarting Antigravity Gateway...");
        events.push("shutdown");
        return { ok: true, mode: "detached" as const };
      },
    );
    const fx = await createRouterFixture({ ALLOWED_SENDERS: "+15550001111" }, requestRestart);
    fx.adapter.onSend = (msg) => {
      if (msg.text?.includes("Restarting")) {
        events.push("ack-sent");
      }
    };

    fx.backend.activeTurns = 2;
    await fx.router.handleInbound(makeMessage({ text: "/restart" }));
    expect(fx.adapter.sent.at(-1)?.text).toContain("Cannot restart while 2 turn(s) are active");
    expect(requestRestart).not.toHaveBeenCalled();

    await fx.router.handleInbound(makeMessage({ text: "/restart --FORCE" }));
    expect(requestRestart).toHaveBeenCalledTimes(1);
    expect(events).toEqual(["start:force=true", "ack-sent", "shutdown"]);
    expect(fx.adapter.sent.filter((m) => m.text?.includes("Restarting"))).toHaveLength(1);

    fx.router.stop();
  });
});
