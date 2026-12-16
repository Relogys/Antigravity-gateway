import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgyAcpClient, MAX_INLINE_IMAGE_BYTES } from "../src/acp/client.js";
import { MultiChannelHub } from "../src/channels/hub.js";
import { resolveInboundMediaDir } from "../src/channels/utils.js";
import { loadConfig, type GatewayConfig } from "../src/config.js";
import {
  DEFAULT_ATTACHMENT_MATERIALIZE_CONCURRENCY,
  MAX_INLINE_ATTACHMENT_BYTES,
  materializeInboundAttachments,
} from "../src/gateway/attachments.js";
import {
  GatewayRouter,
  type ExtendedAgentBackend,
} from "../src/gateway/router.js";
import { LoopScheduler } from "../src/gateway/scheduler.js";
import { GatewayStore } from "../src/gateway/store.js";
import { PhotonChannelAdapter } from "../src/photon/adapter.js";
import type {
  AgentTurnInput,
  AgentTurnResult,
  ChannelAdapter,
  InboundAttachment,
  OutboundMessage,
  PhotonNativeCapabilities,
} from "../src/types.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agw-deferred-media-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

class RecordingBackend implements ExtendedAgentBackend {
  turnCalls: AgentTurnInput[] = [];

  async stop(): Promise<void> {}

  async sendTurn(input: AgentTurnInput): Promise<AgentTurnResult> {
    this.turnCalls.push(input);
    return {
      sessionId: "sess-1",
      text: "ok",
      stopReason: "end_turn",
    };
  }

  async cancelTurn(): Promise<boolean> {
    return false;
  }

  async resetSession(): Promise<void> {}
  async listSessions() {
    return [];
  }
}

class FakePhotonChannel implements ChannelAdapter, PhotonNativeCapabilities {
  readonly name = "photon";
  readonly sent: OutboundMessage[] = [];
  readonly bgCalls: Array<{
    chatId: string;
    value: string;
    options?: { buffer?: Buffer; mimeType?: string };
  }> = [];

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  isConnected(): boolean {
    return true;
  }
  async sendMessage(msg: OutboundMessage): Promise<{ messageId?: string }> {
    this.sent.push(msg);
    return { messageId: `out-${this.sent.length}` };
  }
  async sendPoll() {
    return { messageId: "poll-1" };
  }
  async setBackground(
    chatId: string,
    value: string,
    options?: { buffer?: Buffer; mimeType?: string },
  ): Promise<void> {
    this.bgCalls.push({ chatId, value, options });
  }
  async shareContactCard(): Promise<void> {}
  async unsendLastMessage() {
    return { ok: true };
  }
}

async function setupHarness(configOverrides: Partial<GatewayConfig> = {}) {
  const dir = await makeTempDir();
  const dataDir = path.join(dir, "data");
  await fs.mkdir(dataDir, { recursive: true });

  const config: GatewayConfig = {
    ...loadConfig(
      {
        DATA_DIR: dataDir,
        DEFAULT_CWD: dir,
        PROMPT_DYNAMIC_HEADER: "false",
        PROMPT_CAPABILITY_HINTS: "false",
        INGRESS_DEBOUNCE_MS: "0",
      },
      { loadDotenv: false },
    ),
    allowedSenders: new Set(["+15550001111"]),
    allowGroups: true,
    groupMentionPatterns: ["@agy"],
    photon: {
      projectId: "proj-1",
      projectSecret: "sec-1",
      readReceipts: false,
      reactions: false,
      nativeCommands: new Set(["bg", "poll", "unsend", "card"]),
    },
    ...configOverrides,
  };

  const photonAdapter = new PhotonChannelAdapter(config);
  const channel = new FakePhotonChannel();
  const hub = new MultiChannelHub([channel]);
  const store = new GatewayStore(dataDir);
  await store.load();
  const scheduler = new LoopScheduler({ store, channel: hub });
  const backend = new RecordingBackend();
  const router = new GatewayRouter({
    config,
    channel: hub,
    backend,
    store,
    scheduler,
    typingIntervalMs: 0,
    quotaFetcher: async () => ({
      available: false,
      fetchedAt: Date.now(),
      groups: [],
    }),
  });
  router.markReady();

  // Wire PhotonChannelAdapter inbound delivery directly into GatewayRouter
  (photonAdapter as any).onMessageHandler = async (msg: any) => {
    await router.handleInbound({
      ...msg,
      chatId: `photon::${msg.chatId}`,
    });
  };

  const photonMediaDir = path.join(resolveInboundMediaDir(dataDir), "photon");

  return {
    dir,
    dataDir,
    photonMediaDir,
    config,
    photonAdapter,
    channel,
    backend,
    router,
  };
}

