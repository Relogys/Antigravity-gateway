import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readdir, rm, writeFile } from "node:fs/promises";
import type http from "node:http";
import net, { type AddressInfo } from "node:net";
import path from "node:path";

/** Default cap for inline media downloads (20 MiB). */
export const MAX_INLINE_MEDIA_BYTES = 20 * 1024 * 1024;

/** Newline + closing fence appended when a chunk ends inside an open code block. */
const FENCE_CLOSE = "\n```";
/** Below this limit we skip fence repair; there isn't enough room for balanced fences. */
const MIN_FENCE_LIMIT = 32;

/**
 * Pick a split point at most `limit` characters in, preferring paragraph, line,
 * sentence, then word boundaries; hard-splits (surrogate-safe) when none exists.
 */
function chooseCut(rest: string, limit: number): number {
  const window = rest.slice(0, limit + 1);
  for (const sep of ["\n\n", "\n", ". ", " "]) {
    const idx = window.lastIndexOf(sep, limit);
    // Require a boundary past the first 30% so we don't emit tiny chunks.
    if (idx >= Math.floor(limit * 0.3)) {
      return idx + (sep === ". " ? 1 : 0);
    }
  }
  let cut = limit;
  const code = rest.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff && cut > 1) {
    cut -= 1; // keep surrogate pair together
  }
  return cut;
}

/**
 * Nudge `cut` out of a short inline `` `code` `` span when a nearby space can
 * carry the boundary instead. Never splits a fenced block (runs of 3+ ticks).
 */
function avoidInlineBacktickSplit(rest: string, cut: number, limit: number): number {
  const head = rest.slice(0, cut);
  if (!head.includes("`") || /^\s*`{3,}/m.test(head)) {
    return cut;
  }
  let inInline = false;
  let openIdx = -1;
  let i = 0;
  while (i < head.length) {
    if (head[i] === "`") {
      let j = i;
      while (j < head.length && head[j] === "`") {
        j += 1;
      }
      if (j - i === 1) {
        inInline = !inInline;
        if (inInline) {
          openIdx = i;
        }
      }
      i = j;
    } else {
      i += 1;
    }
  }
  if (!inInline || openIdx < 0) {
    return cut;
  }
  const boundary = Math.max(rest.lastIndexOf(" ", openIdx), rest.lastIndexOf("\n", openIdx));
  if (boundary >= Math.floor(limit * 0.3) && boundary > 0) {
    return boundary;
  }
  const closeIdx = rest.indexOf("`", cut);
  if (closeIdx > cut && closeIdx + 1 <= limit) {
    return closeIdx + 1;
  }
  return cut;
}

interface FenceLine {
  /** Offset just past the fence delimiter line (its newline, or end of input). */
  endOffset: number;
  /** Info string of the delimiter (language tag for an opening fence). */
  lang: string;
}

