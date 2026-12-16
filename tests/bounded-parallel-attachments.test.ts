import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import { AgyAcpClient } from "../src/acp/client.js";
import {
  DiscordChannelAdapter,
  type DiscordClientLike,
} from "../src/channels/discord.js";
import {
  MattermostChannelAdapter,
  type MattermostWebSocketLike,
} from "../src/channels/mattermost.js";
import {
  OneBotChannelAdapter,
  type OneBotSocketLike,
} from "../src/channels/onebot.js";
import {
  SlackChannelAdapter,
  type SlackAppLike,
} from "../src/channels/slack.js";
import {
  DEFAULT_ATTACHMENT_CONCURRENCY,
  mapWithConcurrency,
} from "../src/channels/utils.js";
import {
  WeixinChannelAdapter,
  type WeixinMessage,
} from "../src/channels/weixin.js";
import { loadConfig, type GatewayConfig } from "../src/config.js";
import type { InboundAttachment, InboundMessage } from "../src/types.js";

const COUNT = 6;
const DELAY_MS = 45;
const SEQUENTIAL_THRESHOLD_MS = COUNT * DELAY_MS * 0.85;
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03,
]);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-parallel-att-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function makeConfig(dataDir: string): GatewayConfig {
  return loadConfig(
    {
      DATA_DIR: dataDir,
      DISCORD_BOT_TOKEN: "test-discord-token",
      SLACK_BOT_TOKEN: "xoxb-test",
      SLACK_APP_TOKEN: "xapp-test",
      WEIXIN_BOT_TOKEN: "wx-test-token",
      WEIXIN_ACCOUNT_ID: "bot@im.bot",
      MATTERMOST_BASE_URL: "https://mm.example.test",
      MATTERMOST_BOT_TOKEN: "mm-token",
      ONEBOT_WS_URL: "ws://127.0.0.1:6700",
    },
    { loadDotenv: false },
  );
}

// ============================================================================
// mapWithConcurrency unit tests
// ============================================================================

describe("mapWithConcurrency", () => {
  it("handles empty and single-item inputs", async () => {
    let calls = 0;
    const empty = await mapWithConcurrency([], async () => {
      calls += 1;
      return 1;
    });
    expect(empty).toEqual([]);
    expect(calls).toBe(0);

    const single = await mapWithConcurrency(["only"], async (item, idx) => `${idx}:${item}`);
    expect(single).toEqual(["0:only"]);
  });

  it("preserves input order under out-of-order completion and respects concurrency cap C", async () => {
    const delays = [60, 10, 50, 5, 40, 15, 30, 2];
    let active = 0;
    let maxActive = 0;
    const cap = 3;

    const results = await mapWithConcurrency(
      delays,
      async (delay, idx) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await sleep(delay);
        active -= 1;
        return `item-${idx}`;
      },
      cap,
    );

    expect(results).toEqual(delays.map((_, idx) => `item-${idx}`));
    expect(maxActive).toBe(cap);
  });

  it("clamps non-positive concurrency to 1 and falls back to default for NaN", async () => {
    let active = 0;
    let maxActive = 0;
    const serial = await mapWithConcurrency(
      [1, 2, 3],
      async (n) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await sleep(10);
        active -= 1;
        return n * 2;
      },
      0,
    );
    expect(serial).toEqual([2, 4, 6]);
    expect(maxActive).toBe(1);

    let activeNan = 0;
    let maxActiveNan = 0;
    const fallback = await mapWithConcurrency(
      [0, 1, 2, 3, 4, 5],
      async (n) => {
        activeNan += 1;
        maxActiveNan = Math.max(maxActiveNan, activeNan);
        await sleep(15);
        activeNan -= 1;
        return n;
      },
      Number.NaN,
    );
    expect(fallback).toEqual([0, 1, 2, 3, 4, 5]);
    expect(maxActiveNan).toBe(DEFAULT_ATTACHMENT_CONCURRENCY);
  });

  it("propagates rejections and avoids starting new items after failure", async () => {
    const started: number[] = [];
    await expect(
      mapWithConcurrency(
        [0, 1, 2, 3, 4, 5],
        async (n) => {
          started.push(n);
          await sleep(n === 0 ? 5 : 40);
          if (n === 0) {
            throw new Error("boom");
          }
          return n;
        },
        2,
      ),
    ).rejects.toThrow("boom");
    expect(started.length).toBeLessThan(6);
  });
});

