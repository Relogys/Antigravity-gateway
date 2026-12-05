import os from "node:os";
import path from "node:path";
import dotenv from "dotenv";
import { z } from "zod";
import type {
  ApprovalMode,
  BusyMode,
  LogLevel,
  OutboundMediaCategory,
  PhotonNativeCommandName,
  ReplySplitMode,
  ToolProgressMode,
} from "./types.js";

/** Canonical channel names (also the `channel` field on inbound messages and the chatId prefix). */
export const CHANNEL_NAMES = [
  "photon",
  "telegram",
  "discord",
  "slack",
  "feishu",
  "dingtalk",
  "onebot",
  "webhook",
  "wecom",
  "qqbot",
  "matrix",
  "mattermost",
  "line",
  "irc",
  "whatsapp",
  "zulip",
  "rocketchat",
  "signal",
  "teams",
  "googlechat",
  "weixin",
] as const;

export type ChannelName = (typeof CHANNEL_NAMES)[number];

/**
 * Normalize an iMessage / Apple sender identifier into canonical form.
 * - Strips Apple/Photon routing prefixes such as `any;-;` or `iMessage;-;`
 * - Lowercases email addresses
 * - Preserves E.164 `+` and digits for phone numbers
 */
export function normalizeSenderId(raw: string): string {
  let value = raw.trim();
  if (!value) {
    return "";
  }

  // Strip routing prefix like "any;-;+15551234567" or "iMessage;-;user@example.com"
  const semiIdx = value.lastIndexOf(";-;");
  if (semiIdx !== -1) {
    value = value.slice(semiIdx + 3).trim();
  }

  if (!value) {
    return "";
  }

  if (value.includes("@")) {
    return value.toLowerCase();
  }

  const compact = value.replace(/[\s().-]/g, "");
  if (/^\+?\d{7,16}$/.test(compact)) {
    return compact.startsWith("+") ? compact : `+${compact}`;
  }

  return value.toLowerCase();
}

/**
 * Parse a comma-separated allowlist of phone numbers or Apple ID emails.
 */
export function parseAllowedSenders(raw: string | undefined): Set<string> {
  if (!raw) {
    return new Set();
  }

  const allowed = new Set<string>();
  for (const part of raw.split(",")) {
    const normalized = normalizeSenderId(part);
    if (normalized) {
      allowed.add(normalized);
    }
  }
  return allowed;
}

/**
 * Normalize a non-iMessage platform user id (Telegram/Discord/Slack/... ids, handles, emails).
 * Only trims + lowercases; never applies phone-number rewriting (numeric ids stay numeric).
 */
export function normalizeUserId(raw: string): string {
  return raw.trim().toLowerCase();
}

/**
 * Parse a comma-separated per-channel allowlist (platform user ids). Values are
 * compared case-insensitively via `normalizeUserId`.
 */
export function parseAllowedUsers(raw: string | undefined): Set<string> {
  const allowed = new Set<string>();
  if (!raw) {
    return allowed;
  }
  for (const part of raw.split(",")) {
    const normalized = normalizeUserId(part);
    if (normalized) {
      allowed.add(normalized);
    }
  }
  return allowed;
}

/** True for the iMessage/Photon channel family (`photon`, legacy `photon-imessage`). */
export function isPhotonChannel(channel: string): boolean {
  return channel === "photon" || channel.startsWith("photon-");
}

/**
 * Canonical sender key used for allowlist / pairing / store lookups.
 * - Photon: the normalized phone/email (backwards compatible with existing stores).
 * - Others: `<channel>:<lowercased platform user id>` so ids never collide across platforms.
 */
export function senderKeyFor(channel: string, rawSenderId: string): string {
  if (isPhotonChannel(channel)) {
    return normalizeSenderId(rawSenderId);
  }
  const id = normalizeUserId(rawSenderId);
  return id ? `${channel.toLowerCase()}:${id}` : "";
}

const NON_PHOTON_CHANNELS = new Set<string>(
  CHANNEL_NAMES.filter((name) => name !== "photon"),
);

/**
 * Normalize a sender key for `GatewayStore` storage & lookups.
 * Preserves `<channel>:<id>` prefixes for non-photon channels so a crafted id
 * containing `;-;` cannot strip its channel prefix and collide with a Photon handle.
 */
export function normalizeStoreSenderKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "";
  }
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0) {
    const prefix = trimmed.slice(0, colonIdx).toLowerCase();
    if (NON_PHOTON_CHANNELS.has(prefix)) {
      const rest = normalizeUserId(trimmed.slice(colonIdx + 1));
      return rest ? `${prefix}:${rest}` : "";
    }
    if (prefix === "photon") {
      return normalizeSenderId(trimmed.slice(colonIdx + 1));
    }
  }
  return normalizeSenderId(trimmed);
}

function parseBoolEnv(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined || value.trim() === "") {
    return defaultValue;
  }
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) {
    return true;
  }
  if (["0", "false", "no", "off"].includes(normalized)) {
    return false;
  }
  throw new Error(`Invalid boolean env value: "${value}"`);
}

