/**
 * Personal WeChat ("weixin") channel via the Tencent iLink Bot API — the same
 * backend protocol used by Tencent's official `openclaw-weixin` plugin
 * (https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md) and the
 * Hermes Agent weixin adapter. This is NOT WeCom (企业微信); see `wecom.ts` for that.
 *
 * Transport summary:
 * - JSON POST to `https://ilinkai.weixin.qq.com/ilink/bot/*` with
 *   `AuthorizationType: ilink_bot_token`, `Authorization: Bearer <bot_token>`,
 *   `X-WECHAT-UIN` (base64 of a random uint32 in decimal) and `iLink-App-Id`.
 * - Inbound: long-poll `getupdates` with an opaque `get_updates_buf` cursor (persisted).
 * - Outbound: `sendmessage`; every reply echoes the peer's latest `context_token`.
 * - Typing: `getconfig` → `typing_ticket` → `sendtyping` (status 1 = typing, 2 = cancel).
 * - Media: AES-128-ECB (PKCS#7) encrypted blobs on the C2C CDN
 *   (`novac2c.cdn.weixin.qq.com/c2c`), uploaded via `getuploadurl`.
 * - Direct messages only: an iLink bot identity does not receive ordinary group events.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { GatewayConfig, WeixinConfig } from "../config.js";
import { redactSecrets } from "../logger.js";
import type {
  AttachmentKind,
  ChannelAdapter,
  ChannelCapabilities,
  InboundAttachment,
  OutboundAttachment,
  OutboundMessage,
} from "../types.js";
import { BaseChannelAdapter, type InboundHandler } from "./base.js";
import { stripMarkdownToReadableText } from "./format.js";
import {
  BoundedDedupeCache,
  MAX_INLINE_MEDIA_BYTES,
  chunkText,
  errorMessage,
  isPrivateOrLoopbackHost,
  mapWithConcurrency,
  readFileWithinLimit,
  readResponseWithinLimit,
  sanitizeFilename,
  saveInboundMedia,
  sleepWithAbort,
  toArrayBufferView,
  resolveInboundMediaDir,
} from "./utils.js";

export const WEIXIN_DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";
export const WEIXIN_DEFAULT_CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";
/**
 * Tencent iLink CDN zone. Server-provided `full_url` / `upload_full_url` values
 * must stay inside this zone; the configured `WEIXIN_CDN_BASE_URL` host is also
 * accepted so self-hosted/proxied deployments keep working.
 */
export const WEIXIN_CDN_HOST_SUFFIX = ".cdn.weixin.qq.com";
/** iLink API / QR redirect hosts must stay inside Tencent's Weixin zone. */
export const WEIXIN_API_HOST_SUFFIX = ".weixin.qq.com";
/**
 * openclaw-weixin plugin version we declare in `base_info.channel_version` and
 * `iLink-App-ClientVersion`. Matches the latest stable npm release of
 * `@tencent-weixin/openclaw-weixin`; override with `WEIXIN_CHANNEL_VERSION`.
 */
export const WEIXIN_DEFAULT_CHANNEL_VERSION = "2.4.10";
const ILINK_APP_ID = "bot";
const BOT_AGENT = "AntigravityGateway/1.0";

/** iLink chunks text at ~2048 chars; stay below that like the Hermes adapter. */
export const WEIXIN_MAX_TEXT = 2000;
const MAX_OUTBOUND_MEDIA_BYTES = MAX_INLINE_MEDIA_BYTES;

const LONG_POLL_TIMEOUT_MS = 35_000;
const API_TIMEOUT_MS = 15_000;
const CONFIG_TIMEOUT_MS = 10_000;
const CDN_TIMEOUT_MS = 60_000;
const QR_POLL_TIMEOUT_MS = 35_000;
const MAX_CONSECUTIVE_FAILURES = 3;
const RETRY_DELAY_MS = 2_000;
const BACKOFF_DELAY_MS = 30_000;
/** openclaw-weixin pauses the account for one hour on errcode -14 (session timeout). */
const SESSION_PAUSE_MS = 60 * 60 * 1000;
const TYPING_TICKET_TTL_MS = 10 * 60 * 1000;
const CDN_UPLOAD_ATTEMPTS = 3;

export const WEIXIN_SESSION_EXPIRED_ERRCODE = -14;

export const WeixinItemType = {
  TEXT: 1,
  IMAGE: 2,
  VOICE: 3,
  FILE: 4,
  VIDEO: 5,
} as const;

export const WeixinUploadMediaType = {
  IMAGE: 1,
  VIDEO: 2,
  FILE: 3,
} as const;

// --------------------------------------------------------------------- types

export interface WeixinCdnMedia {
  encrypt_query_param?: string;
  aes_key?: string;
  encrypt_type?: number;
  full_url?: string;
}

export interface WeixinMessageItem {
  type?: number;
  msg_id?: string;
  text_item?: { text?: string };
  image_item?: { media?: WeixinCdnMedia; aeskey?: string; mid_size?: number; hd_size?: number };
  voice_item?: { media?: WeixinCdnMedia; text?: string; encode_type?: number };
  file_item?: { media?: WeixinCdnMedia; file_name?: string; len?: string; md5?: string };
  video_item?: { media?: WeixinCdnMedia; video_size?: number };
  ref_msg?: { title?: string; message_item?: WeixinMessageItem };
}

export interface WeixinMessage {
  seq?: number;
  message_id?: string;
  from_user_id?: string;
  to_user_id?: string;
  client_id?: string;
  create_time_ms?: number;
  session_id?: string;
  group_id?: string;
  message_type?: number;
  message_state?: number;
  item_list?: WeixinMessageItem[];
  context_token?: string;
}

interface WeixinApiResponse {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  [key: string]: unknown;
}

interface GetUpdatesResponse extends WeixinApiResponse {
  msgs?: WeixinMessage[];
  get_updates_buf?: string;
  longpolling_timeout_ms?: number;
}

export type WeixinFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface WeixinAdapterOptions {
  fetchImpl?: WeixinFetch;
  mediaDir?: string;
  /** Directory for the sync cursor and context-token cache. Defaults to `<dataDir>/weixin`. */
  stateDir?: string;
  /** Delay (ms) after a failed poll; `streakDone` is true after MAX_CONSECUTIVE_FAILURES. */
  backoffMs?: (streakDone: boolean) => number;
  /** Pause after a -14 session-expired response. */
  sessionPauseMs?: number;
  now?: () => number;
}

