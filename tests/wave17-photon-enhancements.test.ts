import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GatewayConfig } from "../src/config.js";
import type { InboundAttachment, PhotonNativeCapabilities } from "../src/types.js";

const holder = vi.hoisted(() => ({
  lastImessageConfig: undefined as any,
}));

vi.mock("spectrum-ts", () => ({
  Spectrum: vi.fn((opts: any) => {
    return new Promise((_resolve, reject) => {
      const onAbort = () => reject(new Error("spectrum init aborted"));
      if (opts?.signal?.aborted) {
        onAbort();
        return;
      }
      opts?.signal?.addEventListener?.("abort", onAbort, { once: true });
    });
  }),
  attachment: vi.fn((input: any, options?: any) => ({ __kind: "attachment", input, options })),
  markdown: vi.fn((content: string) => ({ __kind: "markdown", content })),
  richlink: vi.fn((content: string) => ({ __kind: "richlink", content })),
  text: vi.fn((content: string) => ({ __kind: "text", content })),
  voice: vi.fn((input: any, options?: any) => ({ __kind: "voice", input, options })),
  poll: vi.fn((title: string, options: string[]) => ({ __kind: "poll", title, options })),
}));

vi.mock("spectrum-ts/providers/imessage", () => ({
  effect: vi.fn((content: any, effectId: string) => ({ __kind: "effect", content, effectId })),
  background: vi.fn((input: any, options?: any) => ({ __kind: "background", input, options })),
  nativeContactCard: vi.fn(() => ({ __kind: "contactCard" })),
  imessage: Object.assign(vi.fn(() => ({ type: "dm", sender: { service: "iMessage" } })), {
    config: vi.fn((cfg: any) => {
      holder.lastImessageConfig = cfg;
      return { __provider: "imessage", cfg };
    }),
    effect: { message: { slam: "com.apple.MobileSMS.expressivesend.impact" } },
  }),
}));

const { PhotonChannelAdapter } = await import("../src/photon/adapter.js");
const { handlePhotonNativeCommand, isUnsupportedPhotonBackendError } = await import(
  "../src/gateway/commands/photon.js"
);
const imessageProvider = await import("spectrum-ts/providers/imessage");

const CHAT_ID = "+15550001234";
const SPACE_ID = "any;-;+15550001234";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.PHOTON_HEARTBEAT_TIMEOUT_MS;
  delete process.env.PHOTON_PROBE_SPACE_ID;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function makeConfig(photonOverrides: Partial<GatewayConfig["photon"]> = {}): GatewayConfig {
  return {
    allowedSenders: new Set([CHAT_ID]),
    allowGroups: false,
    groupMentionPatterns: ["@agy"],
    agyBin: "agy",
    defaultCwd: os.tmpdir(),
    approvalMode: "interactive",
    healthEnabled: false,
    healthHost: "127.0.0.1",
    healthPort: 0,
    quotaWarnThreshold: 0,
    dataDir: path.join(os.tmpdir(), "agw-wave17-photon-test"),
    logLevel: "info",
    photon: {
      projectId: "test-project-id",
      projectSecret: "test-project-secret",
      readReceipts: true,
      reactions: true,
      ...photonOverrides,
    },
  };
}

function makeAdapter(
  options: {
    startupTimeoutMs?: number;
    connectTimeoutMs?: number;
    heartbeatTimeoutMs?: number;
    photon?: Partial<GatewayConfig["photon"]>;
  } = {},
): InstanceType<typeof PhotonChannelAdapter> {
  return new PhotonChannelAdapter(makeConfig(options.photon), {
    startupTimeoutMs: options.startupTimeoutMs,
    connectTimeoutMs: options.connectTimeoutMs,
    heartbeatTimeoutMs: options.heartbeatTimeoutMs,
  });
}

function fakeSpace(overrides: Record<string, unknown> = {}) {
  return {
    id: SPACE_ID,
    send: vi.fn(async () => ({ id: "sent-1", direction: "outbound" })),
    getMessage: vi.fn(),
    startTyping: vi.fn(),
    stopTyping: vi.fn(),
    ...overrides,
  } as any;
}

function withSpace(adapter: InstanceType<typeof PhotonChannelAdapter>, space: any) {
  (adapter as any).spacesByChatId.set(CHAT_ID, space);
  return adapter;
}

