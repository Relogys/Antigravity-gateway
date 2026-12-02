import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripIdeFileLinks } from "../channels/format.js";
import { normalizeSenderId } from "../config.js";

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
 * folder, the agent brain folders (unless `allowBrain === false`), and any
 * extra roots supplied by configuration. Duplicates are removed.
 */
export function buildDefaultMediaAllowDirs(
  dataDir: string,
  extraDirs?: readonly string[],
  allowBrain?: boolean,
): string[] {
  const roots: string[] = [path.resolve(path.join(dataDir, "media"))];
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
 * Extract `MEDIA:<path>` directives from outbound agent text while blocking
 * sensitive secret paths (`.env`, `.ssh`, private keys, transcripts) and paths
 * outside the allowed roots.
 *
 * Leading `~/` and `~\` targets expand against the user home directory. When
 * `allowedRoot` and/or `extraAllowedRoots` are provided, a target must live
 * inside at least one of them; existing targets are additionally verified via
 * `realpath` so symlinks cannot escape the allowed roots.
 */
export function extractOutboundMedia(
  text: string,
  allowedRoot?: string,
  extraAllowedRoots?: readonly string[],
): { cleanText: string; mediaPaths: string[] } {
  if (!text) {
    return { cleanText: "", mediaPaths: [] };
  }

  const mediaPaths: string[] = [];
  const seen = new Set<string>();
  const baseDir = allowedRoot ? path.resolve(allowedRoot) : process.cwd();
  const allowedRoots = collectAllowedRoots(allowedRoot, extraAllowedRoots);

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
        return "";
      }

      if (
        allowedRoots.length > 0 &&
        !allowedRoots.some((root) => isWithinRoot(resolved, root))
      ) {
        return "";
      }

      if (fs.existsSync(resolved)) {
        let real = resolved;
        try {
          real = fs.realpathSync(resolved);
        } catch {
          real = resolved;
        }
        if (isSensitiveMediaPath(real)) {
          return "";
        }
        if (allowedRoots.length > 0 && !isWithinAnyRealRoot(real, allowedRoots)) {
          return "";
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

  return { cleanText, mediaPaths };
}
