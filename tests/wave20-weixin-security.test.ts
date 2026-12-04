import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  WEIXIN_DEFAULT_CDN_BASE_URL,
  WeixinChannelAdapter,
  isAllowedWeixinApiBaseUrl,
  isAllowedWeixinCdnUrl,
  runWeixinQrLogin,
  validateWeixinRedirectHost,
} from "../src/channels/weixin.js";
import { loadConfig, type GatewayConfig } from "../src/config.js";
import type { InboundMessage } from "../src/types.js";
import { writeEnvFileSecure } from "../src/wizard.js";

const TOKEN = "wx-bot-token-SECRET-0123456789abcdef";
const ACCOUNT = "bot123@im.bot";
const PEER = "o9cq80user@im.wechat";

const tempDirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agw-weixin-sec-"));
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
  redirect?: RequestRedirect;
}

type Route = (call: Call) => Response | Promise<Response>;

function fakeFetch(routes: Record<string, Route | Route[]>) {
  const calls: Call[] = [];
  const counters = new Map<string, number>();
  const impl = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const call: Call = { url: input, method: init.method ?? "GET", redirect: init.redirect };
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

function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
}

function inboundFile(fullUrl: string) {
  const key = Buffer.from("00112233445566778899aabbccddeeff", "hex").toString("base64");
  return {
    message_id: "77",
    from_user_id: PEER,
    message_type: 1 as const,
    item_list: [
      {
        type: 4,
        file_item: { file_name: "pwn.txt", len: "10", media: { full_url: fullUrl, aes_key: key } },
      },
    ],
  };
}

describe("weixin CDN URL allowlist", () => {
  it("accepts HTTPS URLs on the Tencent CDN and the configured CDN host only", () => {
    expect(isAllowedWeixinCdnUrl("https://novac2c.cdn.weixin.qq.com/c2c/download?x=1")).toBe(true);
    expect(isAllowedWeixinCdnUrl("https://other.cdn.weixin.qq.com/x")).toBe(true);
    expect(isAllowedWeixinCdnUrl("https://cdn.example/c2c/file", "https://cdn.example/c2c")).toBe(true);
    expect(isAllowedWeixinCdnUrl("https://cdn.example/c2c/file")).toBe(false);
  });

  it("rejects HTTP, credentials, private IPs and lookalike hosts", () => {
    expect(isAllowedWeixinCdnUrl("http://novac2c.cdn.weixin.qq.com/c2c/x")).toBe(false);
    expect(isAllowedWeixinCdnUrl("https://user:pass@novac2c.cdn.weixin.qq.com/x")).toBe(false);
    expect(isAllowedWeixinCdnUrl("https://127.0.0.1/x")).toBe(false);
    expect(isAllowedWeixinCdnUrl("https://169.254.169.254/latest/meta-data")).toBe(false);
    expect(isAllowedWeixinCdnUrl("https://[::1]/x")).toBe(false);
    expect(isAllowedWeixinCdnUrl("https://novac2c.cdn.weixin.qq.com.evil.example/x")).toBe(false);
    expect(isAllowedWeixinCdnUrl("https://localhost/x")).toBe(false);
  });
});

describe("weixin QR redirect/base URL validation", () => {
  it("accepts only bare Weixin-zone redirect hosts", () => {
    expect(validateWeixinRedirectHost("redirect.weixin.qq.com")).toBe("redirect.weixin.qq.com");
    expect(validateWeixinRedirectHost("ILINKAI.WEIXIN.QQ.COM")).toBe("ilinkai.weixin.qq.com");
    expect(() => validateWeixinRedirectHost("evil.example.com")).toThrow(/untrusted redirect_host/);
    expect(() => validateWeixinRedirectHost("redirect.weixin.qq.com.evil.example")).toThrow();
    expect(() => validateWeixinRedirectHost("https://redirect.weixin.qq.com")).toThrow();
    expect(() => validateWeixinRedirectHost("127.0.0.1")).toThrow();
    expect(() => validateWeixinRedirectHost("redirect.weixin.qq.com:8443")).toThrow();
  });

  it("rejects a non-Weixin confirmed baseurl instead of sending the bot token there", async () => {
    const { impl, calls } = fakeFetch({
      get_bot_qrcode: () => json({ qrcode: "qr-1" }),
      get_qrcode_status: () =>
        json({ status: "confirmed", bot_token: TOKEN, ilink_bot_id: ACCOUNT, baseurl: "https://evil.example" }),
    });
    await expect(runWeixinQrLogin({ fetchImpl: impl, print: () => {}, pollIntervalMs: 1 })).rejects.toThrow(
      /untrusted baseurl/,
    );
    expect(calls.every((c) => !c.url.includes("evil.example"))).toBe(true);
  });

  it("rejects an untrusted redirect_host before sending the QR identifier there", async () => {
    const { impl, calls } = fakeFetch({
      get_bot_qrcode: () => json({ qrcode: "qr-1" }),
      get_qrcode_status: () => json({ status: "scaned_but_redirect", redirect_host: "evil.example.com" }),
    });
    await expect(runWeixinQrLogin({ fetchImpl: impl, print: () => {}, pollIntervalMs: 1 })).rejects.toThrow(
      /untrusted redirect_host/,
    );
    expect(calls.every((c) => !c.url.includes("evil.example"))).toBe(true);
  });

  it("still follows an allowlisted redirect host", async () => {
    const { impl, calls } = fakeFetch({
      get_bot_qrcode: () => json({ qrcode: "qr-1" }),
      get_qrcode_status: [
        () => json({ status: "scaned_but_redirect", redirect_host: "redirect.weixin.qq.com" }),
        () =>
          json({
            status: "confirmed",
            bot_token: TOKEN,
            ilink_bot_id: ACCOUNT,
            baseurl: "https://ilinkai.weixin.qq.com",
          }),
      ],
    });
    const result = await runWeixinQrLogin({ fetchImpl: impl, print: () => {}, pollIntervalMs: 1 });
    expect(result.accountId).toBe(ACCOUNT);
    expect(calls.some((c) => c.url.startsWith("https://redirect.weixin.qq.com/"))).toBe(true);
  });

  it("validates API base URLs independently", () => {
    expect(isAllowedWeixinApiBaseUrl("https://ilinkai.weixin.qq.com")).toBe(true);
    expect(isAllowedWeixinApiBaseUrl("http://ilinkai.weixin.qq.com")).toBe(false);
    expect(isAllowedWeixinApiBaseUrl("https://127.0.0.1")).toBe(false);
    expect(isAllowedWeixinApiBaseUrl("https://weixin.qq.com.evil.example")).toBe(false);
  });
});