function parseListEnv(value: string | undefined, defaults: string[]): string[] {
  if (value === undefined || value.trim() === "") {
    return defaults;
  }
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/** Blank values and `your-...` placeholders (copied from old examples) count as "unset". */
function cleanEnv(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || /^your-/i.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

/**
 * Parse `WORKSPACE_ALIASES` entries like `api=/srv/api,web=/srv/web` (comma or
 * semicolon separated) into a normalized lowercase alias -> resolved path map.
 */
export function parseWorkspaceAliases(raw: string | undefined): Record<string, string> {
  const cleaned = cleanEnv(raw);
  if (!cleaned) {
    return {};
  }
  const result: Record<string, string> = {};
  for (const entry of cleaned.split(/[,;]/)) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const alias = trimmed.slice(0, eq).trim().toLowerCase().replace(/^@+/, "");
    const target = trimmed.slice(eq + 1).trim();
    if (!alias || !/^[a-z0-9._-]+$/.test(alias) || !target) continue;
    result[alias] = path.resolve(target);
  }
  return result;
}

export const ALL_PHOTON_NATIVE_COMMANDS: readonly PhotonNativeCommandName[] = [
  "poll",
  "bg",
  "unsend",
  "card",
];

/**
 * Parse `PHOTON_NATIVE_COMMANDS`:
 * - unset / `"all"` -> all 4 native commands (`poll`, `bg`, `unsend`, `card`)
 * - `"none"` / `"off"` / `"false"` -> empty set (disables all native commands)
 * - comma-separated list (e.g. `"unsend,poll"`) -> only the listed valid commands
 */
export function parsePhotonNativeCommands(
  raw: string | undefined,
): Set<PhotonNativeCommandName> {
  const cleaned = raw?.trim().toLowerCase();
  if (!cleaned || cleaned === "all" || cleaned === "*" || cleaned === "true") {
    return new Set(ALL_PHOTON_NATIVE_COMMANDS);
  }
  if (cleaned === "none" || cleaned === "off" || cleaned === "false" || cleaned === "0") {
    return new Set();
  }
  const valid = new Set<string>(ALL_PHOTON_NATIVE_COMMANDS);
  const selected = new Set<PhotonNativeCommandName>();
  for (const token of cleaned.split(/[,;\s]+/)) {
    const name = token.replace(/^\/+/, "");
    if (valid.has(name)) {
      selected.add(name as PhotonNativeCommandName);
    }
  }
  return selected;
}

export const DEFAULT_ACP_PASSTHROUGH_COMMANDS: readonly string[] = [
  "swarm",
  "plan",
  "grill-me",
  "boost",
  "goal",
  "learn",
  "teamwork",
  "browser",
  "schedule",
];

/**
 * Parse `ACP_PASSTHROUGH_COMMANDS`:
 * - unset / `"all"` / `"*"` -> default allowlist plus dynamically advertised ACP commands (`"*"`)
 * - `"none"` / `"off"` / `"false"` / `"0"` -> empty set (disables all passthrough, including advertised commands)
 * - comma/space-separated command names -> explicit allowlist only (advertised commands outside the list are blocked)
 */
export function parseAcpPassthroughCommands(raw: string | undefined): Set<string> {
  const cleaned = raw?.trim().toLowerCase();
  if (!cleaned || cleaned === "all" || cleaned === "*") {
    return new Set(["*", ...DEFAULT_ACP_PASSTHROUGH_COMMANDS]);
  }
  if (cleaned === "none" || cleaned === "off" || cleaned === "false" || cleaned === "0") {
    return new Set();
  }
  const selected = new Set<string>();
  for (const token of cleaned.split(/[,;\s]+/)) {
    const name = token.replace(/^\/+/, "").trim();
    if (name === "*") {
      selected.add("*");
    } else if (name && /^[a-z0-9][a-z0-9._-]*$/.test(name)) {
      selected.add(name);
    }
  }
  return selected;
}

/** Expand leading `~` to the user's home directory before resolving. */
export function expandHomePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") {
    return os.homedir();
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function parsePathListEnv(raw: string | undefined): string[] {
  const cleaned = cleanEnv(raw);
  if (!cleaned) {
    return [];
  }
  return cleaned
    .split(/[,;]/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => path.resolve(expandHomePath(entry)));
}

export const OUTBOUND_MEDIA_CATEGORIES: readonly OutboundMediaCategory[] = [
  "image",
  "audio",
  "voice",
  "video",
  "file",
];

/**
 * Narrow sentinel for `DEFAULT_MODEL` / `DEFAULT_EFFORT`: the literal value
 * `agy` means "inherit whatever AGY selects" instead of the gateway's built-in
 * preference or an explicit override. Blank/unset keeps the built-in
 * preference (Gemini 4 Hydrogen + medium when the server advertises both).
 */
export const INHERIT_AGY_SENTINEL = "agy";

/** Split a default-model/effort env value into an explicit value or the inherit sentinel. */
export function parseDefaultSelection(raw: string | undefined): {
  value?: string;
  inherit: boolean;
} {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return { inherit: false };
  }
  if (trimmed.toLowerCase() === INHERIT_AGY_SENTINEL) {
    return { inherit: true };
  }
  return { value: trimmed, inherit: false };
}

/**
 * Parse `OUTBOUND_MEDIA_ALLOW_TYPES`:
 * - unset / blank -> `undefined` (all five categories)
 * - `none` / `off` / `false` / `0` -> `[]` (disable outbound attachments)
 * - comma/space-separated list -> only the listed valid categories
 *
 * A non-blank value with no recognized category (e.g. a typo like `imgae`) is
 * rejected instead of silently widening back to "all categories": the setting
 * narrows a permission, so failing open on a typo would be a security bug.
 * The same holds for separator-only input (`,,,`, `; ;`), which names no
 * category at all.
 */
export function parseOutboundMediaTypes(
  raw: string | undefined,
): OutboundMediaCategory[] | undefined {
  // This setting narrows a permission, so only a genuinely blank value means
  // "no restriction". `cleanEnv()` also treats `your-...` placeholders as unset
  // (they are copied from old .env examples); for this key that would fail open
  // to all five categories, so inspect the raw value here instead.
  if (!raw || !raw.trim()) {
    return undefined;
  }
  const cleaned = raw.trim().toLowerCase();
  if (["none", "off", "false", "0"].includes(cleaned)) {
    return [];
  }
  const valid = new Set<string>(OUTBOUND_MEDIA_CATEGORIES);
  const selected: OutboundMediaCategory[] = [];
  const unknown: string[] = [];
  for (const token of cleaned.split(/[,;\s]+/)) {
    if (!token) {
      continue;
    }
    if (valid.has(token)) {
      if (!selected.includes(token as OutboundMediaCategory)) {
        selected.push(token as OutboundMediaCategory);
      }
    } else {
      unknown.push(token);
    }
  }
  if (unknown.length > 0) {
    throw new Error(
      `OUTBOUND_MEDIA_ALLOW_TYPES: unknown categor${unknown.length === 1 ? "y" : "ies"} ` +
        `${unknown.join(", ")} (expected ${OUTBOUND_MEDIA_CATEGORIES.join(", ")}, or "none")`,
    );
  }
  if (selected.length === 0) {
    // Separator-only input such as `,,,` names nothing; treating it as unset
    // would fail open to every category, so reject it like a typo.
    throw new Error(
      `OUTBOUND_MEDIA_ALLOW_TYPES: no category given in ${JSON.stringify(raw)} ` +
        `(expected ${OUTBOUND_MEDIA_CATEGORIES.join(", ")}, or "none"; leave it blank to allow all)`,
    );
  }
  return selected;
}

/**
 * Parse `OUTBOUND_MEDIA_ALLOW_EXTENSIONS` into lowercase dotted extensions
 * (`.jpg`, `.png`). `*` allows every non-sensitive extension. Blank -> `undefined`.
 */
export function parseOutboundMediaExtensions(
  raw: string | undefined,
): string[] | undefined {
  const cleaned = cleanEnv(raw);
  if (!cleaned) {
    return undefined;
  }
  const extensions: string[] = [];
  for (const token of cleaned.split(/[,;\s]+/)) {
    let ext = token.trim().toLowerCase();
    if (!ext) {
      continue;
    }
    if (ext === "*") {
      if (!extensions.includes("*")) {
        extensions.push("*");
      }
      continue;
    }
    if (!ext.startsWith(".")) {
      ext = `.${ext}`;
    }
    if (!/^\.[a-z0-9][a-z0-9._-]*$/.test(ext)) {
      continue;
    }
    if (!extensions.includes(ext)) {
      extensions.push(ext);
    }
  }
  return extensions.length > 0 ? extensions : undefined;
}

const optionalString = z.string().optional();

/** Numeric env that treats blank strings as "unset" (so `FOO=` falls back to the default). */
function numberEnv(min: number, max: number, defaultValue: number) {
  return z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.coerce.number().int().min(min).max(max).default(defaultValue),
  );
}

