import { lookup as dnsLookup } from "node:dns/promises";
import { mkdir, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import {
  MAX_INBOUND_MEDIA_BYTES,
  readBinaryResponseWithinLimit,
} from "../channels/media.js";
import {
  type Content,
  type ContentInput,
  type Message,
  type Space,
  Spectrum,
  attachment,
  markdown,
  poll,
  richlink,
  text,
  voice,
} from "spectrum-ts";
import {
  type IMessageMessageEffect,
  background,
  effect,
  imessage,
  nativeContactCard,
} from "spectrum-ts/providers/imessage";
import { normalizeSenderId, type GatewayConfig, type PhotonConfig } from "../config.js";
import type {
  AttachmentKind,
  ChannelAdapter,
  InboundAttachment,
  InboundMessage,
  OutboundAttachment,
  OutboundMessage,
  PhotonNativeCapabilities,
} from "../types.js";
import {
  chooseSendFormat,
  chunkMessage,
  normalizeSpaceId,
  sanitizeForIMessage,
} from "./format.js";
import {
  type HeartbeatMetadata,
  StreamStalenessWatchdog,
} from "./staleness.js";

/** Built-in Messages backgrounds supported by `@spectrum-ts/imessage@12.16.0`. */
export const PHOTON_BACKGROUND_PRESETS = [
  "skyDusk",
  "skyHaze",
  "skySunset",
  "skyClear",
  "skySunrise",
  "skyDawn",
  "waterLight",
  "waterDark",
  "auroraGreen",
  "auroraPurple",
  "auroraPink",
  "colorMango",
  "colorIce",
  "colorPlum",
  "colorDeepSea",
  "colorGreenApple",
  "colorCherry",
  "colorBubblegum",
  "colorTangerine",
  "colorMagenta",
  "colorLime",
  "colorSilver",
  "colorCarbon",
  "colorStone",
] as const;

const DEDUPE_TTL_MS = 48 * 60 * 60 * 1000;
const DEDUPE_MAX_ENTRIES = 4000;
const MAX_CACHED_MESSAGES = 1000;
const MAX_CHAT_CACHE = 2000;
const MAX_ACTIVE_REACTIONS = 500;
const MAX_INLINE_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const RICH_LINK_SUPPRESS_WINDOW_MS = 30 * 1000;
const TYPING_COOLDOWN_MS = 5 * 1000;
const REACTION_SNIPPET_MAX_CHARS = 80;
const RECONNECT_INITIAL_MS = 500;
const RECONNECT_MAX_MS = 30 * 1000;
const STARTUP_READY_TIMEOUT_MS = 15 * 1000;
const CONNECT_TIMEOUT_MS = 45 * 1000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 180 * 1000;

const URL_RE = /https?:\/\/\S+/i;

/** Unicode Object Replacement Character iMessage inserts for unsupported bubbles. */
const OBJECT_REPLACEMENT_RE = /\uFFFC/g;

function stripPlaceholders(value: string): string {
  return value.replace(OBJECT_REPLACEMENT_RE, "");
}

/** Minimal Markdown stripper used only as a plain-text fallback when a styled send fails. */
function stripBasicMarkdownFallback(value: string): string {
  if (!value) {
    return value;
  }
  const lines = value.split("\n").map((line) => {
    const heading = line.match(/^\s*#{1,6}\s+(.*)$/);
    return heading ? (heading[1] ?? "") : line;
  });
  return lines
    .join("\n")
    .replace(/^\s*```.*$/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Resolve a user-supplied background preset to its canonical casing, or undefined. */
function resolveBackgroundPreset(input: string): (typeof PHOTON_BACKGROUND_PRESETS)[number] | undefined {
  const needle = input.trim().toLowerCase();
  return PHOTON_BACKGROUND_PRESETS.find((preset) => preset.toLowerCase() === needle);
}

const MAX_BACKGROUND_REDIRECTS = 3;
const BACKGROUND_FETCH_TIMEOUT_MS = 15_000;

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
 * Rejects loopback/private/link-local hosts so `/bg <https-url>` cannot be used
 * to probe internal network resources (SSRF).
 */
function isPrivateOrLoopbackHost(hostname: string): boolean {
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

export interface BackgroundImageFetchDeps {
  lookup?: (
    hostname: string,
    options: { all: true; verbatim: true },
  ) => Promise<Array<{ address: string; family: number }>>;
  fetchImpl?: typeof fetch;
  maxBytes?: number;
  timeoutMs?: number;
}

/**
 * Resolves DNS and fetches a user-supplied HTTPS background image safely:
 * - enforces `https:` with no embedded credentials on every hop
 * - validates both hostname and ALL DNS-resolved IPv4/IPv6 addresses against private/reserved ranges
 * - follows at most 3 redirects manually, re-validating every redirect target before fetching
 * - verifies `image/*` Content-Type and streams within a strict byte limit
 *
 * Returns raw image bytes so untrusted URLs are never passed directly to the transport.
 */
export async function fetchSafeBackgroundImage(
  rawUrl: string,
  deps: BackgroundImageFetchDeps = {},
): Promise<{ buffer: Buffer; mimeType: string }> {
  const lookup = deps.lookup ?? dnsLookup;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const maxBytes = deps.maxBytes ?? MAX_INBOUND_MEDIA_BYTES;
  const timeoutMs = deps.timeoutMs ?? BACKGROUND_FETCH_TIMEOUT_MS;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    let current = rawUrl.trim();
    for (let hop = 0; hop <= MAX_BACKGROUND_REDIRECTS; hop += 1) {
      let parsed: URL;
      try {
        parsed = new URL(current);
      } catch {
        throw new Error(`Invalid background image URL "${current}".`);
      }
      if (parsed.protocol !== "https:") {
        throw new Error(
          `Refusing non-HTTPS background image URL (${parsed.protocol}).`,
        );
      }
      if (parsed.username || parsed.password) {
        throw new Error("Refusing background image URL with embedded credentials.");
      }
      if (isPrivateOrLoopbackHost(parsed.hostname)) {
        throw new Error(
          `Refusing background image URL from loopback/private host "${parsed.hostname}".`,
        );
      }

      const bareHost = parsed.hostname.replace(/^\[|\]$/g, "");
      if (net.isIP(bareHost) === 0) {
        let resolved: Array<{ address: string; family: number }>;
        try {
          const result = await lookup(bareHost, { all: true, verbatim: true });
          resolved = Array.isArray(result) ? result : [result];
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`Could not resolve background image host "${bareHost}": ${msg}`);
        }
        if (!resolved || resolved.length === 0) {
          throw new Error(`Background image host "${bareHost}" resolved to no addresses.`);
        }
        for (const entry of resolved) {
          if (isPrivateOrReservedIp(entry.address)) {
            throw new Error(
              `Refusing background image URL "${bareHost}" resolving to loopback/private IP "${entry.address}".`,
            );
          }
        }
      }

      const res = await fetchImpl(parsed.toString(), {
        redirect: "manual",
        signal: controller.signal,
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        if (!location) {
          throw new Error(`Background image URL returned redirect (${res.status}) without Location.`);
        }
        if (hop >= MAX_BACKGROUND_REDIRECTS) {
          throw new Error("Background image URL exceeded maximum redirects.");
        }
        current = new URL(location, parsed).toString();
        continue;
      }

      if (!res.ok) {
        throw new Error(`Failed to fetch background image (HTTP ${res.status}).`);
      }

      const mimeType =
        res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
      if (!mimeType.startsWith("image/")) {
        throw new Error(
          `Background image URL returned non-image Content-Type "${mimeType || "unknown"}".`,
        );
      }

      const buffer = await readBinaryResponseWithinLimit(res, maxBytes, controller);
      if (buffer.byteLength === 0) {
        throw new Error("Background image URL returned an empty body.");
      }
      return { buffer, mimeType };
    }

    throw new Error("Background image URL exceeded maximum redirects.");
  } finally {
    clearTimeout(timer);
  }
}

function parsePositiveIntEnv(raw: string | undefined): number | undefined {
  if (!raw) {
    return undefined;
  }
  const value = Number(raw.trim());
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

const IGNORED_CONTENT_TYPES = new Set<string>([
  "read",
  "reaction",
  "typing",
  "effect",
  "custom",
]);

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function classifyAttachmentKind(mimeType?: string, isVoice = false): AttachmentKind {
  if (isVoice) {
    return "audio";
  }
  const lower = (mimeType ?? "").toLowerCase();
  if (lower.startsWith("image/")) {
    return "image";
  }
  if (lower.startsWith("audio/")) {
    return "audio";
  }
  if (lower.startsWith("video/")) {
    return "video";
  }
  if (lower.length > 0) {
    return "file";
  }
  return "other";
}

function sanitizeFilename(name: string | undefined, fallbackExt = ".bin"): string {
  const base = path.basename((name ?? "attachment").trim() || "attachment");
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return `attachment${fallbackExt}`;
  }
  return cleaned;
}

function isAudioVoiceAttachment(att: OutboundAttachment): boolean {
  const mime = (att.mimeType ?? "").toLowerCase();
  const ext = path.extname(att.name ?? att.path ?? "").toLowerCase();
  return mime === "audio/mp4" || mime === "audio/x-caf" || ext === ".m4a" || ext === ".caf";
}

function resolveEffectId(name: string | undefined): IMessageMessageEffect | undefined {
  if (!name) {
    return undefined;
  }
  const map = imessage.effect.message as Record<string, IMessageMessageEffect>;
  if (name in map) {
    return map[name];
  }
  const values = Object.values(map);
  if (values.includes(name as IMessageMessageEffect)) {
    return name as IMessageMessageEffect;
  }
  return undefined;
}

interface ReactionHandle {
  unsend?: () => Promise<unknown>;
}

interface ActiveReaction {
  emoji: string;
  handle?: ReactionHandle;
}

interface ExtractedInboundContent {
  textParts: string[];
  attachments: InboundAttachment[];
  replyToMessageId?: string;
  replyToText?: string;
  replyToIsOwnMessage?: boolean;
  ignored: boolean;
}

export class PhotonChannelAdapter implements ChannelAdapter, PhotonNativeCapabilities {
  readonly name = "photon";

  private readonly config: GatewayConfig;
  private readonly photon: PhotonConfig;
  private readonly startupTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly heartbeatTimeoutMs: number;
  private initialProbeSpaceId?: string;
  private resolveReady?: () => void;
  private readonly mediaDir: string;
  private readonly backgroundFetchDeps?: BackgroundImageFetchDeps;

  private app?: Awaited<ReturnType<typeof Spectrum>>;
  private onMessageHandler?: (msg: InboundMessage) => Promise<void> | void;
  private loopAbort?: AbortController;
  private loopPromise?: Promise<void>;
  private watchdog?: StreamStalenessWatchdog;

  private connected = false;
  private stopping = false;
  private lastInboundAt?: number;
  private lastOutboundAt?: number;
  private lastHeartbeatAt?: number;
  private lastHeartbeatStream?: string;
  private lastHeartbeatLineId?: string;
  private lastError?: string;

  private readonly seenIds = new Map<string, number>();
  private readonly spacesByChatId = new Map<string, Space>();
  private readonly messagesById = new Map<string, Message>();
  private readonly lastServiceByChatId = new Map<string, "iMessage" | "SMS" | "RCS" | "unknown">();
  private readonly lastUrlAtByChatId = new Map<string, number>();
  private readonly lastTypingAtByChatId = new Map<string, number>();
  private readonly activeReactionsByMessageId = new Map<string, ActiveReaction>();
  private readonly lastOutboundMessageIdByChatId = new Map<string, string>();

  constructor(
    config: GatewayConfig,
    options: {
      startupTimeoutMs?: number;
      connectTimeoutMs?: number;
      heartbeatTimeoutMs?: number;
      initialProbeSpaceId?: string;
      backgroundFetchDeps?: BackgroundImageFetchDeps;
    } = {},
  ) {
    if (!config.photon) {
      throw new Error(
        "Photon channel requires SPECTRUM_PROJECT_ID and SPECTRUM_PROJECT_SECRET",
      );
    }
    this.config = config;
    this.photon = config.photon;
    this.startupTimeoutMs = options.startupTimeoutMs ?? STARTUP_READY_TIMEOUT_MS;
    this.connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
    this.heartbeatTimeoutMs =
      options.heartbeatTimeoutMs ??
      parsePositiveIntEnv(process.env.PHOTON_HEARTBEAT_TIMEOUT_MS) ??
      DEFAULT_HEARTBEAT_TIMEOUT_MS;
    const seededSpace =
      options.initialProbeSpaceId ?? process.env.PHOTON_PROBE_SPACE_ID;
    this.initialProbeSpaceId = seededSpace?.trim() || undefined;
    this.lastHeartbeatAt = Date.now();
    this.mediaDir = path.join(config.dataDir, "media");
    this.backgroundFetchDeps = options.backgroundFetchDeps;
  }

  isConnected(): boolean {
    return this.connected;
  }

  /** Seeds the inbound-probe space from a persisted home chat so staleness detection arms on startup. */
  seedProbeSpaceId(spaceId: string): void {
    const trimmed = spaceId.trim();
    if (!trimmed) {
      return;
    }
    this.initialProbeSpaceId = trimmed;
    this.watchdog?.setProbeSpaceId(trimmed);
  }

  getStats(): {
    lastInboundAt?: number;
    lastOutboundAt?: number;
    lastHeartbeatAt?: number;
    heartbeatStream?: string;
    heartbeatLineId?: string;
    lastError?: string;
  } {
    return {
      lastInboundAt: this.lastInboundAt,
      lastOutboundAt: this.lastOutboundAt,
      lastHeartbeatAt: this.lastHeartbeatAt,
      heartbeatStream: this.lastHeartbeatStream,
      heartbeatLineId: this.lastHeartbeatLineId,
      lastError: this.lastError,
    };
  }

  async start(onMessage: (msg: InboundMessage) => Promise<void> | void): Promise<void> {
    if (this.loopPromise) {
      return;
    }

    this.stopping = false;
    this.onMessageHandler = onMessage;
    this.loopAbort = new AbortController();

    await mkdir(this.mediaDir, { recursive: true });

    this.watchdog = new StreamStalenessWatchdog({
      probeSpaceId: this.initialProbeSpaceId,
      heartbeatTimeoutMs: this.heartbeatTimeoutMs,
      probeFn: async (spaceId, probeMessageId) => {
        if (!this.app) {
          throw new Error("Spectrum app is not initialized");
        }
        const im = imessage(this.app);
        const space = await im.space.get(spaceId);
        return await space.getMessage(probeMessageId);
      },
      onZombieDetected: async ({ silentMs }) => {
        await this.resetConnection(
          `Zombie gRPC stream suspected after ${Math.round(silentMs / 1000)}s silence; reconnecting`,
        );
      },
      onHeartbeatTimeout: async ({ silentHeartbeatMs, lastStream, lastLineId }) => {
        await this.resetConnection(
          `Transport heartbeat missing for ${Math.round(silentHeartbeatMs / 1000)}s (stream=${lastStream ?? "unknown"} line=${lastLineId ?? "unknown"}); reconnecting`,
        );
      },
    });
    this.watchdog.start();

    const ready = new Promise<void>((resolve) => {
      this.resolveReady = resolve;
    });
    this.loopPromise = this.runStreamLoop(this.loopAbort.signal);

    // Wait for the first successful Spectrum connection so callers can sendMessage()
    // right after `await start()`. On timeout we keep the background reconnect loop
    // running and surface the condition via getStats().lastError (never throws).
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      ready.then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), this.startupTimeoutMs);
        timer.unref?.();
      }),
    ]);
    if (timer) {
      clearTimeout(timer);
    }
    if (timedOut && !this.connected) {
      this.lastError = `${this.lastError ? `${this.lastError}; ` : ""}Photon not connected after ${Math.round(this.startupTimeoutMs / 1000)}s; retrying in background`;
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.connected = false;
    this.resolveReady?.();
    this.resolveReady = undefined;

    this.watchdog?.stop();
    this.watchdog = undefined;

    this.loopAbort?.abort();

    const currentApp = this.app;
    this.app = undefined;
    if (currentApp) {
      await currentApp.stop().catch(() => undefined);
    }

    if (this.loopPromise) {
      // Bound shutdown: a hung initial Spectrum() handshake must not block stop().
      await Promise.race([
        this.loopPromise.catch(() => undefined),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2000);
          timer.unref?.();
        }),
      ]);
      this.loopPromise = undefined;
    }

    this.spacesByChatId.clear();
    this.messagesById.clear();
    this.lastServiceByChatId.clear();
    this.lastUrlAtByChatId.clear();
    this.lastTypingAtByChatId.clear();
    this.activeReactionsByMessageId.clear();
    this.lastOutboundMessageIdByChatId.clear();
  }

  /**
   * Tears down the current Spectrum app so the background loop reconnects.
   * Used by both zombie-inbound and heartbeat-timeout detection.
   */
  private async resetConnection(reason: string): Promise<void> {
    this.lastError = reason;
    this.connected = false;
    const currentApp = this.app;
    this.app = undefined;
    if (currentApp) {
      await currentApp.stop().catch(() => undefined);
    }
  }

  private async createSpectrumApp(
    parentSignal?: AbortSignal,
  ): Promise<Awaited<ReturnType<typeof Spectrum>>> {
    // Abort initialization on connect timeout or when the parent loop aborts.
    const connectAbort = new AbortController();
    const abortFromParent = () => connectAbort.abort();
    if (parentSignal) {
      if (parentSignal.aborted) {
        connectAbort.abort();
      } else {
        parentSignal.addEventListener("abort", abortFromParent, { once: true });
      }
    }

    const pending = Spectrum({
      projectId: this.photon.projectId,
      projectSecret: this.photon.projectSecret,
      providers: [
        imessage.config({
          onHeartbeat: (hb?: HeartbeatMetadata) => {
            const heartbeatAt = hb?.receivedAt ?? Date.now();
            this.lastHeartbeatAt = heartbeatAt;
            this.lastHeartbeatStream = hb?.stream;
            this.lastHeartbeatLineId = hb?.lineId;
            this.watchdog?.recordHeartbeat(heartbeatAt, hb);
          },
        }),
      ],
      signal: connectAbort.signal,
      options: {
        logLevel: this.config.logLevel,
      },
    });

    // A hung handshake must not wedge the reconnect loop: time out, abort the
    // signal, retry, and make sure a late-arriving app is closed instead of leaking.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        connectAbort.abort();
        reject(new Error("Spectrum connection attempt timed out"));
      }, this.connectTimeoutMs);
      timer.unref?.();
    });
    try {
      const created = await Promise.race([pending, timeout]);
      return created as unknown as Awaited<ReturnType<typeof Spectrum>>;
    } catch (error) {
      void pending.then(
        (late) => (late as { stop?: () => Promise<void> }).stop?.().catch(() => undefined),
        () => undefined,
      );
      throw error;
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
      if (parentSignal) {
        parentSignal.removeEventListener("abort", abortFromParent);
      }
    }
  }

  private async runStreamLoop(signal: AbortSignal): Promise<void> {
    let attempt = 0;

    while (!this.stopping && !signal.aborted) {
      try {
        const currentApp = await this.createSpectrumApp(signal);
        if (this.stopping || signal.aborted) {
          await currentApp.stop().catch(() => undefined);
          break;
        }
        this.app = currentApp;
        this.connected = true;
        this.lastError = undefined;
        this.lastHeartbeatAt = Date.now();
        this.watchdog?.recordHeartbeat(this.lastHeartbeatAt);
        attempt = 0;
        this.resolveReady?.();
        this.resolveReady = undefined;

        for await (const [space, message] of currentApp.messages) {
          if (this.stopping || signal.aborted) {
            break;
          }
          await this.handleRawMessage(space, message);
        }
      } catch (error) {
        if (this.stopping || signal.aborted) {
          break;
        }
        const rawMessage = error instanceof Error ? error.message : String(error);
        this.lastError = /CatchUpEvents/i.test(rawMessage)
          ? `Spectrum upstream CatchUpEvents error (retrying): ${rawMessage}`
          : rawMessage;
      } finally {
        this.connected = false;
        const currentApp = this.app;
        this.app = undefined;
        if (currentApp) {
          await currentApp.stop().catch(() => undefined);
        }
      }

      if (this.stopping || signal.aborted) {
        break;
      }

      const nominal = Math.min(RECONNECT_MAX_MS, RECONNECT_INITIAL_MS * 2 ** attempt);
      const jittered = Math.round(nominal * (0.5 + Math.random() * 0.5));
      attempt += 1;
      await sleepWithAbort(jittered, signal);
    }
  }

  private rememberChatEntry<V>(map: Map<string, V>, key: string, value: V): void {
    map.delete(key);
    map.set(key, value);
    while (map.size > MAX_CHAT_CACHE) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      map.delete(oldest);
    }
  }

  private isDuplicate(id: string, now: number): boolean {
    const existing = this.seenIds.get(id);
    if (existing !== undefined && now - existing < DEDUPE_TTL_MS) {
      return true;
    }
    this.seenIds.delete(id);
    this.seenIds.set(id, now);

    if (this.seenIds.size > DEDUPE_MAX_ENTRIES) {
      for (const [key, ts] of this.seenIds) {
        if (now - ts >= DEDUPE_TTL_MS || this.seenIds.size > DEDUPE_MAX_ENTRIES) {
          this.seenIds.delete(key);
        } else {
          break;
        }
      }
    }
    return false;
  }

  private cacheMessage(message: Message): void {
    this.messagesById.set(message.id, message);
    if (this.messagesById.size > MAX_CACHED_MESSAGES) {
      const oldestKey = this.messagesById.keys().next().value;
      if (oldestKey !== undefined) {
        this.messagesById.delete(oldestKey);
      }
    }
  }

  private rememberActiveReaction(messageId: string, entry: ActiveReaction): void {
    this.activeReactionsByMessageId.delete(messageId);
    this.activeReactionsByMessageId.set(messageId, entry);
    while (this.activeReactionsByMessageId.size > MAX_ACTIVE_REACTIONS) {
      const oldest = this.activeReactionsByMessageId.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.activeReactionsByMessageId.delete(oldest);
    }
  }

  private async extractInboundContent(
    chatId: string,
    rawContent: Content,
    now: number,
    rawMessage?: Message,
  ): Promise<ExtractedInboundContent> {
    if (rawContent.type === "reply") {
      const nested = await this.extractInboundContent(
        chatId,
        rawContent.content as Content,
        now,
        rawMessage,
      );
      const target = rawContent.target;
      const targetText = target ? this.extractPlainText(target.content) : "";
      return {
        ...nested,
        replyToMessageId: target?.id ?? nested.replyToMessageId,
        replyToText: nested.replyToText ?? (targetText || undefined),
        replyToIsOwnMessage:
          nested.replyToIsOwnMessage ??
          (target?.direction === "outbound" ? true : undefined),
      };
    }

    if (rawContent.type === "group") {
      const textParts: string[] = [];
      const attachments: InboundAttachment[] = [];
      for (const item of rawContent.items) {
        const sub = await this.extractInboundContent(
          chatId,
          item.content as Content,
          now,
          item as Message,
        );
        if (!sub.ignored) {
          textParts.push(...sub.textParts);
          attachments.push(...sub.attachments);
        }
      }
      return {
        textParts,
        attachments,
        ignored: textParts.length === 0 && attachments.length === 0,
      };
    }

    if (rawContent.type === "reaction" && this.photon.surfaceReactions === true) {
      // Loop guard: never echo reactions the gateway itself emitted back to the agent.
      if (rawMessage?.direction === "outbound") {
        return { textParts: [], attachments: [], ignored: true };
      }
      const target = rawContent.target;
      const snippet = target
        ? this.extractPlainText(target.content).trim().slice(0, REACTION_SNIPPET_MAX_CHARS)
        : "";
      return {
        textParts: [
          snippet
            ? `[Tapback ${rawContent.emoji} on "${snippet}"]`
            : `[Tapback ${rawContent.emoji}]`,
        ],
        attachments: [],
        replyToMessageId: target?.id,
        replyToText: snippet || undefined,
        replyToIsOwnMessage: target?.direction === "outbound" ? true : undefined,
        ignored: false,
      };
    }

    const result = await this.extractLeafContent(chatId, rawContent, now, rawMessage);
    if (this.photon.surfaceReactions === true && !result.ignored) {
      const notes = this.describeMessageExtras(rawMessage);
      if (notes.length > 0) {
        result.textParts.push(...notes);
      }
    }
    return result;
  }

  /** Projects a single (non-reply, non-group) content leaf into text/attachments. */
  private async extractLeafContent(
    chatId: string,
    rawContent: Content,
    now: number,
    rawMessage?: Message,
  ): Promise<ExtractedInboundContent> {
    if (IGNORED_CONTENT_TYPES.has(rawContent.type)) {
      return { textParts: [], attachments: [], ignored: true };
    }

    switch (rawContent.type) {
      case "text": {
        const text = stripPlaceholders(rawContent.text);
        if (!text.trim()) {
          // Lone \ufffc placeholder bubbles carry no user content.
          return { textParts: [], attachments: [], ignored: true };
        }
        if (URL_RE.test(text)) {
          this.rememberChatEntry(this.lastUrlAtByChatId, chatId, now);
        }
        return {
          textParts: [text],
          attachments: [],
          ignored: false,
        };
      }
      case "richlink": {
        this.rememberChatEntry(this.lastUrlAtByChatId, chatId, now);
        return {
          textParts: [rawContent.url],
          attachments: [],
          ignored: false,
        };
      }
      case "contact": {
        const label =
          rawContent.name?.formatted ||
          rawContent.phones?.[0]?.value ||
          rawContent.emails?.[0]?.value ||
          "Contact card";
        return {
          textParts: [`[Shared contact: ${label}]`],
          attachments: [],
          ignored: false,
        };
      }
      case "attachment":
      case "voice": {
        const isVoice = rawContent.type === "voice";
        const fileName = rawContent.name ?? (isVoice ? "voice.m4a" : "attachment");
        const lowerName = fileName.toLowerCase();

        // Filter Apple rich-link preview attachments arriving right after a URL
        if (lowerName.endsWith(".pluginpayloadattachment")) {
          const lastUrlAt = this.lastUrlAtByChatId.get(chatId);
          if (lastUrlAt !== undefined && now - lastUrlAt <= RICH_LINK_SUPPRESS_WINDOW_MS) {
            return { textParts: [], attachments: [], ignored: true };
          }
        }

        const inboundAtt: InboundAttachment = {
          type: classifyAttachmentKind(rawContent.mimeType, isVoice),
          mimeType: rawContent.mimeType,
          name: fileName,
          sizeBytes: rawContent.size,
          guid: rawContent.id,
          read: rawContent.read,
        };

        const knownSize = rawContent.size ?? 0;
        if (knownSize <= MAX_INLINE_ATTACHMENT_BYTES) {
          try {
            const data = await rawContent.read();
            if (data.byteLength <= MAX_INLINE_ATTACHMENT_BYTES) {
              inboundAtt.data = data;
              const safeName = `${now}-${sanitizeFilename(fileName)}`;
              const targetPath = path.join(this.mediaDir, safeName);
              await writeFile(targetPath, data);
              inboundAtt.localPath = targetPath;
            }
          } catch {
            // Keep metadata-only attachment if download fails or exceeds cap
          }
        }

        return {
          textParts: [],
          attachments: [inboundAtt],
          ignored: false,
        };
      }
      case "poll": {
        const title = rawContent.title?.trim() || "Untitled poll";
        const options = Array.isArray(rawContent.options)
          ? rawContent.options
              .map((option) => (typeof option?.title === "string" ? option.title.trim() : ""))
              .filter((optionTitle) => optionTitle.length > 0)
          : [];
        const change = rawContent.change ?? "created";
        return {
          textParts: [
            `[iMessage Poll (${change}): "${title}" | options: ${options.join(", ") || "none"}]`,
          ],
          attachments: [],
          ignored: false,
        };
      }
      case "poll_option": {
        const optionTitle =
          typeof rawContent.option?.title === "string"
            ? rawContent.option.title.trim()
            : "";
        const pollTitle =
          typeof rawContent.poll?.title === "string" ? rawContent.poll.title.trim() : "";
        const selected = Boolean(rawContent.selected);
        return {
          textParts: [
            `[iMessage Poll Vote (${selected ? "voted" : "unvoted"}): "${optionTitle || "option"}" on "${pollTitle || "poll"}"]`,
          ],
          attachments: [],
          ignored: false,
        };
      }
      case "app": {
        const appContent = rawContent as unknown as {
          layout?:
            | (() => Promise<{ caption?: string; subcaption?: string; summary?: string }>)
            | { caption?: string; subcaption?: string; summary?: string };
          url?: (() => Promise<URL | string>) | URL | string;
        };
        let layout: { caption?: string; subcaption?: string; summary?: string } | undefined;
        try {
          layout =
            typeof appContent.layout === "function"
              ? await appContent.layout()
              : appContent.layout;
        } catch {
          layout = undefined;
        }

        let appUrl: string | undefined;
        try {
          const urlValue =
            typeof appContent.url === "function" ? await appContent.url() : appContent.url;
          if (urlValue) {
            appUrl = String(urlValue);
          }
        } catch {
          appUrl = undefined;
        }

        const miniApp = (
          rawMessage as
            | {
                miniApp?: {
                  appName?: string;
                  url?: string;
                  layout?: { caption?: string; subcaption?: string; summary?: string };
                };
              }
            | undefined
        )?.miniApp;
        const appName =
          typeof miniApp?.appName === "string" ? miniApp.appName.trim() : "";
        const effectiveLayout = layout ?? miniApp?.layout;
        const resolvedUrl = appUrl ?? miniApp?.url;

        const summaryParts: string[] = [];
        for (const part of [
          effectiveLayout?.caption,
          effectiveLayout?.subcaption,
          effectiveLayout?.summary,
        ]) {
          const trimmed = typeof part === "string" ? part.trim() : "";
          if (trimmed) {
            summaryParts.push(trimmed);
          }
        }
        if (resolvedUrl) {
          summaryParts.push(resolvedUrl);
        }

        return {
          textParts: [
            `[iMessage Mini App${appName ? ` (${appName})` : ""}: ${summaryParts.join(" — ") || "card"}]`,
          ],
          attachments: [],
          ignored: false,
        };
      }
      case "addMember":
      case "removeMember": {
        const members = Array.isArray(rawContent.members)
          ? rawContent.members.filter(
              (member): member is string =>
                typeof member === "string" && member.trim().length > 0,
            )
          : [];
        const verb = rawContent.type === "addMember" ? "added" : "removed";
        return {
          textParts: [`[Group event: ${verb} ${members.join(", ") || "members"}]`],
          attachments: [],
          ignored: false,
        };
      }
      case "rename": {
        const newName =
          typeof rawContent.displayName === "string" ? rawContent.displayName.trim() : "";
        return {
          textParts: [`[Group event: renamed group to "${newName || "unnamed"}"]`],
          attachments: [],
          ignored: false,
        };
      }
      case "avatar": {
        return {
          textParts: ["[Group event: updated group avatar]"],
          attachments: [],
          ignored: false,
        };
      }
      case "leaveSpace": {
        return {
          textParts: ["[Group event: member left the group]"],
          attachments: [],
          ignored: false,
        };
      }
      default:
        return { textParts: [], attachments: [], ignored: true };
    }
  }

  /** Best-effort plain text of a content tree, used to quote a replied-to message. */
  private extractPlainText(content: Content | undefined): string {
    if (!content) {
      return "";
    }
    switch (content.type) {
      case "text":
        return stripPlaceholders(content.text).trim();
      case "richlink":
        return content.url?.trim() ?? "";
      case "contact": {
        const label =
          content.name?.formatted ||
          content.phones?.[0]?.value ||
          content.emails?.[0]?.value ||
          "";
        return label.trim();
      }
      case "group": {
        const parts: string[] = [];
        for (const item of content.items) {
          const text = this.extractPlainText(item.content as Content);
          if (text) {
            parts.push(text);
          }
        }
        return parts.join("\n").trim();
      }
      case "reply":
        return this.extractPlainText(content.content as Content);
      default:
        return "";
    }
  }

  /**
   * Concise text notes for optional Spectrum iMessage message extras
   * (`formatting` effects, `placedStickers`). The universal `Message` type does
   * not declare these fields, so they are read through runtime type guards.
   */
  private describeMessageExtras(rawMessage: Message | undefined): string[] {
    const source = rawMessage as
      | (Message & { formatting?: unknown; placedStickers?: unknown })
      | undefined;
    if (!source) {
      return [];
    }

    const notes: string[] = [];

    if (Array.isArray(source.formatting)) {
      const effectNames = new Set<string>();
      for (const entry of source.formatting) {
        const effectName =
          entry && typeof entry === "object"
            ? (entry as { effectName?: unknown }).effectName
            : undefined;
        if (typeof effectName === "string" && effectName.trim()) {
          effectNames.add(effectName.trim());
        }
      }
      if (effectNames.size > 0) {
        notes.push(`[Effect: ${[...effectNames].join(", ")}]`);
      }
    }

    if (Array.isArray(source.placedStickers)) {
      const incomingStickers = source.placedStickers.filter((entry) => {
        const isFromMe =
          entry && typeof entry === "object"
            ? (entry as { isFromMe?: unknown }).isFromMe
            : undefined;
        return isFromMe !== true;
      }).length;
      if (incomingStickers > 0) {
        notes.push(`[Sticker placed (${incomingStickers})]`);
      }
    }

    return notes;
  }

  private matchesGroupMention(textBody: string): boolean {
    if (!textBody) {
      return false;
    }
    const lower = textBody.toLowerCase();
    return this.config.groupMentionPatterns.some((pattern) =>
      lower.includes(pattern.toLowerCase()),
    );
  }

  private async handleRawMessage(space: Space, message: Message): Promise<void> {
    if (message.direction !== "inbound") {
      return;
    }

    const now = Date.now();
    this.lastInboundAt = now;
    this.watchdog?.recordInbound(now);
    this.watchdog?.setProbeSpaceId(space.id);

    if (this.isDuplicate(message.id, now)) {
      return;
    }

    const chatId = normalizeSpaceId(space.id);
    if (!chatId) {
      return;
    }

    this.rememberChatEntry(this.spacesByChatId, chatId, space);
    this.cacheMessage(message);

    let isGroup = space.id.includes(";+;");
    let service: "iMessage" | "SMS" | "RCS" | "unknown" | undefined;

    if (message.platform === "imessage") {
      const imSpace = imessage(space) as {
        type?: "dm" | "group";
      };
      if (imSpace.type === "group") {
        isGroup = true;
      }

      const imMsg = imessage(message) as {
        sender?: { service?: "iMessage" | "SMS" | "RCS" | "unknown" };
      };
      service = imMsg.sender?.service;
      if (service) {
        this.rememberChatEntry(this.lastServiceByChatId, chatId, service);
      }
    }

    const extracted = await this.extractInboundContent(
      chatId,
      message.content,
      now,
      message,
    );
    if (extracted.ignored) {
      return;
    }

    const rawSenderId = message.sender?.id ?? "";
    const senderId = normalizeSenderId(rawSenderId);
    const bodyText = extracted.textParts.join("\n").trim();

    if (!bodyText && extracted.attachments.length === 0) {
      return;
    }

    const senderDeviceId =
      typeof (message as { senderDeviceId?: unknown }).senderDeviceId === "string" &&
      (message as { senderDeviceId?: string }).senderDeviceId
        ? (message as { senderDeviceId?: string }).senderDeviceId
        : undefined;

    const inboundMsg: InboundMessage = {
      id: message.id,
      channel: this.name,
      chatId,
      senderId,
      rawSenderId: rawSenderId || undefined,
      isGroup,
      text: bodyText,
      attachments: extracted.attachments,
      replyToMessageId: extracted.replyToMessageId,
      replyToText: extracted.replyToText,
      replyToIsOwnMessage: extracted.replyToIsOwnMessage,
      timestamp: message.timestamp.getTime(),
      service,
      senderDeviceId,
      mentionsBot: isGroup ? this.matchesGroupMention(bodyText) : true,
      raw: message,
    };

    if (this.onMessageHandler) {
      await this.onMessageHandler(inboundMsg);
    }
  }

  private async resolveSpace(chatId: string): Promise<Space> {
    const normalized = normalizeSpaceId(chatId);
    const cached = this.spacesByChatId.get(normalized) ?? this.spacesByChatId.get(chatId);
    if (cached) {
      return cached;
    }

    if (!this.app) {
      throw new Error("Photon Spectrum app is not connected");
    }

    const im = imessage(this.app);
    if (chatId.includes(";-;") || chatId.includes(";+;")) {
      const space = await im.space.get(chatId);
      this.rememberChatEntry(this.spacesByChatId, normalized, space);
      return space;
    }

    const user = await im.user(normalized);
    const space = await im.space.create(user);
    this.rememberChatEntry(this.spacesByChatId, normalized, space);
    return space;
  }

  private async resolveTargetMessage(
    space: Space,
    messageId: string,
  ): Promise<Message | undefined> {
    const cached = this.messagesById.get(messageId);
    if (cached) {
      return cached;
    }
    try {
      const fetched = await space.getMessage(messageId);
      if (fetched) {
        this.cacheMessage(fetched);
      }
      return fetched;
    } catch {
      return undefined;
    }
  }

  async sendMessage(msg: OutboundMessage): Promise<{ messageId?: string } | void> {
    try {
      return await this.deliverMessage(msg);
    } catch (error) {
      if (error instanceof Error && /target not allowed/i.test(error.message)) {
        throw new Error(
          "Photon plan restriction (Target not allowed): register this recipient in Photon Dashboard or have them message the bot first.",
        );
      }
      throw error;
    }
  }

  private async deliverMessage(msg: OutboundMessage): Promise<{ messageId?: string } | void> {
    const space = await this.resolveSpace(msg.chatId);
    const normalized = normalizeSpaceId(msg.chatId);
    const service = this.lastServiceByChatId.get(normalized);
    const effectId = resolveEffectId(msg.effect);

    let lastSentId: string | undefined;

    if (msg.text && msg.text.trim().length > 0) {
      const prepared =
        msg.markdown !== false ? sanitizeForIMessage(msg.text) : msg.text.trim();
      const chunks = chunkMessage(prepared, this.photon.maxChunkChars);

      let replyTarget: Message | undefined;
      if (msg.replyToMessageId && service !== "SMS") {
        replyTarget = await this.resolveTargetMessage(space, msg.replyToMessageId);
      }

      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i] ?? "";
        const formatted = chooseSendFormat(chunk, msg.markdown !== false);

        let contentBuilder: ContentInput;
        if (formatted.mode === "richlink") {
          contentBuilder = richlink(formatted.content);
        } else if (formatted.mode === "markdown") {
          contentBuilder = markdown(formatted.content);
        } else {
          contentBuilder = text(formatted.content);
        }

        if (i === 0 && effectId) {
          contentBuilder = effect(contentBuilder, effectId);
        }

        const attemptSend = async (builder: ContentInput): Promise<Message | undefined> => {
          if (i === 0 && replyTarget) {
            try {
              return await replyTarget.reply(builder);
            } catch {
              return await space.send(builder);
            }
          }
          return await space.send(builder);
        };

        let sent: Message | undefined;
        try {
          sent = await attemptSend(contentBuilder);
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          if (formatted.mode !== "markdown" || /target not allowed/i.test(errorMessage)) {
            throw error;
          }
          // Styled send rejected (e.g. unsupported markdown): retry the chunk once as plain text.
          sent = await attemptSend(text(stripBasicMarkdownFallback(chunk)));
        }

        if (sent) {
          this.cacheMessage(sent);
          lastSentId = sent.id;
          this.rememberChatEntry(this.lastOutboundMessageIdByChatId, normalized, sent.id);
        }
        this.lastOutboundAt = Date.now();
      }
    }

    if (msg.attachments && msg.attachments.length > 0) {
      for (const att of msg.attachments) {
        const input = att.buffer ?? (att.path ? att.path : att.url ? new URL(att.url) : undefined);
        if (!input) {
          continue;
        }

        let builder: ContentInput;
        if (isAudioVoiceAttachment(att)) {
          builder = voice(input, {
            name: att.name,
            mimeType: att.mimeType,
          });
        } else if (Buffer.isBuffer(input)) {
          builder = attachment(input, {
            name: att.name ?? "attachment.bin",
            mimeType: att.mimeType ?? "application/octet-stream",
          });
        } else {
          builder = attachment(input, {
            name: att.name,
            mimeType: att.mimeType,
          });
        }

        const sent = await space.send(builder);
        if (sent) {
          this.cacheMessage(sent);
          lastSentId = sent.id;
          this.rememberChatEntry(this.lastOutboundMessageIdByChatId, normalized, sent.id);
        }
        this.lastOutboundAt = Date.now();
      }
    }

    return lastSentId ? { messageId: lastSentId } : undefined;
  }

  async sendTyping(chatId: string, active: boolean): Promise<void> {
    const normalized = normalizeSpaceId(chatId);
    const now = Date.now();

    if (active) {
      const last = this.lastTypingAtByChatId.get(normalized);
      if (last !== undefined && now - last < TYPING_COOLDOWN_MS) {
        return;
      }
      this.rememberChatEntry(this.lastTypingAtByChatId, normalized, now);
    } else {
      this.lastTypingAtByChatId.delete(normalized);
    }

    try {
      const space = await this.resolveSpace(chatId);
      if (active) {
        await space.startTyping();
      } else {
        await space.stopTyping();
      }
    } catch {
      // Typing indicators are best-effort
    }
  }

  async markRead(chatId: string, messageId?: string): Promise<void> {
    if (!this.photon.readReceipts || !messageId) {
      return;
    }
    try {
      // Prefer the cached inbound Message so receipts still work when the transport
      // cannot re-resolve the space (e.g. briefly disconnected).
      const cached = this.messagesById.get(messageId);
      const target =
        cached ??
        (await this.resolveSpace(chatId)
          .then((space) => this.resolveTargetMessage(space, messageId))
          .catch(() => undefined));
      if (target && target.direction === "inbound") {
        await target.read();
      }
    } catch {
      // Read receipts are best-effort
    }
  }

  async react(chatId: string, messageId: string, emoji: string): Promise<void> {
    if (!this.photon.reactions) {
      return;
    }
    const previous = this.activeReactionsByMessageId.get(messageId);
    if (previous?.emoji === emoji) {
      // Avoid stacking duplicate tapbacks for the same message.
      return;
    }
    try {
      const space = await this.resolveSpace(chatId);
      const target = await this.resolveTargetMessage(space, messageId);
      if (!target) {
        return;
      }
      if (previous?.handle?.unsend) {
        // Retract the old reaction first so 👀 -> 👍/👎/🛑 is a clean transition.
        await previous.handle.unsend().catch(() => undefined);
      }
      const handle = await target.react(emoji);
      this.rememberActiveReaction(messageId, {
        emoji,
        handle: handle ?? undefined,
      });
    } catch {
      // Reactions are best-effort
    }
  }

  async editMessage(
    chatId: string,
    messageId: string,
    newText: string,
    _options?: { markdown?: boolean },
  ): Promise<void> {
    try {
      const space = await this.resolveSpace(chatId);
      const target = await this.resolveTargetMessage(space, messageId);
      if (target && target.direction === "outbound") {
        await target.edit(newText);
      }
    } catch {
      // Edits are best-effort
    }
  }

  async deleteMessage(chatId: string, messageId: string): Promise<void> {
    const space = await this.resolveSpace(chatId);
    const target = await this.resolveTargetMessage(space, messageId);
    if (target && target.direction === "outbound" && typeof target.unsend === "function") {
      await target.unsend();
    }
  }

  async sendPoll(
    chatId: string,
    title: string,
    options: string[],
  ): Promise<{ messageId?: string }> {
    const cleanTitle = typeof title === "string" ? title.trim() : "";
    if (!cleanTitle) {
      throw new Error("Poll title must not be empty.");
    }
    const cleanOptions = Array.isArray(options)
      ? options.map((option) => (typeof option === "string" ? option.trim() : ""))
      : [];
    const nonEmptyOptions = cleanOptions.filter((option) => option.length > 0);
    if (nonEmptyOptions.length < 2) {
      throw new Error("Poll requires at least two non-empty options.");
    }

    const space = await this.resolveSpace(chatId);
    const normalized = normalizeSpaceId(chatId);
    const sent = await space.send(poll(cleanTitle, nonEmptyOptions));
    if (sent) {
      this.cacheMessage(sent);
      this.rememberChatEntry(this.lastOutboundMessageIdByChatId, normalized, sent.id);
      this.lastOutboundAt = Date.now();
    }
    return { messageId: sent?.id };
  }

  async setBackground(
    chatId: string,
    presetOrClear: string,
    attachment?: { buffer: Buffer; mimeType?: string },
  ): Promise<void> {
    const input = typeof presetOrClear === "string" ? presetOrClear.trim() : "";
    const photoBuffer =
      attachment?.buffer && attachment.buffer.byteLength > 0
        ? attachment.buffer
        : undefined;

    let content: ContentInput;
    if (photoBuffer) {
      content = background(photoBuffer, {
        mimeType: attachment?.mimeType || "image/jpeg",
      });
    } else if (!input) {
      throw new Error("Background requires a preset name or \"clear\".");
    } else if (input.toLowerCase() === "clear") {
      content = background("clear");
    } else if (/^https:\/\//i.test(input)) {
      const fetched = await fetchSafeBackgroundImage(input, this.backgroundFetchDeps);
      content = background(fetched.buffer, { mimeType: fetched.mimeType });
    } else {
      const preset = resolveBackgroundPreset(input);
      if (!preset) {
        throw new Error(
          `Unknown background preset "${presetOrClear}". Valid presets: ${PHOTON_BACKGROUND_PRESETS.join(", ")} (or "clear").`,
        );
      }
      content = background({ preset });
    }

    const space = await this.resolveSpace(chatId);
    await space.send(content);
    this.lastOutboundAt = Date.now();
  }

  async shareContactCard(chatId: string): Promise<void> {
    const space = await this.resolveSpace(chatId);
    await space.send(nativeContactCard());
    this.lastOutboundAt = Date.now();
  }

  async unsendLastMessage(
    chatId: string,
  ): Promise<{ ok: boolean; messageId?: string; reason?: string }> {
    const normalized = normalizeSpaceId(chatId);
    const messageId = this.lastOutboundMessageIdByChatId.get(normalized);
    if (!messageId) {
      return { ok: false, reason: "No recent outbound message to unsend in this chat." };
    }

    try {
      const space = await this.resolveSpace(chatId);
      const target = await this.resolveTargetMessage(space, messageId);
      if (!target || typeof target.unsend !== "function") {
        return { ok: false, messageId, reason: "Message could not be resolved for unsend." };
      }
      await target.unsend();
      this.lastOutboundMessageIdByChatId.delete(normalized);
      return { ok: true, messageId };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, messageId, reason };
    }
  }
}
