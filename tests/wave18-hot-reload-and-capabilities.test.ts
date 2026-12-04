import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ALL_OUTBOUND_MEDIA_CATEGORIES,
  resolveAdapterCapabilities,
} from "../src/channels/base.js";
import { MultiChannelHub } from "../src/channels/hub.js";
import { createEnabledAdapters } from "../src/channels/registry.js";
import { loadConfig, type GatewayConfig } from "../src/config.js";
import {
  buildReloadEnv,
  ConfigReloader,
  diffConfigs,
  type ConfigReloadResult,
} from "../src/config-reload.js";
import { IngressBurstCoalescer } from "../src/gateway/burst.js";
import { formatHelpText } from "../src/gateway/commands/system.js";
import {
  buildChannelCapabilityHint,
  composeOutboundPrompt,
} from "../src/gateway/prompt-context.js";
import {
  GatewayRouter,
  type ExtendedAgentBackend,
} from "../src/gateway/router.js";
import { LoopScheduler } from "../src/gateway/scheduler.js";
import { GatewayStore } from "../src/gateway/store.js";
import {
  buildOutboundMediaPolicy,
  extractOutboundMedia,
  getEffectiveOutboundMediaCategories,
  isAllowedOutboundMediaExtension,
} from "../src/photon/format.js";
import type {
  AgentTurnInput,
  AgentTurnResult,
  ChannelAdapter,
  ChannelCapabilities,
  InboundMessage,
  OutboundMessage,
} from "../src/types.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agw-wave18-hotreload-"));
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
  readonly name: string;
  readonly capabilities?: ChannelCapabilities;
  readonly sent: OutboundMessage[] = [];
  readonly editMessage?: ChannelAdapter["editMessage"];
  readonly react?: ChannelAdapter["react"];

  constructor(
    name: string,
    options?: {
      capabilities?: ChannelCapabilities;
      editable?: boolean;
      reactable?: boolean;
    },
  ) {
    this.name = name;
    this.capabilities = options?.capabilities;
    if (options?.editable) {
      this.editMessage = async () => {};
    }
    if (options?.reactable) {
      this.react = async () => {};
    }
  }

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  isConnected(): boolean {
    return true;
  }
  async sendMessage(msg: OutboundMessage): Promise<{ messageId?: string }> {
    this.sent.push(msg);
    return { messageId: `m-${this.sent.length}` };
  }
}

class StubBackend implements ExtendedAgentBackend {
  turnInputs: AgentTurnInput[] = [];
  nextReply = "ok";

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  isRunning(): boolean {
    return true;
  }
  async sendTurn(input: AgentTurnInput): Promise<AgentTurnResult> {
    this.turnInputs.push(input);
    return {
      sessionId: input.sessionId || "sess-w18",
      text: this.nextReply,
      stopReason: "end_turn",
    };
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
}

function makeMessage(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    id: "in-1",
    channel: "photon",
    chatId: "photon::chat-1",
    senderId: "+15550001111",
    rawSenderId: "+15550001111",
    isGroup: false,
    text: "hello",
    attachments: [],
    timestamp: Date.now(),
    ...overrides,
  };
}