/** Record every triple-backtick delimiter line with its offset, in one O(n) pass. */
function collectFenceLines(input: string): FenceLine[] {
  const lines: FenceLine[] = [];
  let start = 0;
  for (;;) {
    const nl = input.indexOf("\n", start);
    const end = nl === -1 ? input.length : nl;
    const match = /^\s*`{3,}(.*)$/.exec(input.slice(start, end));
    if (match) {
      lines.push({ endOffset: end, lang: match[1].trim() });
    }
    if (nl === -1) {
      break;
    }
    start = nl + 1;
  }
  return lines;
}

/**
 * Language of the fenced code block open at `offset`, or `undefined` when the
 * offset is outside any fence. Delimiter lines count once fully read.
 */
function openFenceLangAt(lines: FenceLine[], offset: number): string | undefined {
  let lo = 0;
  let hi = lines.length - 1;
  let read = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].endOffset <= offset) {
      read = mid + 1;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (read % 2 === 1) {
    return lines[read - 1].lang;
  }
  return undefined;
}

/**
 * Split text into chunks of at most `maxLen` characters, preferring paragraph,
 * line, sentence, then word boundaries; hard-splits only when no boundary exists.
 * Never splits inside a UTF-16 surrogate pair. Returns `[]` for blank input.
 *
 * Triple-backtick code fences are tracked across chunks: a boundary inside an
 * open fence closes the chunk with ``\n``` `` and reopens the next one with
 * ```` ```lang\n ```` (same language tag) when `maxLen` leaves room for it.
 */
export function chunkText(text: string, maxLen: number): string[] {
  const limit = Math.max(1, Math.floor(maxLen));
  const input = text.trim();
  if (!input) {
    return [];
  }
  if (input.length <= limit) {
    return [input];
  }

  const fenceLines = collectFenceLines(input);
  const chunks: string[] = [];
  let rest = input;
  let pos = 0; // original offset of rest[0]
  let pendingPrefix = ""; // reopened fence prepended to the next chunk

  while (rest.length + pendingPrefix.length > limit) {
    const effectiveLimit = limit - pendingPrefix.length;
    if (effectiveLimit <= 0) {
      // A pathological language tag consumed the budget; split without a prefix.
      const cut = Math.max(1, Math.min(rest.length, limit));
      const piece = rest.slice(0, cut).trimEnd();
      if (piece) {
        chunks.push(piece);
      }
      pos += cut;
      rest = rest.slice(cut).trimStart();
      pendingPrefix = "";
      continue;
    }

    let cut = chooseCut(rest, effectiveLimit);
    let fenceLang = openFenceLangAt(fenceLines, pos + cut);

    if (fenceLang === undefined && pendingPrefix === "") {
      cut = avoidInlineBacktickSplit(rest, cut, effectiveLimit);
      fenceLang = openFenceLangAt(fenceLines, pos + cut);
    }

    const fenceRoom = limit >= MIN_FENCE_LIMIT && effectiveLimit - FENCE_CLOSE.length > 0;
    if (fenceLang !== undefined && fenceRoom) {
      // Reserve room for the closing fence before re-picking the boundary.
      cut = chooseCut(rest, effectiveLimit - FENCE_CLOSE.length);
      fenceLang = openFenceLangAt(fenceLines, pos + cut);
    }

    const willClose = fenceRoom && fenceLang !== undefined;
    const body = rest.slice(0, cut).trimEnd();
    if (body) {
      chunks.push(`${pendingPrefix}${body}${willClose ? FENCE_CLOSE : ""}`);
    }

    const tail = rest.slice(cut);
    const trimmedTail = tail.trimStart();
    pos += cut + (tail.length - trimmedTail.length);
    rest = trimmedTail;
    pendingPrefix = willClose && fenceLang !== undefined ? `\`\`\`${fenceLang}\n` : "";

    if (cut <= 0) {
      // Guarantee progress on degenerate input.
      const forced = Math.min(limit, rest.length);
      rest = rest.slice(forced);
      pos += forced;
      pendingPrefix = "";
    }
  }

  if (rest) {
    chunks.push(pendingPrefix ? `${pendingPrefix}${rest}` : rest);
  }
  return chunks;
}

/** Case-insensitive check whether `text` contains any of the mention `patterns`. */
export function isMentioned(text: string, patterns: readonly string[]): boolean {
  if (!text) {
    return false;
  }
  const lower = text.toLowerCase();
  return patterns.some((pattern) => {
    const p = pattern.trim().toLowerCase();
    return p.length > 0 && lower.includes(p);
  });
}

export interface BoundedDedupeOptions {
  maxEntries?: number;
  ttlMs?: number;
}

/**
 * Insertion-ordered TTL + size-bounded cache for inbound message-id dedupe.
 * `seen(id)` returns true if `id` was already recorded (duplicate), otherwise records it.
 */
export class BoundedDedupeCache {
  private readonly entries = new Map<string, number>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;

  constructor(options: BoundedDedupeOptions = {}) {
    this.maxEntries = options.maxEntries ?? 4000;
    this.ttlMs = options.ttlMs ?? 48 * 60 * 60 * 1000;
  }

  get size(): number {
    return this.entries.size;
  }

  has(id: string, now = Date.now()): boolean {
    const ts = this.entries.get(id);
    return ts !== undefined && now - ts < this.ttlMs;
  }