describe("weixin inbound media SSRF hardening", () => {
  it("never fetches a private-IP full_url and notes the attachment as failed", async () => {
    const dir = await tempDir();
    const { impl, calls } = fakeFetch({});
    const adapter = new WeixinChannelAdapter(makeConfig(dir), { fetchImpl: impl });
    const received: InboundMessage[] = [];
    (adapter as unknown as { handler: (m: InboundMessage) => void }).handler = (m) => received.push(m);

    await adapter.handleMessage(inboundFile("https://127.0.0.1/secret"));
    expect(calls).toEqual([]);
    expect(received[0]!.attachments).toEqual([]);
    expect(received[0]!.text).toContain("[Attachment not received: pwn.txt (download failed)]");
  });

  it("refuses CDN redirects instead of following them", async () => {
    const dir = await tempDir();
    const { impl, calls } = fakeFetch({
      "https://novac2c.cdn.weixin.qq.com/c2c/file": () =>
        new Response(null, { status: 302, headers: { location: "https://127.0.0.1/secret" } }),
    });
    const adapter = new WeixinChannelAdapter(makeConfig(dir), { fetchImpl: impl });
    const received: InboundMessage[] = [];
    (adapter as unknown as { handler: (m: InboundMessage) => void }).handler = (m) => received.push(m);

    await adapter.handleMessage(inboundFile("https://novac2c.cdn.weixin.qq.com/c2c/file"));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.redirect).toBe("manual");
    expect(received[0]!.text).toContain("(download failed)");
  });
});

describe("weixin outbound upload URL allowlist", () => {
  it("rejects an upload_full_url outside the CDN allowlist", async () => {
    const dir = await tempDir();
    const { impl } = fakeFetch({
      "ilink/bot/getuploadurl": () => json({ upload_full_url: "https://127.0.0.1/upload" }),
    });
    const adapter = new WeixinChannelAdapter(makeConfig(dir), { fetchImpl: impl });
    await expect(
      adapter.sendMessage({
        chatId: PEER,
        attachments: [{ buffer: Buffer.from("x"), name: "x.png", mimeType: "image/png" }],
      }),
    ).rejects.toThrow(/outside the allowlist/);
  });
});

describe("secure .env writes", () => {
  it("atomically replaces an existing permissive .env and tightens its mode", async () => {
    const dir = await tempDir();
    const envPath = path.join(dir, ".env");
    await fs.writeFile(envPath, "OLD=1\n", { mode: 0o644 });
    if (process.platform !== "win32") {
      await fs.chmod(envPath, 0o644);
      expect((await fs.stat(envPath)).mode & 0o777).toBe(0o644);
    }

    await writeEnvFileSecure(envPath, "WEIXIN_BOT_TOKEN=secret\n");

    expect(await fs.readFile(envPath, "utf8")).toBe("WEIXIN_BOT_TOKEN=secret\n");
    if (process.platform !== "win32") {
      expect((await fs.stat(envPath)).mode & 0o777).toBe(0o600);
    }
    const leftovers = (await fs.readdir(dir)).filter((name) => name.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
  });

  it("creates a new .env with mode 0600 where the platform supports it", async () => {
    const dir = await tempDir();
    const envPath = path.join(dir, "nested", ".env");
    await writeEnvFileSecure(envPath, "A=1\n");
    expect(await fs.readFile(envPath, "utf8")).toBe("A=1\n");
    if (process.platform !== "win32") {
      expect((await fs.stat(envPath)).mode & 0o777).toBe(0o600);
    }
  });

  it("keeps the default CDN base URL allowlisted", () => {
    expect(isAllowedWeixinCdnUrl(`${WEIXIN_DEFAULT_CDN_BASE_URL}/download?x=1`)).toBe(true);
  });
});