const envSchema = z.object({
  SPECTRUM_PROJECT_ID: optionalString,
  SPECTRUM_PROJECT_SECRET: optionalString,
  ALLOWED_SENDERS: z.string().optional(),
  ADMIN_SENDERS: optionalString,
  ALLOW_GROUPS: z.string().optional(),
  GROUP_MENTION_PATTERNS: z.string().optional(),
  AGY_BIN: z.string().trim().min(1).default("agy"),
  AGY_PASSTHROUGH_ENV: optionalString,
  DEFAULT_CWD: z.string().trim().optional(),
  APPROVAL_MODE: z.enum(["auto", "interactive", "sandbox"]).default("interactive"),
  DEFAULT_BUSY_MODE: z.preprocess(
    (v) => (typeof v === "string" ? v.trim().toLowerCase() || undefined : v),
    z.enum(["queue", "interrupt", "steer"]).default("steer"),
  ),
  STREAM_INTERMEDIATE_REPLIES: optionalString,
  DEFAULT_MODEL: z.string().trim().optional(),
  DEFAULT_EFFORT: z.string().trim().optional(),
  GEMINI_API_KEY: z.string().trim().optional(),
  HEALTH_ENABLED: z.string().optional(),
  HEALTH_HOST: z.string().trim().min(1).default("127.0.0.1"),
  HEALTH_PORT: z.coerce.number().int().min(1).max(65535).default(18790),
  HEALTH_TOKEN: optionalString,
  PHOTON_READ_RECEIPTS: z.string().optional(),
  PHOTON_REACTIONS: z.string().optional(),
  PHOTON_SURFACE_REACTIONS: optionalString,
  PHOTON_MAX_CHUNK_CHARS: numberEnv(400, 7500, 1600),
  PHOTON_NATIVE_COMMANDS: optionalString,
  ACP_PASSTHROUGH_COMMANDS: optionalString,
  REPLY_SPLIT_MODE: z.preprocess(
    (v) => (typeof v === "string" ? v.trim().toLowerCase() || undefined : v),
    z.enum(["off", "marker", "paragraph"]).default("marker"),
  ),
  REPLY_SPLIT_DELAY_MS: numberEnv(0, 3000, 300),
  REPLY_SPLIT_MAX_BUBBLES: numberEnv(1, 20, 8),
  PROMPT_FILE: optionalString,
  SYSTEM_PROMPT_FILE: optionalString,
  USER_TIMEZONE: optionalString,
  PROMPT_DYNAMIC_HEADER: optionalString,
  PROMPT_CAPABILITY_HINTS: optionalString,
  OUTBOUND_MEDIA_ALLOW_DIRS: optionalString,
  OUTBOUND_MEDIA_ALLOW_BRAIN: optionalString,
  OUTBOUND_MEDIA_ALLOW_TYPES: optionalString,
  OUTBOUND_MEDIA_ALLOW_EXTENSIONS: optionalString,
  CONFIG_WATCH_ENV: optionalString,
  CONFIG_WATCH_DEBOUNCE_MS: numberEnv(100, 30_000, 500),
  QUOTA_WARN_THRESHOLD: z.coerce.number().min(0).max(100).default(15),
  PROGRESS_SILENCE_MS: numberEnv(0, 3_600_000, 120_000),
  SESSION_STALL_TIMEOUT_MS: numberEnv(0, 3_600_000, 300_000),
  TOOL_PROGRESS_MODE: z.preprocess(
    (v) => (typeof v === "string" ? v.trim().toLowerCase() || undefined : v),
    z.enum(["auto", "edit", "silence", "off"]).default("auto"),
  ),
  TOOL_PROGRESS_KEEP: optionalString,
  TOOL_PROGRESS_EDIT_INTERVAL_MS: numberEnv(500, 30_000, 1500),
  TURN_MAX_RETRIES: numberEnv(0, 5, 2),
  INGRESS_DEBOUNCE_MS: numberEnv(0, 10_000, 350),
  AUTO_BOOTSTRAP_CHANNEL_SESSION: optionalString,
  DATA_DIR: z.string().trim().optional(),
  LOG_DIR: z.string().trim().optional(),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  WORKSPACE_ALIASES: optionalString,

  TELEGRAM_BOT_TOKEN: optionalString,
  TELEGRAM_ALLOWED_USERS: optionalString,
  TELEGRAM_POLL_TIMEOUT_SEC: numberEnv(0, 50, 30),

  DISCORD_BOT_TOKEN: optionalString,
  DISCORD_ALLOWED_USERS: optionalString,
  DISCORD_ALLOW_GUILDS: optionalString,
  DISCORD_SLASH_COMMANDS: optionalString,
  DISCORD_COMMAND_GUILD_IDS: optionalString,

  SLACK_BOT_TOKEN: optionalString,
  SLACK_APP_TOKEN: optionalString,
  SLACK_ALLOWED_USERS: optionalString,

  FEISHU_APP_ID: optionalString,
  FEISHU_APP_SECRET: optionalString,
  FEISHU_DOMAIN: z.preprocess(
    (v) => (typeof v === "string" ? v.trim().toLowerCase() || undefined : v),
    z.enum(["feishu", "lark"]).default("feishu"),
  ),
  FEISHU_ALLOWED_USERS: optionalString,

  DINGTALK_CLIENT_ID: optionalString,
  DINGTALK_CLIENT_SECRET: optionalString,
  DINGTALK_ALLOWED_USERS: optionalString,

  ONEBOT_WS_URL: optionalString,
  ONEBOT_ACCESS_TOKEN: optionalString,
  ONEBOT_SELF_ID: optionalString,
  ONEBOT_ALLOWED_USERS: optionalString,

  WEBHOOK_ENABLED: optionalString,
  WEBHOOK_HOST: optionalString,
  WEBHOOK_PORT: numberEnv(1, 65535, 18791),
  WEBHOOK_TOKEN: optionalString,
  WEBHOOK_SECRET: optionalString,
  WEBHOOK_CALLBACK_URL: optionalString,
  WEBHOOK_FIXED_SENDER: optionalString,
  WEBHOOK_REQUIRE_TIMESTAMP: optionalString,
  WEBHOOK_REPLAY_WINDOW_SEC: numberEnv(5, 3600, 300),
  WEBHOOK_ALLOWED_USERS: optionalString,

  WECOM_CORP_ID: optionalString,
  WECOM_AGENT_ID: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  ),
  WECOM_SECRET: optionalString,
  WECOM_TOKEN: optionalString,
  WECOM_ENCODING_AES_KEY: optionalString,
  WECOM_HOST: optionalString,
  WECOM_PORT: numberEnv(1, 65535, 18792),
  WECOM_ALLOWED_USERS: optionalString,

  QQBOT_APP_ID: optionalString,
  QQBOT_CLIENT_SECRET: optionalString,
  QQBOT_SANDBOX: optionalString,
  QQBOT_ALLOWED_USERS: optionalString,

  WEIXIN_BOT_TOKEN: optionalString,
  WEIXIN_ACCOUNT_ID: optionalString,
  WEIXIN_BASE_URL: optionalString,
  WEIXIN_CDN_BASE_URL: optionalString,
  WEIXIN_CHANNEL_VERSION: optionalString,
  WEIXIN_ALLOWED_USERS: optionalString,

  MATRIX_HOMESERVER_URL: optionalString,
  MATRIX_ACCESS_TOKEN: optionalString,
  MATRIX_USER_ID: optionalString,
  MATRIX_ALLOWED_USERS: optionalString,

  MATTERMOST_BASE_URL: optionalString,
  MATTERMOST_BOT_TOKEN: optionalString,
  MATTERMOST_ALLOWED_USERS: optionalString,

  LINE_CHANNEL_ACCESS_TOKEN: optionalString,
  LINE_CHANNEL_SECRET: optionalString,
  LINE_HOST: optionalString,
  LINE_PORT: numberEnv(1, 65535, 18793),
  LINE_ALLOWED_USERS: optionalString,

  IRC_HOST: optionalString,
  IRC_PORT: numberEnv(1, 65535, 6697),
  IRC_TLS: optionalString,
  IRC_NICK: optionalString,
  IRC_PASSWORD: optionalString,
  IRC_CHANNELS: optionalString,
  IRC_ALLOWED_USERS: optionalString,

  WHATSAPP_ACCESS_TOKEN: optionalString,
  WHATSAPP_PHONE_NUMBER_ID: optionalString,
  WHATSAPP_VERIFY_TOKEN: optionalString,
  WHATSAPP_APP_SECRET: optionalString,
  WHATSAPP_API_VERSION: optionalString,
  WHATSAPP_WEBHOOK_HOST: optionalString,
  WHATSAPP_WEBHOOK_PORT: numberEnv(1, 65535, 18794),
  WHATSAPP_WEBHOOK_PATH: optionalString,
  WHATSAPP_ALLOWED_USERS: optionalString,

  ZULIP_SITE: optionalString,
  ZULIP_BOT_EMAIL: optionalString,
  ZULIP_API_KEY: optionalString,
  ZULIP_STREAMS: optionalString,
  ZULIP_REQUIRE_MENTION: optionalString,
  ZULIP_ALLOWED_USERS: optionalString,

  ROCKETCHAT_URL: optionalString,
  ROCKETCHAT_USER_ID: optionalString,
  ROCKETCHAT_AUTH_TOKEN: optionalString,
  ROCKETCHAT_REQUIRE_MENTION: optionalString,
  ROCKETCHAT_ALLOWED_USERS: optionalString,

  SIGNAL_API_URL: optionalString,
  SIGNAL_ACCOUNT: optionalString,
  SIGNAL_POLL_INTERVAL_MS: numberEnv(200, 300_000, 3000),
  SIGNAL_ALLOWED_USERS: optionalString,

  TEAMS_WEBHOOK_SECRET: optionalString,
  TEAMS_APP_ID: optionalString,
  TEAMS_APP_PASSWORD: optionalString,
  TEAMS_TENANT_ID: optionalString,
  TEAMS_INCOMING_WEBHOOK_URL: optionalString,
  TEAMS_WEBHOOK_HOST: optionalString,
  TEAMS_WEBHOOK_PORT: numberEnv(1, 65535, 18795),
  TEAMS_WEBHOOK_PATH: optionalString,
  TEAMS_ALLOWED_USERS: optionalString,

  GOOGLECHAT_WEBHOOK_URL: optionalString,
  GOOGLECHAT_ACCESS_TOKEN: optionalString,
  GOOGLECHAT_VERIFICATION_TOKEN: optionalString,
  GOOGLECHAT_AUDIENCE: optionalString,
  GOOGLECHAT_JWKS_URL: optionalString,
  GOOGLECHAT_WEBHOOK_HOST: optionalString,
  GOOGLECHAT_WEBHOOK_PORT: numberEnv(1, 65535, 18796),
  GOOGLECHAT_WEBHOOK_PATH: optionalString,
  GOOGLECHAT_ALLOWED_USERS: optionalString,
});