async function extract(
  adapter: InstanceType<typeof PhotonChannelAdapter>,
  content: any,
  rawMessage?: any,
): Promise<{
  textParts: string[];
  attachments: unknown[];
  replyToMessageId?: string;
  replyToText?: string;
  replyToIsOwnMessage?: boolean;
  ignored: boolean;
}> {
  return (adapter as any).extractInboundContent(CHAT_ID, content, Date.now(), rawMessage);
}

describe("surfaceReactions gating (default off)", () => {
  const reactionContent = () => ({
    type: "reaction",
    emoji: "❤️",
    target: {
      id: "target-1",
      direction: "inbound",
      content: { type: "text", text: "hello there" },
    },
  });

  it("ignores inbound reaction messages when surfaceReactions is unset", async () => {
    const adapter = makeAdapter();
    const result = await extract(adapter, reactionContent(), { id: "r1", direction: "inbound" });

    expect(result.ignored).toBe(true);
    expect(result.textParts).toEqual([]);
    expect(result.attachments).toEqual([]);
  });

  it("ignores inbound reaction messages when surfaceReactions is explicitly false", async () => {
    const adapter = makeAdapter({ photon: { surfaceReactions: false } });
    const result = await extract(adapter, reactionContent(), { id: "r1", direction: "inbound" });

    expect(result.ignored).toBe(true);
    expect(result.textParts).toEqual([]);
  });

  it("never dispatches reaction-only messages to the handler by default", async () => {
    const adapter = makeAdapter();
    let dispatched = 0;
    (adapter as any).onMessageHandler = () => {
      dispatched += 1;
    };

    await (adapter as any).handleRawMessage(
      { id: SPACE_ID },
      {
        id: "reaction-ignored",
        direction: "inbound",
        platform: "test",
        content: reactionContent(),
        sender: { id: "any;-;+15550009999" },
        timestamp: new Date(1_700_000_000_000),
      },
    );

    expect(dispatched).toBe(0);
  });

  it("still ignores read/typing/effect/custom with surfaceReactions enabled", async () => {
    const adapter = makeAdapter({ photon: { surfaceReactions: true } });
    for (const type of ["read", "typing", "effect", "custom"]) {
      const result = await extract(adapter, { type }, { id: `x-${type}`, direction: "inbound" });
      expect(result.ignored).toBe(true);
    }
  });
});