  seen(id: string, now = Date.now()): boolean {
    if (this.has(id, now)) {
      return true;
    }
    this.entries.delete(id);
    this.entries.set(id, now);
    for (const [key, ts] of this.entries) {
      if (this.entries.size <= this.maxEntries && now - ts < this.ttlMs) {
        break;
      }
      this.entries.delete(key);
    }
    return false;
  }

  clear(): void {
    this.entries.clear();
  }
}

/** Reduce an arbitrary (possibly hostile) filename/id to a safe single path segment. */
export function sanitizeFilename(name: string | undefined, fallback = "attachment.bin"): string {
  const base = path.basename((name ?? "").trim().replace(/\\/g, "/"));
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return fallback;
  }
  return cleaned;
}

/**
 * Write a unique inbound cache entry so a sweep cannot delete a refreshed copy.
 */
export async function saveInboundMedia(
  mediaDir: string,
  channel: string,
  msgId: string,
  filename: string | undefined,
  data: Buffer | Uint8Array,
): Promise<string> {
  const dir = path.join(mediaDir, sanitizeFilename(channel, "channel"));
  await mkdir(dir, { recursive: true });
  const ext = path.extname((filename ?? "").trim().replace(/\\/g, "/"));
  let name = sanitizeFilename(filename);
  if (name.length === 120 && /^\.[a-zA-Z0-9]{1,16}$/.test(ext)) {
    name = name.slice(0, 120 - ext.length) + ext;
  }
  const safeName = `${randomUUID()}-${sanitizeFilename(msgId, "msg").slice(0, 80)}-${name}`;
  const target = path.resolve(dir, safeName);
  await writeFile(target, data, { flag: "wx" });
  return target;
}

export const INBOUND_MEDIA_TTL_MS = 24 * 60 * 60 * 1000;

export function resolveInboundMediaDir(dataDir: string): string {
  return path.resolve(dataDir, "inbound-media");
}

/** Sweep the media root and its immediate channel directories without following links. */
export async function pruneInboundMedia(mediaDir: string, maxAgeMs = INBOUND_MEDIA_TTL_MS): Promise<void> {
  const cutoff = Date.now() - maxAgeMs;
  const ignoreMissing = (err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT" && err.code !== "ENOTDIR") throw err;
  };
  async function sweep(dir: string, includeChannelDirs: boolean): Promise<void> {
    if (!(await lstat(dir).catch(ignoreMissing))?.isDirectory()) return;
    for (const entry of (await readdir(dir, { withFileTypes: true }).catch(ignoreMissing)) ?? []) {
      const target = path.join(dir, entry.name);
      if (includeChannelDirs && entry.isDirectory()) await sweep(target, false);
      if (!entry.isFile()) continue;
      const file = await lstat(target).catch(ignoreMissing);
      if (file?.isFile() && file.mtimeMs < cutoff) await rm(target, { force: true }).catch(ignoreMissing);
    }
  }
  await sweep(mediaDir, true);
}

export interface DownloadOptions {
  headers?: Record<string, string>;
  maxBytes?: number;
  timeoutMs?: number;
}

/** Download a URL into a Buffer with a size cap and timeout (for platform file URLs). */
export async function downloadToBuffer(
  url: string,
  options: DownloadOptions = {},
): Promise<Buffer> {
  const maxBytes = options.maxBytes ?? MAX_INLINE_MEDIA_BYTES;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 30_000);
  try {
    const res = await fetch(url, { headers: options.headers, signal: controller.signal });
    if (!res.ok) {
      throw new Error(`Download failed with HTTP ${res.status}`);
    }
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > maxBytes) {
      throw new Error(`Download exceeds ${maxBytes} bytes`);
    }
    const buf = await readResponseWithinLimit(res, maxBytes, controller);
    return buf;
  } finally {
    clearTimeout(timer);
  }
}

/** Stream a Fetch `Response` body into a Buffer while enforcing `maxBytes` incrementally. */
export async function readResponseWithinLimit(
  res: Response,
  maxBytes: number,
  abortController?: AbortController,
): Promise<Buffer> {
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`Download exceeds ${maxBytes} bytes`);
    }
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          abortController?.abort();
          await reader.cancel().catch(() => {});
          throw new Error(`Download exceeds ${maxBytes} bytes`);
        }
        chunks.push(Buffer.from(value));
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

