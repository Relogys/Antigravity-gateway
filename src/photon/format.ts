import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripIdeFileLinks } from "../channels/format.js";
import { MAX_INLINE_MEDIA_BYTES, resolveInboundMediaDir } from "../channels/utils.js";
import { normalizeSenderId, type GatewayConfig } from "../config.js";
import type { OutboundMediaCategory } from "../types.js";

/** iOS Messages folds long bubbles behind a `>` chevron past this size. */
export const DEFAULT_PHOTON_MAX_CHUNK_CHARS = 1600;

const DEFAULT_MAX_MESSAGE_LENGTH = DEFAULT_PHOTON_MAX_CHUNK_CHARS;

const SENSITIVE_PATH_SEGMENTS = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".docker",
  ".system_generated",
]);

const SENSITIVE_BASENAMES = new Set([
  ".env",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "credentials.json",
  "transcript.jsonl",
  "transcript_full.jsonl",
]);

const SENSITIVE_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".kdbx",
]);

/**
 * Normalize an iMessage space/chat identifier into a canonical session key.
 * - Group chat GUIDs containing `;+;` are preserved (trimmed).
 * - DM GUIDs (`any;-;+15551234567`, `iMessage;-;user@example.com`, etc.) and bare
 *   handles are normalized to E.164 or lowercase email via `normalizeSenderId`.
 */
export function normalizeSpaceId(chatId: string): string {
  const trimmed = chatId.trim();
  if (!trimmed) {
    return "";
  }

  // Group chat GUIDs use `;+;` (e.g., `any;+;chat123456789`). Keep distinct from DMs.
  if (trimmed.includes(";+;")) {
    return trimmed;
  }

  return normalizeSenderId(trimmed) || trimmed;
}

/**
 * Lightly sanitize Markdown for iMessage rendering while preserving code blocks,
 * inline code, bold/italic emphasis, lists, and URLs.
 */
export function sanitizeForIMessage(text: string): string {
  if (!text) {
    return "";
  }

  const lines = stripIdeFileLinks(text).replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inFence = false;
  let tableHeaders: string[] | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (/^```|^~~~/.test(trimmed)) {
      tableHeaders = null;
      inFence = !inFence;
      out.push(line);
      continue;
    }

    if (inFence) {
      out.push(line);
      continue;
    }

    // Horizontal rules -> em-dash line
    if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) {
      tableHeaders = null;
      out.push("———");
      continue;
    }

    // Markdown table handling: header | separator | rows
    if (trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.includes("|")) {
      const cells = trimmed
        .slice(1, -1)
        .split("|")
        .map((c) => c.trim());

      const nextLine = (lines[i + 1] ?? "").trim();
      const isSeparator = cells.every((c) => /^:?-{2,}:?$/.test(c));

      if (isSeparator) {
        continue;
      }

      if (
        !tableHeaders &&
        nextLine.startsWith("|") &&
        nextLine
          .replace(/^\||\|$/g, "")
          .split("|")
          .every((c) => /^:?\s*-{2,}\s*:?$/.test(c.trim()))
      ) {
        tableHeaders = cells;
        continue;
      }

      if (tableHeaders && tableHeaders.length === cells.length) {
        const pairs = cells.map((cell, idx) => {
          const hdr = tableHeaders?.[idx];
          return hdr ? `${hdr}: ${cell}` : cell;
        });
        const compact = `• ${pairs.join(" | ")}`;
        // Two short columns stay on one scannable line; wide or 3+ column
        // comparisons become mobile-friendly cards.
        if (cells.length <= 2 && compact.length <= 60) {
          out.push(compact);
          continue;
        }
        out.push(`• **${cells[0] ?? ""}**`);
        for (let idx = 1; idx < cells.length; idx += 1) {
          const hdr = tableHeaders[idx];
          const value = cells[idx] ?? "";
          out.push(hdr ? `  ${hdr}: ${value}` : `  ${value}`);
        }
        continue;
      }

      out.push(`• ${cells.join(" | ")}`);
      continue;
    }

    tableHeaders = null;

    // Headings (`# Title`) -> bold line
    const headingMatch = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
    if (headingMatch?.[1]) {
      out.push(`**${headingMatch[1]}**`);
      continue;
    }

    out.push(line);
  }

  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

const BARE_URL_RE = /^https?:\/\/\S+$/i;

/**
 * Select the safest Spectrum content mode for an outbound text message:
 * - Bare single http(s) URL -> `"richlink"`
 * - Otherwise `"markdown"` when `preferMarkdown !== false`, else `"text"`.
 *   `@spectrum-ts/imessage` renders Markdown with embedded URLs into real
 *   Apple UTF-16 formatting ranges, so inline URLs no longer force plain text.
 */
export function chooseSendFormat(
  text: string,
  preferMarkdown = true,
): { mode: "text" | "markdown" | "richlink"; content: string } {
  const trimmed = text.trim();

  if (BARE_URL_RE.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return { mode: "richlink", content: trimmed };
      }
    } catch {
      // Fall through to text mode if URL parsing fails
    }
  }

  return {
    mode: preferMarkdown !== false ? "markdown" : "text",
    content: text,
  };
}