describe("Wave 18 — .env Config Hot-Reload", () => {
  it("applies hot-reloadable changes in-place, resets removed keys, and flags restart-required changes", async () => {
    const dir = await makeTempDir();
    const dotenvPath = path.join(dir, ".env");
    const baseEnv: Record<string, string | undefined> = {
      DATA_DIR: path.join(dir, "data"),
    };

    await fs.writeFile(
      dotenvPath,
      [
        "ALLOWED_SENDERS=+15550001111",
        "USER_TIMEZONE=UTC",
        "REPLY_SPLIT_MODE=marker",
        "INGRESS_DEBOUNCE_MS=350",
        "SPECTRUM_PROJECT_ID=proj-1",
        ["SPECTRUM_PROJECT_SECRET", "test-placeholder-1"].join("="),
        "PHOTON_REACTIONS=true",
        "OUTBOUND_MEDIA_ALLOW_TYPES=image,audio",
        "OUTBOUND_MEDIA_ALLOW_EXTENSIONS=.jpg,.m4a",
      ].join("\n"),
      "utf8",
    );

    const config = loadConfig(buildReloadEnv(baseEnv, dotenvPath), { loadDotenv: false });
    const reloader = new ConfigReloader({ config, dotenvPath, baseEnv });

    // Edit hot-reloadable fields, remove OUTBOUND_MEDIA_ALLOW_EXTENSIONS, and alter a restart-required field
    await fs.writeFile(
      dotenvPath,
      [
        "ALLOWED_SENDERS=+15550001111,+15550002222",
        "USER_TIMEZONE=Asia/Shanghai",
        "REPLY_SPLIT_MODE=paragraph",
        "INGRESS_DEBOUNCE_MS=0",
        "SPECTRUM_PROJECT_ID=proj-1",
        ["SPECTRUM_PROJECT_SECRET", "rotated-placeholder"].join("="),
        "PHOTON_REACTIONS=false",
        "OUTBOUND_MEDIA_ALLOW_TYPES=image",
        "HEALTH_PORT=19999",
      ].join("\n"),
      "utf8",
    );

    const result = await reloader.reload();
    expect(result.ok).toBe(true);
    expect(result.updatedFields).toEqual(
      expect.arrayContaining([
        "allowedSenders",
        "userTimezone",
        "replySplitMode",
        "ingressDebounceMs",
        "outboundMediaAllowTypes",
        "outboundMediaAllowExtensions",
        "photon.reactions",
      ]),
    );
    expect(result.restartRequiredFields).toEqual(
      expect.arrayContaining(["healthPort", "photon.projectSecret"]),
    );

    // Live config updated in-place for hot fields, untouched for restart-required fields
    expect(config.userTimezone).toBe("Asia/Shanghai");
    expect(config.replySplitMode).toBe("paragraph");
    expect(config.ingressDebounceMs).toBe(0);
    expect(config.allowedSenders.has("+15550002222")).toBe(true);
    expect(config.outboundMediaAllowTypes).toEqual(["image"]);
    expect(config.outboundMediaAllowExtensions).toBeUndefined();
    expect(config.photon?.reactions).toBe(false);
    expect(config.photon?.projectSecret).toBe("test-placeholder-1");
    expect(config.healthPort).toBe(18790);
  });

  it("rolls back atomically on invalid Zod config and retains previous values", async () => {
    const dir = await makeTempDir();
    const dotenvPath = path.join(dir, ".env");
    const baseEnv: Record<string, string | undefined> = { DATA_DIR: path.join(dir, "data") };

    await fs.writeFile(dotenvPath, "REPLY_SPLIT_MODE=marker\nUSER_TIMEZONE=UTC\n", "utf8");
    const config = loadConfig(buildReloadEnv(baseEnv, dotenvPath), { loadDotenv: false });
    const reloader = new ConfigReloader({ config, dotenvPath, baseEnv });

    await fs.writeFile(
      dotenvPath,
      "REPLY_SPLIT_MODE=not-a-valid-mode\nUSER_TIMEZONE=Asia/Tokyo\n",
      "utf8",
    );

    const result = await reloader.reload();
    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
    expect(config.replySplitMode).toBe("marker");
    expect(config.userTimezone).toBe("UTC");
  });

  it("supports dynamic debounceMs in IngressBurstCoalescer after hot-reload", () => {
    let currentDebounce = 250;
    const flushed: InboundMessage[] = [];
    const coalescer = new IngressBurstCoalescer({
      debounceMs: () => currentDebounce,
      hardCapMs: 500,
      onFlush: (m) => {
        flushed.push(m);
      },
    });

    coalescer.enqueue(makeMessage({ id: "m1", text: "buffered" }));
    expect(flushed).toHaveLength(0);
    coalescer.discard("photon::chat-1");

    // Hot-reload switches debounce to 0 -> flushes synchronously
    currentDebounce = 0;
    coalescer.enqueue(makeMessage({ id: "m2", text: "immediate" }));
    expect(flushed).toHaveLength(1);
    expect(flushed[0]?.text).toBe("immediate");
    coalescer.stop();
  });

  it("keeps real process env variables ahead of .env, matching startup dotenv precedence", async () => {
    const dir = await makeTempDir();
    const dotenvPath = path.join(dir, ".env");
    await fs.writeFile(
      dotenvPath,
      "USER_TIMEZONE=Europe/Berlin\nREPLY_SPLIT_MODE=paragraph\n",
      "utf8",
    );

    // A real environment variable must win over the same key in .env, both at
    // startup (dotenv does not override) and on reload.
    const baseEnv: Record<string, string | undefined> = {
      DATA_DIR: path.join(dir, "data"),
      USER_TIMEZONE: "Asia/Shanghai",
    };
    const merged = buildReloadEnv(baseEnv, dotenvPath);
    expect(merged.USER_TIMEZONE).toBe("Asia/Shanghai");
    expect(merged.REPLY_SPLIT_MODE).toBe("paragraph");

    const config = loadConfig(merged, { loadDotenv: false });
    expect(config.userTimezone).toBe("Asia/Shanghai");

    // Removing .env entirely still resets .env-only keys but never drops the
    // real environment variable.
    await fs.rm(dotenvPath, { force: true });
    const afterRemoval = buildReloadEnv(baseEnv, dotenvPath);
    expect(afterRemoval.USER_TIMEZONE).toBe("Asia/Shanghai");
    expect(afterRemoval.REPLY_SPLIT_MODE).toBeUndefined();
  });

  it("triggers debounced auto-reload via fs.watch and tears down cleanly", async () => {
    const dir = await makeTempDir();
    const dotenvPath = path.join(dir, ".env");
    const baseEnv: Record<string, string | undefined> = { DATA_DIR: path.join(dir, "data") };

    await fs.writeFile(
      dotenvPath,
      "CONFIG_WATCH_ENV=true\nCONFIG_WATCH_DEBOUNCE_MS=100\nUSER_TIMEZONE=UTC\n",
      "utf8",
    );
    const config = loadConfig(buildReloadEnv(baseEnv, dotenvPath), { loadDotenv: false });

    let settle: ((r: ConfigReloadResult) => void) | undefined;
    const reloader = new ConfigReloader({
      config,
      dotenvPath,
      baseEnv,
      onReload: (res) => {
        if (res.updatedFields.includes("userTimezone")) {
          settle?.(res);
        }
      },
    });

    reloader.startWatching();
    try {
      // `fs.watch` only becomes effective shortly after it returns (FSEvents on
      // macOS, inotify on Linux), so an edit written immediately afterwards can
      // be missed entirely. Retry with an always-different value until the
      // watcher delivers a reload, instead of assuming the first write lands.
      const zones = [
        "Europe/London",
        "Europe/Paris",
        "Asia/Tokyo",
        "Asia/Shanghai",
        "America/New_York",
      ];
      let res: ConfigReloadResult | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      for (let attempt = 0; attempt < 10 && !res; attempt += 1) {
        // Always write a value that differs from the live one: an identical
        // value would diff to nothing and never resolve the promise below.
        const timezone = zones.find((zone) => zone !== config.userTimezone)!;
        const next = new Promise<ConfigReloadResult>((resolve, reject) => {
          settle = resolve;
          timer = setTimeout(() => reject(new Error("watcher reload timeout")), 2000);
          timer.unref?.();
        });
        await fs.writeFile(
          dotenvPath,
          `CONFIG_WATCH_ENV=true\nCONFIG_WATCH_DEBOUNCE_MS=100\nUSER_TIMEZONE=${timezone}\n`,
          "utf8",
        );
        res = await next.catch(() => undefined);
        // Never leave a timer behind: it would keep the event loop alive and
        // leak into the next test file's run.
        clearTimeout(timer);
        timer = undefined;
      }

      expect(res?.ok).toBe(true);
      expect(res?.updatedFields).toContain("userTimezone");
      expect(zones).toContain(config.userTimezone);
    } finally {
      reloader.stopWatching();
    }
  });

  it("exposes /reload command with clear confirmation, restart notice, and admin gating", async () => {
    const dir = await makeTempDir();
    const dotenvPath = path.join(dir, ".env");
    const baseEnv: Record<string, string | undefined> = { DATA_DIR: path.join(dir, "data") };

    await fs.writeFile(
      dotenvPath,
      [
        "ALLOWED_SENDERS=+15550001111,+15550009999",
        "ADMIN_SENDERS=+15550001111",
        "ALLOW_GROUPS=true",
        "USER_TIMEZONE=UTC",
      ].join("\n"),
      "utf8",
    );

    const config = loadConfig(buildReloadEnv(baseEnv, dotenvPath), { loadDotenv: false });
    const reloader = new ConfigReloader({ config, dotenvPath, baseEnv });
    const store = new GatewayStore(config.dataDir);
    await store.load();
    const adapter = new MockAdapter("photon", {
      capabilities: { outboundMedia: ["image", "audio", "voice", "file"], messageEffects: true },
      reactable: true,
    });
    const hub = new MultiChannelHub([adapter], { defaultChannel: "photon" });
    const backend = new StubBackend();
    const scheduler = new LoopScheduler({ store, channel: hub });
    const router = new GatewayRouter({
      config,
      channel: hub,
      backend,
      store,
      scheduler,
      reloadConfig: () => reloader.reload(),
    });

    expect(formatHelpText()).toContain("/reload");

    // Non-admin sender is blocked when ADMIN_SENDERS is set
    await router.handleInbound(
      makeMessage({
        id: "cmd-deny",
        senderId: "+15550009999",
        rawSenderId: "+15550009999",
        text: "/reload",
      }),
    );
    expect(adapter.sent.at(-1)?.text).toContain("restricted to configured ADMIN_SENDERS");

    // Admin reloads after editing both hot & restart-required fields
    await fs.writeFile(
      dotenvPath,
      [
        "ALLOWED_SENDERS=+15550001111,+15550009999",
        "ADMIN_SENDERS=+15550001111",
        "ALLOW_GROUPS=true",
        "USER_TIMEZONE=Asia/Shanghai",
        "HEALTH_PORT=19991",
      ].join("\n"),
      "utf8",
    );
    await router.handleInbound(makeMessage({ id: "cmd-ok", text: "/reload" }));
    const okText = adapter.sent.at(-1)?.text ?? "";
    expect(okText).toContain("✅ Config reloaded successfully");
    expect(okText).toContain("userTimezone");
    expect(okText).toContain("⚠️ Restart gateway to apply");
    expect(okText).toContain("healthPort");

    // Subsequent reload with no new changes still sends clear confirmation
    await router.handleInbound(makeMessage({ id: "cmd-noop", text: "/reload" }));
    expect(adapter.sent.at(-1)?.text).toContain("✅ Config reloaded successfully");

    // Invalid .env reports failure and retains config
    await fs.writeFile(dotenvPath, "REPLY_SPLIT_MODE=broken\n", "utf8");
    await router.handleInbound(makeMessage({ id: "cmd-err", text: "/reload" }));
    expect(adapter.sent.at(-1)?.text).toContain("⚠️ Config reload failed");
    expect(config.userTimezone).toBe("Asia/Shanghai");

    router.stop();
  });

  it("diffConfigs flags newly enabled or disabled channels as restart-required", () => {
    const a = loadConfig({ ALLOWED_SENDERS: "+15550001111" }, { loadDotenv: false });
    const b = loadConfig(
      { ALLOWED_SENDERS: "+15550001111", TELEGRAM_BOT_TOKEN: "12345:token" },
      { loadDotenv: false },
    );
    const diff = diffConfigs(a, b);
    expect(diff.restartRequiredFields).toContain("telegram");
  });

  it("never claims startup-frozen settings were hot-applied by /reload", async () => {
    const dir = await makeTempDir();
    const dotenvPath = path.join(dir, ".env");
    const baseEnv: Record<string, string | undefined> = {
      DATA_DIR: path.join(dir, "data"),
    };
    await fs.writeFile(
      dotenvPath,
      [
        "APPROVAL_MODE=auto",
        "GROUP_MENTION_PATTERNS=@agy",
        "ACP_PASSTHROUGH_COMMANDS=all",
        "LOG_LEVEL=info",
        "LOG_FORMAT=text",
      ].join("\n"),
      "utf8",
    );

    const config = loadConfig(buildReloadEnv(baseEnv, dotenvPath), { loadDotenv: false });
    expect(config.approvalMode).toBe("auto");
    const reloader = new ConfigReloader({ config, dotenvPath, baseEnv });

    // Tightening approval mode must not be reported as an effective hot update:
    // the running `agy acp` process was already spawned with
    // --dangerously-skip-permissions. The other four are fixed in adapters,
    // registration payloads, the logger, or Photon connection options.
    await fs.writeFile(
      dotenvPath,
      [
        "APPROVAL_MODE=interactive",
        "GROUP_MENTION_PATTERNS=@bot",
        "ACP_PASSTHROUGH_COMMANDS=none",
        "LOG_LEVEL=debug",
        "LOG_FORMAT=json",
      ].join("\n"),
      "utf8",
    );

    const result = await reloader.reload();
    expect(result.ok).toBe(true);
    expect(result.updatedFields).not.toContain("approvalMode");
    expect(result.restartRequiredFields).toEqual(
      expect.arrayContaining([
        "approvalMode",
        "groupMentionPatterns",
        "acpPassthroughCommands",
        "logLevel",
        "logFormat",
      ]),
    );
    expect(config.approvalMode).toBe("auto");
    expect(config.groupMentionPatterns).toEqual(["@agy"]);
    expect(config.acpPassthroughCommands?.has("*")).toBe(true);
    expect(config.logLevel).toBe("info");
    expect(config.logFormat).toBe("text");
  });
});

