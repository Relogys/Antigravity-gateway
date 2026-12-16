import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

type OpenFn = typeof import("node:fs/promises").open;
let openInterceptor: ((orig: OpenFn, ...args: Parameters<OpenFn>) => ReturnType<OpenFn>) | null = null;

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: ((...args: Parameters<OpenFn>) => {
      if (openInterceptor) {
        return openInterceptor(actual.open, ...args);
      }
      return actual.open(...args);
    }) as OpenFn,
  };
});

import { resolveAdapterCapabilities } from "../src/channels/base.js";
import { FeishuChannelAdapter } from "../src/channels/feishu.js";
import { MatrixChannelAdapter } from "../src/channels/matrix.js";
import { MattermostChannelAdapter } from "../src/channels/mattermost.js";
import { OneBotChannelAdapter } from "../src/channels/onebot.js";
import { SlackChannelAdapter } from "../src/channels/slack.js";
import { TelegramChannelAdapter } from "../src/channels/telegram.js";
import {
  FileSizeLimitError,
  MAX_INLINE_MEDIA_BYTES,
  readFileWithinLimit,
  toArrayBufferView,
} from "../src/channels/utils.js";
import { WebhookChannelAdapter } from "../src/channels/webhook.js";
import { WeComChannelAdapter } from "../src/channels/wecom.js";
import { WeixinChannelAdapter } from "../src/channels/weixin.js";
import { WhatsAppChannelAdapter } from "../src/channels/whatsapp.js";
import { loadConfig, type GatewayConfig } from "../src/config.js";
import {
  buildOutboundMediaPolicy,
  extractOutboundMediaAsync,
} from "../src/photon/format.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "agw-bounded-media-"));
  tempDirs.push(dir);
  return dir;
}

async function createSparseFile(filePath: string, sizeBytes: number): Promise<void> {
  const fh = await fs.promises.open(filePath, "w");
  try {
    await fh.truncate(sizeBytes);
  } finally {
    await fh.close();
  }
}

function makeBaseConfig(dataDir: string): GatewayConfig {
  const cfg = loadConfig({ GATEWAY_DATA_DIR: dataDir });
  return {
    ...cfg,
    dataDir,
    telegram: { botToken: "123:test-token", pollTimeoutSec: 0 },
    whatsapp: {
      accessToken: "wa-token",
      phoneNumberId: "10001",
      verifyToken: "verify",
      appSecret: "secret",
      apiVersion: "v21.0",
      webhookHost: "127.0.0.1",
      webhookPort: 0,
      webhookPath: "/whatsapp/webhook",
    },
    mattermost: {
      baseUrl: "https://mm.example.com",
      botToken: "mm-token",
    },
    onebot: {
      wsUrl: "ws://127.0.0.1:3001",
    },
    slack: {
      botToken: "xoxb-test",
      appToken: "xapp-test",
    },
    feishu: {
      appId: "cli_test",
      appSecret: "secret_test",
    },
    matrix: {
      homeserverUrl: "https://matrix.example.com",
      accessToken: "mx-token",
      userId: "@bot:example.com",
    },
    wecom: {
      corpId: "ww123",
      agentId: 1000001,
      corpSecret: "wecom-secret",
      token: "wecom-token",
      encodingAesKey: "a".repeat(43),
      webhookHost: "127.0.0.1",
      webhookPort: 0,
      webhookPath: "/wecom/webhook",
    },
    weixin: {
      botToken: "wx-bot-token",
      baseUrl: "https://ilinkai.weixin.qq.com",
      cdnBaseUrl: "https://novac2c.cdn.weixin.qq.com/c2c",
      channelVersion: "2.4.10",
    },
    webhook: {
      host: "127.0.0.1",
      port: 0,
      token: "wh-token",
    },
  };
}