// -------------------------------------------------------------- pure helpers

/** AES-128-ECB encrypt with PKCS#7 padding (the CDN media cipher). */
export function encryptAesEcb(plaintext: Buffer, key: Buffer): Buffer {
  const cipher = createCipheriv("aes-128-ecb", key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

/** AES-128-ECB decrypt with PKCS#7 padding. */
export function decryptAesEcb(ciphertext: Buffer, key: Buffer): Buffer {
  const decipher = createDecipheriv("aes-128-ecb", key, null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/** Ciphertext size after AES-128-ECB + PKCS#7 (always adds 1..16 bytes). */
export function aesEcbPaddedSize(plaintextSize: number): number {
  return Math.ceil((plaintextSize + 1) / 16) * 16;
}

/**
 * Decode `CDNMedia.aes_key`: base64 of either 16 raw bytes or of a 32-char hex string
 * (both encodings are seen in the wild, per openclaw-weixin `pic-decrypt.ts`).
 */
export function parseWeixinAesKey(aesKeyBase64: string): Buffer {
  const decoded = Buffer.from(aesKeyBase64, "base64");
  if (decoded.length === 16) {
    return decoded;
  }
  const ascii = decoded.toString("ascii");
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(ascii)) {
    return Buffer.from(ascii, "hex");
  }
  throw new Error(`Weixin aes_key must decode to 16 bytes or 32 hex chars (got ${decoded.length} bytes)`);
}

/** `X-WECHAT-UIN`: random uint32 → decimal string → base64. */
export function randomWechatUin(): string {
  return Buffer.from(String(randomBytes(4).readUInt32BE(0)), "utf8").toString("base64");
}

/** Lower-case a URL hostname and strip IPv6 brackets / trailing dots. */
function normalizeWeixinHostname(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

function configuredWeixinCdnHost(cdnBaseUrl: string): string {
  try {
    const parsed = new URL(cdnBaseUrl);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
      return "";
    }
    return normalizeWeixinHostname(parsed.hostname);
  } catch {
    return "";
  }
}

/**
 * Whether a server-provided media URL may be fetched. Only HTTPS URLs on the
 * Tencent iLink CDN zone (or the operator-configured CDN host) are accepted;
 * private/loopback targets and embedded credentials are always rejected.
 */
export function isAllowedWeixinCdnUrl(
  rawUrl: string,
  cdnBaseUrl: string = WEIXIN_DEFAULT_CDN_BASE_URL,
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    return false;
  }
  const host = normalizeWeixinHostname(parsed.hostname);
  if (isPrivateOrLoopbackHost(host)) {
    return false;
  }
  if (host === WEIXIN_CDN_HOST_SUFFIX.slice(1) || host.endsWith(WEIXIN_CDN_HOST_SUFFIX)) {
    return true;
  }
  const configured = configuredWeixinCdnHost(cdnBaseUrl);
  return configured !== "" && !isPrivateOrLoopbackHost(configured) && host === configured;
}

/** Whether a QR-login redirect host belongs to Tencent's Weixin API zone. */
export function isAllowedWeixinApiHost(rawHost: string): boolean {
  const host = normalizeWeixinHostname(rawHost);
  if (!host || host.length > 253 || isPrivateOrLoopbackHost(host)) {
    return false;
  }
  return host === WEIXIN_API_HOST_SUFFIX.slice(1) || host.endsWith(WEIXIN_API_HOST_SUFFIX);
}

/**
 * Validate a server-provided `redirect_host`. The host is later sent the QR
 * identifier and any pending `verify_code`, so it must be a bare DNS name in
 * the Weixin zone (no scheme, port, userinfo, path or query).
 */
export function validateWeixinRedirectHost(rawHost: string): string {
  const value = rawHost.trim();
  const bareHost = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
  if (!bareHost.test(value) || !isAllowedWeixinApiHost(value)) {
    throw new Error(
      `Weixin login returned an untrusted redirect_host (${JSON.stringify(value)}); refusing to send credentials there`,
    );
  }
  return normalizeWeixinHostname(value);
}

/** Whether a confirmed-login `baseurl` is an HTTPS URL inside the Weixin zone. */
export function isAllowedWeixinApiBaseUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    return false;
  }
  return isAllowedWeixinApiHost(parsed.hostname);
}

/** `iLink-App-ClientVersion`: `0x00MMNNPP` as a decimal string. */
export function buildClientVersion(version: string): number {
  const match = /^[vV]?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) {
    return 0;
  }
  const [major, minor, patch] = match.slice(1, 4).map((part) => Number.parseInt(part, 10) & 0xff);
  return (major << 16) | (minor << 8) | patch;
}

const LOSSLESS_ID_FIELDS = new Set(["message_id", "msg_id", "svr_id"]);

/**
 * JSON.parse that keeps uint64 message ids (`message_id`, `msg_id`, `svr_id`) as strings,
 * ported from openclaw-weixin `parseWeixinApiJson`. Only rewrites real object keys.
 */
export function parseWeixinJson<T>(rawText: string): T {
  if (!rawText.trim()) {
    throw new Error("Weixin API returned an empty response body");
  }
  let output = "";
  let index = 0;
  while (index < rawText.length) {
    if (rawText[index] !== '"') {
      output += rawText[index++];
      continue;
    }
    const stringStart = index;
    index++;
    let escaped = false;
    while (index < rawText.length) {
      const char = rawText[index++];
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        break;
      }
    }
    const stringToken = rawText.slice(stringStart, index);
    output += stringToken;

    let cursor = index;
    while (/\s/.test(rawText[cursor] ?? "")) cursor++;
    if (rawText[cursor] !== ":") continue;
    let key: unknown;
    try {
      key = JSON.parse(stringToken);
    } catch {
      continue;
    }
    if (typeof key !== "string" || !LOSSLESS_ID_FIELDS.has(key)) continue;

    output += rawText.slice(index, cursor + 1);
    cursor++;
    while (/\s/.test(rawText[cursor] ?? "")) {
      output += rawText[cursor++];
    }
    const numberStart = cursor;
    if (rawText[cursor] === "-") cursor++;
    while (/\d/.test(rawText[cursor] ?? "")) cursor++;
    if (cursor > numberStart && !(cursor === numberStart + 1 && rawText[numberStart] === "-")) {
      output += `"${rawText.slice(numberStart, cursor)}"`;
      index = cursor;
    } else {
      index = numberStart;
    }
  }
  return JSON.parse(output) as T;
}