describe("surfaceReactions: true — tapbacks, effects, and stickers", () => {
  it("surfaces an inbound tapback quoting the target snippet", async () => {
    const adapter = makeAdapter({ photon: { surfaceReactions: true } });
    const result = await extract(
      adapter,
      {
        type: "reaction",
        emoji: "❤️",
        target: {
          id: "target-1",
          direction: "outbound",
          content: { type: "text", text: "Deploy finished" },
        },
      },
      { id: "r2", direction: "inbound" },
    );

    expect(result.ignored).toBe(false);
    expect(result.textParts).toEqual(['[Tapback ❤️ on "Deploy finished"]']);
    expect(result.replyToMessageId).toBe("target-1");
    expect(result.replyToText).toBe("Deploy finished");
    expect(result.replyToIsOwnMessage).toBe(true);
  });

  it("omits the snippet when the target content is empty and leaves own-message flag unset", async () => {
    const adapter = makeAdapter({ photon: { surfaceReactions: true } });
    const result = await extract(
      adapter,
      {
        type: "reaction",
        emoji: "👍",
        target: { id: "target-2", direction: "inbound", content: { type: "text", text: "   " } },
      },
      { id: "r3", direction: "inbound" },
    );

    expect(result.textParts).toEqual(["[Tapback 👍]"]);
    expect(result.replyToText).toBeUndefined();
    expect(result.replyToIsOwnMessage).toBeUndefined();
  });

  it("truncates the quoted snippet to 80 characters", async () => {
    const adapter = makeAdapter({ photon: { surfaceReactions: true } });
    const longText = "x".repeat(120);
    const result = await extract(
      adapter,
      {
        type: "reaction",
        emoji: "😂",
        target: { id: "target-3", direction: "inbound", content: { type: "text", text: longText } },
      },
      { id: "r4", direction: "inbound" },
    );

    expect(result.textParts[0]).toBe(`[Tapback 😂 on "${"x".repeat(80)}"]`);
  });

  it("loop guard: never surfaces reactions whose raw message is outbound", async () => {
    const adapter = makeAdapter({ photon: { surfaceReactions: true } });
    const result = await extract(
      adapter,
      {
        type: "reaction",
        emoji: "❤️",
        target: { id: "target-4", direction: "inbound", content: { type: "text", text: "hi" } },
      },
      { id: "r5", direction: "outbound" },
    );

    expect(result.ignored).toBe(true);
    expect(result.textParts).toEqual([]);
  });

  it("annotates message effects (deduplicated) and inbound placed stickers", async () => {
    const adapter = makeAdapter({ photon: { surfaceReactions: true } });
    const result = await extract(adapter, { type: "text", text: "boom" }, {
      id: "m-effects",
      direction: "inbound",
      formatting: [
        {
          effectName: "com.apple.MobileSMS.expressivesend.impact",
          start: 0,
          length: 4,
          type: "effect",
        },
        {
          effectName: "com.apple.MobileSMS.expressivesend.impact",
          start: 0,
          length: 4,
          type: "effect",
        },
        { effectName: "com.apple.MobileSMS.expressivesend.loud", start: 0, length: 4, type: "effect" },
      ],
      placedStickers: [{ isFromMe: false }, { isFromMe: true }],
    });

    expect(result.ignored).toBe(false);
    expect(result.textParts).toEqual([
      "boom",
      "[Effect: com.apple.MobileSMS.expressivesend.impact, com.apple.MobileSMS.expressivesend.loud]",
      "[Sticker placed (1)]",
    ]);
  });

  it("does not annotate effects or stickers when surfaceReactions is false", async () => {
    const adapter = makeAdapter();
    const result = await extract(adapter, { type: "text", text: "boom" }, {
      id: "m-effects-off",
      direction: "inbound",
      formatting: [{ effectName: "com.apple.MobileSMS.expressivesend.impact" }],
      placedStickers: [{ isFromMe: false }],
    });

    expect(result.textParts).toEqual(["boom"]);
  });

  it("delivers tapbacks through handleRawMessage with reply metadata", async () => {
    const adapter = makeAdapter({ photon: { surfaceReactions: true } });
    const received: Array<{ text: string; replyToMessageId?: string; replyToIsOwnMessage?: boolean }> =
      [];
    (adapter as any).onMessageHandler = (message: any) => {
      received.push(message);
    };

    await (adapter as any).handleRawMessage(
      { id: SPACE_ID },
      {
        id: "tapback-inbound",
        direction: "inbound",
        platform: "test",
        content: {
          type: "reaction",
          emoji: "❤️",
          target: {
            id: "own-msg-1",
            direction: "outbound",
            content: { type: "text", text: "Deploy finished" },
          },
        },
        sender: { id: "any;-;+15550009999" },
        timestamp: new Date(1_700_000_000_000),
      },
    );

    expect(received).toHaveLength(1);
    expect(received[0]!.text).toBe('[Tapback ❤️ on "Deploy finished"]');
    expect(received[0]!.replyToMessageId).toBe("own-msg-1");
    expect(received[0]!.replyToIsOwnMessage).toBe(true);
  });
});