// ============================================================================
// DiscordAdapter.collectAttachments
// ============================================================================

describe("DiscordChannelAdapter bounded parallel attachments", () => {
  it("downloads attachments concurrently within cap, preserves order on partial failure, and uses input index for fallback IDs", async () => {
    const tmp = await makeTempDir();
    const cfg = makeConfig(tmp);
    const emitter = new EventEmitter();
    const fakeClient: DiscordClientLike = Object.assign(emitter, {
      user: { id: "bot-1", tag: "bot#0001" },
      login: async () => "ok",
      destroy: async () => {},
      channels: { fetch: async () => null },
    }) as unknown as DiscordClientLike;

    let active = 0;
    let maxActive = 0;
    const adapter = new DiscordChannelAdapter(cfg, {
      clientFactory: () => fakeClient,
      download: async (url) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        // Reverse delays so later items complete before earlier ones.
        const idx = Number(/doc-(\d+)\.txt/.exec(url)?.[1] ?? 0);
        await sleep(DELAY_MS + (COUNT - idx) * 2);
        active -= 1;
        if (idx === 1 || idx === 4) {
          throw new Error("simulated failure");
        }
        return Buffer.from(`payload-${idx}`);
      },
    });

    const received: InboundMessage[] = [];
    let resolveMsg!: () => void;
    const gotMsg = new Promise<void>((resolve) => {
      resolveMsg = resolve;
    });

    const startPromise = adapter.start((msg) => {
      received.push(msg);
      resolveMsg();
    });
    await sleep(5);
    emitter.emit("clientReady");
    await startPromise;

    const attachments = Array.from({ length: COUNT }, (_, i) => ({
      // Omit `id` to verify fallback uses input index `i`.
      name: `doc-${i}.txt`,
      url: `https://cdn.discordapp.com/attachments/1/${i}/doc-${i}.txt`,
      contentType: "text/plain",
      size: 16,
    }));

    const t0 = performance.now();
    emitter.emit("messageCreate", {
      id: "msg-dc-1",
      channelId: "ch-1",
      author: { id: "user-1", bot: false },
      content: "batch",
      attachments,
      createdTimestamp: Date.now(),
    });
    await gotMsg;
    const elapsedMs = performance.now() - t0;
    await adapter.stop();

    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(DEFAULT_ATTACHMENT_CONCURRENCY);
    expect(elapsedMs).toBeLessThan(SEQUENTIAL_THRESHOLD_MS);

    const msg = received[0]!;
    expect(msg.attachments?.map((a) => a.name)).toEqual([
      "doc-0.txt",
      "doc-2.txt",
      "doc-3.txt",
      "doc-5.txt",
    ]);
    // Fallback cache name should contain `msg-dc-1-<idx>` (e.g., index 2, not out.length 1).
    expect(msg.attachments?.[1]?.localPath).toContain("msg-dc-1-2-doc-2.txt");
    expect(msg.text).toBe(
      "batch\n\n[Attachment not received: doc-1.txt (download failed); doc-4.txt (download failed)]",
    );
  });
});

// ============================================================================
// SlackAdapter.collectAttachments
// ============================================================================