/** Mask the bot token (and generic secrets) in any text bound for logs or errors. */
export function redactWeixinToken(text: string, token: string | undefined): string {
  let out = text;
  const trimmed = token?.trim();
  if (trimmed && trimmed.length >= 4) {
    out = out.split(trimmed).join("***");
  }
  return redactSecrets(out);
}

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

/** Text of the first text item (with quoted context), or a voice transcript. Mirrors Hermes `_extract_text`. */
export function extractWeixinText(items: readonly WeixinMessageItem[]): string {
  for (const item of items) {
    if (item.type !== WeixinItemType.TEXT) {
      continue;
    }
    const text = item.text_item?.text ?? "";
    const ref = item.ref_msg;
    const refItem = ref?.message_item;
    if (refItem) {
      if (refItem.type !== undefined && refItem.type !== WeixinItemType.TEXT) {
        return (ref.title ? `[Quoted media: ${ref.title}]\n${text}` : `[Quoted media]\n${text}`).trim();
      }
      const quoted = [ref.title ?? "", extractWeixinText([refItem])].filter(Boolean).join(" | ");
      if (quoted) {
        return `[Quoted: ${quoted}]\n${text}`.trim();
      }
    }
    return text;
  }
  for (const item of items) {
    if (item.type === WeixinItemType.VOICE && item.voice_item?.text) {
      return `[Voice transcription provided by Weixin]\n${item.voice_item.text}`;
    }
  }
  return "";
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
  await rename(tmp, file);
}

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));
  } catch {
    return undefined;
  }
}

// ------------------------------------------------------------------ client

interface ApiCallOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  /** Omit the bot token (QR login). */
  anonymous?: boolean;
}

/** Thin JSON client for the iLink Bot API with token redaction on every error path. */
export class WeixinApiClient {
  readonly baseUrl: string;

  constructor(
    private readonly params: {
      baseUrl?: string;
      token?: string;
      channelVersion?: string;
      fetchImpl?: WeixinFetch;
    },
  ) {
    this.baseUrl = trimTrailingSlash(params.baseUrl || WEIXIN_DEFAULT_BASE_URL);
  }