export interface PhotonConfig {
  projectId: string;
  projectSecret: string;
  readReceipts: boolean;
  reactions: boolean;
  /** Maximum characters per outbound iMessage bubble before splitting (default 1600). */
  maxChunkChars?: number;
  /** Enabled Photon native slash commands (`poll`, `bg`, `unsend`, `card`); defaults to all 4. */
  nativeCommands?: Set<PhotonNativeCommandName>;
  /** Surface inbound Tapbacks, stickers, and message effects as concise text context (default false). */
  surfaceReactions?: boolean;
}

export interface TelegramConfig {
  botToken: string;
  allowedUsers: Set<string>;
  pollTimeoutSec: number;
}

export interface DiscordConfig {
  botToken: string;
  allowedUsers: Set<string>;
  allowGuilds: boolean;
  /** Register native Discord application (slash) commands. Default true. */
  slashCommands?: boolean;
  /** Register slash commands per guild (instant) instead of globally. */
  commandGuildIds?: string[];
}

export interface SlackConfig {
  botToken: string;
  appToken: string;
  allowedUsers: Set<string>;
}

export interface FeishuConfig {
  appId: string;
  appSecret: string;
  domain: "feishu" | "lark";
  allowedUsers: Set<string>;
}

export interface DingTalkConfig {
  clientId: string;
  clientSecret: string;
  allowedUsers: Set<string>;
}

export interface OneBotConfig {
  wsUrl: string;
  accessToken?: string;
  selfId?: string;
  allowedUsers: Set<string>;
}

export interface WebhookConfig {
  enabled: boolean;
  host: string;
  port: number;
  token?: string;
  secret?: string;
  callbackUrl?: string;
  /** Optional fixed senderId overriding client-supplied body.senderId for shared-secret callers. */
  fixedSenderId?: string;
  /** When true, require X-Webhook-Timestamp + X-Webhook-Id signed replay headers on POST /v1/messages. */
  requireTimestamp?: boolean;
  /** Replay freshness window in seconds when timestamp headers are verified (default 300). */
  replayWindowSec?: number;
  allowedUsers: Set<string>;
}

export interface WeComConfig {
  corpId: string;
  agentId: number;
  secret: string;
  token?: string;
  encodingAesKey?: string;
  host: string;
  port: number;
  allowedUsers: Set<string>;
}

export interface QQBotConfig {
  appId: string;
  clientSecret: string;
  sandbox: boolean;
  allowedUsers: Set<string>;
}

/** Personal WeChat via the Tencent iLink Bot API (same protocol as openclaw-weixin). DMs only. */
export interface WeixinConfig {
  botToken: string;
  /** `ilink_bot_id` from the QR login; used to drop self-echoes and to key persisted state. */
  accountId?: string;
  baseUrl: string;
  cdnBaseUrl: string;
  /** openclaw-weixin plugin version declared in `base_info.channel_version`. */
  channelVersion: string;
  allowedUsers: Set<string>;
}

export interface MatrixConfig {
  homeserverUrl: string;
  accessToken: string;
  userId?: string;
  allowedUsers: Set<string>;
}

export interface MattermostConfig {
  baseUrl: string;
  botToken: string;
  allowedUsers: Set<string>;
}

export interface LineConfig {
  channelAccessToken: string;
  channelSecret: string;
  host: string;
  port: number;
  allowedUsers: Set<string>;
}

export interface IrcConfig {
  host: string;
  port: number;
  tls: boolean;
  nick: string;
  password?: string;
  channels: string[];
  allowedUsers: Set<string>;
}

export interface WhatsAppConfig {
  enabled: boolean;
  accessToken: string;
  phoneNumberId: string;
  verifyToken: string;
  appSecret: string;
  apiVersion: string;
  webhookHost: string;
  webhookPort: number;
  webhookPath: string;
  allowedUsers: Set<string>;
}

export interface ZulipConfig {
  enabled: boolean;
  site: string;
  botEmail: string;
  apiKey: string;
  streams: string[];
  requireMention: boolean;
  allowedUsers: Set<string>;
}

export interface RocketChatConfig {
  enabled: boolean;
  url: string;
  userId: string;
  authToken: string;
  requireMention: boolean;
  allowedUsers: Set<string>;
}

export interface SignalConfig {
  enabled: boolean;
  apiUrl: string;
  account: string;
  pollIntervalMs: number;
  allowedUsers: Set<string>;
}

export interface TeamsConfig {
  enabled: boolean;
  webhookSecret: string;
  appId: string;
  appPassword: string;
  tenantId: string;
  incomingWebhookUrl: string;
  webhookHost: string;
  webhookPort: number;
  webhookPath: string;
  allowedUsers: Set<string>;
}

export interface GoogleChatConfig {
  enabled: boolean;
  webhookUrl: string;
  accessToken: string;
  verificationToken: string;
  /** Expected `aud` claim (project number or endpoint URL) for Google Chat OIDC RS256 Bearer JWT verification. */
  audience?: string;
  /** Optional JWKS URL override for Google Chat OIDC verification. */
  jwksUrl?: string;
  webhookHost: string;
  webhookPort: number;
  webhookPath: string;
  allowedUsers: Set<string>;
}

