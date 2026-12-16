import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WEIXIN_MAX_TEXT,
  WeixinChannelAdapter,
  aesEcbPaddedSize,
  buildClientVersion,
  decryptAesEcb,
  encryptAesEcb,
  extractWeixinText,
  parseWeixinAesKey,
  parseWeixinJson,
  randomWechatUin,
  redactWeixinToken,
  runWeixinQrLogin,
  type WeixinMessage,
} from "../src/channels/weixin.js";
import { getChannelAllowedUsers, getEnabledChannelNames, loadConfig, type GatewayConfig } from "../src/config.js";
import type { InboundMessage } from "../src/types.js";

const TOKEN = "wx-bot-token-SECRET-0123456789abcdef";
const ACCOUNT = "bot123@im.bot";
const PEER = "o9cq80user@im.wechat";

const tempDirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agw-weixin-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

function makeConfig(dataDir: string, extra: Record<string, string> = {}): GatewayConfig {
  return loadConfig(
    { DATA_DIR: dataDir, WEIXIN_BOT_TOKEN: TOKEN, WEIXIN_ACCOUNT_ID: ACCOUNT, ...extra },
    { loadDotenv: false },
  );
}

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
  raw?: Uint8Array;
}

type Route = (call: Call) => Response | Promise<Response>;

function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) } });
}

function fakeFetch(routes: Record<string, Route | Route[]>) {
  const calls: Call[] = [];
  const counters = new Map<string, number>();
  const impl = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>));
    let body: unknown;
    let raw: Uint8Array | undefined;
    if (typeof init.body === "string") {
      body = JSON.parse(init.body);
    } else if (init.body instanceof Uint8Array) {
      raw = init.body;
    }
    const call: Call = { url: input, method: init.method ?? "GET", headers, body, raw };
    calls.push(call);
    const key = Object.keys(routes).find((k) => input.includes(k));
    if (!key) {
      return new Response("not found", { status: 404 });
    }
    const route = routes[key]!;
    if (Array.isArray(route)) {
      const n = counters.get(key) ?? 0;
      counters.set(key, n + 1);
      return route[Math.min(n, route.length - 1)]!(call);
    }
    return route(call);
  };
  return { impl, calls };
}

function textMessage(id: string, text: string, contextToken = "ctx-1"): WeixinMessage {
  return {
    message_id: id,
    from_user_id: PEER,
    to_user_id: ACCOUNT,
    message_type: 1,
    context_token: contextToken,
    create_time_ms: 1_700_000_000_000,
    item_list: [{ type: 1, text_item: { text } }],
  };
}

describe("weixin config", () => {
  it("enables the channel only with WEIXIN_BOT_TOKEN and parses optional fields", async () => {
    expect(loadConfig({}, { loadDotenv: false }).weixin).toBeUndefined();
    expect(loadConfig({ WEIXIN_BOT_TOKEN: "your-weixin-token" }, { loadDotenv: false }).weixin).toBeUndefined();
    const cfg = makeConfig(await tempDir(), {
      WEIXIN_BASE_URL: "https://redirect.weixin.qq.com/",
      WEIXIN_CDN_BASE_URL: "https://cdn.example/c2c/",
      WEIXIN_ALLOWED_USERS: ` ${PEER.toUpperCase()} , other@im.wechat`,
    });
    expect(getEnabledChannelNames(cfg)).toEqual(["weixin"]);
    expect(cfg.weixin).toMatchObject({
      botToken: TOKEN,
      accountId: ACCOUNT,
      baseUrl: "https://redirect.weixin.qq.com",
      cdnBaseUrl: "https://cdn.example/c2c",
      channelVersion: "2.4.10",
    });
    expect([...getChannelAllowedUsers(cfg, "weixin")].sort()).toEqual(["o9cq80user@im.wechat", "other@im.wechat"]);
    const defaults = makeConfig(await tempDir());
    expect(defaults.weixin?.baseUrl).toBe("https://ilinkai.weixin.qq.com");
    expect(defaults.weixin?.cdnBaseUrl).toBe("https://novac2c.cdn.weixin.qq.com/c2c");
  });
});