afterEach(async () => {
  openInterceptor = null;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

describe("readFileWithinLimit", () => {
  it("reads regular files within limit including exact boundary and empty files", async () => {
    const dir = await makeTempDir();
    const emptyPath = path.join(dir, "empty.bin");
    const exactPath = path.join(dir, "exact.bin");
    await fs.promises.writeFile(emptyPath, Buffer.alloc(0));
    const payload = Buffer.from("hello bounded loader");
    await fs.promises.writeFile(exactPath, payload);

    const empty = await readFileWithinLimit(emptyPath, 0);
    expect(empty.byteLength).toBe(0);

    const exact = await readFileWithinLimit(exactPath, payload.byteLength);
    expect(exact.equals(payload)).toBe(true);
  });

  it("rejects files larger than maxBytes via handle.stat() without allocating payload", async () => {
    const dir = await makeTempDir();
    const bigPath = path.join(dir, "sparse-50mb.bin");
    await createSparseFile(bigPath, 50 * 1024 * 1024);

    const beforeAb = process.memoryUsage().arrayBuffers;
    await expect(readFileWithinLimit(bigPath, 1024)).rejects.toThrow(FileSizeLimitError);
    const afterAb = process.memoryUsage().arrayBuffers;
    expect(afterAb - beforeAb).toBeLessThan(1024 * 1024);
  });

  it("rejects directories and FIFOs", async () => {
    const dir = await makeTempDir();
    await expect(readFileWithinLimit(dir, 1024)).rejects.toThrow(/Not a regular file|EISDIR/);

    if (process.platform !== "win32") {
      const fifoPath = path.join(dir, "test.fifo");
      execFileSync("mkfifo", [fifoPath]);
      await expect(readFileWithinLimit(fifoPath, 1024)).rejects.toThrow(/Not a regular file/);
    }
  });

  it("rejects files that grow past maxBytes during read (TOCTOU protection)", async () => {
    const dir = await makeTempDir();
    const growingPath = path.join(dir, "growing.bin");
    await fs.promises.writeFile(growingPath, Buffer.alloc(32, 0x41));

    let closed = false;
    openInterceptor = async (orig, filePath, flags, mode) => {
      const realHandle = await orig(filePath, flags, mode);
      return {
        ...realHandle,
        stat: async () => {
          const st = await realHandle.stat();
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
            size: 4,
            isFile: () => true,
          });
        },
        read: realHandle.read.bind(realHandle),
        close: async () => {
          closed = true;
          return realHandle.close();
        },
      } as Awaited<ReturnType<OpenFn>>;
    };

    await expect(readFileWithinLimit(growingPath, 8)).rejects.toThrow(FileSizeLimitError);
    expect(closed).toBe(true);
  });
});

describe("toArrayBufferView", () => {
  it("returns a zero-copy Uint8Array view sharing the input Buffer's ArrayBuffer", () => {
    const full = Buffer.alloc(1024, 0xab);
    const fullView = toArrayBufferView(full);
    expect(fullView.buffer).toBe(full.buffer);
    expect(fullView.byteOffset).toBe(full.byteOffset);
    expect(fullView.byteLength).toBe(full.byteLength);

    const slice = full.subarray(100, 356);
    const sliceView = toArrayBufferView(slice);
    expect(sliceView.buffer).toBe(slice.buffer);
    expect(sliceView.byteOffset).toBe(slice.byteOffset);
    expect(sliceView.byteLength).toBe(256);
  });

  it("copies bytes into a standard ArrayBuffer when backed by SharedArrayBuffer", () => {
    const sab = new SharedArrayBuffer(16);
    const src = new Uint8Array(sab);
    src.set([1, 2, 3, 4, 5, 6, 7, 8]);
    const view = toArrayBufferView(src.subarray(2, 6));
    expect(view.buffer).toBeInstanceOf(ArrayBuffer);
    expect(view.buffer).not.toBe(sab);
    expect(Array.from(view)).toEqual([3, 4, 5, 6]);
  });
});

describe("ChannelCapabilities & extractOutboundMediaAsync size gate", () => {
  it("defaults maxFileBytes to 20 MiB and preserves webhook's 10 MiB cap", async () => {
    const dir = await makeTempDir();
    const cfg = makeBaseConfig(dir);

    const tgCaps = resolveAdapterCapabilities(new TelegramChannelAdapter(cfg));
    expect(tgCaps.maxFileBytes).toBe(MAX_INLINE_MEDIA_BYTES);

    const whCaps = resolveAdapterCapabilities(new WebhookChannelAdapter(cfg));
    expect(whCaps.maxFileBytes).toBe(10 * 1024 * 1024);

    const whPolicy = buildOutboundMediaPolicy(whCaps, cfg);
    expect(whPolicy.maxFileBytes).toBe(10 * 1024 * 1024);
  });

  it("blocks oversized local files with file_too_large and allows files within policy.maxFileBytes", async () => {
    const dir = await makeTempDir();
    const okFile = path.join(dir, "ok.png");
    const bigFile = path.join(dir, "big.png");
    await fs.promises.writeFile(okFile, Buffer.alloc(1024, 1));
    await createSparseFile(bigFile, 12 * 1024 * 1024);

    const policy = {
      allowedCategories: ["image"] as const,
      maxFileBytes: 10 * 1024 * 1024,
    };

    const res = await extractOutboundMediaAsync(
      `Here are the files:\nMEDIA:${okFile}\nMEDIA:${bigFile}`,
      dir,
      [],
      policy,
    );

    expect(res.mediaPaths).toEqual([okFile]);
    expect(res.blockedCount).toBe(1);
    expect(res.blockedReasons).toContain("file_too_large");
  });
});