describe("setBackground presets, https images, and photo buffers", () => {
  it("sends clear, presets, and validated https image URLs", async () => {
    const send = vi.fn(async () => ({ id: "bg-1", direction: "outbound" }));
    const adapter = withSpace(makeAdapter(), fakeSpace({ send }));
    const backgroundMock = vi.mocked(imessageProvider.background);

    await adapter.setBackground(CHAT_ID, "clear");
    expect(backgroundMock).toHaveBeenLastCalledWith("clear");

    await adapter.setBackground(CHAT_ID, "SKYDUSK");
    expect(backgroundMock).toHaveBeenLastCalledWith({ preset: "skyDusk" });

    const imageBytes = Buffer.from("fake-jpeg-wallpaper");
    const adapterWithSafeFetch = withSpace(
      new PhotonChannelAdapter(
        makeConfig(),
        {
          backgroundFetchDeps: {
            lookup: async () => [{ address: "93.184.216.34", family: 4 }],
            fetchImpl: async () =>
              new Response(imageBytes, {
                status: 200,
                headers: { "content-type": "image/jpeg" },
              }),
          },
        },
      ),
      fakeSpace({ send }),
    );
    await adapterWithSafeFetch.setBackground(CHAT_ID, "https://cdn.example.com/wallpaper.jpg");
    const [urlInput, urlOptions] = backgroundMock.mock.calls.at(-1)!;
    expect(Buffer.isBuffer(urlInput)).toBe(true);
    expect((urlInput as Buffer).equals(imageBytes)).toBe(true);
    expect(urlOptions).toEqual({ mimeType: "image/jpeg" });
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("blocks DNS rebinding to private IPs and unsafe redirects in /bg HTTPS image fetch", async () => {
    const send = vi.fn(async () => ({ id: "bg-ssrf", direction: "outbound" }));

    // Public hostname resolving to loopback/metadata IP via DNS
    const dnsRebindAdapter = withSpace(
      new PhotonChannelAdapter(makeConfig(), {
        backgroundFetchDeps: {
          lookup: async () => [{ address: "169.254.169.254", family: 4 }],
          fetchImpl: async () => {
            throw new Error("fetch must not run after private DNS resolution");
          },
        },
      }),
      fakeSpace({ send }),
    );
    await expect(
      dnsRebindAdapter.setBackground(CHAT_ID, "https://rebind.example.com/bg.jpg"),
    ).rejects.toThrow(/loopback\/private IP/i);

    // Public hostname resolving to IPv4-mapped IPv6 loopback (::ffff:7f00:1)
    const ipv6MappedAdapter = withSpace(
      new PhotonChannelAdapter(makeConfig(), {
        backgroundFetchDeps: {
          lookup: async () => [{ address: "::ffff:7f00:1", family: 6 }],
          fetchImpl: async () => {
            throw new Error("fetch must not run for ::ffff:7f00:1");
          },
        },
      }),
      fakeSpace({ send }),
    );
    await expect(
      ipv6MappedAdapter.setBackground(CHAT_ID, "https://mapped.example.com/bg.jpg"),
    ).rejects.toThrow(/loopback\/private IP/i);

    // Public HTTPS URL redirecting to a private host
    const redirectSsrfAdapter = withSpace(
      new PhotonChannelAdapter(makeConfig(), {
        backgroundFetchDeps: {
          lookup: async () => [{ address: "93.184.216.34", family: 4 }],
          fetchImpl: async () =>
            new Response(null, {
              status: 302,
              headers: { location: "https://10.0.0.1/internal.png" },
            }),
        },
      }),
      fakeSpace({ send }),
    );
    await expect(
      redirectSsrfAdapter.setBackground(CHAT_ID, "https://cdn.example.com/redirect"),
    ).rejects.toThrow(/loopback\/private host/i);

    // Public HTTPS URL returning non-image HTML
    const nonImageAdapter = withSpace(
      new PhotonChannelAdapter(makeConfig(), {
        backgroundFetchDeps: {
          lookup: async () => [{ address: "93.184.216.34", family: 4 }],
          fetchImpl: async () =>
            new Response("<html>not an image</html>", {
              status: 200,
              headers: { "content-type": "text/html" },
            }),
        },
      }),
      fakeSpace({ send }),
    );
    await expect(
      nonImageAdapter.setBackground(CHAT_ID, "https://cdn.example.com/page"),
    ).rejects.toThrow(/non-image Content-Type/i);

    expect(send).not.toHaveBeenCalled();
  });

  it("rejects plain http:// URLs and SSRF loopback/private https hosts", async () => {
    const send = vi.fn(async () => ({ id: "bg-x", direction: "outbound" }));
    const adapter = withSpace(makeAdapter(), fakeSpace({ send }));

    await expect(
      adapter.setBackground(CHAT_ID, "http://cdn.example.com/wallpaper.jpg"),
    ).rejects.toThrow(/Unknown background preset/i);
    await expect(adapter.setBackground(CHAT_ID, "https://127.0.0.1/bg.jpg")).rejects.toThrow(
      /loopback\/private/i,
    );
    await expect(adapter.setBackground(CHAT_ID, "https://localhost/bg.jpg")).rejects.toThrow(
      /loopback\/private/i,
    );
    await expect(adapter.setBackground(CHAT_ID, "https://192.168.0.10/bg.jpg")).rejects.toThrow(
      /loopback\/private/i,
    );
    await expect(adapter.setBackground(CHAT_ID, "https://[::1]/bg.jpg")).rejects.toThrow(
      /loopback\/private/i,
    );
    await expect(adapter.setBackground(CHAT_ID, "https://10.1.2.3/bg.jpg")).rejects.toThrow(
      /loopback\/private/i,
    );
    expect(send).not.toHaveBeenCalled();
  });

  it("sends in-memory photo buffers with the provided or default mime type", async () => {
    const send = vi.fn(async () => ({ id: "bg-photo", direction: "outbound" }));
    const adapter = withSpace(makeAdapter(), fakeSpace({ send }));
    const backgroundMock = vi.mocked(imessageProvider.background);

    const buffer = Buffer.from("fake-photo-bytes");
    await adapter.setBackground(CHAT_ID, "attachment", { buffer, mimeType: "image/png" });
    let [input, options] = backgroundMock.mock.calls.at(-1)!;
    expect(input).toBe(buffer);
    expect(options).toEqual({ mimeType: "image/png" });

    await adapter.setBackground(CHAT_ID, "", { buffer });
    [input, options] = backgroundMock.mock.calls.at(-1)!;
    expect(input).toBe(buffer);
    expect(options).toEqual({ mimeType: "image/jpeg" });
    expect(send).toHaveBeenCalledTimes(2);
  });
});

class FakePhotonAdapter implements PhotonNativeCapabilities {
  bgCalls: Array<{
    chatId: string;
    value: string;
    attachment?: { buffer: Buffer; mimeType?: string };
  }> = [];
  bgError?: unknown;

  async sendPoll(): Promise<{ messageId?: string }> {
    return { messageId: "poll-1" };
  }

  async setBackground(
    chatId: string,
    value: string,
    attachment?: { buffer: Buffer; mimeType?: string },
  ): Promise<void> {
    this.bgCalls.push({ chatId, value, attachment });
    if (this.bgError) {
      throw this.bgError;
    }
  }

  async shareContactCard(): Promise<void> {}

  async unsendLastMessage(): Promise<{ ok: boolean; messageId?: string; reason?: string }> {
    return { ok: true, messageId: "msg-1" };
  }
}

function makeCommandCtx(
  adapter: unknown,
  overrides: Partial<{
    args: string;
    attachments: InboundAttachment[];
  }> = {},
): {
  ctx: {
    cmd: string;
    args: string;
    chatId: string;
    rawChatId: string;
    channelName: string;
    replyToMessageId?: string;
    attachments?: InboundAttachment[];
    adapter?: unknown;
    unsupportedCommands?: Set<string>;
    sendReply: (chatId: string, text: string, replyToMessageId?: string) => Promise<void>;
  };
  replies: string[];
} {
  const replies: string[] = [];
  const ctx = {
    cmd: "bg",
    args: overrides.args ?? "",
    chatId: "photon::+15550001234",
    rawChatId: CHAT_ID,
    channelName: "photon",
    replyToMessageId: "msg-1",
    attachments: overrides.attachments,
    adapter,
    unsupportedCommands: new Set<string>(),
    sendReply: async (_chatId: string, text: string) => {
      replies.push(text);
    },
  };
  return { ctx, replies };
}

describe("handlePhotonNativeCommand /bg photo attachments", () => {
  it("applies an attached image buffer as the chat background", async () => {
    const adapter = new FakePhotonAdapter();
    const imageBuffer = Buffer.from("img-bytes");
    const { ctx, replies } = makeCommandCtx(adapter, {
      args: "",
      attachments: [{ type: "image", mimeType: "image/png", data: imageBuffer }],
    });

    expect(await handlePhotonNativeCommand(ctx)).toBe(true);
    expect(adapter.bgCalls).toHaveLength(1);
    expect(adapter.bgCalls[0]).toEqual({
      chatId: CHAT_ID,
      value: "attachment",
      attachment: { buffer: imageBuffer, mimeType: "image/png" },
    });
    expect(replies.at(-1)).toContain("photo");
  });

  it("reads an attachment from localPath when inline data is absent", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agw-wave17-bg-"));
    tempDirs.push(dir);
    const filePath = path.join(dir, "photo.png");
    await fs.writeFile(filePath, "png-bytes");

    const adapter = new FakePhotonAdapter();
    const { ctx } = makeCommandCtx(adapter, {
      args: "photo",
      attachments: [{ type: "image", mimeType: "image/png", localPath: filePath }],
    });

    await handlePhotonNativeCommand(ctx);
    expect(adapter.bgCalls).toHaveLength(1);
    expect(adapter.bgCalls[0]?.attachment?.buffer?.toString()).toBe("png-bytes");
    expect(adapter.bgCalls[0]?.attachment?.mimeType).toBe("image/png");
  });

  it("keeps listing presets for bare /bg without an attachment", async () => {
    const adapter = new FakePhotonAdapter();
    const { ctx, replies } = makeCommandCtx(adapter, { args: "" });

    await handlePhotonNativeCommand(ctx);
    expect(adapter.bgCalls).toHaveLength(0);
    expect(replies.at(-1)).toContain("skyDusk");
  });

  it("shows usage for /bg photo without an attachment", async () => {
    const adapter = new FakePhotonAdapter();
    const { ctx, replies } = makeCommandCtx(adapter, { args: "photo" });

    await handlePhotonNativeCommand(ctx);
    expect(adapter.bgCalls).toHaveLength(0);
    expect(replies.at(-1)).toContain("https-image-url");
    expect(replies.at(-1)).toContain("attach a photo");
  });

  it("clears the background", async () => {
    const adapter = new FakePhotonAdapter();
    const { ctx, replies } = makeCommandCtx(adapter, { args: "clear" });

    await handlePhotonNativeCommand(ctx);
    expect(adapter.bgCalls).toEqual([{ chatId: CHAT_ID, value: "clear", attachment: undefined }]);
    expect(replies.at(-1)).toContain("Chat background cleared");
  });

  it("marks /bg unsupported cleanly when the backend reports SetPresetBackground not implemented", async () => {
    const adapter = new FakePhotonAdapter();
    adapter.bgError = new Error("SetPresetBackground not implemented");
    const { ctx, replies } = makeCommandCtx(adapter, { args: "skyDusk" });

    await handlePhotonNativeCommand(ctx);
    expect(adapter.bgCalls).toHaveLength(1);
    expect(ctx.unsupportedCommands?.has("bg")).toBe(true);
    expect(replies.at(-1)).toContain("not supported by your current Photon backend/line");

    // Subsequent /bg calls short-circuit without hitting the adapter again
    await handlePhotonNativeCommand({ ...ctx, args: "clear" });
    expect(adapter.bgCalls).toHaveLength(1);
    expect(replies.at(-1)).toContain("not supported by the current Photon backend/line");
  });

  it("marks the photo path unsupported when the backend rejects with UNIMPLEMENTED", async () => {
    const adapter = new FakePhotonAdapter();
    adapter.bgError = new Error("12 UNIMPLEMENTED: SetPresetBackground");
    const { ctx, replies } = makeCommandCtx(adapter, {
      args: "",
      attachments: [{ type: "image", mimeType: "image/png", data: Buffer.from("x") }],
    });

    await handlePhotonNativeCommand(ctx);
    expect(adapter.bgCalls).toHaveLength(1);
    expect(ctx.unsupportedCommands?.has("bg")).toBe(true);
    expect(replies.at(-1)).toContain("not supported by your current Photon backend/line");
  });

  it("classifies SetPresetBackground errors as unsupported backend signals", () => {
    expect(isUnsupportedPhotonBackendError(new Error("SetPresetBackground not implemented"))).toBe(
      true,
    );
    expect(isUnsupportedPhotonBackendError(new Error("12 UNIMPLEMENTED: SetPresetBackground"))).toBe(
      true,
    );
    expect(isUnsupportedPhotonBackendError("Unknown background preset: foo")).toBe(false);
  });
});

describe("heartbeat timeout diagnostics", () => {
  it("records stream and lineId in getStats().lastError", async () => {
    holder.lastImessageConfig = undefined;
    const adapter = makeAdapter({
      startupTimeoutMs: 10,
      connectTimeoutMs: 5_000,
      heartbeatTimeoutMs: 1,
    });

    await adapter.start(() => {});
    await vi.waitFor(() => expect(holder.lastImessageConfig).toBeDefined());

    const onHeartbeat = holder.lastImessageConfig?.onHeartbeat;
    expect(typeof onHeartbeat).toBe("function");
    onHeartbeat({ stream: "messages", lineId: "line-77", receivedAt: Date.now() });

    await new Promise((resolve) => setTimeout(resolve, 15));
    const watchdog = (adapter as any).watchdog;
    expect(watchdog).toBeDefined();
    expect(await watchdog.checkOnce()).toBe("heartbeat_timeout");

    const stats = adapter.getStats();
    expect(stats.lastError).toContain("stream=messages");
    expect(stats.lastError).toContain("line=line-77");

    await adapter.stop();
  });
});