describe("weixin protocol helpers", () => {
  it("round-trips AES-128-ECB with PKCS#7 and predicts ciphertext size", () => {
    const key = randomBytes(16);
    for (const size of [0, 1, 15, 16, 17, 1000]) {
      const plain = randomBytes(size);
      const cipher = encryptAesEcb(plain, key);
      expect(cipher.byteLength).toBe(aesEcbPaddedSize(size));
      expect(decryptAesEcb(cipher, key).equals(plain)).toBe(true);
    }
  });

  it("accepts both aes_key encodings (raw 16 bytes or hex string, base64-wrapped)", () => {
    const key = randomBytes(16);
    expect(parseWeixinAesKey(key.toString("base64")).equals(key)).toBe(true);
    expect(parseWeixinAesKey(Buffer.from(key.toString("hex")).toString("base64")).equals(key)).toBe(true);
    expect(() => parseWeixinAesKey(Buffer.from("short").toString("base64"))).toThrow();
  });

  it("keeps uint64 message ids lossless and encodes protocol headers", () => {
    const parsed = parseWeixinJson<{ msgs: Array<{ message_id: string; seq: number; text: string }> }>(
      '{"msgs":[{"message_id": 7212345678901234567,"seq":3,"text":"\\"message_id\\":1"}]}',
    );
    expect(parsed.msgs[0]).toEqual({ message_id: "7212345678901234567", seq: 3, text: '"message_id":1' });
    expect(buildClientVersion("2.4.10")).toBe((2 << 16) | (4 << 8) | 10);
    const uin = Buffer.from(randomWechatUin(), "base64").toString("utf8");
    expect(uin).toMatch(/^\d+$/);
    expect(Number(uin)).toBeLessThanOrEqual(0xffffffff);
  });

  it("extracts quoted text and voice transcripts", () => {
    expect(
      extractWeixinText([{ type: 1, text_item: { text: "yes" }, ref_msg: { message_item: { type: 1, text_item: { text: "ok?" } } } }]),
    ).toBe("[Quoted: ok?]\nyes");
    expect(extractWeixinText([{ type: 3, voice_item: { text: "你好" } }])).toBe(
      "[Voice transcription provided by Weixin]\n你好",
    );
  });

  it("redacts the bot token from arbitrary text", () => {
    const out = redactWeixinToken(`failed for ${TOKEN} with Authorization: Bearer ${TOKEN}`, TOKEN);
    expect(out).not.toContain(TOKEN);
    expect(out).toContain("***");
  });
});