/** Error thrown when a local file exceeds the configured byte cap. */
export class FileSizeLimitError extends Error {
  readonly maxBytes: number;
  readonly actualBytes?: number;

  constructor(maxBytes: number, actualBytes?: number) {
    super(`File exceeds ${maxBytes} bytes`);
    this.name = "FileSizeLimitError";
    this.maxBytes = maxBytes;
    this.actualBytes = actualBytes;
  }
}

const READ_CHUNK_BYTES = 64 * 1024;

/**
 * Open a local regular file, check its size on the open descriptor before
 * allocating a payload buffer, and read up to `maxBytes` while guarding
 * against TOCTOU file growth during the read.
 */
export async function readFileWithinLimit(filePath: string, maxBytes: number): Promise<Buffer> {
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new RangeError("maxBytes must be a non-negative finite number");
  }
  const openFlags = (fsConstants.O_RDONLY ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  const handle = await open(filePath, openFlags);
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw new Error(`Not a regular file: ${filePath}`);
    }
    if (st.size > maxBytes) {
      throw new FileSizeLimitError(maxBytes, st.size);
    }

    if (st.size > 0) {
      const buf = Buffer.allocUnsafe(st.size);
      let offset = 0;
      while (offset < st.size) {
        const { bytesRead } = await handle.read(buf, offset, st.size - offset, null);
        if (bytesRead === 0) {
          return buf.subarray(0, offset);
        }
        offset += bytesRead;
      }

      // Probe past the initially stated size to detect TOCTOU file growth.
      const remainingAllowance = maxBytes - offset;
      const probeLen = Math.min(READ_CHUNK_BYTES, remainingAllowance + 1);
      const probe = Buffer.allocUnsafe(probeLen);
      const probeRead = await handle.read(probe, 0, probeLen, null);
      if (probeRead.bytesRead === 0) {
        return buf;
      }
      let total = offset + probeRead.bytesRead;
      if (total > maxBytes) {
        throw new FileSizeLimitError(maxBytes, total);
      }
      const chunks: Buffer[] = [buf, probe.subarray(0, probeRead.bytesRead)];
      for (;;) {
        const nextLen = Math.min(READ_CHUNK_BYTES, maxBytes - total + 1);
        const chunk = Buffer.allocUnsafe(nextLen);
        const { bytesRead } = await handle.read(chunk, 0, nextLen, null);
        if (bytesRead === 0) {
          return Buffer.concat(chunks, total);
        }
        total += bytesRead;
        if (total > maxBytes) {
          throw new FileSizeLimitError(maxBytes, total);
        }
        chunks.push(chunk.subarray(0, bytesRead));
      }
    }

    // Stated size is 0; still perform bounded reads in case the file grew after stat().
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const nextLen = Math.min(READ_CHUNK_BYTES, maxBytes - total + 1);
      const chunk = Buffer.allocUnsafe(nextLen);
      const { bytesRead } = await handle.read(chunk, 0, nextLen, null);
      if (bytesRead === 0) {
        return chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total);
      }
      total += bytesRead;
      if (total > maxBytes) {
        throw new FileSizeLimitError(maxBytes, total);
      }
      chunks.push(chunk.subarray(0, bytesRead));
    }
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Return a zero-copy `Uint8Array<ArrayBuffer>` view over `buf` for Web APIs
 * (`Blob`, `fetch` body) that require an `ArrayBuffer`-backed view. Copies
 * bytes only when `buf.buffer` is a `SharedArrayBuffer`.
 */