describe("Wave 18 — Auto-Declared Channel Capabilities & Configurable Outbound Media Policy", () => {
  it("declares accurate capabilities on bundled plain-text and media adapters", async () => {
    const cfg = loadConfig(
      {
        IRC_HOST: "irc.example.org",
        IRC_NICK: "bot",
        IRC_CHANNELS: "#test",
        GOOGLECHAT_WEBHOOK_URL: "https://chat.googleapis.com/v1/spaces/x/messages?key=1&token=2",
        LINE_CHANNEL_ACCESS_TOKEN: "line-tok",
        LINE_CHANNEL_SECRET: "line-sec",
        TELEGRAM_BOT_TOKEN: "123:abc",
        SPECTRUM_PROJECT_ID: "proj-1",
        SPECTRUM_PROJECT_SECRET: "sec-1",
      },
      { loadDotenv: false },
    );

    const { adapters } = await createEnabledAdapters(cfg);
    const byName = new Map(adapters.map((a) => [a.name, a]));

    expect(resolveAdapterCapabilities(byName.get("irc")).outboundMedia).toEqual([]);
    expect(resolveAdapterCapabilities(byName.get("googlechat")).outboundMedia).toEqual([]);
    expect(resolveAdapterCapabilities(byName.get("line")).outboundMedia).toEqual([]);

    const tgCaps = resolveAdapterCapabilities(byName.get("telegram"));
    expect(tgCaps.outboundMedia.length).toBeGreaterThan(0);
    expect(tgCaps.editMessage).toBe(true);

    const photonCaps = resolveAdapterCapabilities(byName.get("photon"));
    expect(photonCaps.messageEffects).toBe(true);
    expect(photonCaps.outboundMedia).toContain("voice");
    expect(photonCaps.outboundMedia).toContain("image");
  });

  it("fixes /progress edit on MultiChannelHub for non-editable adapters", async () => {
    const dir = await makeTempDir();
    const config = loadConfig(
      {
        DATA_DIR: path.join(dir, "data"),
        ALLOWED_SENDERS: "irc:alice,telegram:bob",
        TOOL_PROGRESS_MODE: "edit",
      },
      { loadDotenv: false },
    );
    const store = new GatewayStore(config.dataDir);
    await store.load();
    const ircAdapter = new MockAdapter("irc", {
      capabilities: { outboundMedia: [] },
      editable: false,
    });
    const tgAdapter = new MockAdapter("telegram", {
      capabilities: { outboundMedia: ["image", "file"] },
      editable: true,
    });
    const hub = new MultiChannelHub([ircAdapter, tgAdapter]);

    expect(hub.getChannelCapabilities("irc::#dev").editMessage).toBe(false);
    expect(hub.getChannelCapabilities("telegram::123").editMessage).toBe(true);

    const backend = new StubBackend();
    const scheduler = new LoopScheduler({ store, channel: hub });
    const router = new GatewayRouter({ config, channel: hub, backend, store, scheduler });

    await router.handleInbound(
      makeMessage({
        id: "p1",
        channel: "irc",
        chatId: "irc::#dev",
        senderId: "alice",
        rawSenderId: "alice",
        text: "/progress",
      }),
    );
    expect(ircAdapter.sent.at(-1)?.text).toContain("live-edit=no");

    await router.handleInbound(
      makeMessage({
        id: "p2",
        channel: "telegram",
        chatId: "telegram::123",
        senderId: "bob",
        rawSenderId: "bob",
        text: "/progress",
      }),
    );
    expect(tgAdapter.sent.at(-1)?.text).toContain("live-edit=yes");

    router.stop();
  });

  it("tailors capability hints dynamically from adapter capabilities and .env policy", () => {
    const baseCfg = loadConfig({}, { loadDotenv: false });

    const plainHint = buildChannelCapabilityHint(baseCfg, "irc", {
      outboundMedia: [],
      messageEffects: false,
      reactions: false,
      editMessage: false,
      sendTyping: false,
    });
    expect(plainHint).not.toContain("MEDIA:<path>");
    expect(plainHint).not.toContain("[[effect:");
    expect(plainHint).not.toContain("[[react:");

    const disabledCfg = loadConfig(
      { OUTBOUND_MEDIA_ALLOW_TYPES: "none" },
      { loadDotenv: false },
    );
    const disabledHint = buildChannelCapabilityHint(disabledCfg, "photon", {
      outboundMedia: [...ALL_OUTBOUND_MEDIA_CATEGORIES],
      messageEffects: true,
      reactions: true,
      editMessage: false,
      sendTyping: true,
    });
    expect(disabledHint).not.toContain("MEDIA:<path>");
    expect(disabledHint).toContain("[[effect:");

    const restrictedCfg = loadConfig(
      {
        OUTBOUND_MEDIA_ALLOW_TYPES: "image",
        OUTBOUND_MEDIA_ALLOW_EXTENSIONS: ".jpg,.png",
      },
      { loadDotenv: false },
    );
    const restrictedHint = buildChannelCapabilityHint(restrictedCfg, "telegram", {
      outboundMedia: ["image", "file"],
      messageEffects: false,
      reactions: true,
      editMessage: true,
      sendTyping: true,
    });
    expect(restrictedHint).toContain("MEDIA:<path>");
    expect(restrictedHint).toContain("(image)");
    expect(restrictedHint).toContain(".jpg, .png");
    expect(restrictedHint).not.toContain("voice bubble");
  });

  it("enforces default safe extension allowlist, custom .env overrides, and sensitive-path blocking", async () => {
    const root = await makeTempDir();
    const defaultCfg = loadConfig({}, { loadDotenv: false });
    const fullPolicy = buildOutboundMediaPolicy(
      { outboundMedia: [...ALL_OUTBOUND_MEDIA_CATEGORIES] },
      defaultCfg,
    );

    const jpgPath = path.join(root, "cat.jpg");
    const voicePath = path.join(root, "note.m4a");
    const pdfPath = path.join(root, "report.pdf");
    const tsPath = path.join(root, "index.ts");
    const jsonPath = path.join(root, "state.json");
    const dbPath = path.join(root, "tasks.db");
    const envPath = path.join(root, ".env");

    const res = extractOutboundMedia(
      [
        "Here are files:",
        `MEDIA:${jpgPath}`,
        `MEDIA:${voicePath}`,
        `MEDIA:${pdfPath}`,
        `MEDIA:${tsPath}`,
        `MEDIA:${jsonPath}`,
        `MEDIA:${dbPath}`,
        `MEDIA:${envPath}`,
      ].join("\n"),
      root,
      [],
      fullPolicy,
    );

    expect(res.mediaPaths).toEqual([jpgPath, voicePath, pdfPath]);
    expect(res.blockedCount).toBe(4);
    expect(res.cleanText).toBe("Here are files:");
    expect(res.cleanText).not.toContain("MEDIA:");
    expect(res.cleanText).not.toContain(root);

    // Custom extension allowlist
    const customCfg = loadConfig(
      { OUTBOUND_MEDIA_ALLOW_EXTENSIONS: ".jpg,.png" },
      { loadDotenv: false },
    );
    const customPolicy = buildOutboundMediaPolicy(
      { outboundMedia: ["image", "file"] },
      customCfg,
    );
    expect(isAllowedOutboundMediaExtension(jpgPath, customPolicy).allowed).toBe(true);
    expect(isAllowedOutboundMediaExtension(pdfPath, customPolicy)).toEqual({
      allowed: false,
      reason: "extension_not_allowed",
    });

    // Wildcard '*' still blocks sensitive files unconditionally
    const starCfg = loadConfig(
      { OUTBOUND_MEDIA_ALLOW_EXTENSIONS: "*" },
      { loadDotenv: false },
    );
    const starPolicy = buildOutboundMediaPolicy(
      { outboundMedia: ["file"] },
      starCfg,
    );
    expect(isAllowedOutboundMediaExtension(tsPath, starPolicy).allowed).toBe(true);
    expect(isAllowedOutboundMediaExtension(envPath, starPolicy)).toEqual({
      allowed: false,
      reason: "sensitive_path",
    });

    // An extension override may widen extensions, never categories: with only
    // `image` allowed, a known `.pdf` (file) and `.mp3` (audio) stay blocked.
    const imageStarCfg = loadConfig(
      { OUTBOUND_MEDIA_ALLOW_TYPES: "image", OUTBOUND_MEDIA_ALLOW_EXTENSIONS: "*" },
      { loadDotenv: false },
    );
    const imageStarPolicy = buildOutboundMediaPolicy(
      { outboundMedia: [...ALL_OUTBOUND_MEDIA_CATEGORIES] },
      imageStarCfg,
    );
    expect(isAllowedOutboundMediaExtension(jpgPath, imageStarPolicy).allowed).toBe(true);
    for (const file of [pdfPath, path.join(root, "song.mp3")]) {
      expect(isAllowedOutboundMediaExtension(file, imageStarPolicy)).toEqual({
        allowed: false,
        reason: "category_not_allowed",
      });
    }
    // Code/config/data extensions belong to no category, so the category
    // intersection blocks them even under `*`.
    for (const file of [tsPath, jsonPath, dbPath]) {
      expect(isAllowedOutboundMediaExtension(file, imageStarPolicy)).toEqual({
        allowed: false,
        reason: "category_not_allowed",
      });
    }
    expect(isAllowedOutboundMediaExtension(path.join(root, "blob.xyz"), imageStarPolicy)).toEqual({
      allowed: false,
      reason: "category_not_allowed",
    });
    // Without `*`, an extension no category claims stays blocked outright.
    expect(isAllowedOutboundMediaExtension(path.join(root, "blob.xyz"), customPolicy)).toEqual({
      allowed: false,
      reason: "extension_not_allowed",
    });
    expect(isAllowedOutboundMediaExtension(path.join(root, "blob.xyz"), fullPolicy)).toEqual({
      allowed: false,
      reason: "unsafe_extension",
    });

    expect(
      getEffectiveOutboundMediaCategories(["image", "audio"], {
        outboundMediaAllowTypes: ["image"],
      }),
    ).toEqual(["image"]);
  });

  it("does not emit a Photon voice bubble under an audio-only policy", async () => {
    const root = await makeTempDir();
    const audioOnly = loadConfig(
      { OUTBOUND_MEDIA_ALLOW_TYPES: "audio" },
      { loadDotenv: false },
    );
    const caps = {
      outboundMedia: ["image", "audio", "voice", "video", "file"] as const,
      voiceExtensions: [".m4a", ".caf"],
    };
    const policy = buildOutboundMediaPolicy(caps, audioOnly);

    // `.m4a` is both `audio` and `voice`; Photon renders it as a voice bubble,
    // so an audio-only policy must refuse it rather than send the bubble.
    expect(isAllowedOutboundMediaExtension(path.join(root, "note.m4a"), policy)).toEqual({
      allowed: false,
      reason: "category_not_allowed",
    });
    expect(isAllowedOutboundMediaExtension(path.join(root, "note.caf"), policy)).toEqual({
      allowed: false,
      reason: "category_not_allowed",
    });
    // A plain audio file still goes out; an audio-only policy is not a veto.
    expect(isAllowedOutboundMediaExtension(path.join(root, "song.mp3"), policy).allowed).toBe(true);
    expect(isAllowedOutboundMediaExtension(path.join(root, "song.wav"), policy).allowed).toBe(true);

    // Allow voice and the same file is permitted.
    const withVoice = buildOutboundMediaPolicy(
      caps,
      loadConfig({ OUTBOUND_MEDIA_ALLOW_TYPES: "audio,voice" }, { loadDotenv: false }),
    );
    expect(isAllowedOutboundMediaExtension(path.join(root, "note.m4a"), withVoice).allowed).toBe(true);

    // `extractOutboundMedia` blocks it end to end and strips the directive.
    const res = extractOutboundMedia(
      `voice\nMEDIA:${path.join(root, "note.m4a")}`,
      root,
      [],
      policy,
    );
    expect(res.mediaPaths).toEqual([]);
    expect(res.blockedCount).toBe(1);
    expect(res.cleanText).toBe("voice");
  });

  it("rejects an unknown OUTBOUND_MEDIA_ALLOW_TYPES category instead of widening to all", () => {
    expect(() => loadConfig({ OUTBOUND_MEDIA_ALLOW_TYPES: "imgae" }, { loadDotenv: false })).toThrow(
      /OUTBOUND_MEDIA_ALLOW_TYPES: unknown category imgae/,
    );
    expect(
      () => loadConfig({ OUTBOUND_MEDIA_ALLOW_TYPES: "image,bogus" }, { loadDotenv: false }),
    ).toThrow(/unknown category bogus/);
    // `none` still disables, and a `your-*` placeholder is nonblank input: it
    // must not be treated as unset (which would allow all five categories).
    expect(loadConfig({ OUTBOUND_MEDIA_ALLOW_TYPES: "none" }, { loadDotenv: false })
      .outboundMediaAllowTypes).toEqual([]);
    expect(() => loadConfig({ OUTBOUND_MEDIA_ALLOW_TYPES: "your-image" }, { loadDotenv: false }))
      .toThrow(/OUTBOUND_MEDIA_ALLOW_TYPES: unknown category your-image/);
    expect(() => loadConfig({ OUTBOUND_MEDIA_ALLOW_TYPES: ",,," }, { loadDotenv: false })).toThrow(
      /OUTBOUND_MEDIA_ALLOW_TYPES: no category given/,
    );
  });

  it("rejects separator-only OUTBOUND_MEDIA_ALLOW_TYPES instead of widening to all", () => {
    for (const raw of [",,,", " , ; ", ";"]) {
      expect(() => loadConfig({ OUTBOUND_MEDIA_ALLOW_TYPES: raw }, { loadDotenv: false })).toThrow(
        /OUTBOUND_MEDIA_ALLOW_TYPES: no category given/,
      );
    }
    // Separators around a real category still parse.
    expect(
      loadConfig({ OUTBOUND_MEDIA_ALLOW_TYPES: ",image,," }, { loadDotenv: false })
        .outboundMediaAllowTypes,
    ).toEqual(["image"]);
  });

  it("sends a path-free fallback notice when MEDIA: is blocked on a plain-text channel leaving empty text", async () => {
    const dir = await makeTempDir();
    const workspace = path.join(dir, "workspace");
    await fs.mkdir(workspace, { recursive: true });
    const imgPath = path.join(workspace, "meme.jpg");
    await fs.writeFile(imgPath, "fake-jpg", "utf8");

    const config = loadConfig(
      {
        DATA_DIR: path.join(dir, "data"),
        DEFAULT_CWD: workspace,
        ALLOWED_SENDERS: "irc:alice",
        INGRESS_DEBOUNCE_MS: "0",
        // This turn reaches reply assembly, which would otherwise spawn a real
        // `agy -p /usage` quota check and blow the test timeout.
        QUOTA_WARN_THRESHOLD: "0",
      },
      { loadDotenv: false },
    );
    const store = new GatewayStore(config.dataDir);
    await store.load();
    await store.upsertSession({
      chatId: "irc::#general",
      sessionId: "",
      cwd: workspace,
      approvalMode: "auto",
      busyMode: "steer",
      onboarded: true,
      promptInjected: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const ircAdapter = new MockAdapter("irc", { capabilities: { outboundMedia: [] } });
    const hub = new MultiChannelHub([ircAdapter]);
    const backend = new StubBackend();
    backend.nextReply = `MEDIA:${imgPath}`;
    const scheduler = new LoopScheduler({ store, channel: hub });
    const router = new GatewayRouter({
      config,
      channel: hub,
      backend,
      store,
      scheduler,
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await router.handleInbound(
        makeMessage({
          id: "m-plain",
          channel: "irc",
          chatId: "irc::#general",
          senderId: "alice",
          rawSenderId: "alice",
          text: "send a cat",
        }),
      );
    } finally {
      warnSpy.mockRestore();
    }

    // First-turn prompt must NOT have advertised MEDIA:<path> to the model
    const sentPrompt = backend.turnInputs[0]?.text ?? "";
    expect(sentPrompt).not.toContain("MEDIA:<path>");

    // Outbound message must carry the path-free notice and NEVER leak the local path
    const reply = ircAdapter.sent[0];
    expect(reply?.attachments).toBeUndefined();
    expect(reply?.text).toContain("Attachment omitted");
    expect(reply?.text).not.toContain(workspace);
    expect(reply?.text).not.toContain("meme.jpg");
    expect(reply?.text).not.toContain("MEDIA:");

    // Direct composeOutboundPrompt sanity check
    const composed = await composeOutboundPrompt({
      text: "hi",
      config: loadConfig({}, { loadDotenv: false }),
      channel: "irc",
      isGroup: false,
      includeFirstTurnPreamble: true,
      channelCapabilities: hub.getChannelCapabilities("irc::#general"),
    });
    expect(composed.text).not.toContain("MEDIA:<path>");

    router.stop();
  });
});