describe("SlackChannelAdapter bounded parallel attachments", () => {
  it("downloads files concurrently within cap, preserves order on partial failure, and uses deterministic index cache names", async () => {
    const tmp = await makeTempDir();
    const cfg = makeConfig(tmp);
    let onMessage: ((arg: { event: unknown }) => Promise<void>) | undefined;
    const fakeApp: SlackAppLike = {
      client: {
        auth: { test: async () => ({ user_id: "U_BOT" }) },
        chat: {
          postMessage: async () => ({ ts: "1" }),
          update: async () => ({}),
          delete: async () => ({}),
        },
        reactions: { add: async () => ({}) },
        files: { uploadV2: async () => ({}) },
      },
      event: (name: string, fn: (arg: { event: unknown }) => Promise<void>) => {
        if (name === "message") onMessage = fn;
      },
      start: async () => {},
      stop: async () => {},
    };

    let active = 0;
    let maxActive = 0;
    const adapter = new SlackChannelAdapter(cfg, {
      appFactory: () => fakeApp,
      download: async (url) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        const idx = Number(/file-(\d+)\.png/.exec(url)?.[1] ?? 0);
        await sleep(DELAY_MS + (COUNT - idx) * 2);
        active -= 1;
        if (idx === 1) {
          throw new Error("slack download boom");
        }
        return Buffer.from(`slack-${idx}`);
      },
    });

    const received: InboundMessage[] = [];
    await adapter.start((msg) => {
      received.push(msg);
    });

    const files = Array.from({ length: COUNT }, (_, i) => ({
      // Omit `id` to verify `${event.ts}-${file.id ?? idx}` uses input index `i`.
      name: `file-${i}.png`,
      mimetype: "image/png",
      size: 16,
      url_private_download: `https://files.slack.com/files-pri/T1/file-${i}.png`,
    }));

    const t0 = performance.now();
    await onMessage!({
      event: {
        type: "message",
        channel: "D123",
        channel_type: "im",
        user: "U1",
        text: "files",
        ts: "1700000000.000100",
        files,
      },
    });
    const elapsedMs = performance.now() - t0;
    await adapter.stop();

    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(DEFAULT_ATTACHMENT_CONCURRENCY);
    expect(elapsedMs).toBeLessThan(SEQUENTIAL_THRESHOLD_MS);

    const msg = received[0]!;
    expect(msg.attachments?.map((a) => a.name)).toEqual([
      "file-0.png",
      "file-2.png",
      "file-3.png",
      "file-4.png",
      "file-5.png",
    ]);
    expect(msg.attachments?.[1]?.localPath).toContain("1700000000.000100-2-file-2.png");
  });
});

// ============================================================================
// WeixinAdapter.handleMessage
// ============================================================================

describe("WeixinChannelAdapter bounded parallel attachments", () => {
  it("downloads inbound media concurrently within cap and preserves attachment and failure note order", async () => {
    const tmp = await makeTempDir();
    const cfg = makeConfig(tmp);

    let active = 0;
    let maxActive = 0;
    const adapter = new WeixinChannelAdapter(cfg, {
      fetchImpl: async (input: string) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        const idx = Number(/param-(\d+)/.exec(input)?.[1] ?? 0);
        await sleep(DELAY_MS + (COUNT - idx) * 2);
        active -= 1;
        if (idx === 1 || idx === 4) {
          return new Response("upstream error", { status: 500 });
        }
        return new Response(PNG_BYTES, { status: 200 });
      },
    });

    const received: InboundMessage[] = [];
    (adapter as unknown as { handler: (m: InboundMessage) => void }).handler = (m) =>
      received.push(m);

    const msg: WeixinMessage = {
      message_id: "wx-batch-1",
      from_user_id: "user@im.wechat",
      to_user_id: "bot@im.bot",
      message_type: 1,
      create_time_ms: Date.now(),
      item_list: Array.from({ length: COUNT }, (_, i) => ({
        type: 2,
        image_item: { media: { encrypt_query_param: `param-${i}` } },
      })),
    };

    const t0 = performance.now();
    await adapter.handleMessage(msg);
    const elapsedMs = performance.now() - t0;

    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(DEFAULT_ATTACHMENT_CONCURRENCY);
    expect(elapsedMs).toBeLessThan(SEQUENTIAL_THRESHOLD_MS);

    const emitted = received[0]!;
    expect(emitted.attachments?.map((a) => a.name)).toEqual([
      "image-wx-batch-1-0.jpg",
      "image-wx-batch-1-2.jpg",
      "image-wx-batch-1-3.jpg",
      "image-wx-batch-1-5.jpg",
    ]);
    const noteLines = emitted.text.split("\n");
    expect(noteLines).toEqual([
      "[Attachment not received: image-wx-batch-1-1.jpg (download failed)]",
      "[Attachment not received: image-wx-batch-1-4.jpg (download failed)]",
    ]);
  });
});