export function toArrayBufferView(buf: Uint8Array): Uint8Array<ArrayBuffer> {
  if (buf.buffer instanceof ArrayBuffer) {
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const copy = new Uint8Array(buf.byteLength);
  copy.set(buf);
  return copy;
}

/** True for loopback hosts (`127.0.0.0/8`, `localhost`, `::1`). */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/**
 * Checks whether a literal IPv4 or IPv6 address belongs to a loopback, private,
 * link-local, CGNAT, multicast, reserved, or IPv4-mapped private range.
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const version = net.isIP(ip);
  if (version === 4) {
    const octets = ip.split(".").map((part) => Number(part));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b, c] = octets as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
    if (a === 169 && b === 254) return true; // Link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
    if (a === 192 && b === 168) return true; // RFC 1918
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
    if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
    if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
    if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
    return false;
  }

  if (version === 6) {
    if (ip === "::" || ip === "::1" || /^0(?::0){7}$/.test(ip) || /^0(?::0){6}:0*1$/.test(ip)) {
      return true;
    }
    // IPv4-mapped IPv6: dotted (::ffff:127.0.0.1) or hex (::ffff:7f00:1)
    if (ip.startsWith("::ffff:")) {
      const tail = ip.slice("::ffff:".length);
      if (net.isIP(tail) === 4) {
        return isPrivateOrReservedIp(tail);
      }
      const hexParts = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
      if (hexParts) {
        const hi = Number.parseInt(hexParts[1]!, 16);
        const lo = Number.parseInt(hexParts[2]!, 16);
        const mappedV4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        return isPrivateOrReservedIp(mappedV4);
      }
      return true;
    }
    if (ip.startsWith("64:ff9b:")) return true; // NAT64 well-known prefix
    if (/^f[cd][0-9a-f]{0,2}:/.test(ip)) return true; // Unique local fc00::/7
    if (/^fe[89ab][0-9a-f]{0,2}:/.test(ip)) return true; // Link-local fe80::/10
    if (/^ff[0-9a-f]{0,2}:/.test(ip)) return true; // Multicast ff00::/8
    if (ip.startsWith("2001:db8:")) return true; // Documentation
    return false;
  }

  return true;
}

/**
 * Rejects loopback/private/link-local hostnames so server-provided URLs cannot
 * be used to probe internal network resources (SSRF).
 */
export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host) {
    return true;
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  if (net.isIP(host) !== 0) {
    return isPrivateOrReservedIp(host);
  }
  return false;
}

/**
 * Extract `<token>` from an HTTP Authorization header like `Bearer <token>` or
 * `HMAC <base64>` in strict O(n) linear time without backtracking regexes.
 */
export function extractAuthSchemeToken(
  header: string | string[] | undefined,
  scheme: string,
): string | undefined {
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  const prefixLen = scheme.length;
  if (trimmed.length <= prefixLen + 1) {
    return undefined;
  }
  if (trimmed.slice(0, prefixLen).toLowerCase() !== scheme.toLowerCase()) {
    return undefined;
  }
  const sep = trimmed.charCodeAt(prefixLen);
  if (sep !== 0x20 && sep !== 0x09) {
    return undefined;
  }
  const token = trimmed.slice(prefixLen + 1).trim();
  return token.length > 0 ? token : undefined;
}

/**
 * Translate a gateway interactive button callback ID (e.g. `perm:once`) into the
 * equivalent slash command so button taps flow through the exact same fail-closed
 * authorization and requester-bound group permission checks as typed commands.
 */
export function actionCallbackToCommand(actionId: string): string | undefined {
  switch (actionId.trim().toLowerCase()) {
    case "perm:once":
      return "/approve once";
    case "perm:session":
      return "/approve session";
    case "perm:always":
      return "/approve always";
    case "perm:deny":
      return "/deny";
    default:
      return undefined;
  }
}

/** Parse a request URL against localhost, throwing `onInvalid()` on malformed paths. */
export function parseRequestUrl(rawUrl: string | undefined, onInvalid: () => Error): URL {
  try {
    return new URL(rawUrl ?? "/", "http://localhost");
  } catch {
    throw onInvalid();
  }
}