  private get fetchImpl(): WeixinFetch {
    return this.params.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  get channelVersion(): string {
    return this.params.channelVersion || WEIXIN_DEFAULT_CHANNEL_VERSION;
  }

  redact(text: string): string {
    return redactWeixinToken(text, this.params.token);
  }

  appHeaders(): Record<string, string> {
    return {
      "iLink-App-Id": ILINK_APP_ID,
      "iLink-App-ClientVersion": String(buildClientVersion(this.channelVersion)),
    };
  }

  jsonHeaders(anonymous = false): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      AuthorizationType: "ilink_bot_token",
      "X-WECHAT-UIN": randomWechatUin(),
      ...this.appHeaders(),
    };
    const token = this.params.token?.trim();
    if (token && !anonymous) {
      headers.Authorization = `Bearer ${token}`;
    }
    return headers;
  }

  baseInfo(): { channel_version: string; bot_agent: string } {
    return { channel_version: this.channelVersion, bot_agent: BOT_AGENT };
  }

  /** POST `endpoint` (relative, e.g. `ilink/bot/sendmessage`); throws a redacted error on HTTP failure. */
  async post<T extends WeixinApiResponse>(
    endpoint: string,
    body: Record<string, unknown>,
    options: ApiCallOptions,
    baseUrl = this.baseUrl,
  ): Promise<T> {
    const url = `${trimTrailingSlash(baseUrl)}/${endpoint}`;
    const payload = options.anonymous ? body : { ...body, base_info: this.baseInfo() };
    const signal = options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)])
      : AbortSignal.timeout(options.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers: this.jsonHeaders(options.anonymous),
        body: JSON.stringify(payload),
        signal,
      });
    } catch (err) {
      if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) {
        throw err;
      }
      throw new Error(this.redact(`Weixin ${endpoint} request failed: ${errorMessage(err)}`));
    }
    const raw = await res.text();
    if (!res.ok) {
      throw new Error(this.redact(`Weixin ${endpoint} failed: HTTP ${res.status} ${raw.slice(0, 200)}`));
    }
    try {
      return parseWeixinJson<T>(raw);
    } catch (err) {
      throw new Error(this.redact(`Weixin ${endpoint} returned invalid JSON: ${errorMessage(err)}`));
    }
  }

  /** GET with application headers only (QR-code status polling). */
  async get<T>(endpointWithQuery: string, timeoutMs: number, baseUrl = this.baseUrl): Promise<T> {
    const url = `${trimTrailingSlash(baseUrl)}/${endpointWithQuery}`;
    const res = await this.fetchImpl(url, {
      method: "GET",
      headers: this.appHeaders(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = await res.text();
    if (!res.ok) {
      throw new Error(this.redact(`Weixin GET ${endpointWithQuery.split("?")[0]} failed: HTTP ${res.status}`));
    }
    return parseWeixinJson<T>(raw);
  }
}

// ----------------------------------------------------------------- adapter

class WeixinApiError extends Error {
  constructor(
    message: string,
    readonly ret?: number,
    readonly errcode?: number,
  ) {
    super(message);
  }
}

function isSessionExpired(body: WeixinApiResponse): boolean {
  if (body.ret === WEIXIN_SESSION_EXPIRED_ERRCODE || body.errcode === WEIXIN_SESSION_EXPIRED_ERRCODE) {
    return true;
  }
  // Hermes: `-2` with "unknown error" / "prepare failed" is a stale-session variant, not a rate limit.
  const msg = String(body.errmsg ?? "").toLowerCase();
  return (body.ret === -2 || body.errcode === -2) && (msg === "unknown error" || msg === "prepare failed");
}

function hasApiError(body: WeixinApiResponse): boolean {
  return (body.ret !== undefined && body.ret !== 0) || (body.errcode !== undefined && body.errcode !== 0);
}

interface InboundMediaJob {
  kind: AttachmentKind;
  name: string;
  media?: WeixinCdnMedia;
  /** Raw 16-byte key (already decoded) or undefined when the blob is plaintext. */
  key?: Buffer;
  /** Declared size from the item, used for an early too-large check. */
  declaredBytes?: number;
  mimeType?: string;
  skipReason?: string;
}

export class WeixinChannelAdapter extends BaseChannelAdapter {
  readonly name = "weixin";
  /**
   * iLink only exposes image / video / file uploads (`getuploadurl` media types).
   * Audio has no outbound path, so it must not be advertised to the model.
   */
  readonly capabilities: ChannelCapabilities = { outboundMedia: ["image", "video", "file"] };

  private readonly cfg: WeixinConfig;
  private readonly api: WeixinApiClient;
  private readonly fetchImpl: WeixinFetch;
  private readonly mediaDir: string;
  private readonly stateDir: string;
  private readonly accountKey: string;
  private readonly backoff: (streakDone: boolean) => number;
  private readonly sessionPauseMs: number;
  private readonly now: () => number;
  private readonly dedupe = new BoundedDedupeCache();
  private readonly contextTokens = new Map<string, string>();
  private readonly typingTickets = new Map<string, { ticket: string; expiresAt: number }>();

  private abort?: AbortController;
  private loop?: Promise<void>;
  private cursor = "";
  private stateLoaded = false;
  private contextTokensDirty = false;
  private persistChain: Promise<void> = Promise.resolve();

  constructor(config: GatewayConfig, options: WeixinAdapterOptions = {}) {
    super();
    if (!config.weixin) {
      throw new Error("Weixin channel is not configured (WEIXIN_BOT_TOKEN missing)");
    }
    this.cfg = config.weixin;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.api = new WeixinApiClient({
      baseUrl: this.cfg.baseUrl,
      token: this.cfg.botToken,
      channelVersion: this.cfg.channelVersion,
      fetchImpl: this.fetchImpl,
    });
    this.mediaDir = options.mediaDir ?? resolveInboundMediaDir(config.dataDir);
    this.stateDir = options.stateDir ?? path.join(config.dataDir, "weixin");
    this.accountKey = sanitizeFilename(
      this.cfg.accountId || createHash("sha256").update(this.cfg.botToken).digest("hex").slice(0, 16),
      "default",
    );
    this.backoff = options.backoffMs ?? ((done) => (done ? BACKOFF_DELAY_MS : RETRY_DELAY_MS));
    this.sessionPauseMs = options.sessionPauseMs ?? SESSION_PAUSE_MS;
    this.now = options.now ?? Date.now;
  }

  // ------------------------------------------------------------ lifecycle

  private get cursorFile(): string {
    return path.join(this.stateDir, `${this.accountKey}.sync.json`);
  }

  private get contextTokenFile(): string {
    return path.join(this.stateDir, `${this.accountKey}.context-tokens.json`);
  }

  /** Restore the persisted sync cursor and per-peer context tokens. */
  async loadState(): Promise<void> {
    if (this.stateLoaded) {
      return;
    }
    this.stateLoaded = true;
    const sync = (await readJson(this.cursorFile)) as { get_updates_buf?: unknown } | undefined;
    if (sync && typeof sync.get_updates_buf === "string") {
      this.cursor = sync.get_updates_buf;
    }
    const tokens = (await readJson(this.contextTokenFile)) as Record<string, unknown> | undefined;
    if (tokens && typeof tokens === "object") {
      for (const [peer, token] of Object.entries(tokens)) {
        if (typeof token === "string" && token) {
          this.contextTokens.set(peer, token);
        }
      }
    }
  }

  /** Current sync cursor (exposed for tests and diagnostics). */
  getCursor(): string {
    return this.cursor;
  }

  /** Latest context token for a peer (exposed for tests). */
  getContextToken(peerId: string): string | undefined {
    return this.contextTokens.get(peerId);
  }

  async start(onMessage: InboundHandler): Promise<void> {
    if (this.abort) {
      return;
    }
    this.handler = onMessage;
    const abort = new AbortController();
    this.abort = abort;
    await this.loadState();
    // Best effort, like openclaw-weixin's channel lifecycle; never blocks startup.
    await this.api
      .post("ilink/bot/msg/notifystart", {}, { timeoutMs: CONFIG_TIMEOUT_MS, signal: abort.signal })
      .catch((err: unknown) => this.noteError(err));
    if (abort.signal.aborted) {
      return;
    }
    this.loop = this.pollLoop(abort.signal);
  }

  async stop(): Promise<void> {
    const abort = this.abort;
    this.abort = undefined;
    abort?.abort();
    this.setConnected(false);
    try {
      await this.loop;
    } catch {
      // recorded already
    }
    this.loop = undefined;
    await this.flushContextTokens();
    await this.persistChain.catch(() => undefined);
    if (abort) {
      await this.api
        .post("ilink/bot/msg/notifystop", {}, { timeoutMs: 3_000 })
        .catch(() => undefined);
    }
    this.handler = undefined;
  }

  protected override noteError(err: unknown): void {
    this.lastError = this.api.redact(errorMessage(err));
  }

  private nextPollTimeoutMs = LONG_POLL_TIMEOUT_MS;

  /** One long-poll round trip: "ok", an API "error", or "expired" (-14 session). Exposed for tests. */
  async pollOnce(signal?: AbortSignal): Promise<"ok" | "error" | "expired"> {
    let body: GetUpdatesResponse;
    try {
      body = await this.api.post<GetUpdatesResponse>(
        "ilink/bot/getupdates",
        { get_updates_buf: this.cursor },
        { timeoutMs: this.nextPollTimeoutMs + 5_000, signal },
      );
    } catch (err) {
      // A client-side long-poll timeout is a normal empty result.
      if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
        return signal?.aborted ? "error" : "ok";
      }
      throw err;
    }
    if (typeof body.longpolling_timeout_ms === "number" && body.longpolling_timeout_ms > 0) {
      this.nextPollTimeoutMs = Math.min(body.longpolling_timeout_ms, 120_000);
    }
    if (hasApiError(body)) {
      if (isSessionExpired(body)) {
        this.noteError(
          `Weixin session expired (ret=${body.ret ?? ""} errcode=${body.errcode ?? ""}); pausing. Re-run 'agygw weixin-login' if this persists.`,
        );
        return "expired";
      }
      this.noteError(`Weixin getupdates failed: ret=${body.ret ?? ""} errcode=${body.errcode ?? ""} ${body.errmsg ?? ""}`);
      return "error";
    }
    this.setConnected(true);
    for (const message of body.msgs ?? []) {
      try {
        await this.handleMessage(message);
      } catch (err) {
        this.noteError(err);
      }
    }
    await this.flushContextTokens();
    // Persist only a non-empty cursor that moved (an idle poll echoes the same buffer).
    if (typeof body.get_updates_buf === "string" && body.get_updates_buf && body.get_updates_buf !== this.cursor) {
      this.cursor = body.get_updates_buf;
      await this.persist(() => writeJsonAtomic(this.cursorFile, { get_updates_buf: this.cursor }));
    }
    return "ok";
  }

  private async pollLoop(signal: AbortSignal): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      let outcome: "ok" | "error" | "expired";
      try {
        outcome = await this.pollOnce(signal);
      } catch (err) {
        if (signal.aborted) {
          return;
        }
        this.noteError(err);
        outcome = "error";
      }
      if (signal.aborted) {
        return;
      }
      if (outcome === "ok") {
        failures = 0;
        continue;
      }
      this.setConnected(false);
      if (outcome === "expired") {
        failures = 0;
        await sleepWithAbort(this.sessionPauseMs, signal);
        continue;
      }
      failures += 1;
      const streakDone = failures >= MAX_CONSECUTIVE_FAILURES;
      await sleepWithAbort(this.backoff(streakDone), signal);
      if (streakDone) {
        failures = 0;
      }
    }
  }

  private async persist(task: () => Promise<void>): Promise<void> {
    const next = this.persistChain.then(task, task);
    this.persistChain = next.catch((err: unknown) => this.noteError(err));
    await this.persistChain;
  }

  private rememberContextToken(peerId: string, token: string): void {
    if (this.contextTokens.get(peerId) === token) {
      return;
    }
    this.contextTokens.delete(peerId);
    this.contextTokens.set(peerId, token);
    while (this.contextTokens.size > 5_000) {
      const oldest = this.contextTokens.keys().next().value;
      if (oldest === undefined) break;
      this.contextTokens.delete(oldest);
    }
    this.contextTokensDirty = true;
  }

  private async flushContextTokens(): Promise<void> {
    if (!this.contextTokensDirty) {
      return;
    }
    this.contextTokensDirty = false;
    const snapshot = Object.fromEntries(this.contextTokens);
    await this.persist(async () => {
      try {
        await writeJsonAtomic(this.contextTokenFile, snapshot);
      } catch (err) {
        this.contextTokensDirty = true;
        throw err;
      }
    });
  }

  // -------------------------------------------------------------- inbound

  /** Normalize and deliver one inbound `WeixinMessage`. Exposed for tests. */
  async handleMessage(message: WeixinMessage): Promise<void> {
    const senderId = String(message.from_user_id ?? "").trim();
    if (!senderId || senderId === this.cfg.accountId || message.message_type === 2) {
      return; // our own bot echo
    }
    // DMs only: iLink bot identities do not get ordinary group events; drop anything group-scoped.
    if (message.group_id) {
      return;
    }
    const messageId = String(message.message_id ?? "").trim() || `${senderId}:${message.seq ?? ""}:${message.create_time_ms ?? ""}`;
    if (this.dedupe.seen(messageId)) {
      return;
    }
    const contextToken = String(message.context_token ?? "").trim();
    if (contextToken) {
      this.rememberContextToken(senderId, contextToken);
    }

    const items = message.item_list ?? [];
    let text = extractWeixinText(items);
    const attachments: InboundAttachment[] = [];
    const notes: string[] = [];
    const jobs: InboundMediaJob[] = [];
    for (const [index, item] of items.entries()) {
      const job = this.mediaJob(item, messageId, index);
      if (job) jobs.push(job);
    }
    const results = await mapWithConcurrency(jobs, async (job) => ({
      job,
      result: await this.downloadInbound(job, messageId),
    }));
    for (const { job, result } of results) {
      if ("attachment" in result) {
        attachments.push(result.attachment);
      } else {
        notes.push(`[Attachment not received: ${job.name} (${result.reason})]`);
      }
    }
    if (notes.length > 0) {
      text = [text, ...notes].filter(Boolean).join("\n");
    }
    if (!text.trim() && attachments.length === 0) {
      return;
    }
    await this.emit({
      id: messageId,
      channel: this.name,
      chatId: senderId,
      senderId,
      isGroup: false,
      text: text.trim(),
      attachments,
      timestamp:
        typeof message.create_time_ms === "number" && message.create_time_ms > 0
          ? message.create_time_ms
          : this.now(),
      mentionsBot: true,
      raw: message,
    });
  }

  private mediaJob(item: WeixinMessageItem, messageId: string, index: number): InboundMediaJob | undefined {
    const suffix = `${sanitizeFilename(messageId, "msg")}-${index}`;
    const keyFrom = (media?: WeixinCdnMedia): Buffer | undefined =>
      media?.aes_key ? parseWeixinAesKey(media.aes_key) : undefined;
    try {
      switch (item.type) {
        case WeixinItemType.IMAGE: {
          const img = item.image_item ?? {};
          // image_item.aeskey (32 hex chars) takes precedence; no key at all means plaintext bytes.
          const key = img.aeskey && /^[0-9a-fA-F]{32}$/.test(img.aeskey)
            ? Buffer.from(img.aeskey, "hex")
            : keyFrom(img.media);
          return {
            kind: "image",
            name: `image-${suffix}.jpg`,
            media: img.media,
            key,
            declaredBytes: img.mid_size,
            mimeType: "image/jpeg",
          };
        }
        case WeixinItemType.FILE: {
          const file = item.file_item ?? {};
          const len = Number(file.len);
          return {
            kind: "file",
            name: file.file_name?.trim() || `file-${suffix}.bin`,
            media: file.media,
            key: keyFrom(file.media),
            declaredBytes: Number.isFinite(len) ? len : undefined,
            skipReason: file.media?.aes_key ? undefined : "download failed",
          };
        }
        case WeixinItemType.VIDEO: {
          const video = item.video_item ?? {};
          return {
            kind: "video",
            name: `video-${suffix}.mp4`,
            media: video.media,
            key: keyFrom(video.media),
            declaredBytes: video.video_size,
            mimeType: "video/mp4",
            skipReason: video.media?.aes_key ? undefined : "download failed",
          };
        }
        case WeixinItemType.VOICE: {
          const voice = item.voice_item ?? {};
          // Voice is SILK-encoded; the transcript (if any) is already in the text. Only fetch
          // raw audio when there is no transcript so the agent still gets something.
          if (voice.text || !voice.media?.aes_key) {
            return undefined;
          }
          return {
            kind: "audio",
            name: `voice-${suffix}.silk`,
            media: voice.media,
            key: keyFrom(voice.media),
            mimeType: "audio/silk",
          };
        }
        default:
          return undefined;
      }
    } catch {
      return { kind: "file", name: `attachment-${suffix}`, skipReason: "download failed" };
    }
  }

  private async downloadInbound(
    job: InboundMediaJob,
    messageId: string,
  ): Promise<{ attachment: InboundAttachment } | { reason: "too large" | "download failed" }> {
    if (job.skipReason) {
      return { reason: "download failed" };
    }
    if (job.declaredBytes !== undefined && job.declaredBytes > MAX_INLINE_MEDIA_BYTES + 16) {
      return { reason: "too large" };
    }
    const media = job.media;
    const fullUrl = media?.full_url?.trim();
    const url = fullUrl
      || (media?.encrypt_query_param
        ? `${trimTrailingSlash(this.cfg.cdnBaseUrl)}/download?encrypted_query_param=${encodeURIComponent(media.encrypt_query_param)}`
        : "");
    if (!url) {
      return { reason: "download failed" };
    }
    try {
      // `full_url` is attacker-influenced server input: never fetch it unless it
      // stays on the Tencent CDN allowlist. The redirect is disabled explicitly
      // below so an allowed URL cannot bounce to an internal host.
      if (!isAllowedWeixinCdnUrl(url, this.cfg.cdnBaseUrl)) {
        throw new Error(`Weixin CDN download URL rejected by allowlist: ${url}`);
      }
      const res = await this.fetchImpl(url, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(CDN_TIMEOUT_MS),
      });
      if (res.status >= 300 && res.status < 400) {
        throw new Error(`Weixin CDN download redirect (${res.status}) refused`);
      }
      if (!res.ok) {
        throw new Error(`Weixin CDN download failed: HTTP ${res.status}`);
      }
      const limit = MAX_INLINE_MEDIA_BYTES + (job.key ? 16 : 0);
      const declared = Number(res.headers.get("content-length") ?? 0);
      if (declared > limit) {
        return { reason: "too large" };
      }
      const blob = await readResponseWithinLimit(res, limit);
      const data = job.key ? decryptAesEcb(blob, job.key) : blob;
      if (data.byteLength > MAX_INLINE_MEDIA_BYTES) {
        return { reason: "too large" };
      }
      const localPath = await saveInboundMedia(this.mediaDir, this.name, messageId, job.name, data);
      return {
        attachment: {
          type: job.kind,
          name: job.name,
          mimeType: job.mimeType,
          sizeBytes: data.byteLength,
          data,
          localPath,
        },
      };
    } catch (err) {
      this.noteError(err);
      return { reason: /exceeds \d+ bytes/.test(errorMessage(err)) ? "too large" : "download failed" };
    }
  }

  // ------------------------------------------------------------- outbound

  private clientId(): string {
    return `agw-weixin-${randomUUID()}`;
  }

  /**
   * Send one message item, echoing the peer's latest `context_token`. On a stale-session
   * response, re-send once without the token (Hermes behaviour); otherwise throw.
   */
  private async sendItem(chatId: string, item: Record<string, unknown>): Promise<string> {
    let contextToken = this.contextTokens.get(chatId);
    const clientId = this.clientId();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const msg: Record<string, unknown> = {
        from_user_id: "",
        to_user_id: chatId,
        client_id: clientId,
        message_type: 2,
        message_state: 2,
        item_list: [item],
      };
      if (contextToken) {
        msg.context_token = contextToken;
      }
      const body = await this.api.post<WeixinApiResponse & { message_id?: string }>(
        "ilink/bot/sendmessage",
        { msg },
        { timeoutMs: API_TIMEOUT_MS },
      );
      if (!hasApiError(body)) {
        return typeof body.message_id === "string" && body.message_id ? body.message_id : clientId;
      }
      if (isSessionExpired(body) && contextToken && attempt === 0) {
        contextToken = undefined;
        continue;
      }
      throw new WeixinApiError(
        this.api.redact(
          `Weixin sendmessage failed: ret=${body.ret ?? ""} errcode=${body.errcode ?? ""} ${body.errmsg ?? ""}`.trim(),
        ),
        body.ret,
        body.errcode,
      );
    }
    throw new Error("unreachable");
  }

  async sendMessage(msg: OutboundMessage): Promise<{ messageId?: string } | void> {
    const chatId = msg.chatId;
    let lastId: string | undefined;
    try {
      // WeChat renders plain text only; flatten Markdown so users don't see raw syntax.
      const text = msg.markdown ? stripMarkdownToReadableText(msg.text ?? "") : (msg.text ?? "");
      for (const chunk of chunkText(text, WEIXIN_MAX_TEXT)) {
        lastId = await this.sendItem(chatId, { type: WeixinItemType.TEXT, text_item: { text: chunk } });
      }
      for (const attachment of msg.attachments ?? []) {
        lastId = await this.sendAttachment(chatId, attachment);
      }
    } catch (err) {
      this.noteError(err);
      throw err instanceof WeixinApiError ? err : new Error(this.api.redact(errorMessage(err)));
    }
    this.noteOutbound();
    return { messageId: lastId };
  }

  private async loadAttachment(att: OutboundAttachment): Promise<Buffer> {
    if (att.buffer) {
      if (att.buffer.byteLength > MAX_OUTBOUND_MEDIA_BYTES) {
        throw new Error(`Weixin outbound attachment exceeds ${MAX_OUTBOUND_MEDIA_BYTES} bytes`);
      }
      return att.buffer;
    }
    if (att.path) {
      return readFileWithinLimit(att.path, MAX_OUTBOUND_MEDIA_BYTES);
    }
    if (att.url) {
      const res = await this.fetchImpl(att.url, { signal: AbortSignal.timeout(CDN_TIMEOUT_MS) });
      if (!res.ok) {
        throw new Error(`Weixin attachment download failed: HTTP ${res.status}`);
      }
      return readResponseWithinLimit(res, MAX_OUTBOUND_MEDIA_BYTES);
    }
    throw new Error("Weixin outbound attachment has no buffer, path, or url");
  }

  private async sendAttachment(chatId: string, att: OutboundAttachment): Promise<string> {
    let data: Buffer | undefined = await this.loadAttachment(att);
    const rawSize = data.byteLength;
    const reference = att.name ?? att.path ?? att.url ?? "";
    const mime = att.mimeType ?? "";
    const mediaType = mime.startsWith("image/") || /\.(png|jpe?g|gif|webp|bmp)(?:$|\?)/i.test(reference)
      ? WeixinUploadMediaType.IMAGE
      : mime.startsWith("video/") || /\.(mp4|mov|m4v)(?:$|\?)/i.test(reference)
        ? WeixinUploadMediaType.VIDEO
        : WeixinUploadMediaType.FILE;
    const uploadPromise = this.uploadMedia(chatId, data, mediaType);
    data = undefined;
    const uploaded = await uploadPromise;
    const media = {
      encrypt_query_param: uploaded.downloadParam,
      // openclaw-weixin senders base64-encode the *hex string* of the key.
      aes_key: Buffer.from(uploaded.aesKeyHex, "utf8").toString("base64"),
      encrypt_type: 1,
    };
    if (mediaType === WeixinUploadMediaType.IMAGE) {
      return this.sendItem(chatId, {
        type: WeixinItemType.IMAGE,
        image_item: { media, mid_size: uploaded.cipherSize },
      });
    }
    if (mediaType === WeixinUploadMediaType.VIDEO) {
      return this.sendItem(chatId, {
        type: WeixinItemType.VIDEO,
        video_item: { media, video_size: uploaded.cipherSize },
      });
    }
    const fileName = sanitizeFilename(
      att.name ?? (att.path ? path.basename(att.path) : undefined),
      "attachment.bin",
    );
    return this.sendItem(chatId, {
      type: WeixinItemType.FILE,
      file_item: { media, file_name: fileName, len: String(rawSize) },
    });
  }

  /** getuploadurl → AES-128-ECB encrypt → CDN POST → `x-encrypted-param`. */
  private async uploadMedia(
    chatId: string,
    plaintext: Buffer,
    mediaType: number,
  ): Promise<{ downloadParam: string; aesKeyHex: string; cipherSize: number }> {
    const aesKey = randomBytes(16);
    const filekey = randomBytes(16).toString("hex");
    const cipherSize = aesEcbPaddedSize(plaintext.byteLength);
    const resp = await this.api.post<WeixinApiResponse & { upload_param?: string; upload_full_url?: string }>(
      "ilink/bot/getuploadurl",
      {
        filekey,
        media_type: mediaType,
        to_user_id: chatId,
        rawsize: plaintext.byteLength,
        rawfilemd5: createHash("md5").update(plaintext).digest("hex"),
        filesize: cipherSize,
        no_need_thumb: true,
        aeskey: aesKey.toString("hex"),
      },
      { timeoutMs: API_TIMEOUT_MS },
    );
    const fullUrl = typeof resp.upload_full_url === "string" ? resp.upload_full_url.trim() : "";
    const uploadParam = typeof resp.upload_param === "string" ? resp.upload_param : "";
    if (!fullUrl && !uploadParam) {
      throw new Error(
        `Weixin getuploadurl returned no upload URL (ret=${resp.ret ?? ""} errmsg=${resp.errmsg ?? ""})`,
      );
    }
    const url = fullUrl
      || `${trimTrailingSlash(this.cfg.cdnBaseUrl)}/upload?encrypted_query_param=${encodeURIComponent(uploadParam)}&filekey=${encodeURIComponent(filekey)}`;
    if (!isAllowedWeixinCdnUrl(url, this.cfg.cdnBaseUrl)) {
      throw new Error("Weixin getuploadurl returned a CDN upload URL outside the allowlist");
    }
    const ciphertext = encryptAesEcb(plaintext, aesKey);
    plaintext = Buffer.alloc(0);
    const ciphertextView = toArrayBufferView(ciphertext);
    let lastError: unknown;
    for (let attempt = 1; attempt <= CDN_UPLOAD_ATTEMPTS; attempt += 1) {
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method: "POST",
          redirect: "manual",
          headers: { "Content-Type": "application/octet-stream" },
          body: ciphertextView,
          signal: AbortSignal.timeout(CDN_TIMEOUT_MS),
        });
      } catch (err) {
        lastError = err;
        continue;
      }
      if (res.status >= 300 && res.status < 400) {
        throw new Error(`Weixin CDN upload redirect (${res.status}) refused`);
      }
      if (res.status >= 400 && res.status < 500) {
        const detail = res.headers.get("x-error-message") ?? "";
        throw new Error(`Weixin CDN upload client error ${res.status}${detail ? `: ${detail}` : ""}`);
      }
      const downloadParam = res.status === 200 ? res.headers.get("x-encrypted-param") : null;
      if (downloadParam) {
        return { downloadParam, aesKeyHex: aesKey.toString("hex"), cipherSize };
      }
      lastError = new Error(
        res.status === 200
          ? "Weixin CDN upload response missing x-encrypted-param header"
          : `Weixin CDN upload server error ${res.status}`,
      );
    }
    throw lastError instanceof Error ? lastError : new Error("Weixin CDN upload failed");
  }

  // --------------------------------------------------------------- typing

  private async typingTicket(chatId: string): Promise<string | undefined> {
    const cached = this.typingTickets.get(chatId);
    if (cached && cached.expiresAt > this.now()) {
      return cached.ticket;
    }
    const body: Record<string, unknown> = { ilink_user_id: chatId };
    const contextToken = this.contextTokens.get(chatId);
    if (contextToken) {
      body.context_token = contextToken;
    }
    const resp = await this.api.post<WeixinApiResponse & { typing_ticket?: string }>(
      "ilink/bot/getconfig",
      body,
      { timeoutMs: CONFIG_TIMEOUT_MS },
    );
    if (resp.ret !== 0 || typeof resp.typing_ticket !== "string" || !resp.typing_ticket) {
      return undefined;
    }
    this.typingTickets.set(chatId, { ticket: resp.typing_ticket, expiresAt: this.now() + TYPING_TICKET_TTL_MS });
    return resp.typing_ticket;
  }

  async sendTyping(chatId: string, active: boolean): Promise<void> {
    try {
      const ticket = await this.typingTicket(chatId);
      if (!ticket) {
        return;
      }
      await this.api.post(
        "ilink/bot/sendtyping",
        { ilink_user_id: chatId, typing_ticket: ticket, status: active ? 1 : 2 },
        { timeoutMs: CONFIG_TIMEOUT_MS },
      );
    } catch {
      // Typing is cosmetic; never surface failures.
    }
  }
}