describe("Per-adapter oversized file & buffer rejection", () => {
  const OVER_20_MIB = MAX_INLINE_MEDIA_BYTES + 1024;
  const OVER_10_MIB = 10 * 1024 * 1024 + 1024;

  it("rejects oversized path and buffer in Telegram, WhatsApp, Mattermost, Matrix, WeCom, Weixin", async () => {
    const dir = await makeTempDir();
    const cfg = makeBaseConfig(dir);
    const bigPath = path.join(dir, "oversized.bin");
    await createSparseFile(bigPath, OVER_20_MIB);
    const bigBuf = Buffer.alloc(OVER_20_MIB);

    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));

    // 1. Telegram
    const telegram = new TelegramChannelAdapter(cfg, { fetchImpl: fetchMock as unknown as typeof fetch });
    await expect(
      telegram.sendMessage({ chatId: "123", attachments: [{ path: bigPath }] }),
    ).rejects.toThrow(/exceeds/i);
    await expect(
      telegram.sendMessage({ chatId: "123", attachments: [{ buffer: bigBuf }] }),
    ).rejects.toThrow(/exceeds/i);
    expect(fetchMock).not.toHaveBeenCalled();

    // 2. WhatsApp
    const whatsapp = new WhatsAppChannelAdapter(cfg, { fetchImpl: fetchMock as unknown as typeof fetch });
    await expect(
      whatsapp.sendMessage({ chatId: "15551234567", attachments: [{ path: bigPath }] }),
    ).rejects.toThrow(/exceeds/i);
    await expect(
      whatsapp.sendMessage({ chatId: "15551234567", attachments: [{ buffer: bigBuf }] }),
    ).rejects.toThrow(/exceeds/i);
    expect(fetchMock).not.toHaveBeenCalled();

    // 3. Mattermost
    const mattermost = new MattermostChannelAdapter(cfg, { fetchImpl: fetchMock as unknown as typeof fetch });
    await expect(
      mattermost.sendMessage({ chatId: "chan-1", attachments: [{ path: bigPath }] }),
    ).rejects.toThrow(/exceeds/i);
    await expect(
      mattermost.sendMessage({ chatId: "chan-1", attachments: [{ buffer: bigBuf }] }),
    ).rejects.toThrow(/exceeds/i);
    expect(fetchMock).not.toHaveBeenCalled();

    // 4. Matrix
    const matrix = new MatrixChannelAdapter(cfg, { fetchImpl: fetchMock as unknown as typeof fetch });
    await expect(
      matrix.sendMessage({ chatId: "!room:example.com", attachments: [{ path: bigPath }] }),
    ).rejects.toThrow(/exceeds/i);
    await expect(
      matrix.sendMessage({ chatId: "!room:example.com", attachments: [{ buffer: bigBuf }] }),
    ).rejects.toThrow(/exceeds/i);
    expect(fetchMock).not.toHaveBeenCalled();

    // 5. WeCom
    const wecom = new WeComChannelAdapter(cfg, { fetchImpl: fetchMock as unknown as typeof fetch });
    await expect(
      wecom.sendMessage({ chatId: "user1", attachments: [{ path: bigPath }] }),
    ).rejects.toThrow(/exceeds/i);
    await expect(
      wecom.sendMessage({ chatId: "user1", attachments: [{ buffer: bigBuf }] }),
    ).rejects.toThrow(/exceeds/i);
    expect(fetchMock).not.toHaveBeenCalled();

    // 6. Weixin
    const weixin = new WeixinChannelAdapter(cfg, { fetchImpl: fetchMock as unknown as typeof fetch });
    (weixin as unknown as { contextTokens: Map<string, string> }).contextTokens.set("peer1", "ctx-tok");
    await expect(
      weixin.sendMessage({ chatId: "peer1", attachments: [{ path: bigPath }] }),
    ).rejects.toThrow(/exceeds/i);
    await expect(
      weixin.sendMessage({ chatId: "peer1", attachments: [{ buffer: bigBuf }] }),
    ).rejects.toThrow(/exceeds/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects oversized path and buffer in Webhook with inline error response", async () => {
    const dir = await makeTempDir();
    const cfg = makeBaseConfig(dir);
    const bigPath = path.join(dir, "oversized-11mb.bin");
    await createSparseFile(bigPath, OVER_10_MIB);
    const bigBuf = Buffer.alloc(OVER_10_MIB);

    const webhook = new WebhookChannelAdapter(cfg);
    const encode = (
      webhook as unknown as {
        encodeAttachment: (att: { path?: string; buffer?: Buffer; name?: string }) => Promise<{
          dataBase64?: string;
          error?: string;
        }>;
      }
    ).encodeAttachment.bind(webhook);

    const pathResult = await encode({ path: bigPath });
    expect(pathResult.dataBase64).toBeUndefined();
    expect(pathResult.error).toBe("attachment too large to inline");

    const bufResult = await encode({ buffer: bigBuf, name: "big.bin" });
    expect(bufResult.dataBase64).toBeUndefined();
    expect(bufResult.error).toBe("attachment too large to inline");
  });

  it("rejects oversized path and buffer in OneBot, Slack, and Feishu", async () => {
    const dir = await makeTempDir();
    const cfg = makeBaseConfig(dir);
    const bigPath = path.join(dir, "oversized.bin");
    await createSparseFile(bigPath, OVER_20_MIB);
    const bigBuf = Buffer.alloc(OVER_20_MIB);

    // 8. OneBot
    const onebot = new OneBotChannelAdapter(cfg);
    const onebotLoad = (
      onebot as unknown as {
        loadAttachment: (att: { path?: string; buffer?: Buffer }) => Promise<Buffer>;
      }
    ).loadAttachment.bind(onebot);
    await expect(onebotLoad({ path: bigPath })).rejects.toThrow(/exceeds/i);
    await expect(onebotLoad({ buffer: bigBuf })).rejects.toThrow(/exceeds/i);

    // 9. Slack
    const uploadSpy = vi.fn();
    const slack = new SlackChannelAdapter(cfg, {
      appFactory: () =>
        ({
          client: {
            chat: { postMessage: vi.fn(async () => ({ ts: "1" })) },
            filesUploadV2: uploadSpy,
          },
          event: vi.fn(),
          action: vi.fn(),
          start: vi.fn(async () => {}),
          stop: vi.fn(async () => {}),
        }) as unknown as ReturnType<NonNullable<ConstructorParameters<typeof SlackChannelAdapter>[1]>["appFactory"] & ((...args: never[]) => unknown)>,
    });
    await slack.start(() => {});
    await expect(
      slack.sendMessage({ chatId: "C123", attachments: [{ path: bigPath }] }),
    ).rejects.toThrow(/exceeds/i);
    await expect(
      slack.sendMessage({ chatId: "C123", attachments: [{ buffer: bigBuf }] }),
    ).rejects.toThrow(/exceeds/i);
    expect(uploadSpy).not.toHaveBeenCalled();

    // 10. Feishu
    const feishu = new FeishuChannelAdapter(cfg);
    const feishuLoad = (
      feishu as unknown as {
        loadAttachment: (att: { path?: string; buffer?: Buffer }) => Promise<Buffer>;
      }
    ).loadAttachment.bind(feishu);
    await expect(feishuLoad({ path: bigPath })).rejects.toThrow(/exceeds/i);
    await expect(feishuLoad({ buffer: bigBuf })).rejects.toThrow(/exceeds/i);
  });

  it("reuses the same zero-copy ciphertext Uint8Array view across Weixin CDN upload retries", async () => {
    const dir = await makeTempDir();
    const cfg = makeBaseConfig(dir);
    const seenBodies: unknown[] = [];
    let cdnAttempt = 0;

    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const parsed = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
      if (parsed.pathname.endsWith("/ilink/bot/getuploadurl")) {
        return new Response(
          JSON.stringify({
            ret: 0,
            upload_full_url: "https://novac2c.cdn.weixin.qq.com/c2c/upload?p=1",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (parsed.hostname === "novac2c.cdn.weixin.qq.com" && parsed.pathname === "/c2c/upload") {
        cdnAttempt += 1;
        seenBodies.push(init?.body);
        if (cdnAttempt === 1) {
          return new Response("temporary failure", { status: 503 });
        }
        return new Response("", {
          status: 200,
          headers: { "x-encrypted-param": "enc-param-ok" },
        });
      }
      if (parsed.pathname.endsWith("/ilink/bot/sendmessage")) {
        return new Response(JSON.stringify({ ret: 0 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const weixin = new WeixinChannelAdapter(cfg, { fetchImpl: fetchImpl as unknown as typeof fetch });
    (weixin as unknown as { contextTokens: Map<string, string> }).contextTokens.set("peer1", "ctx-tok");
    await weixin.sendMessage({
      chatId: "peer1",
      attachments: [{ buffer: Buffer.from("weixin-retry-payload"), name: "doc.bin" }],
    });

    expect(seenBodies).toHaveLength(2);
    expect(seenBodies[0]).toBeInstanceOf(Uint8Array);
    expect(seenBodies[0]).toBe(seenBodies[1]);
    expect((seenBodies[0] as Uint8Array).buffer).toBe((seenBodies[1] as Uint8Array).buffer);
  });
});