describe("WeixinChannelAdapter", () => {
  it("emits inbound DMs from getupdates with iLink headers and base_info", async () => {
    const dir = await tempDir();
    const { impl, calls } = fakeFetch({
      "ilink/bot/getupdates": () =>
        json({ ret: 0, get_updates_buf: "cursor-1", msgs: [textMessage("9007199254740993123", "/help")] }),
    });
    const adapter = new WeixinChannelAdapter(makeConfig(dir), { fetchImpl: impl });
    const received: InboundMessage[] = [];
    (adapter as unknown as { handler: (m: InboundMessage) => void }).handler = (m) => {
      received.push(m);
    };
    expect(await adapter.pollOnce()).toBe("ok");
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      id: "9007199254740993123",
      channel: "weixin",
      chatId: PEER,
      senderId: PEER,
      isGroup: false,
      text: "/help",
      mentionsBot: true,
    });
    const call = calls[0]!;
    expect(call.method).toBe("POST");
    expect(call.url).toBe("https://ilinkai.weixin.qq.com/ilink/bot/getupdates");
    expect(call.headers).toMatchObject({
      "Content-Type": "application/json",
      AuthorizationType: "ilink_bot_token",
      Authorization: `Bearer ${TOKEN}`,
      "iLink-App-Id": "bot",
      "iLink-App-ClientVersion": String((2 << 16) | (4 << 8) | 10),
    });
    expect(call.headers["X-WECHAT-UIN"]).toBeTruthy();
    expect(call.body).toMatchObject({ get_updates_buf: "", base_info: { channel_version: "2.4.10" } });
  });

  it("drops group, self-echo and duplicate messages", async () => {
    const dir = await tempDir();
    const adapter = new WeixinChannelAdapter(makeConfig(dir), { fetchImpl: fakeFetch({}).impl });
    const received: InboundMessage[] = [];
    (adapter as unknown as { handler: (m: InboundMessage) => void }).handler = (m) => {
      received.push(m);
    };
    await adapter.handleMessage({ ...textMessage("1", "group"), group_id: "g1" });
    await adapter.handleMessage({ ...textMessage("2", "echo"), message_type: 2 });
    await adapter.handleMessage({ ...textMessage("3", "self"), from_user_id: ACCOUNT });
    await adapter.handleMessage(textMessage("4", "hi"));
    await adapter.handleMessage(textMessage("4", "hi"));
    expect(received.map((m) => m.text)).toEqual(["hi"]);
  });

  it("persists the sync cursor and context tokens across restarts", async () => {
    const dir = await tempDir();
    const first = fakeFetch({
      "ilink/bot/getupdates": () => json({ ret: 0, get_updates_buf: "cursor-42", msgs: [textMessage("1", "hi", "ctx-A")] }),
    });
    const a = new WeixinChannelAdapter(makeConfig(dir), { fetchImpl: first.impl });
    await a.pollOnce();
    expect(a.getCursor()).toBe("cursor-42");

    const second = fakeFetch({ "ilink/bot/getupdates": () => json({ ret: 0, msgs: [] }) });
    const b = new WeixinChannelAdapter(makeConfig(dir), { fetchImpl: second.impl });
    await b.loadState();
    expect(b.getCursor()).toBe("cursor-42");
    expect(b.getContextToken(PEER)).toBe("ctx-A");
    await b.pollOnce();
    expect(second.calls[0]!.body).toMatchObject({ get_updates_buf: "cursor-42" });
    // An empty cursor in the response must not clobber the saved one.
    expect(b.getCursor()).toBe("cursor-42");
    const files = await fs.readdir(path.join(dir, "weixin"));
    expect(files.sort()).toEqual(["bot123_im.bot.context-tokens.json", "bot123_im.bot.sync.json"]);
  });

  it("batches context token flushes to one write per pollOnce before persisting the cursor", async () => {
    const dir = await tempDir();
    const msgs: WeixinMessage[] = Array.from({ length: 10 }, (_, i) => ({
      ...textMessage(`m-${i}`, `msg ${i}`, `ctx-${i}`),
      from_user_id: i < 5 ? `peer-${i}@im.wechat` : `peer-${i - 5}@im.wechat`,
    }));
    const { impl } = fakeFetch({
      "ilink/bot/getupdates": () => json({ ret: 0, get_updates_buf: "cursor-batch", msgs }),
    });
    const adapter = new WeixinChannelAdapter(makeConfig(dir), { fetchImpl: impl });
    const persistSpy = vi.spyOn(
      adapter as unknown as { persist: (task: () => Promise<void>) => Promise<void> },
      "persist",
    );
    const tokenFile = path.join(dir, "weixin", "bot123_im.bot.context-tokens.json");
    const syncFile = path.join(dir, "weixin", "bot123_im.bot.sync.json");
    const seenTokensInHandler: Array<string | undefined> = [];
    const tokenFileExistedDuringEmit: boolean[] = [];
    (adapter as unknown as { handler: (m: InboundMessage) => Promise<void> }).handler = async (m) => {
      seenTokensInHandler.push(adapter.getContextToken(m.senderId));
      tokenFileExistedDuringEmit.push(
        await fs
          .access(tokenFile)
          .then(() => true)
          .catch(() => false),
      );
    };

    const persistOrder: string[] = [];
    const origPersist = persistSpy.getMockImplementation();
    persistSpy.mockImplementation(async function (
      this: WeixinChannelAdapter,
      task: () => Promise<void>,
    ): Promise<void> {
      const beforeTokens = await fs
        .access(tokenFile)
        .then(() => true)
        .catch(() => false);
      const beforeSync = await fs
        .access(syncFile)
        .then(() => true)
        .catch(() => false);
      await (origPersist
        ? origPersist.call(this, task)
        : (WeixinChannelAdapter.prototype as unknown as { persist: (t: () => Promise<void>) => Promise<void> }).persist.call(
            this,
            task,
          ));
      const afterTokens = await fs
        .access(tokenFile)
        .then(() => true)
        .catch(() => false);
      const afterSync = await fs
        .access(syncFile)
        .then(() => true)
        .catch(() => false);
      if (!beforeTokens && afterTokens) persistOrder.push("tokens");
      if (!beforeSync && afterSync) persistOrder.push("cursor");
    });

    expect(await adapter.pollOnce()).toBe("ok");
    expect(seenTokensInHandler).toEqual(Array.from({ length: 10 }, (_, i) => `ctx-${i}`));
    expect(tokenFileExistedDuringEmit).toEqual(Array(10).fill(false));
    expect(persistSpy).toHaveBeenCalledTimes(2);
    expect(persistOrder).toEqual(["tokens", "cursor"]);

    const restored = new WeixinChannelAdapter(makeConfig(dir), { fetchImpl: fakeFetch({}).impl });
    await restored.loadState();
    expect(restored.getCursor()).toBe("cursor-batch");
    for (let i = 0; i < 5; i += 1) {
      expect(restored.getContextToken(`peer-${i}@im.wechat`)).toBe(`ctx-${i + 5}`);
    }
  });

  it("skips disk writes when inbound messages carry unchanged context tokens", async () => {
    const dir = await tempDir();
    const { impl } = fakeFetch({
      "ilink/bot/getupdates": [
        () => json({ ret: 0, get_updates_buf: "cursor-1", msgs: [textMessage("u-1", "first", "ctx-same")] }),
        () => json({ ret: 0, get_updates_buf: "cursor-1", msgs: [textMessage("u-2", "second", "ctx-same")] }),
      ],
    });
    const adapter = new WeixinChannelAdapter(makeConfig(dir), { fetchImpl: impl });
    const persistSpy = vi.spyOn(
      adapter as unknown as { persist: (task: () => Promise<void>) => Promise<void> },
      "persist",
    );

    expect(await adapter.pollOnce()).toBe("ok");
    expect(persistSpy).toHaveBeenCalledTimes(2);

    persistSpy.mockClear();
    expect(await adapter.pollOnce()).toBe("ok");
    expect(persistSpy).not.toHaveBeenCalled();
  });

  it("flushes pending context tokens during stop() and retries after a write failure", async () => {
    const dir = await tempDir();
    const adapter = new WeixinChannelAdapter(makeConfig(dir), { fetchImpl: fakeFetch({}).impl });
    const tokenFile = path.join(dir, "weixin", "bot123_im.bot.context-tokens.json");

    await adapter.handleMessage(textMessage("s-1", "before stop", "ctx-stop"));
    expect(
      await fs
        .access(tokenFile)
        .then(() => true)
        .catch(() => false),
    ).toBe(false);

    await adapter.stop();
    const restored = new WeixinChannelAdapter(makeConfig(dir), { fetchImpl: fakeFetch({}).impl });
    await restored.loadState();
    expect(restored.getContextToken(PEER)).toBe("ctx-stop");

    // Simulate a failed flush by blocking the target path with a directory, then recover on stop().
    const retryDir = await tempDir();
    const blockedTokenFile = path.join(retryDir, "weixin", "bot123_im.bot.context-tokens.json");
    await fs.mkdir(blockedTokenFile, { recursive: true });
    const { impl } = fakeFetch({
      "ilink/bot/getupdates": () => json({ ret: 0, msgs: [textMessage("r-1", "retry me", "ctx-retry")] }),
    });
    const retrying = new WeixinChannelAdapter(makeConfig(retryDir), { fetchImpl: impl });
    expect(await retrying.pollOnce()).toBe("ok");
    expect(retrying.getStats().lastError).toBeTruthy();

    await fs.rm(blockedTokenFile, { recursive: true, force: true });
    await retrying.stop();
    const afterRetry = new WeixinChannelAdapter(makeConfig(retryDir), { fetchImpl: fakeFetch({}).impl });
    await afterRetry.loadState();
    expect(afterRetry.getContextToken(PEER)).toBe("ctx-retry");
  });

  it("echoes the peer's latest context_token on every reply and chunks long text", async () => {
    const dir = await tempDir();
    const { impl, calls } = fakeFetch({
      "ilink/bot/sendmessage": () => new Response('{"ret":0,"message_id":123456789012345678901}'),
    });
    const adapter = new WeixinChannelAdapter(makeConfig(dir), { fetchImpl: impl });
    await adapter.handleMessage(textMessage("1", "hi", "ctx-old"));
    await adapter.handleMessage(textMessage("2", "again", "ctx-new"));
    const long = "段落".repeat(WEIXIN_MAX_TEXT); // 2 * MAX chars
    const result = await adapter.sendMessage({ chatId: PEER, text: long });
    const sends = calls.filter((c) => c.url.endsWith("ilink/bot/sendmessage"));
    expect(sends.length).toBeGreaterThanOrEqual(2);
    let total = "";
    for (const send of sends) {
      const msg = (send.body as { msg: Record<string, unknown> }).msg;
      expect(msg).toMatchObject({ to_user_id: PEER, from_user_id: "", message_type: 2, message_state: 2, context_token: "ctx-new" });
      const items = msg.item_list as Array<{ type: number; text_item: { text: string } }>;
      expect(items).toHaveLength(1);
      expect(items[0]!.text_item.text.length).toBeLessThanOrEqual(WEIXIN_MAX_TEXT);
      total += items[0]!.text_item.text;
    }
    expect(total).toBe(long);
    expect(result).toEqual({ messageId: "123456789012345678901" });
  });

  it("retries once without context_token on a stale-session send and throws redacted errors", async () => {
    const dir = await tempDir();
    const { impl, calls } = fakeFetch({
      "ilink/bot/sendmessage": [
        () => json({ ret: -14, errmsg: "session timeout" }),
        () => json({ ret: 0 }),
        () => json({ ret: -1, errmsg: `bad token ${TOKEN}` }),
      ],
    });
    const adapter = new WeixinChannelAdapter(makeConfig(dir), { fetchImpl: impl });
    await adapter.handleMessage(textMessage("1", "hi", "ctx-1"));
    await adapter.sendMessage({ chatId: PEER, text: "hello" });
    const sends = calls.map((c) => (c.body as { msg: Record<string, unknown> }).msg);
    expect(sends[0]!.context_token).toBe("ctx-1");
    expect(sends[1]!.context_token).toBeUndefined();
    await expect(adapter.sendMessage({ chatId: PEER, text: "again" })).rejects.toThrow(/ret=-1/);
    await adapter.sendMessage({ chatId: PEER, text: "x" }).catch((err: Error) => {
      expect(err.message).not.toContain(TOKEN);
    });
    expect(adapter.getStats().lastError ?? "").not.toContain(TOKEN);
  });

  it("redacts the token from HTTP errors on getupdates", async () => {
    const dir = await tempDir();
    const { impl } = fakeFetch({
      "ilink/bot/getupdates": () => new Response(`denied Bearer ${TOKEN} token=${TOKEN}`, { status: 401 }),
    });
    const adapter = new WeixinChannelAdapter(makeConfig(dir), { fetchImpl: impl });
    await expect(adapter.pollOnce()).rejects.toThrow(/HTTP 401/);
    await adapter.pollOnce().catch((err: Error) => expect(err.message).not.toContain(TOKEN));
  });

  it("reports -14 as session expired", async () => {
    const dir = await tempDir();
    const { impl } = fakeFetch({ "ilink/bot/getupdates": () => json({ ret: -14, errmsg: "session timeout" }) });
    const adapter = new WeixinChannelAdapter(makeConfig(dir), { fetchImpl: impl });
    expect(await adapter.pollOnce()).toBe("expired");
    expect(adapter.getStats().lastError).toMatch(/session expired/);
  });

  it("downloads and decrypts inbound images and files from the CDN", async () => {
    const dir = await tempDir();
    const imageKey = randomBytes(16);
    const fileKey = randomBytes(16);
    const image = randomBytes(1000);
    const file = Buffer.from("%PDF-1.4 fake");
    const { impl, calls } = fakeFetch({
      "/download?encrypted_query_param=img-param": () => new Response(new Uint8Array(encryptAesEcb(image, imageKey))),
      "https://novac2c.cdn.weixin.qq.com/c2c/full/file": () => new Response(new Uint8Array(encryptAesEcb(file, fileKey))),
    });
    const adapter = new WeixinChannelAdapter(makeConfig(dir), { fetchImpl: impl });
    const received: InboundMessage[] = [];
    (adapter as unknown as { handler: (m: InboundMessage) => void }).handler = (m) => {
      received.push(m);
    };
    await adapter.handleMessage({
      message_id: "55",
      from_user_id: PEER,
      message_type: 1,
      item_list: [
        { type: 2, image_item: { aeskey: imageKey.toString("hex"), media: { encrypt_query_param: "img-param" } } },
        {
          type: 4,
          file_item: {
            file_name: "report.pdf",
            len: String(file.byteLength),
            media: {
              full_url: "https://novac2c.cdn.weixin.qq.com/c2c/full/file",
              aes_key: Buffer.from(fileKey.toString("hex")).toString("base64"),
            },
          },
        },
      ],
    });
    expect(calls[0]!.url).toBe("https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=img-param");
    const msg = received[0]!;
    expect(msg.text).toBe("");
    expect(msg.attachments.map((a) => [a.type, a.name])).toEqual([
      ["image", "image-55-0.jpg"],
      ["file", "report.pdf"],
    ]);
    expect(msg.attachments[0]!.data!.equals(image)).toBe(true);
    expect((await fs.readFile(msg.attachments[1]!.localPath!)).equals(file)).toBe(true);
    expect(path.dirname(msg.attachments[1]!.localPath!)).toBe(path.resolve(dir, "inbound-media", "weixin"));
  });

  it("notes attachments that failed to download or were too large instead of dropping them", async () => {
    const dir = await tempDir();
    const { impl } = fakeFetch({ "/download": () => new Response("boom", { status: 500 }) });
    const adapter = new WeixinChannelAdapter(makeConfig(dir), { fetchImpl: impl });
    const received: InboundMessage[] = [];
    (adapter as unknown as { handler: (m: InboundMessage) => void }).handler = (m) => {
      received.push(m);
    };
    const key = Buffer.from(randomBytes(16).toString("hex")).toString("base64");
    await adapter.handleMessage({
      message_id: "77",
      from_user_id: PEER,
      message_type: 1,
      item_list: [
        { type: 1, text_item: { text: "see attached" } },
        { type: 4, file_item: { file_name: "big.zip", len: String(500 * 1024 * 1024), media: { encrypt_query_param: "p", aes_key: key } } },
        { type: 4, file_item: { file_name: "broken.txt", len: "10", media: { encrypt_query_param: "q", aes_key: key } } },
      ],
    });
    expect(received[0]!.text).toBe(
      [
        "see attached",
        "[Attachment not received: big.zip (too large)]",
        "[Attachment not received: broken.txt (download failed)]",
      ].join("\n"),
    );
    expect(received[0]!.attachments).toEqual([]);
  });

  it("uploads outbound images via getuploadurl + AES-128-ECB + CDN and sends an image item", async () => {
    const dir = await tempDir();
    const image = randomBytes(333);
    let uploadReq: Record<string, unknown> | undefined;
    let uploaded: Uint8Array | undefined;
    const { impl, calls } = fakeFetch({
      "ilink/bot/getuploadurl": (call) => {
        uploadReq = call.body as Record<string, unknown>;
        return json({ upload_param: "up-param" });
      },
      "/c2c/upload?": (call) => {
        uploaded = call.raw;
        return new Response("", { status: 200, headers: { "x-encrypted-param": "down-param" } });
      },
      "ilink/bot/sendmessage": () => json({ ret: 0 }),
    });
    const adapter = new WeixinChannelAdapter(makeConfig(dir), { fetchImpl: impl });
    await adapter.sendMessage({ chatId: PEER, attachments: [{ buffer: image, name: "pic.png", mimeType: "image/png" }] });
    expect(uploadReq).toMatchObject({
      media_type: 1,
      to_user_id: PEER,
      rawsize: 333,
      rawfilemd5: createHash("md5").update(image).digest("hex"),
      filesize: aesEcbPaddedSize(333),
      no_need_thumb: true,
    });
    const key = Buffer.from(String(uploadReq!.aeskey), "hex");
    expect(decryptAesEcb(Buffer.from(uploaded!), key).equals(image)).toBe(true);
    const uploadCall = calls.find((c) => c.url.includes("/c2c/upload?"))!;
    expect(uploadCall.url).toBe(
      `https://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=up-param&filekey=${String(uploadReq!.filekey)}`,
    );
    const send = calls.find((c) => c.url.endsWith("sendmessage"))!;
    const item = (send.body as { msg: { item_list: Array<Record<string, any>> } }).msg.item_list[0]!;
    expect(item.type).toBe(2);
    expect(item.image_item.media).toEqual({
      encrypt_query_param: "down-param",
      aes_key: Buffer.from(String(uploadReq!.aeskey)).toString("base64"),
      encrypt_type: 1,
    });
    expect(item.image_item.mid_size).toBe(aesEcbPaddedSize(333));
  });

  it("sends typing via getconfig ticket and never throws on failure", async () => {
    const dir = await tempDir();
    const { impl, calls } = fakeFetch({
      "ilink/bot/getconfig": () => json({ ret: 0, typing_ticket: "tk" }),
      "ilink/bot/sendtyping": () => json({ ret: 0 }),
    });
    const adapter = new WeixinChannelAdapter(makeConfig(dir), { fetchImpl: impl });
    await adapter.sendTyping(PEER, true);
    await adapter.sendTyping(PEER, false);
    const typing = calls.filter((c) => c.url.endsWith("sendtyping")).map((c) => c.body);
    expect(typing).toMatchObject([
      { ilink_user_id: PEER, typing_ticket: "tk", status: 1 },
      { ilink_user_id: PEER, typing_ticket: "tk", status: 2 },
    ]);
    expect(calls.filter((c) => c.url.endsWith("getconfig"))).toHaveLength(1);
    const broken = new WeixinChannelAdapter(makeConfig(dir), {
      fetchImpl: async () => {
        throw new Error("offline");
      },
    });
    await expect(broken.sendTyping(PEER, true)).resolves.toBeUndefined();
  });
});