function findSplitIndex(slice: string): number {
  const minBound = Math.floor(slice.length * 0.4);

  const paraIdx = slice.lastIndexOf("\n\n");
  if (paraIdx >= minBound) {
    return paraIdx + 2;
  }

  const lineIdx = slice.lastIndexOf("\n");
  if (lineIdx >= minBound) {
    return lineIdx + 1;
  }

  const spaceIdx = slice.lastIndexOf(" ");
  if (spaceIdx >= minBound) {
    return spaceIdx + 1;
  }

  return slice.length;
}

/**
 * Split long outbound messages on clean paragraph/line/word boundaries and
 * prepend `[i/n]` markers when more than one chunk is produced.
 */
export function chunkMessage(
  text: string,
  maxLen: number = DEFAULT_MAX_MESSAGE_LENGTH,
): string[] {
  const limit = Math.max(20, Math.floor(maxLen));
  if (text.length <= limit) {
    return [text];
  }

  // Reserve room for `[99/99] ` prefix (up to 10 chars) while keeping body roomy.
  const prefixReserve = Math.min(10, Math.floor(limit * 0.35));
  const bodyLimit = Math.max(10, limit - prefixReserve);

  const rawChunks: string[] = [];
  let remaining = text;

  while (remaining.length > bodyLimit) {
    const candidate = remaining.slice(0, bodyLimit);
    let splitAt = findSplitIndex(candidate);
    if (splitAt <= 0) {
      splitAt = bodyLimit;
    }

    const head = remaining.slice(0, splitAt).trimEnd();
    if (head) {
      rawChunks.push(head);
    }
    remaining = remaining.slice(splitAt).trimStart();
  }

  if (remaining.length > 0) {
    rawChunks.push(remaining);
  }

  if (rawChunks.length <= 1) {
    return rawChunks.length === 1 ? rawChunks : [text];
  }

  const total = rawChunks.length;
  return rawChunks.map((chunk, idx) => `[${idx + 1}/${total}] ${chunk}`);
}

function isSensitiveMediaPath(resolvedPath: string): boolean {
  const normalized = resolvedPath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  const base = (segments.at(-1) ?? "").toLowerCase();

  if (base === ".env" || base.startsWith(".env.")) {
    return true;
  }
  if (SENSITIVE_BASENAMES.has(base)) {
    return true;
  }

  const ext = path.extname(base);
  if (SENSITIVE_EXTENSIONS.has(ext)) {
    return true;
  }

  for (const seg of segments) {
    if (SENSITIVE_PATH_SEGMENTS.has(seg.toLowerCase())) {
      return true;
    }
  }

  return false;
}