export interface GatewayConfig {
  /** Global allowlist: photon phone/email entries, or `<channel>:<userId>` for other channels. */
  allowedSenders: Set<string>;
  /** Optional elevated admin senders allowed to override group approvals and toggle /yolo in groups. */
  adminSenders?: Set<string>;
  allowGroups: boolean;
  groupMentionPatterns: string[];
  agyBin: string;
  /** Optional extra environment variable names explicitly passed through to the `agy` subprocess. */
  agyPassthroughEnv?: string[];
  defaultCwd: string;
  /** Optional per-IM-channel default workspace (`<CHANNEL>_CWD`), keyed by channel name. */
  channelDefaultCwds: Partial<Record<ChannelName, string>>;
  approvalMode: ApprovalMode;
  /** Default busy-turn policy for new chats (`steer` | `queue` | `interrupt`, default `steer`). */
  defaultBusyMode?: BusyMode;
  /** Flush pre-tool-call assistant text immediately as separate chat bubbles before tool execution (default true). */
  streamIntermediateReplies?: boolean;
  /** Native ACP slash commands forwarded directly to `agy acp` (e.g. `swarm`, `plan`, `grill-me`, `boost`). */
  acpPassthroughCommands?: Set<string>;
  /** Multi-bubble reply splitting strategy (`off` | `marker` | `paragraph`, default `marker`). */
  replySplitMode?: ReplySplitMode;
  /** Inter-bubble pacing delay in ms when splitting multi-bubble replies (default 300). */
  replySplitDelayMs?: number;
  /** Hard cap on bubbles sent from a single split reply (default 8). */
  replySplitMaxBubbles?: number;
  /** Optional global prompt/persona markdown file used when a channel has no `<CHANNEL>_PROMPT_FILE` override. */
  promptFile?: string;
  /** Optional per-channel prompt file overrides (`<CHANNEL>_PROMPT_FILE`), overriding `promptFile` for that channel. */
  channelPromptFiles?: Partial<Record<ChannelName, string>>;
  /** User timezone label injected into lightweight per-turn metadata headers (e.g. `Asia/Shanghai`). */
  userTimezone?: string;
  /** Prepend a compact `[Channel: ... | Group: ... | TZ: ...]` header on ordinary user prompts (default true). */
  promptDynamicHeader?: boolean;
  /** Inject a compact channel capability hint on first turn / after `/compact` (default true). */
  promptCapabilityHints?: boolean;
  /** Extra directories allowed for outbound `MEDIA:<path>` directives in addition to the active `cwd`. */
  outboundMediaAllowDirs?: string[];
  /** Allow outbound `MEDIA:` paths inside Antigravity brain artifact/scratch folders (default true; sensitive paths still blocked). */
  outboundMediaAllowBrain?: boolean;
  /** Outbound media categories the gateway may attach (`OUTBOUND_MEDIA_ALLOW_TYPES`; unset = all five, `none` = []). */
  outboundMediaAllowTypes?: OutboundMediaCategory[];
  /** Explicit lowercase extension allowlist for outbound media (`OUTBOUND_MEDIA_ALLOW_EXTENSIONS`; `*` allows all non-sensitive). */
  outboundMediaAllowExtensions?: string[];
  /** Watch `.env` and auto hot-reload supported settings on change (default false). */
  configWatchEnv: boolean;
  /** Debounce window (ms) for `.env` change events before reloading (default 500). */
  configWatchDebounceMs: number;
  defaultModel?: string;
  defaultEffort?: string;
  /** True when `DEFAULT_MODEL=agy` explicitly asks to inherit AGY's model (suppresses the built-in preference). */
  defaultModelInherit?: boolean;
  /** True when `DEFAULT_EFFORT=agy` explicitly asks to inherit AGY's reasoning effort. */
  defaultEffortInherit?: boolean;
  geminiApiKey?: string;
  healthEnabled: boolean;
  healthHost: string;
  healthPort: number;
  /** Optional Bearer token protecting `/status` diagnostics (recommended when binding beyond loopback). */
  healthToken?: string;
  quotaWarnThreshold: number;
  progressSilenceMs: number;
  sessionStallTimeoutMs: number;
  /** Live tool-call progress strategy: auto (edit on editable channels, silence on iMessage), edit, silence, or off. */
  toolProgressMode?: ToolProgressMode;
  /** Whether to keep the intermediate tool-call progress message once the final reply finishes (default false = delete). */
  toolProgressKeep?: boolean;
  /** Minimum ms between live in-place edits of a tool-call progress message (default 1500). */
  toolProgressEditIntervalMs?: number;
  turnMaxRetries: number;
  ingressDebounceMs: number;
  autoBootstrapChannelSession: boolean;
  dataDir: string;
  /** Optional override directory for gateway logs (defaults to user-writable path for global installs). */
  logDir?: string;
  logLevel: LogLevel;
  /** Optional named workspace shortcuts (`WORKSPACE_ALIASES=api=/srv/api,web=/srv/web`) for `/cwd @alias`. */
  workspaceAliases?: Record<string, string>;

  /** Channel blocks: each present iff that channel's credentials are configured. */
  photon?: PhotonConfig;
  telegram?: TelegramConfig;
  discord?: DiscordConfig;
  slack?: SlackConfig;
  feishu?: FeishuConfig;
  dingtalk?: DingTalkConfig;
  onebot?: OneBotConfig;
  webhook?: WebhookConfig;
  wecom?: WeComConfig;
  qqbot?: QQBotConfig;
  matrix?: MatrixConfig;
  mattermost?: MattermostConfig;
  line?: LineConfig;
  irc?: IrcConfig;
  whatsapp?: WhatsAppConfig;
  zulip?: ZulipConfig;
  rocketchat?: RocketChatConfig;
  signal?: SignalConfig;
  teams?: TeamsConfig;
  googlechat?: GoogleChatConfig;
  weixin?: WeixinConfig;
}

export interface LoadConfigOptions {
  loadDotenv?: boolean;
  dotenvPath?: string;
}

/** Channels that are configured AND enabled (webhook additionally needs `enabled`). */
export function getEnabledChannelNames(config: GatewayConfig): ChannelName[] {
  return CHANNEL_NAMES.filter((name) => {
    if (name === "webhook") {
      return Boolean(config.webhook?.enabled);
    }
    return Boolean(config[name]);
  });
}