// ============================================================================
// MattermostAdapter posted event handler
// ============================================================================

describe("MattermostChannelAdapter bounded parallel attachments", () => {
  it("downloads post files concurrently within cap and preserves order on partial failure", async () => {
    const tmp = await makeTempDir();
    const cfg = makeConfig(tmp);
    let active = 0;
    let maxActive = 0;
    let wsInstance: MattermostWebSocketLike | undefined;

    class FakeWs implements MattermostWebSocketLike {
      onopen: ((event: unknown) => void) | null = null;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onclose: ((event: unknown) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      constructor(_url: string) {
        wsInstance = this;
        queueMicrotask(() => this.onopen?.({}));
      }
      send(_data: string) {}
      close() {}
    }

    const adapter = new MattermostChannelAdapter(cfg, {
      WebSocketCtor: FakeWs,
      fetchImpl: async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/api/v4/users/me")) {
          return new Response(JSON.stringify({ id: "bot-mm", username: "agy" }), { status: 200 });
        }
        if (url.includes("/api/v4/files/")) {
          active += 1;
          maxActive = Math.max(maxActive, active);
          const idx = Number(/file-(\d+)/.exec(url)?.[1] ?? 0);
          await sleep(DELAY_MS + (COUNT - idx) * 2);
          active -= 1;
          if (idx === 3) {
            return new Response("err", { status: 502 });
          }
          return new Response(PNG_BYTES, {
            status: 200,
            headers: {
              "content-type": "image/png",
              "content-disposition": `attachment; filename="mm-${idx}.png"`,
            },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const received: InboundMessage[] = [];
    let resolveMsg!: () => void;
    const gotMsg = new Promise<void>((resolve) => {
      resolveMsg = resolve;
    });

    await adapter.start((msg) => {
      received.push(msg);
      resolveMsg();
    });

    const fileIds = Array.from({ length: COUNT }, (_, i) => `file-${i}`);
    const t0 = performance.now();
    wsInstance!.onmessage?.({
      data: JSON.stringify({
        event: "posted",
        data: {
          channel_type: "D",
          post: JSON.stringify({
            id: "post-mm-1",
            channel_id: "ch-1",
            user_id: "user-1",
            message: "mm batch",
            file_ids: fileIds,
          }),
        },
      }),
    });
    await gotMsg;
    const elapsedMs = performance.now() - t0;
    await adapter.stop();

    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(DEFAULT_ATTACHMENT_CONCURRENCY);
    expect(elapsedMs).toBeLessThan(SEQUENTIAL_THRESHOLD_MS);

    expect(received[0]!.attachments?.map((a) => a.name)).toEqual([
      "mm-0.png",
      "mm-1.png",
      "mm-2.png",
      "mm-4.png",
      "mm-5.png",
    ]);
  });

  it("cancels in-flight downloads via lifecycle.signal and does not emit after stop()", async () => {
    const tmp = await makeTempDir();
    const cfg = makeConfig(tmp);
    let wsInstance: MattermostWebSocketLike | undefined;
    let abortedCount = 0;

    class FakeWs implements MattermostWebSocketLike {
      onopen: ((event: unknown) => void) | null = null;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onclose: ((event: unknown) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      constructor(_url: string) {
        wsInstance = this;
        queueMicrotask(() => this.onopen?.({}));
      }
      send(_data: string) {}
      close() {}
    }

    const adapter = new MattermostChannelAdapter(cfg, {
      WebSocketCtor: FakeWs,
      fetchImpl: async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/v4/users/me")) {
          return new Response(JSON.stringify({ id: "bot-mm", username: "agy" }), { status: 200 });
        }
        return new Promise<Response>((_resolve, reject) => {
          const onAbort = () => {
            abortedCount += 1;
            reject(new DOMException("aborted", "AbortError"));
          };
          if (init?.signal?.aborted) {
            onAbort();
            return;
          }
          init?.signal?.addEventListener("abort", onAbort, { once: true });
        });
      },
    });

    const received: InboundMessage[] = [];
    await adapter.start((msg) => {
      received.push(msg);
    });

    wsInstance!.onmessage?.({
      data: JSON.stringify({
        event: "posted",
        data: {
          channel_type: "D",
          post: JSON.stringify({
            id: "post-mm-stop",
            channel_id: "ch-1",
            user_id: "user-1",
            message: "will cancel",
            file_ids: ["f0", "f1", "f2", "f3", "f4"],
          }),
        },
      }),
    });

    await sleep(20);
    await adapter.stop();
    await sleep(20);

    expect(abortedCount).toBeGreaterThan(0);
    expect(received).toHaveLength(0);
  });
});

// ============================================================================
// OneBotAdapter message handler
// ============================================================================

describe("OneBotChannelAdapter bounded parallel attachments", () => {
  it("downloads HTTP attachments concurrently within cap while preserving non-HTTP entries, partial failures, and original order", async () => {
    const tmp = await makeTempDir();
    const cfg = makeConfig(tmp);
    let active = 0;
    let maxActive = 0;
    const listeners = new Map<string, Array<(ev: unknown) => void>>();

    class FakeSocket implements OneBotSocketLike {
      readyState = 1;
      constructor(_url: string) {
        queueMicrotask(() => {
          for (const fn of listeners.get("open") ?? []) fn({});
        });
      }
      send(data: string) {
        const parsed = JSON.parse(data) as { echo?: string; action?: string };
        if (parsed.action === "get_login_info" && parsed.echo) {
          queueMicrotask(() => {
            for (const fn of listeners.get("message") ?? []) {
              fn({
                data: JSON.stringify({
                  echo: parsed.echo,
                  status: "ok",
                  data: { user_id: 999 },
                }),
              });
            }
          });
        }
      }
      close() {}
      addEventListener(type: string, listener: (event: unknown) => void) {
        const list = listeners.get(type) ?? [];
        list.push(listener);
        listeners.set(type, list);
      }
    }

    const adapter = new OneBotChannelAdapter(cfg, {
      WebSocketCtor: FakeSocket,
      download: async (url) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        const idx = Number(/\/(\d+)\.png/.exec(url)?.[1] ?? 0);
        await sleep(DELAY_MS + (COUNT - idx) * 2);
        active -= 1;
        if (idx === 2) {
          throw new Error("onebot download failed");
        }
        return PNG_BYTES;
      },
    });

    const received: InboundMessage[] = [];
    let resolveMsg!: () => void;
    const gotMsg = new Promise<void>((resolve) => {
      resolveMsg = resolve;
    });

    await adapter.start((msg) => {
      received.push(msg);
      resolveMsg();
    });

    // Mix 6 HTTP images with a non-HTTP image in the middle to verify order preservation.
    const segments = [
      `[CQ:image,file=img0.png,url=https://img.example/0.png]`,
      `[CQ:image,file=img1.png,url=https://img.example/1.png]`,
      `[CQ:image,file=local.png,url=file:///tmp/local.png]`,
      `[CQ:image,file=img2.png,url=https://img.example/2.png]`,
      `[CQ:image,file=img3.png,url=https://img.example/3.png]`,
      `[CQ:image,file=img4.png,url=https://img.example/4.png]`,
      `[CQ:image,file=img5.png,url=https://img.example/5.png]`,
    ].join("");

    const t0 = performance.now();
    for (const fn of listeners.get("message") ?? []) {
      fn({
        data: JSON.stringify({
          post_type: "message",
          message_type: "private",
          user_id: 12345,
          message_id: 7001,
          message: `batch ${segments}`,
        }),
      });
    }
    await gotMsg;
    const elapsedMs = performance.now() - t0;
    await adapter.stop();

    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(DEFAULT_ATTACHMENT_CONCURRENCY);
    expect(elapsedMs).toBeLessThan(SEQUENTIAL_THRESHOLD_MS);

    const atts = received[0]!.attachments ?? [];
    expect(atts.map((a) => a.name)).toEqual([
      "img0.png",
      "img1.png",
      "local.png",
      "img2.png",
      "img3.png",
      "img4.png",
      "img5.png",
    ]);
    // Non-HTTP entry preserved without localPath.
    expect(atts[2]?.url).toBe("file:///tmp/local.png");
    expect(atts[2]?.localPath).toBeUndefined();
    // Failed HTTP download preserved without localPath, siblings succeeded.
    expect(atts[3]?.localPath).toBeUndefined();
    expect(atts[0]?.localPath).toBeTruthy();
    expect(atts[4]?.localPath).toBeTruthy();
  });
});

// ============================================================================
// AgyAcpClient.buildPromptBlocks
// ============================================================================

describe("AgyAcpClient.buildPromptBlocks bounded parallel reads", () => {
  it("reads image attachments concurrently within cap and preserves block and note order on partial failures", async () => {
    const tmp = await makeTempDir();
    const localImgPath = path.join(tmp, "disk-image.png");
    await fs.writeFile(localImgPath, Buffer.from("disk-png-payload"));

    const client = new AgyAcpClient({ agyBin: "agy", approvalMode: "auto" });
    let active = 0;
    let maxActive = 0;

    const attachments: InboundAttachment[] = [
      ...Array.from({ length: COUNT }, (_, i): InboundAttachment => ({
        type: "image",
        mimeType: "image/png",
        name: `read-${i}.png`,
        read: async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await sleep(DELAY_MS + (COUNT - i) * 2);
          active -= 1;
          if (i === 2) {
            throw new Error("read failed");
          }
          return Buffer.from(`img-data-${i}`);
        },
      })),
      {
        type: "image",
        mimeType: "image/png",
        name: "disk-image.png",
        localPath: localImgPath,
      },
      {
        type: "file",
        mimeType: "text/plain",
        name: "notes.txt",
        sizeBytes: 42,
        localPath: "/tmp/notes.txt",
      },
    ];

    const t0 = performance.now();
    const blocks = await (
      client as unknown as {
        buildPromptBlocks(
          text: string,
          attachments?: InboundAttachment[],
        ): Promise<Array<{ type: string; data?: string; text?: string; mimeType?: string }>>;
      }
    ).buildPromptBlocks("inspect all", attachments);
    const elapsedMs = performance.now() - t0;

    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(DEFAULT_ATTACHMENT_CONCURRENCY);
    expect(elapsedMs).toBeLessThan(SEQUENTIAL_THRESHOLD_MS);

    // 5 successful `read` images + 1 disk image + 1 final text block = 7 blocks.
    expect(blocks).toHaveLength(7);
    const imagePayloads = blocks
      .slice(0, 6)
      .map((b) => Buffer.from(b.data ?? "", "base64").toString("utf8"));
    expect(imagePayloads).toEqual([
      "img-data-0",
      "img-data-1",
      "img-data-3",
      "img-data-4",
      "img-data-5",
      "disk-png-payload",
    ]);

    const textBlock = blocks[6]!;
    expect(textBlock.type).toBe("text");
    expect(textBlock.text).toBe(
      [
        "inspect all",
        "[Attached image: read-2.png, image/png]",
        `[Image "disk-image.png" also cached at: ${localImgPath}]`,
        "[Attached file: notes.txt, text/plain, 42 bytes — local path: /tmp/notes.txt]",
      ].join("\n\n"),
    );
  });
});