describe("runWeixinQrLogin", () => {
  it("follows scaned_but_redirect and returns credentials on confirmed", async () => {
    const lines: string[] = [];
    const { impl, calls } = fakeFetch({
      "get_bot_qrcode": () => json({ qrcode: "qr-1", qrcode_img_content: "https://liteapp.weixin.qq.com/q/abc" }),
      "get_qrcode_status": [
        () => json({ status: "wait" }),
        () => json({ status: "scaned_but_redirect", redirect_host: "redirect.weixin.qq.com" }),
        () => json({ status: "confirmed", bot_token: TOKEN, ilink_bot_id: ACCOUNT, baseurl: "https://ilinkai.weixin.qq.com", ilink_user_id: PEER }),
      ],
    });
    const result = await runWeixinQrLogin({ fetchImpl: impl, print: (l) => lines.push(l), pollIntervalMs: 1 });
    expect(result).toEqual({ botToken: TOKEN, accountId: ACCOUNT, baseUrl: "https://ilinkai.weixin.qq.com", userId: PEER });
    expect(lines.join("\n")).toContain("https://liteapp.weixin.qq.com/q/abc");
    const qr = calls[0]!;
    expect(qr.method).toBe("POST");
    expect(qr.url).toBe("https://ilinkai.weixin.qq.com/ilink/bot/get_bot_qrcode?bot_type=3");
    expect(qr.body).toEqual({ local_token_list: [] });
    expect(qr.headers.Authorization).toBeUndefined();
    const statusCalls = calls.filter((c) => c.url.includes("get_qrcode_status"));
    expect(statusCalls[0]!.method).toBe("GET");
    expect(statusCalls[0]!.url).toBe("https://ilinkai.weixin.qq.com/ilink/bot/get_qrcode_status?qrcode=qr-1");
    expect(statusCalls[2]!.url.startsWith("https://redirect.weixin.qq.com/")).toBe(true);
  });

  it("sends verify_code after need_verifycode and refreshes an expired QR", async () => {
    const { impl, calls } = fakeFetch({
      "get_bot_qrcode": [() => json({ qrcode: "qr-1" }), () => json({ qrcode: "qr-2" })],
      "get_qrcode_status": [
        () => json({ status: "expired" }),
        () => json({ status: "need_verifycode" }),
        () => json({ status: "confirmed", bot_token: TOKEN, ilink_bot_id: ACCOUNT }),
      ],
    });
    const result = await runWeixinQrLogin({
      fetchImpl: impl,
      print: () => {},
      pollIntervalMs: 1,
      promptVerifyCode: async () => "123456",
    });
    expect(result.accountId).toBe(ACCOUNT);
    const statusUrls = calls.filter((c) => c.url.includes("get_qrcode_status")).map((c) => c.url);
    expect(statusUrls[1]).toContain("qrcode=qr-2");
    expect(statusUrls[2]).toContain("qrcode=qr-2&verify_code=123456");
  });
});