/** Read an HTTP request body with early `Content-Length` check and streaming byte cap. */
export async function readBoundedHttpBody(
  req: http.IncomingMessage,
  maxBytes: number,
  onTooLarge: () => Error,
): Promise<Buffer> {
  const declared = Number(req.headers["content-length"] ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    req.resume();
    throw onTooLarge();
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw onTooLarge();
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/** Configure safe keep-alive and request timeouts on an HTTP callback server. */
export function configureHttpServerTimeouts(
  server: http.Server,
  options: { requestTimeoutMs?: number } = {},
): void {
  server.keepAliveTimeout = 60_000;
  server.headersTimeout = 65_000;
  if (options.requestTimeoutMs !== undefined) {
    server.requestTimeout = options.requestTimeoutMs;
  }
}

/**
 * Ports that WHATWG `fetch` (undici) refuses to connect to with a `bad port`
 * TypeError, independent of whether anything is listening there. They are
 * protocols a web page must never be allowed to reach (SIP 5060, X11 6000,
 * IRC 6665-6669, ...). A gateway webhook bound to one of them still accepts
 * real traffic from the platform, but in-process clients using `fetch` (and
 * the channel's own tests) cannot reach it. `listenHttpServer` avoids them
 * when the OS picks the port.
 *
 * Mirrors undici's `badPorts` list.
 */
export const FETCH_BLOCKED_PORTS: ReadonlySet<number> = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 10080,
]);

/** How many unlucky ephemeral picks `listenHttpServer` will discard before giving up. */
const MAX_EPHEMERAL_RETRIES = 10;

/**
 * Start listening on an HTTP server and resolve with its bound port.
 *
 * When `port` is 0 the OS picks an ephemeral port. That pick lands on a
 * `FETCH_BLOCKED_PORTS` entry roughly once in 600 allocations, which would
 * give the gateway a webhook its own in-process `fetch` clients can never
 * reach; those attempts are retried instead of accepted. An explicit `port`
 * is always honoured as given.
 */
export async function listenHttpServer(
  server: http.Server,
  port: number,
  host: string,
  /** Test seam: decides whether a bound ephemeral port must be retried. */
  shouldRetryPort: (port: number) => boolean = (bound) =>
    FETCH_BLOCKED_PORTS.has(bound),
): Promise<number> {
  for (let attempt = 1; ; attempt += 1) {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      server.once("error", onError);
      server.listen(port, host, () => {
        server.off("error", onError);
        resolve();
      });
    });
    const bound = (server.address() as AddressInfo).port;
    // Bounded so a pathological environment cannot spin forever; an explicit
    // port is never retried, so it always returns on the first attempt.
    if (port !== 0 || attempt >= MAX_EPHEMERAL_RETRIES || !shouldRetryPort(bound)) {
      return bound;
    }
    // Unlucky ephemeral pick: release it and let the OS choose again.
    await closeHttpServer(server);
  }
}

/** Close an HTTP server and terminate keep-alive sockets immediately. */
export async function closeHttpServer(server: http.Server | undefined): Promise<void> {
  if (!server) {
    return;
  }
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

/** Insert or refresh a key in an LRU-bounded Map, evicting the oldest entry if full. */
export function rememberBounded<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxEntries: number,
): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    map.delete(oldest);
  }
}

/** Resolve after `ms`, or immediately when `signal` aborts. Never rejects. */
export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Exponential reconnect delay with jitter: ~500ms, 1s, 2s ... capped at `maxMs` (default 30s). */
export function reconnectDelayMs(attempt: number, initialMs = 500, maxMs = 30_000): number {
  const nominal = Math.min(maxMs, initialMs * 2 ** Math.max(0, attempt));
  return Math.round(nominal * (0.5 + Math.random() * 0.5));
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Default maximum number of concurrent attachment transfers per message. */
export const DEFAULT_ATTACHMENT_CONCURRENCY = 4;

/**
 * Run an async mapper over `items` with at most `concurrency` in-flight calls,
 * preserving the original input order in the returned array.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  fn: (item: T, index: number) => Promise<R>,
  concurrency = DEFAULT_ATTACHMENT_CONCURRENCY,
): Promise<R[]> {
  if (items.length === 0) {
    return [];
  }
  if (items.length === 1) {
    return [await fn(items[0]!, 0)];
  }
  const limit = Number.isNaN(concurrency)
    ? DEFAULT_ATTACHMENT_CONCURRENCY
    : Math.max(1, Math.floor(concurrency));
  const workerCount = Math.min(limit, items.length);
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let failed = false;

  const worker = async (): Promise<void> => {
    while (!failed && nextIndex < items.length) {
      const idx = nextIndex;
      nextIndex += 1;
      try {
        results[idx] = await fn(items[idx]!, idx);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}