function isWithinRoot(candidatePath: string, allowedRoot: string): boolean {
  const resolvedCandidate = path.resolve(candidatePath);
  const resolvedRoot = path.resolve(allowedRoot);

  const normCandidate =
    process.platform === "win32"
      ? resolvedCandidate.toLowerCase()
      : resolvedCandidate;
  const normRoot =
    process.platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot;

  const rel = path.relative(normRoot, normCandidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

const MEDIA_DIRECTIVE_RE =
  /MEDIA:(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"'`<>]+))/gi;

function expandHomeDir(target: string): string {
  if (target.startsWith("~/") || target.startsWith("~\\")) {
    return path.join(os.homedir(), target.slice(2));
  }
  return target;
}

function collectAllowedRoots(
  allowedRoot?: string,
  extraAllowedRoots?: readonly string[],
): string[] {
  const roots: string[] = [];
  if (allowedRoot) {
    roots.push(path.resolve(allowedRoot));
  }
  for (const root of extraAllowedRoots ?? []) {
    const trimmed = root.trim();
    if (trimmed) {
      roots.push(path.resolve(trimmed));
    }
  }
  return roots;
}

function isWithinAnyRealRoot(candidate: string, roots: readonly string[]): boolean {
  return roots.some((root) => {
    let realRoot = root;
    try {
      if (fs.existsSync(root)) {
        realRoot = fs.realpathSync(root);
      }
    } catch {
      realRoot = root;
    }
    return isWithinRoot(candidate, realRoot);
  });
}

/**
 * Default directories the gateway may send media from: the gateway media
 * folder, the inbound media cache, the agent brain folders (unless
 * `allowBrain === false`), and any extra configured roots. Duplicates are removed.
 */
export function buildDefaultMediaAllowDirs(
  dataDir: string,
  extraDirs?: readonly string[],
  allowBrain?: boolean,
): string[] {
  const roots = [path.resolve(dataDir, "media"), resolveInboundMediaDir(dataDir)];
  if (allowBrain !== false) {
    roots.push(path.resolve(path.join(os.homedir(), ".gemini", "antigravity", "brain")));
    roots.push(
      path.resolve(path.join(os.homedir(), ".gemini", "antigravity-cli", "brain")),
    );
  }
  for (const dir of extraDirs ?? []) {
    const trimmed = dir.trim();
    if (trimmed) {
      roots.push(path.resolve(trimmed));
    }
  }

  const seen = new Set<string>();
  const result: string[] = [];
  for (const root of roots) {
    const key = process.platform === "win32" ? root.toLowerCase() : root;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(root);
    }
  }
  return result;
}

/**
 * Built-in safe extensions per outbound media category. Anything outside this
 * map (`.ts`, `.js`, `.json`, `.db`, `.sh`, `.exe`, ...) is blocked unless the
 * operator opts in explicitly via `OUTBOUND_MEDIA_ALLOW_EXTENSIONS` or `*`.
 */
export const DEFAULT_MEDIA_EXTENSIONS: Readonly<
  Record<OutboundMediaCategory, readonly string[]>
> = {
  image: [".jpg", ".jpeg", ".png", ".gif", ".webp", ".heic", ".heif", ".bmp", ".avif", ".tif", ".tiff"],
  audio: [".mp3", ".wav", ".ogg", ".opus", ".aac", ".flac", ".m4a"],
  voice: [".m4a", ".ogg", ".opus", ".amr"],
  video: [".mp4", ".mov", ".webm", ".m4v", ".mkv"],
  file: [
    ".pdf",
    ".txt",
    ".md",
    ".csv",
    ".tsv",
    ".rtf",
    ".doc",
    ".docx",
    ".xls",
    ".xlsx",
    ".ppt",
    ".pptx",
    ".zip",
    ".tar",
    ".gz",
  ],
};

export interface OutboundMediaPolicy {
  /** Categories both the channel and configuration allow (`[]` = media disabled). */
  readonly allowedCategories: readonly OutboundMediaCategory[];
  /** Explicit extension allowlist; `["*"]` accepts any extension. */
  readonly allowedExtensions?: readonly string[];
  /**
   * Extensions the channel renders as a voice bubble rather than a plain audio
   * file. They are only sent when `voice` itself is allowed, since the bubble is
   * a different outbound form from an audio attachment.
   */
  readonly voiceExtensions?: readonly string[];
  /** Maximum allowed local file size in bytes (defaults to `MAX_INLINE_MEDIA_BYTES`, 20 MiB). */
  readonly maxFileBytes?: number;
}

/** Intersect channel-declared categories with `OUTBOUND_MEDIA_ALLOW_TYPES`. */
export function getEffectiveOutboundMediaCategories(
  channelCategories: readonly OutboundMediaCategory[],
  config: Pick<GatewayConfig, "outboundMediaAllowTypes" | "outboundMediaAllowExtensions">,
): OutboundMediaCategory[] {
  if (channelCategories.length === 0) {
    return [];
  }
  const configured = config.outboundMediaAllowTypes;
  if (!configured) {
    return [...channelCategories];
  }
  return channelCategories.filter((category) => configured.includes(category));
}

/** Build a policy row from resolved channel capabilities plus live config. */
export function buildOutboundMediaPolicy(
  capabilities: {
    readonly outboundMedia: readonly OutboundMediaCategory[];
    readonly voiceExtensions?: readonly string[];
    readonly maxFileBytes?: number;
  },
  config: Pick<GatewayConfig, "outboundMediaAllowTypes" | "outboundMediaAllowExtensions">,
): OutboundMediaPolicy {
  return {
    allowedCategories: getEffectiveOutboundMediaCategories(
      capabilities.outboundMedia,
      config,
    ),
    allowedExtensions: config.outboundMediaAllowExtensions,
    voiceExtensions: capabilities.voiceExtensions,
    maxFileBytes: capabilities.maxFileBytes ?? MAX_INLINE_MEDIA_BYTES,
  };
}

/**
 * The outbound form a file takes on a channel. For passive files this is the
 * extension's category; Photon additionally turns `.m4a`/`.caf` into a voice
 * bubble, so the decision is made on what is actually sent rather than on
 * which categories happen to share an extension.
 */
export interface OutboundMediaTarget {
  /** Effective output kind; `other` is any extension no category claims. */
  readonly category: OutboundMediaCategory | "other";
  /** Multiple categories claim this extension (e.g. `.m4a` in audio and voice). */
  readonly ambiguous: boolean;
}

function categoriesForExtension(ext: string): OutboundMediaCategory[] {
  const matches: OutboundMediaCategory[] = [];
  for (const [category, extensions] of Object.entries(DEFAULT_MEDIA_EXTENSIONS) as [
    OutboundMediaCategory,
    readonly string[],
  ][]) {
    if (extensions.includes(ext)) {
      matches.push(category);
    }
  }
  return matches;
}

/**
 * Resolve the effective output kind for `filePath`.
 *
 * An extension listed under several categories is only unambiguous when every
 * category that claims it can express it the same way. `audio` and `voice`
 * share `.m4a`/`.ogg`/`.opus`, and channels that render voice bubbles (Photon
 * does for `.m4a`/`.caf`) put the file in a different attachment form than a
 * plain audio file, so those are reported as `ambiguous` and the caller must
 * require every claiming category to be permitted.
 */
export function resolveOutboundMediaTarget(
  filePath: string,
  policy?: Pick<OutboundMediaPolicy, "voiceExtensions">,
): OutboundMediaTarget {
  const ext = path.extname(path.resolve(expandHomeDir(filePath))).toLowerCase();
  const categories = categoriesForExtension(ext);
  // A channel that renders this extension as a voice bubble makes the output
  // form `voice` regardless of which other category also claims it. This also
  // covers a voice extension no category table lists (`.caf`).
  if (policy?.voiceExtensions?.includes(ext)) {
    return { category: "voice", ambiguous: false };
  }
  if (categories.length === 0) {
    return { category: "other", ambiguous: false };
  }
  return { category: categories[0]!, ambiguous: categories.length > 1 };
}

/**
 * Decide whether an outbound media file may be attached under `policy`.
 * Sensitive paths (`.env`, `.ssh`, keys, credentials, transcripts) are always
 * rejected first, even with `*`. Without a policy the check is permissive
 * (legacy behaviour; sensitive-path screening still happens during extraction).
 */
export function isAllowedOutboundMediaExtension(
  filePath: string,
  policy?: OutboundMediaPolicy,
): { allowed: boolean; reason?: string } {
  const resolved = path.resolve(expandHomeDir(filePath));
  if (isSensitiveMediaPath(resolved)) {
    return { allowed: false, reason: "sensitive_path" };
  }
  if (!policy) {
    return { allowed: true };
  }
  if (policy.allowedCategories.length === 0) {
    return { allowed: false, reason: "channel_unsupported" };
  }

  const ext = path.extname(resolved).toLowerCase();
  const configured = policy.allowedExtensions;
  const wildcard = configured?.includes("*") === true;
  if (configured && !wildcard && !configured.includes(ext)) {
    return { allowed: false, reason: "extension_not_allowed" };
  }

  // Category compatibility always applies: an extension override may widen
  // *which* files of an allowed category go out, never which categories are
  // allowed. An extension no category claims (`.ts`, `.json`, `.db`) counts as
  // `file`, so `OUTBOUND_MEDIA_ALLOW_TYPES=image` still blocks it under `*`.
  // Without `*` and without an explicit listing, such extensions stay blocked.
  //
  // The check follows the *effective* output form. An extension several
  // categories share (`.m4a` is both `audio` and `voice`) must satisfy all of
  // them, and an extension the channel renders as a voice bubble is `voice`
  // outright — otherwise `OUTBOUND_MEDIA_ALLOW_TYPES=audio` would still emit a
  // voice message.
  const target = resolveOutboundMediaTarget(resolved, policy);
  if (target.category !== "other") {
    const permitted = target.ambiguous
      ? categoriesForExtension(ext).every((category) =>
          policy.allowedCategories.includes(category),
        )
      : policy.allowedCategories.includes(target.category);
    return permitted
      ? { allowed: true }
      : { allowed: false, reason: "category_not_allowed" };
  }
  if (!configured) {
    return { allowed: false, reason: "unsafe_extension" };
  }
  return policy.allowedCategories.includes("file")
    ? { allowed: true }
    : { allowed: false, reason: "category_not_allowed" };
}

export interface OutboundMediaExtractionResult {
  cleanText: string;
  mediaPaths: string[];
  blockedCount: number;
  blockedReasons: string[];
}

/**
 * Extract `MEDIA:<path>` directives from outbound agent text while blocking
 * sensitive secret paths (`.env`, `.ssh`, private keys, transcripts) and paths
 * outside the allowed roots. When `policy` is supplied, the file type must also
 * be permitted by the channel + configuration media policy.
 *
 * Leading `~/` and `~\` targets expand against the user home directory. When
 * `allowedRoot` and/or `extraAllowedRoots` are provided, a target must live
 * inside at least one of them; existing targets are additionally verified via
 * `realpath` so symlinks cannot escape the allowed roots. Every directive is
 * stripped from `cleanText` whether or not it was accepted; blocked directives
 * increment `blockedCount` and add a sanitized reason (never the raw path).
 */
export function extractOutboundMedia(
  text: string,
  allowedRoot?: string,
  extraAllowedRoots?: readonly string[],
  policy?: OutboundMediaPolicy,
): OutboundMediaExtractionResult {
  if (!text) {
    return { cleanText: "", mediaPaths: [], blockedCount: 0, blockedReasons: [] };
  }

  const mediaPaths: string[] = [];
  const seen = new Set<string>();
  const blockedReasons = new Set<string>();
  let blockedCount = 0;
  const baseDir = allowedRoot ? path.resolve(allowedRoot) : process.cwd();
  const allowedRoots = collectAllowedRoots(allowedRoot, extraAllowedRoots);
  const block = (reason: string): string => {
    blockedCount += 1;
    blockedReasons.add(reason);
    return "";
  };

  const stripped = text.replace(
    MEDIA_DIRECTIVE_RE,
    (_full, doubleQuoted?: string, singleQuoted?: string, bare?: string) => {
      const rawTarget = (doubleQuoted ?? singleQuoted ?? bare ?? "").trim();
      if (!rawTarget) {
        return "";
      }

      const expanded = expandHomeDir(rawTarget);
      const resolved = path.isAbsolute(expanded)
        ? path.resolve(expanded)
        : path.resolve(baseDir, expanded);

      if (isSensitiveMediaPath(resolved)) {
        return block("sensitive_path");
      }

      if (
        allowedRoots.length > 0 &&
        !allowedRoots.some((root) => isWithinRoot(resolved, root))
      ) {
        return block("outside_allowed_roots");
      }

      if (fs.existsSync(resolved)) {
        let real = resolved;
        try {
          real = fs.realpathSync(resolved);
        } catch {
          real = resolved;
        }
        if (isSensitiveMediaPath(real)) {
          return block("sensitive_path");
        }
        if (allowedRoots.length > 0 && !isWithinAnyRealRoot(real, allowedRoots)) {
          return block("outside_allowed_roots");
        }
      }

      if (policy) {
        const verdict = isAllowedOutboundMediaExtension(resolved, policy);
        if (!verdict.allowed) {
          return block(verdict.reason ?? "extension_not_allowed");
        }
      }

      if (!seen.has(resolved)) {
        seen.add(resolved);
        mediaPaths.push(resolved);
      }

      return "";
    },
  );

  const cleanText = stripped
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return {
    cleanText,
    mediaPaths,
    blockedCount,
    blockedReasons: [...blockedReasons],
  };
}

async function resolveTargetRealpath(
  resolved: string,
): Promise<{ exists: boolean; realPath: string; size?: number }> {
  try {
    const realPath = await fs.promises.realpath(resolved);
    let size: number | undefined;
    try {
      const st = await fs.promises.stat(realPath);
      if (st.isFile()) {
        size = st.size;
      }
    } catch {
      // Leave size undefined if stat fails; channel adapters enforce size on open.
    }
    return { exists: true, realPath, size };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { exists: false, realPath: resolved };
    }
    return { exists: true, realPath: resolved };
  }
}

/**
 * Asynchronous variant of `extractOutboundMedia` that resolves target and
 * allowed-root realpaths off the event loop via `fs.promises.realpath`.
 * Each root in `allowedRoots` is resolved at most once per call and only when
 * at least one lexically valid target exists on disk.
 */
export async function extractOutboundMediaAsync(
  text: string,
  allowedRoot?: string,
  extraAllowedRoots?: readonly string[],
  policy?: OutboundMediaPolicy,
): Promise<OutboundMediaExtractionResult> {
  if (!text) {
    return { cleanText: "", mediaPaths: [], blockedCount: 0, blockedReasons: [] };
  }

  const rawTargets: string[] = [];
  const stripped = text.replace(
    MEDIA_DIRECTIVE_RE,
    (_full, doubleQuoted?: string, singleQuoted?: string, bare?: string) => {
      const rawTarget = (doubleQuoted ?? singleQuoted ?? bare ?? "").trim();
      if (rawTarget) {
        rawTargets.push(rawTarget);
      }
      return "";
    },
  );

  const cleanText = stripped
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (rawTargets.length === 0) {
    return { cleanText, mediaPaths: [], blockedCount: 0, blockedReasons: [] };
  }

  const baseDir = allowedRoot ? path.resolve(allowedRoot) : process.cwd();
  const allowedRoots = collectAllowedRoots(allowedRoot, extraAllowedRoots);

  type DirectiveEntry =
    | { readonly kind: "blocked"; readonly reason: string }
    | { readonly kind: "candidate"; readonly resolved: string };

  const entries: DirectiveEntry[] = [];
  const candidateRealpathPromises = new Map<
    string,
    Promise<{ exists: boolean; realPath: string; size?: number }>
  >();

  for (const rawTarget of rawTargets) {
    const expanded = expandHomeDir(rawTarget);
    const resolved = path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(baseDir, expanded);

    if (isSensitiveMediaPath(resolved)) {
      entries.push({ kind: "blocked", reason: "sensitive_path" });
      continue;
    }

    if (
      allowedRoots.length > 0 &&
      !allowedRoots.some((root) => isWithinRoot(resolved, root))
    ) {
      entries.push({ kind: "blocked", reason: "outside_allowed_roots" });
      continue;
    }

    entries.push({ kind: "candidate", resolved });
    if (!candidateRealpathPromises.has(resolved)) {
      candidateRealpathPromises.set(resolved, resolveTargetRealpath(resolved));
    }
  }

  const resolvedTargets = new Map<string, { exists: boolean; realPath: string; size?: number }>();
  if (candidateRealpathPromises.size > 0) {
    const resolvedList = await Promise.all(
      [...candidateRealpathPromises.entries()].map(async ([target, promise]) => [
        target,
        await promise,
      ] as const),
    );
    for (const [target, info] of resolvedList) {
      resolvedTargets.set(target, info);
    }
  }

  let hasExistingTarget = false;
  for (const info of resolvedTargets.values()) {
    if (info.exists) {
      hasExistingTarget = true;
      break;
    }
  }

  const realAllowedRoots =
    allowedRoots.length > 0 && hasExistingTarget
      ? await Promise.all(
          allowedRoots.map(async (root) => {
            try {
              return await fs.promises.realpath(root);
            } catch {
              return root;
            }
          }),
        )
      : [];

  const mediaPaths: string[] = [];
  const seen = new Set<string>();
  const blockedReasons = new Set<string>();
  let blockedCount = 0;
  const block = (reason: string): void => {
    blockedCount += 1;
    blockedReasons.add(reason);
  };

  const maxFileBytes = policy?.maxFileBytes ?? MAX_INLINE_MEDIA_BYTES;

  for (const entry of entries) {
    if (entry.kind === "blocked") {
      block(entry.reason);
      continue;
    }

    const { resolved } = entry;
    const info = resolvedTargets.get(resolved);
    if (info?.exists) {
      if (isSensitiveMediaPath(info.realPath)) {
        block("sensitive_path");
        continue;
      }
      if (
        allowedRoots.length > 0 &&
        !realAllowedRoots.some((realRoot) => isWithinRoot(info.realPath, realRoot))
      ) {
        block("outside_allowed_roots");
        continue;
      }
    }

    if (policy) {
      const verdict = isAllowedOutboundMediaExtension(resolved, policy);
      if (!verdict.allowed) {
        block(verdict.reason ?? "extension_not_allowed");
        continue;
      }
    }

    if (info?.exists && info.size !== undefined && info.size > maxFileBytes) {
      block("file_too_large");
      continue;
    }

    if (!seen.has(resolved)) {
      seen.add(resolved);
      mediaPaths.push(resolved);
    }
  }

  return {
    cleanText,
    mediaPaths,
    blockedCount,
    blockedReasons: [...blockedReasons],
  };
}