/** Per-channel allowlist (platform user ids, lowercased). Photon has no per-channel list. */
export function getChannelAllowedUsers(
  config: GatewayConfig,
  channel: string,
): ReadonlySet<string> {
  switch (channel) {
    case "telegram":
      return config.telegram?.allowedUsers ?? new Set();
    case "discord":
      return config.discord?.allowedUsers ?? new Set();
    case "slack":
      return config.slack?.allowedUsers ?? new Set();
    case "feishu":
      return config.feishu?.allowedUsers ?? new Set();
    case "dingtalk":
      return config.dingtalk?.allowedUsers ?? new Set();
    case "onebot":
      return config.onebot?.allowedUsers ?? new Set();
    case "webhook":
      return config.webhook?.allowedUsers ?? new Set();
    case "wecom":
      return config.wecom?.allowedUsers ?? new Set();
    case "qqbot":
      return config.qqbot?.allowedUsers ?? new Set();
    case "matrix":
      return config.matrix?.allowedUsers ?? new Set();
    case "mattermost":
      return config.mattermost?.allowedUsers ?? new Set();
    case "line":
      return config.line?.allowedUsers ?? new Set();
    case "irc":
      return config.irc?.allowedUsers ?? new Set();
    case "whatsapp":
      return config.whatsapp?.allowedUsers ?? new Set();
    case "zulip":
      return config.zulip?.allowedUsers ?? new Set();
    case "rocketchat":
      return config.rocketchat?.allowedUsers ?? new Set();
    case "signal":
      return config.signal?.allowedUsers ?? new Set();
    case "teams":
      return config.teams?.allowedUsers ?? new Set();
    case "googlechat":
      return config.googlechat?.allowedUsers ?? new Set();
    case "weixin":
      return config.weixin?.allowedUsers ?? new Set();
    default:
      return new Set();
  }
}

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
  options: LoadConfigOptions = {},
): GatewayConfig {
  if (options.loadDotenv !== false) {
    dotenv.config({ path: options.dotenvPath, quiet: true });
  }

  const parsed = envSchema.parse(env);
  const defaultModelSelection = parseDefaultSelection(parsed.DEFAULT_MODEL);
  const defaultEffortSelection = parseDefaultSelection(parsed.DEFAULT_EFFORT);

  const defaultCwd = parsed.DEFAULT_CWD
    ? path.resolve(parsed.DEFAULT_CWD)
    : process.cwd();
  const dataDir = parsed.DATA_DIR
    ? path.resolve(parsed.DATA_DIR)
    : path.resolve(process.cwd(), "data");

  const channelDefaultCwds: Partial<Record<ChannelName, string>> = {};
  const channelPromptFiles: Partial<Record<ChannelName, string>> = {};
  for (const name of CHANNEL_NAMES) {
    const raw = cleanEnv(env[`${name.toUpperCase()}_CWD`]);
    if (raw) {
      channelDefaultCwds[name] = path.resolve(expandHomePath(raw));
    }
    const rawPrompt = cleanEnv(env[`${name.toUpperCase()}_PROMPT_FILE`]);
    if (rawPrompt) {
      channelPromptFiles[name] = path.resolve(expandHomePath(rawPrompt));
    }
  }
  const rawGlobalPromptFile = cleanEnv(parsed.PROMPT_FILE) ?? cleanEnv(parsed.SYSTEM_PROMPT_FILE);
  const promptFile = rawGlobalPromptFile ? path.resolve(expandHomePath(rawGlobalPromptFile)) : undefined;
  const detectedTimezone = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    } catch {
      return "UTC";
    }
  })();
  const userTimezone = cleanEnv(parsed.USER_TIMEZONE) ?? cleanEnv(env.TZ) ?? detectedTimezone;

  const spectrumId = cleanEnv(parsed.SPECTRUM_PROJECT_ID);
  const spectrumSecret = cleanEnv(parsed.SPECTRUM_PROJECT_SECRET);
  const photon: PhotonConfig | undefined =
    spectrumId && spectrumSecret
      ? {
          projectId: spectrumId,
          projectSecret: spectrumSecret,
          readReceipts: parseBoolEnv(parsed.PHOTON_READ_RECEIPTS, true),
          reactions: parseBoolEnv(parsed.PHOTON_REACTIONS, true),
          maxChunkChars: parsed.PHOTON_MAX_CHUNK_CHARS,
          nativeCommands: parsePhotonNativeCommands(parsed.PHOTON_NATIVE_COMMANDS),
          surfaceReactions: parseBoolEnv(parsed.PHOTON_SURFACE_REACTIONS, false),
        }
      : undefined;

  const telegramToken = cleanEnv(parsed.TELEGRAM_BOT_TOKEN);
  const discordToken = cleanEnv(parsed.DISCORD_BOT_TOKEN);
  const slackBot = cleanEnv(parsed.SLACK_BOT_TOKEN);
  const slackApp = cleanEnv(parsed.SLACK_APP_TOKEN);
  const feishuId = cleanEnv(parsed.FEISHU_APP_ID);
  const feishuSecret = cleanEnv(parsed.FEISHU_APP_SECRET);
  const dingId = cleanEnv(parsed.DINGTALK_CLIENT_ID);
  const dingSecret = cleanEnv(parsed.DINGTALK_CLIENT_SECRET);
  const onebotUrl = cleanEnv(parsed.ONEBOT_WS_URL);
  const wecomCorpId = cleanEnv(parsed.WECOM_CORP_ID);
  const wecomSecret = cleanEnv(parsed.WECOM_SECRET);
  const qqbotAppId = cleanEnv(parsed.QQBOT_APP_ID);
  const qqbotClientSecret = cleanEnv(parsed.QQBOT_CLIENT_SECRET);
  const weixinBotToken = cleanEnv(parsed.WEIXIN_BOT_TOKEN);
  const matrixHomeserverUrl = cleanEnv(parsed.MATRIX_HOMESERVER_URL);
  const matrixAccessToken = cleanEnv(parsed.MATRIX_ACCESS_TOKEN);
  const mattermostBaseUrl = cleanEnv(parsed.MATTERMOST_BASE_URL);
  const mattermostBotToken = cleanEnv(parsed.MATTERMOST_BOT_TOKEN);
  const lineChannelAccessToken = cleanEnv(parsed.LINE_CHANNEL_ACCESS_TOKEN);
  const lineChannelSecret = cleanEnv(parsed.LINE_CHANNEL_SECRET);
  const ircHost = cleanEnv(parsed.IRC_HOST);
  const whatsappAccessToken = cleanEnv(parsed.WHATSAPP_ACCESS_TOKEN);
  const whatsappPhoneNumberId = cleanEnv(parsed.WHATSAPP_PHONE_NUMBER_ID);
  const zulipSite = cleanEnv(parsed.ZULIP_SITE);
  const zulipBotEmail = cleanEnv(parsed.ZULIP_BOT_EMAIL);
  const zulipApiKey = cleanEnv(parsed.ZULIP_API_KEY);
  const rocketchatUrl = cleanEnv(parsed.ROCKETCHAT_URL);
  const rocketchatUserId = cleanEnv(parsed.ROCKETCHAT_USER_ID);
  const rocketchatAuthToken = cleanEnv(parsed.ROCKETCHAT_AUTH_TOKEN);
  const signalApiUrl = cleanEnv(parsed.SIGNAL_API_URL);
  const signalAccount = cleanEnv(parsed.SIGNAL_ACCOUNT);
  const teamsWebhookSecret = cleanEnv(parsed.TEAMS_WEBHOOK_SECRET) ?? "";
  const teamsAppId = cleanEnv(parsed.TEAMS_APP_ID) ?? "";
  const teamsAppPassword = cleanEnv(parsed.TEAMS_APP_PASSWORD) ?? "";
  const teamsIncomingWebhookUrl = cleanEnv(parsed.TEAMS_INCOMING_WEBHOOK_URL) ?? "";
  const teamsEnabled = Boolean(
    teamsWebhookSecret || (teamsAppId && teamsAppPassword) || teamsIncomingWebhookUrl,
  );
  const googlechatWebhookUrl = cleanEnv(parsed.GOOGLECHAT_WEBHOOK_URL) ?? "";
  const googlechatAccessToken = cleanEnv(parsed.GOOGLECHAT_ACCESS_TOKEN) ?? "";
  const googlechatVerificationToken = cleanEnv(parsed.GOOGLECHAT_VERIFICATION_TOKEN) ?? "";
  const googlechatAudience = cleanEnv(parsed.GOOGLECHAT_AUDIENCE);
  const googlechatJwksUrl = cleanEnv(parsed.GOOGLECHAT_JWKS_URL);
  const googlechatEnabled = Boolean(
    googlechatWebhookUrl ||
      googlechatAccessToken ||
      googlechatVerificationToken ||
      googlechatAudience,
  );

  if (onebotUrl && !/^wss?:\/\//i.test(onebotUrl)) {
    throw new Error("ONEBOT_WS_URL must start with ws:// or wss://");
  }

  const webhookTouched = [
    parsed.WEBHOOK_ENABLED,
    parsed.WEBHOOK_TOKEN,
    parsed.WEBHOOK_SECRET,
    parsed.WEBHOOK_CALLBACK_URL,
    parsed.WEBHOOK_FIXED_SENDER,
    parsed.WEBHOOK_ALLOWED_USERS,
  ].some((v) => cleanEnv(v) !== undefined);

  return {
    allowedSenders: parseAllowedSenders(parsed.ALLOWED_SENDERS),
    adminSenders: parseAllowedSenders(parsed.ADMIN_SENDERS),
    allowGroups: parseBoolEnv(parsed.ALLOW_GROUPS, false),
    groupMentionPatterns: parseListEnv(parsed.GROUP_MENTION_PATTERNS, [
      "@agy",
      "@antigravity",
    ]),
    agyBin: parsed.AGY_BIN,
    agyPassthroughEnv: parseListEnv(parsed.AGY_PASSTHROUGH_ENV, []),
    defaultCwd,
    channelDefaultCwds,
    approvalMode: parsed.APPROVAL_MODE,
    defaultBusyMode: parsed.DEFAULT_BUSY_MODE,
    streamIntermediateReplies: parseBoolEnv(parsed.STREAM_INTERMEDIATE_REPLIES, true),
    acpPassthroughCommands: parseAcpPassthroughCommands(parsed.ACP_PASSTHROUGH_COMMANDS),
    replySplitMode: parsed.REPLY_SPLIT_MODE,
    replySplitDelayMs: parsed.REPLY_SPLIT_DELAY_MS,
    replySplitMaxBubbles: parsed.REPLY_SPLIT_MAX_BUBBLES,
    promptFile,
    channelPromptFiles,
    userTimezone,
    promptDynamicHeader: parseBoolEnv(parsed.PROMPT_DYNAMIC_HEADER, true),
    promptCapabilityHints: parseBoolEnv(parsed.PROMPT_CAPABILITY_HINTS, true),
    outboundMediaAllowDirs: parsePathListEnv(parsed.OUTBOUND_MEDIA_ALLOW_DIRS),
    outboundMediaAllowBrain: parseBoolEnv(parsed.OUTBOUND_MEDIA_ALLOW_BRAIN, true),
    outboundMediaAllowTypes: parseOutboundMediaTypes(parsed.OUTBOUND_MEDIA_ALLOW_TYPES),
    outboundMediaAllowExtensions: parseOutboundMediaExtensions(
      parsed.OUTBOUND_MEDIA_ALLOW_EXTENSIONS,
    ),
    configWatchEnv: parseBoolEnv(parsed.CONFIG_WATCH_ENV, false),
    configWatchDebounceMs: parsed.CONFIG_WATCH_DEBOUNCE_MS,
    defaultModel: defaultModelSelection.value,
    defaultEffort: defaultEffortSelection.value,
    defaultModelInherit: defaultModelSelection.inherit || undefined,
    defaultEffortInherit: defaultEffortSelection.inherit || undefined,
    geminiApiKey: parsed.GEMINI_API_KEY || undefined,
    healthEnabled: parseBoolEnv(parsed.HEALTH_ENABLED, false),
    healthHost: parsed.HEALTH_HOST,
    healthPort: parsed.HEALTH_PORT,
    healthToken: cleanEnv(parsed.HEALTH_TOKEN),
    quotaWarnThreshold: parsed.QUOTA_WARN_THRESHOLD,
    progressSilenceMs: parsed.PROGRESS_SILENCE_MS,
    sessionStallTimeoutMs: parsed.SESSION_STALL_TIMEOUT_MS,
    toolProgressMode: parsed.TOOL_PROGRESS_MODE,
    toolProgressKeep: parseBoolEnv(parsed.TOOL_PROGRESS_KEEP, false),
    toolProgressEditIntervalMs: parsed.TOOL_PROGRESS_EDIT_INTERVAL_MS,
    turnMaxRetries: parsed.TURN_MAX_RETRIES,
    ingressDebounceMs: parsed.INGRESS_DEBOUNCE_MS,
    autoBootstrapChannelSession: parseBoolEnv(
      parsed.AUTO_BOOTSTRAP_CHANNEL_SESSION,
      true,
    ),
    dataDir,
    logDir: cleanEnv(parsed.LOG_DIR) ? path.resolve(cleanEnv(parsed.LOG_DIR)!) : undefined,
    logLevel: parsed.LOG_LEVEL,
    workspaceAliases: parseWorkspaceAliases(parsed.WORKSPACE_ALIASES),

    photon,
    telegram: telegramToken
      ? {
          botToken: telegramToken,
          allowedUsers: parseAllowedUsers(parsed.TELEGRAM_ALLOWED_USERS),
          pollTimeoutSec: parsed.TELEGRAM_POLL_TIMEOUT_SEC,
        }
      : undefined,
    discord: discordToken
      ? {
          botToken: discordToken,
          allowedUsers: parseAllowedUsers(parsed.DISCORD_ALLOWED_USERS),
          allowGuilds: parseBoolEnv(parsed.DISCORD_ALLOW_GUILDS, false),
          slashCommands: parseBoolEnv(parsed.DISCORD_SLASH_COMMANDS, true),
          commandGuildIds: (parsed.DISCORD_COMMAND_GUILD_IDS ?? "")
            .split(/[,;\s]+/)
            .map((id) => id.trim())
            .filter((id) => /^\d{5,25}$/.test(id)),
        }
      : undefined,
    slack:
      slackBot && slackApp
        ? {
            botToken: slackBot,
            appToken: slackApp,
            allowedUsers: parseAllowedUsers(parsed.SLACK_ALLOWED_USERS),
          }
        : undefined,
    feishu:
      feishuId && feishuSecret
        ? {
            appId: feishuId,
            appSecret: feishuSecret,
            domain: parsed.FEISHU_DOMAIN,
            allowedUsers: parseAllowedUsers(parsed.FEISHU_ALLOWED_USERS),
          }
        : undefined,
    dingtalk:
      dingId && dingSecret
        ? {
            clientId: dingId,
            clientSecret: dingSecret,
            allowedUsers: parseAllowedUsers(parsed.DINGTALK_ALLOWED_USERS),
          }
        : undefined,
    onebot: onebotUrl
      ? {
          wsUrl: onebotUrl,
          accessToken: cleanEnv(parsed.ONEBOT_ACCESS_TOKEN),
          selfId: cleanEnv(parsed.ONEBOT_SELF_ID),
          allowedUsers: parseAllowedUsers(parsed.ONEBOT_ALLOWED_USERS),
        }
      : undefined,
    webhook: webhookTouched
      ? (() => {
          const webhookHost = cleanEnv(parsed.WEBHOOK_HOST) ?? "127.0.0.1";
          const normalizedHost = webhookHost.trim().toLowerCase().replace(/^\[|\]$/g, "");
          const isLoopback =
            normalizedHost === "localhost" ||
            normalizedHost === "::1" ||
            /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalizedHost);
          return {
            enabled: parseBoolEnv(parsed.WEBHOOK_ENABLED, false),
            host: webhookHost,
            port: parsed.WEBHOOK_PORT,
            token: cleanEnv(parsed.WEBHOOK_TOKEN),
            secret: cleanEnv(parsed.WEBHOOK_SECRET),
            callbackUrl: cleanEnv(parsed.WEBHOOK_CALLBACK_URL),
            fixedSenderId: cleanEnv(parsed.WEBHOOK_FIXED_SENDER),
            // Enforce signed timestamp + delivery-id anti-replay by default whenever
            // the webhook listener is exposed beyond loopback.
            requireTimestamp: parseBoolEnv(parsed.WEBHOOK_REQUIRE_TIMESTAMP, !isLoopback),
            replayWindowSec: parsed.WEBHOOK_REPLAY_WINDOW_SEC,
            allowedUsers: parseAllowedUsers(parsed.WEBHOOK_ALLOWED_USERS),
          };
        })()
      : undefined,
    wecom:
      wecomCorpId && parsed.WECOM_AGENT_ID !== undefined && wecomSecret
        ? {
            corpId: wecomCorpId,
            agentId: parsed.WECOM_AGENT_ID,
            secret: wecomSecret,
            token: cleanEnv(parsed.WECOM_TOKEN),
            encodingAesKey: cleanEnv(parsed.WECOM_ENCODING_AES_KEY),
            host: cleanEnv(parsed.WECOM_HOST) ?? "127.0.0.1",
            port: parsed.WECOM_PORT,
            allowedUsers: parseAllowedUsers(parsed.WECOM_ALLOWED_USERS),
          }
        : undefined,
    qqbot:
      qqbotAppId && qqbotClientSecret
        ? {
            appId: qqbotAppId,
            clientSecret: qqbotClientSecret,
            sandbox: parseBoolEnv(parsed.QQBOT_SANDBOX, false),
            allowedUsers: parseAllowedUsers(parsed.QQBOT_ALLOWED_USERS),
          }
        : undefined,
    matrix:
      matrixHomeserverUrl && matrixAccessToken
        ? {
            homeserverUrl: matrixHomeserverUrl,
            accessToken: matrixAccessToken,
            userId: cleanEnv(parsed.MATRIX_USER_ID),
            allowedUsers: parseAllowedUsers(parsed.MATRIX_ALLOWED_USERS),
          }
        : undefined,
    mattermost:
      mattermostBaseUrl && mattermostBotToken
        ? {
            baseUrl: mattermostBaseUrl,
            botToken: mattermostBotToken,
            allowedUsers: parseAllowedUsers(parsed.MATTERMOST_ALLOWED_USERS),
          }
        : undefined,
    line:
      lineChannelAccessToken && lineChannelSecret
        ? {
            channelAccessToken: lineChannelAccessToken,
            channelSecret: lineChannelSecret,
            host: cleanEnv(parsed.LINE_HOST) ?? "127.0.0.1",
            port: parsed.LINE_PORT,
            allowedUsers: parseAllowedUsers(parsed.LINE_ALLOWED_USERS),
          }
        : undefined,
    irc: ircHost
      ? {
          host: ircHost,
          port: parsed.IRC_PORT,
          tls: parseBoolEnv(parsed.IRC_TLS, true),
          nick: cleanEnv(parsed.IRC_NICK) ?? "antigravity-bot",
          password: cleanEnv(parsed.IRC_PASSWORD),
          channels: parseListEnv(parsed.IRC_CHANNELS, []),
          allowedUsers: parseAllowedUsers(parsed.IRC_ALLOWED_USERS),
        }
      : undefined,
    whatsapp:
      whatsappAccessToken && whatsappPhoneNumberId
        ? {
            enabled: true,
            accessToken: whatsappAccessToken,
            phoneNumberId: whatsappPhoneNumberId,
            verifyToken: cleanEnv(parsed.WHATSAPP_VERIFY_TOKEN) ?? "",
            appSecret: cleanEnv(parsed.WHATSAPP_APP_SECRET) ?? "",
            apiVersion: cleanEnv(parsed.WHATSAPP_API_VERSION) ?? "v21.0",
            webhookHost: cleanEnv(parsed.WHATSAPP_WEBHOOK_HOST) ?? "127.0.0.1",
            webhookPort: parsed.WHATSAPP_WEBHOOK_PORT,
            webhookPath: cleanEnv(parsed.WHATSAPP_WEBHOOK_PATH) ?? "/whatsapp/webhook",
            allowedUsers: parseAllowedUsers(parsed.WHATSAPP_ALLOWED_USERS),
          }
        : undefined,
    zulip:
      zulipSite && zulipBotEmail && zulipApiKey
        ? {
            enabled: true,
            site: zulipSite,
            botEmail: zulipBotEmail,
            apiKey: zulipApiKey,
            streams: parseListEnv(parsed.ZULIP_STREAMS, []),
            requireMention: parseBoolEnv(parsed.ZULIP_REQUIRE_MENTION, true),
            allowedUsers: parseAllowedUsers(parsed.ZULIP_ALLOWED_USERS),
          }
        : undefined,
    rocketchat:
      rocketchatUrl && rocketchatUserId && rocketchatAuthToken
        ? {
            enabled: true,
            url: rocketchatUrl,
            userId: rocketchatUserId,
            authToken: rocketchatAuthToken,
            requireMention: parseBoolEnv(parsed.ROCKETCHAT_REQUIRE_MENTION, true),
            allowedUsers: parseAllowedUsers(parsed.ROCKETCHAT_ALLOWED_USERS),
          }
        : undefined,
    signal:
      signalApiUrl && signalAccount
        ? {
            enabled: true,
            apiUrl: signalApiUrl,
            account: signalAccount,
            pollIntervalMs: parsed.SIGNAL_POLL_INTERVAL_MS,
            allowedUsers: parseAllowedUsers(parsed.SIGNAL_ALLOWED_USERS),
          }
        : undefined,
    teams: teamsEnabled
      ? {
          enabled: true,
          webhookSecret: teamsWebhookSecret,
          appId: teamsAppId,
          appPassword: teamsAppPassword,
          tenantId: cleanEnv(parsed.TEAMS_TENANT_ID) ?? "botframework.com",
          incomingWebhookUrl: teamsIncomingWebhookUrl,
          webhookHost: cleanEnv(parsed.TEAMS_WEBHOOK_HOST) ?? "127.0.0.1",
          webhookPort: parsed.TEAMS_WEBHOOK_PORT,
          webhookPath: cleanEnv(parsed.TEAMS_WEBHOOK_PATH) ?? "/teams/messages",
          allowedUsers: parseAllowedUsers(parsed.TEAMS_ALLOWED_USERS),
        }
      : undefined,
    googlechat: googlechatEnabled
      ? {
          enabled: true,
          webhookUrl: googlechatWebhookUrl,
          accessToken: googlechatAccessToken,
          verificationToken: googlechatVerificationToken,
          audience: googlechatAudience,
          jwksUrl: googlechatJwksUrl,
          webhookHost: cleanEnv(parsed.GOOGLECHAT_WEBHOOK_HOST) ?? "127.0.0.1",
          webhookPort: parsed.GOOGLECHAT_WEBHOOK_PORT,
          webhookPath: cleanEnv(parsed.GOOGLECHAT_WEBHOOK_PATH) ?? "/googlechat/events",
          allowedUsers: parseAllowedUsers(parsed.GOOGLECHAT_ALLOWED_USERS),
        }
      : undefined,
    weixin: weixinBotToken
      ? {
          botToken: weixinBotToken,
          accountId: cleanEnv(parsed.WEIXIN_ACCOUNT_ID),
          baseUrl: (cleanEnv(parsed.WEIXIN_BASE_URL) ?? "https://ilinkai.weixin.qq.com").replace(/\/+$/, ""),
          cdnBaseUrl: (cleanEnv(parsed.WEIXIN_CDN_BASE_URL) ?? "https://novac2c.cdn.weixin.qq.com/c2c").replace(
            /\/+$/,
            "",
          ),
          channelVersion: cleanEnv(parsed.WEIXIN_CHANNEL_VERSION) ?? "2.4.10",
          allowedUsers: parseAllowedUsers(parsed.WEIXIN_ALLOWED_USERS),
        }
      : undefined,
  };
}