async function listFilesSafe(dir: string): Promise<string[]> {
  try {
    return await fs.readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw err;
  }
}

describe("Deferred Photon media download until router authorization", () => {
  it("performs zero rawContent.read() calls and writes zero files for an unmentioned group bubble with multiple attachments", async () => {
    const { photonAdapter, backend, photonMediaDir } = await setupHarness();

    const read1 = vi.fn(async () => Buffer.from("photo-bytes-1"));
    const read2 = vi.fn(async () => Buffer.from("pdf-bytes-2"));
    const read3 = vi.fn(async () => Buffer.from("video-bytes-3"));

    await (photonAdapter as any).handleRawMessage(
      { id: "iMessage;+;chat-group-1" },
      {
        id: "msg-group-unmentioned",
        direction: "inbound",
        platform: "test",
        sender: { id: "any;-;+15550001111" },
        timestamp: new Date(1_700_000_000_000),
        content: {
          type: "group",
          items: [
            {
              id: "item-text",
              direction: "inbound",
              content: { type: "text", text: "check out these files everyone" },
            },
            {
              id: "item-1",
              direction: "inbound",
              content: {
                type: "attachment",
                id: "att-1",
                name: "vacation.jpg",
                mimeType: "image/jpeg",
                size: 13,
                read: read1,
              },
            },
            {
              id: "item-2",
              direction: "inbound",
              content: {
                type: "attachment",
                id: "att-2",
                name: "slides.pdf",
                mimeType: "application/pdf",
                size: 11,
                read: read2,
              },
            },
            {
              id: "item-3",
              direction: "inbound",
              content: {
                type: "attachment",
                id: "att-3",
                name: "clip.mp4",
                mimeType: "video/mp4",
                size: 13,
                read: read3,
              },
            },
          ],
        },
      },
    );

    expect(read1).not.toHaveBeenCalled();
    expect(read2).not.toHaveBeenCalled();
    expect(read3).not.toHaveBeenCalled();
    expect(backend.turnCalls).toHaveLength(0);
    expect(await listFilesSafe(photonMediaDir)).toEqual([]);
  });

  it("sends pairing reply for an unauthorized DM with an attachment without calling rawContent.read()", async () => {
    const { photonAdapter, channel, backend, photonMediaDir } = await setupHarness();

    const readSpy = vi.fn(async () => Buffer.from("secret-doc-bytes"));

    await (photonAdapter as any).handleRawMessage(
      { id: "any;-;+15559998888" },
      {
        id: "msg-unauth-dm",
        direction: "inbound",
        platform: "test",
        sender: { id: "any;-;+15559998888" },
        timestamp: new Date(1_700_000_000_000),
        content: {
          type: "attachment",
          id: "att-unauth",
          name: "invoice.pdf",
          mimeType: "application/pdf",
          size: 16,
          read: readSpy,
        },
      },
    );

    expect(readSpy).not.toHaveBeenCalled();
    expect(backend.turnCalls).toHaveLength(0);
    expect(channel.sent).toHaveLength(1);
    expect(channel.sent[0]!.text).toContain("Access pending approval");
    expect(await listFilesSafe(photonMediaDir)).toEqual([]);
  });

  it("materializes an authorized 5 MiB image and 15 MiB PDF, drops PDF data, and builds identical ACP prompt blocks", async () => {
    const { photonAdapter, backend, photonMediaDir } = await setupHarness();

    const imageBytes = Buffer.alloc(5 * 1024 * 1024, 0xaa);
    const pdfBytes = Buffer.alloc(15 * 1024 * 1024, 0xbb);
    const readImage = vi.fn(async () => imageBytes);
    const readPdf = vi.fn(async () => pdfBytes);

    await (photonAdapter as any).handleRawMessage(
      { id: "any;-;+15550001111" },
      {
        id: "msg-auth-mixed",
        direction: "inbound",
        platform: "test",
        sender: { id: "any;-;+15550001111" },
        timestamp: new Date(1_700_000_000_000),
        content: {
          type: "group",
          items: [
            {
              id: "item-txt",
              direction: "inbound",
              content: { type: "text", text: "Please review both" },
            },
            {
              id: "item-img",
              direction: "inbound",
              content: {
                type: "attachment",
                id: "att-img-5m",
                name: "diagram.png",
                mimeType: "image/png",
                size: imageBytes.byteLength,
                read: readImage,
              },
            },
            {
              id: "item-pdf",
              direction: "inbound",
              content: {
                type: "attachment",
                id: "att-pdf-15m",
                name: "spec.pdf",
                mimeType: "application/pdf",
                size: pdfBytes.byteLength,
                read: readPdf,
              },
            },
          ],
        },
      },
    );

    expect(readImage).toHaveBeenCalledTimes(1);
    expect(readPdf).toHaveBeenCalledTimes(1);
    expect(backend.turnCalls).toHaveLength(1);

    const attachments = backend.turnCalls[0]!.attachments ?? [];
    expect(attachments).toHaveLength(2);

    const [imgAtt, pdfAtt] = attachments;
    expect(imgAtt!.localPath).toBeDefined();
    expect(imgAtt!.data).toBeDefined();
    expect(imgAtt!.data!.byteLength).toBe(imageBytes.byteLength);
    expect((await fs.stat(imgAtt!.localPath!)).size).toBe(imageBytes.byteLength);

    expect(pdfAtt!.localPath).toBeDefined();
    expect(pdfAtt!.data).toBeUndefined();
    expect((await fs.stat(pdfAtt!.localPath!)).size).toBe(pdfBytes.byteLength);

    expect((await listFilesSafe(photonMediaDir)).length).toBe(2);

    // Verify AgyAcpClient.buildPromptBlocks emits the image block and PDF path note
    const client = new AgyAcpClient({ agyBin: "agy", defaultCwd: process.cwd() });
    const blocks = await (client as any).buildPromptBlocks(
      "Please review both",
      attachments,
    );
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toEqual({
      type: "image",
      mimeType: "image/png",
      data: imageBytes.toString("base64"),
    });
    expect(blocks[1]).toEqual({
      type: "text",
      text: [
        "Please review both",
        `[Image "diagram.png" also cached at: ${imgAtt!.localPath}]`,
        `[Attached file: spec.pdf, application/pdf, ${pdfBytes.byteLength} bytes — local path: ${pdfAtt!.localPath}]`,
      ].join("\n\n"),
    });
  });

  it("runs /bg with an attached photo from an authorized sender using the materialized file", async () => {
    const { photonAdapter, channel, backend } = await setupHarness();

    const photoBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const readPhoto = vi.fn(async () => photoBytes);

    await (photonAdapter as any).handleRawMessage(
      { id: "any;-;+15550001111" },
      {
        id: "msg-bg-photo",
        direction: "inbound",
        platform: "test",
        sender: { id: "any;-;+15550001111" },
        timestamp: new Date(1_700_000_000_000),
        content: {
          type: "group",
          items: [
            {
              id: "item-cmd",
              direction: "inbound",
              content: { type: "text", text: "/bg" },
            },
            {
              id: "item-photo",
              direction: "inbound",
              content: {
                type: "attachment",
                id: "att-bg-photo",
                name: "wallpaper.jpg",
                mimeType: "image/jpeg",
                size: photoBytes.byteLength,
                read: readPhoto,
              },
            },
          ],
        },
      },
    );

    expect(readPhoto).toHaveBeenCalledTimes(1);
    expect(backend.turnCalls).toHaveLength(0);
    expect(channel.bgCalls).toHaveLength(1);
    expect(channel.bgCalls[0]!.value).toBe("attachment");
    expect(channel.bgCalls[0]!.options?.buffer).toEqual(photoBytes);
    expect(channel.bgCalls[0]!.options?.mimeType).toBe("image/jpeg");
    expect(channel.sent.some((m) => m.text?.includes("Chat background updated from your photo"))).toBe(true);
  });

  it("drops att.data for images larger than MAX_INLINE_IMAGE_BYTES (10 MiB) while persisting to disk", async () => {
    const dir = await makeTempDir();
    const mediaDir = resolveInboundMediaDir(dir);
    const largeImage = Buffer.alloc(MAX_INLINE_IMAGE_BYTES + 1024, 0xcd);
    const att: InboundAttachment = {
      type: "image",
      mimeType: "image/jpeg",
      name: "huge-raw.jpg",
      sizeBytes: largeImage.byteLength,
      guid: "att-large-img",
      read: async () => largeImage,
    };

    await materializeInboundAttachments([att], {
      mediaDir,
      channel: "photon",
      msgId: "msg-large-img",
    });

    expect(att.localPath).toBeDefined();
    expect(att.data).toBeUndefined();
    expect((await fs.stat(att.localPath!)).size).toBe(largeImage.byteLength);
  });

  it("enforces MAX_INLINE_ATTACHMENT_BYTES (20 MiB) on both sizeBytes and returned buffer length and handles read() errors", async () => {
    const dir = await makeTempDir();
    const mediaDir = resolveInboundMediaDir(dir);

    const readSkippedBySize = vi.fn(async () => Buffer.alloc(1));
    const readOversizedReturn = vi.fn(async () =>
      Buffer.alloc(MAX_INLINE_ATTACHMENT_BYTES + 1, 0x01),
    );
    const readThrows = vi.fn(async () => {
      throw new Error("network reset");
    });

    const attachments: InboundAttachment[] = [
      {
        type: "file",
        name: "too-big-metadata.bin",
        sizeBytes: MAX_INLINE_ATTACHMENT_BYTES + 1,
        read: readSkippedBySize,
      },
      {
        type: "file",
        name: "too-big-actual.bin",
        read: readOversizedReturn,
      },
      {
        type: "image",
        mimeType: "image/png",
        name: "broken.png",
        sizeBytes: 1024,
        read: readThrows,
      },
    ];

    await materializeInboundAttachments(attachments, {
      mediaDir,
      channel: "photon",
      msgId: "msg-edge-cases",
    });

    expect(readSkippedBySize).not.toHaveBeenCalled();
    expect(readOversizedReturn).toHaveBeenCalledTimes(1);
    expect(readThrows).toHaveBeenCalledTimes(1);

    for (const att of attachments) {
      expect(att.localPath).toBeUndefined();
      expect(att.data).toBeUndefined();
      expect(att.read).toBeUndefined();
    }
    expect(await listFilesSafe(path.join(mediaDir, "photon"))).toEqual([]);
  });

  it("bounds concurrent attachment downloads per message to 3 and bypasses already-materialized attachments", async () => {
    const dir = await makeTempDir();
    const mediaDir = resolveInboundMediaDir(dir);

    let active = 0;
    let maxActive = 0;
    const alreadySavedRead = vi.fn(async () => Buffer.from("should-not-run"));

    const attachments: InboundAttachment[] = [
      {
        type: "image",
        name: "already-local.png",
        localPath: "/tmp/already-saved.png",
        read: alreadySavedRead,
      },
      ...Array.from({ length: 7 }, (_, i) => ({
        type: "file" as const,
        name: `file-${i}.txt`,
        sizeBytes: 10,
        guid: `att-${i}`,
        read: async () => {
          active += 1;
          if (active > maxActive) maxActive = active;
          await new Promise((r) => setTimeout(r, 15));
          active -= 1;
          return Buffer.from(`payload-${i}`);
        },
      })),
    ];

    await materializeInboundAttachments(attachments, {
      mediaDir,
      channel: "photon",
      msgId: "msg-bounded",
    });

    expect(alreadySavedRead).not.toHaveBeenCalled();
    expect(maxActive).toBeLessThanOrEqual(DEFAULT_ATTACHMENT_MATERIALIZE_CONCURRENCY);
    expect(maxActive).toBe(DEFAULT_ATTACHMENT_MATERIALIZE_CONCURRENCY);
    for (let i = 1; i < attachments.length; i += 1) {
      expect(attachments[i]!.localPath).toBeDefined();
      expect(attachments[i]!.data).toBeUndefined();
    }
  });
});