export function createAdapter(config: GatewayConfig): ChannelAdapter {
  return new WeixinChannelAdapter(config);
}

// --------------------------------------------------------------- QR login

export interface WeixinLoginResult {
  botToken: string;
  accountId: string;
  baseUrl: string;
  userId: string;
}

export interface WeixinQrLoginOptions {
  fetchImpl?: WeixinFetch;
  /** Output sink (defaults to console.log). */
  print?: (line: string) => void;
  /** Ask the operator for the PIN digits shown on the phone when the server requests them. */
  promptVerifyCode?: () => Promise<string>;
  channelVersion?: string;
  /** Total time budget (default 480s). */
  timeoutMs?: number;
  /** Delay between status polls (default 1s). */
  pollIntervalMs?: number;
}

interface QrCodeResponse {
  qrcode?: string;
  qrcode_img_content?: string;
}

interface QrStatusResponse {
  status?: string;
  bot_token?: string;
  ilink_bot_id?: string;
  baseurl?: string;
  ilink_user_id?: string;
  redirect_host?: string;
}

/**
 * Self-bind QR login (`get_bot_qrcode?bot_type=3` + `get_qrcode_status` long-poll).
 * Resolves with the bot credentials on `confirmed`, or throws with a readable reason.
 */
export async function runWeixinQrLogin(options: WeixinQrLoginOptions = {}): Promise<WeixinLoginResult> {
  const print = options.print ?? ((line: string) => console.log(line));
  const api = new WeixinApiClient({ fetchImpl: options.fetchImpl, channelVersion: options.channelVersion });
  const interval = options.pollIntervalMs ?? 1_000;
  const deadline = Date.now() + (options.timeoutMs ?? 480_000);

  const fetchQr = async (): Promise<{ qrcode: string; content: string }> => {
    const resp = await api.post<QrCodeResponse & WeixinApiResponse>(
      "ilink/bot/get_bot_qrcode?bot_type=3",
      { local_token_list: [] },
      { timeoutMs: QR_POLL_TIMEOUT_MS, anonymous: true },
    );
    const qrcode = typeof resp.qrcode === "string" ? resp.qrcode : "";
    if (!qrcode) {
      throw new Error("Weixin QR response is missing `qrcode`");
    }
    const content = typeof resp.qrcode_img_content === "string" ? resp.qrcode_img_content : qrcode;
    print("Scan this QR code with WeChat (微信扫一扫) and confirm on your phone:");
    print(`  ${content}`);
    print("(Render it as a QR image if your terminal cannot, e.g. `npx qrcode-terminal '<url>'`.)");
    return { qrcode, content };
  };

  let { qrcode } = await fetchQr();
  let host = WEIXIN_DEFAULT_BASE_URL;
  let refreshes = 1;
  let verifyCode: string | undefined;

  const refresh = async (reason: string): Promise<void> => {
    refreshes += 1;
    if (refreshes > 3) {
      throw new Error(`Weixin QR code ${reason} too many times; run weixin-login again later`);
    }
    print(`QR code ${reason}; fetching a new one (${refreshes}/3)...`);
    verifyCode = undefined;
    ({ qrcode } = await fetchQr());
  };

  while (Date.now() < deadline) {
    let status: QrStatusResponse;
    try {
      const query = `qrcode=${encodeURIComponent(qrcode)}${verifyCode ? `&verify_code=${encodeURIComponent(verifyCode)}` : ""}`;
      status = await api.get<QrStatusResponse>(`ilink/bot/get_qrcode_status?${query}`, QR_POLL_TIMEOUT_MS, host);
    } catch {
      status = { status: "wait" }; // timeouts / network errors count as "wait"
    }
    const value = String(status.status ?? "wait");
    if (value === "confirmed") {
      const botToken = String(status.bot_token ?? "");
      const accountId = String(status.ilink_bot_id ?? "");
      if (!botToken || !accountId) {
        throw new Error("Weixin QR login confirmed but credentials were incomplete");
      }
      const baseUrl = String(status.baseurl ?? "").trim() || WEIXIN_DEFAULT_BASE_URL;
      if (!isAllowedWeixinApiBaseUrl(baseUrl)) {
        throw new Error(
          `Weixin QR login returned an untrusted baseurl (${JSON.stringify(baseUrl)}); refusing to send the bot token there`,
        );
      }
      return {
        botToken,
        accountId,
        baseUrl,
        userId: String(status.ilink_user_id ?? ""),
      };
    }
    if (value.includes("need_verifycode")) {
      if (!options.promptVerifyCode) {
        throw new Error("Weixin login requires the PIN shown on your phone, but no prompt is available");
      }
      verifyCode = (await options.promptVerifyCode()).trim();
      continue;
    }
    switch (value) {
      case "scaned":
        verifyCode = undefined;
        print("Scanned. Confirm the login in WeChat...");
        break;
      case "scaned_but_redirect":
        if (status.redirect_host) {
          // Subsequent polls carry the QR identifier and any pending verify_code,
          // so only allow Tencent's Weixin API zone.
          host = `https://${validateWeixinRedirectHost(status.redirect_host)}`;
        }
        break;
      case "expired":
        await refresh("expired");
        continue;
      case "verify_code_blocked":
        await refresh("was blocked after wrong PINs");
        continue;
      case "binded_redirect":
        throw new Error("This WeChat bot is already bound to another client instance; no new credentials were issued");
      default:
        break;
    }
    await sleepWithAbort(interval);
  }
  throw new Error("Weixin QR login timed out");
}
