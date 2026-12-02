import type { ReplySplitMode } from "../types.js";

/**
 * Named Tapback-style aliases accepted by `[[react:<token>]]`.
 * Values are the canonical emoji written to the outbound message.
 */
const REACTION_ALIASES = new Map<string, string>([
  ["love", "❤️"],
  ["heart", "❤️"],
  ["like", "👍"],
  ["thumbsup", "👍"],
  ["thumbs_up", "👍"],
  ["dislike", "👎"],
  ["thumbsdown", "👎"],
  ["thumbs_down", "👎"],
  ["laugh", "😂"],
  ["haha", "😂"],
  ["lol", "😂"],
  ["emphasize", "‼️"],
  ["exclaim", "‼️"],
  ["important", "‼️"],
  ["question", "❓"],
  ["ask", "❓"],
]);

const DIRECT_EMOJI_RE = /^[^\s\[\](){}<>`]{1,16}$/u;

/**
 * Resolve a `[[react:<token>]]` token into a canonical emoji.
 * Named aliases match case-insensitively; any short literal emoji string
 * (1-16 chars, no whitespace or brackets) is passed through as-is.
 */
export function resolveReactionToken(raw: string): string | undefined {
  const token = raw.trim();
  if (!token) {
    return undefined;
  }

  const aliased = REACTION_ALIASES.get(token.toLowerCase());
  if (aliased) {
    return aliased;
  }

  if (!DIRECT_EMOJI_RE.test(token) || !/[^\x00-\x7F]/.test(token)) {
    return undefined;
  }

  return token;
}

export interface ParsedOutboundDirectives {
  cleanText: string;
  silent: boolean;
  reaction?: string;
  effect?: string;
}

interface FenceRun {
  char: string;
  length: number;
}

function detectFenceRun(trimmedLine: string): FenceRun | undefined {
  const match = /^(`{3,}|~{3,})/.exec(trimmedLine);
  const run = match?.[1];
  if (!run) {
    return undefined;
  }
  return { char: run.slice(0, 1), length: run.length };
}

/**
 * Apply `transform` to the parts of a line outside inline backtick spans.
 * Code spans (matching runs of backticks) are preserved byte-for-byte.
 */
function mapOutsideInlineCode(
  line: string,
  transform: (segment: string) => string,
): string {
  const parts: string[] = [];
  let index = 0;
  let plainStart = 0;
  let codeRunLength = 0;

  while (index < line.length) {
    if (line[index] !== "`") {
      index += 1;
      continue;
    }

    let runEnd = index;
    while (runEnd < line.length && line[runEnd] === "`") {
      runEnd += 1;
    }
    const runLength = runEnd - index;

    if (codeRunLength === 0) {
      parts.push(transform(line.slice(plainStart, index)));
      codeRunLength = runLength;
      plainStart = index;
    } else if (runLength === codeRunLength) {
      parts.push(line.slice(plainStart, runEnd));
      codeRunLength = 0;
      plainStart = runEnd;
    }

    index = runEnd;
  }

  if (plainStart < line.length || parts.length === 0) {
    const tail = line.slice(plainStart);
    parts.push(codeRunLength === 0 ? transform(tail) : tail);
  }

  return parts.join("");
}

const SILENT_DIRECTIVE_RE = /[ \t]*\[\[silent\]\][ \t]*/gi;
const REACT_DIRECTIVE_RE = /[ \t]*\[\[react:([^\]\r\n]*)\]\][ \t]*/gi;
const EFFECT_DIRECTIVE_RE = /[ \t]*\[\[effect:([^\]\r\n]*)\]\][ \t]*/gi;
const EFFECT_NAME_RE = /^[a-z0-9._-]+$/i;

/**
 * Parse outbound control directives from agent text.
 *
 * Supported tokens (case-insensitive, only outside fenced code blocks and
 * inline backtick spans): `[[silent]]`, `[[react:<token>]]`, `[[effect:<name>]]`.
 * Recognized tokens are stripped from `cleanText`; directives written inside
 * code stay literal and never activate.
 */
export function parseOutboundDirectives(text: string): ParsedOutboundDirectives {
  let silent = false;
  let reaction: string | undefined;
  let effect: string | undefined;

  const spliceJoin = (match: string, segment: string, offset: number): string => {
    const before = offset > 0 ? segment[offset - 1] : undefined;
    const after =
      offset + match.length < segment.length ? segment[offset + match.length] : undefined;
    if (before !== undefined && after !== undefined && !/\s/.test(before) && !/\s/.test(after)) {
      return " ";
    }
    return "";
  };

  const applyDirectives = (segment: string): string => {
    let out = segment.replace(
      SILENT_DIRECTIVE_RE,
      (match: string, offset: number, whole: string) => {
        silent = true;
        return spliceJoin(match, whole, offset);
      },
    );

    out = out.replace(
      REACT_DIRECTIVE_RE,
      (match: string, token: string, offset: number, whole: string) => {
        const resolved = resolveReactionToken(token);
        if (resolved !== undefined) {
          reaction = resolved;
        }
        return spliceJoin(match, whole, offset);
      },
    );

    out = out.replace(
      EFFECT_DIRECTIVE_RE,
      (match: string, token: string, offset: number, whole: string) => {
        const normalized = token.trim().toLowerCase();
        if (EFFECT_NAME_RE.test(normalized)) {
          effect = normalized;
        }
        return spliceJoin(match, whole, offset);
      },
    );

    return out;
  };

  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const output: string[] = [];
  let fence: FenceRun | undefined;

  for (const line of lines) {
    const run = detectFenceRun(line.trim());

    if (fence) {
      output.push(line);
      if (run && run.char === fence.char && run.length >= fence.length) {
        fence = undefined;
      }
      continue;
    }

    if (run) {
      fence = run;
      output.push(line);
      continue;
    }

    output.push(mapOutsideInlineCode(line, applyDirectives));
  }

  const cleanText = output.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  const parsed: ParsedOutboundDirectives = { cleanText, silent };
  if (reaction !== undefined) {
    parsed.reaction = reaction;
  }
  if (effect !== undefined) {
    parsed.effect = effect;
  }
  return parsed;
}

const SPLIT_MARKER_RE = /\[\[split\]\]/gi;
const SPLIT_SENTINEL = "\u0000";

function splitOutsideInlineMarkers(line: string): string[] {
  if (!/\[\[split\]\]/i.test(line)) {
    return [line];
  }

  const mapped = mapOutsideInlineCode(line, (segment) =>
    segment.replace(SPLIT_MARKER_RE, SPLIT_SENTINEL),
  );
  if (!mapped.includes(SPLIT_SENTINEL)) {
    return [line];
  }

  return mapped.split(SPLIT_SENTINEL);
}

/**
 * Drop any split markers that survived the line scan, while leaving markers
 * inside fenced code blocks or inline backtick spans untouched.
 */
function stripResidualSplitMarkers(bubble: string): string {
  const output: string[] = [];
  let fence: FenceRun | undefined;

  for (const line of bubble.split("\n")) {
    const run = detectFenceRun(line.trim());

    if (fence) {
      output.push(line);
      if (run && run.char === fence.char && run.length >= fence.length) {
        fence = undefined;
      }
      continue;
    }

    if (run) {
      fence = run;
      output.push(line);
      continue;
    }

    output.push(
      mapOutsideInlineCode(line, (segment) => segment.replace(SPLIT_MARKER_RE, "")),
    );
  }

  return output.join("\n").trim();
}

/**
 * Split a reply into iMessage-style bubbles without ever cutting through
 * fenced code blocks (``` or ~~~) or inline code spans.
 *
 * - `marker`: splits on standalone `[[split]]` lines, standalone `---` rules,
 *   and inline `[[split]]` markers outside code.
 * - `paragraph`: all `marker` splits plus blank lines.
 *
 * When more than `maxBubbles` bubbles are produced, the tail bubbles are
 * merged into the final slot so no text is dropped.
 */
export function splitReplyBubbles(
  text: string,
  mode: ReplySplitMode,
  maxBubbles = 8,
): string[] {
  if (!text.trim()) {
    return [];
  }

  if (mode === "off" || maxBubbles <= 1) {
    return [text.trim()];
  }

  const bubbles: string[] = [];
  const current: string[] = [];

  const flush = (): void => {
    const joined = current.join("\n").trim();
    if (joined) {
      bubbles.push(joined);
    }
    current.length = 0;
  };

  let fence: FenceRun | undefined;

  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    const trimmed = line.trim();
    const run = detectFenceRun(trimmed);

    if (fence) {
      current.push(line);
      if (run && run.char === fence.char && run.length >= fence.length) {
        fence = undefined;
      }
      continue;
    }

    if (run) {
      fence = run;
      current.push(line);
      continue;
    }

    if (trimmed.toLowerCase() === "[[split]]" || /^-{3,}$/.test(trimmed)) {
      flush();
      continue;
    }

    if (mode === "paragraph" && trimmed === "") {
      flush();
      continue;
    }

    const pieces = splitOutsideInlineMarkers(line);
    if (pieces.length === 1) {
      current.push(line);
      continue;
    }

    for (let i = 0; i < pieces.length; i += 1) {
      if (i > 0) {
        flush();
      }
      const piece = pieces[i] ?? "";
      if (piece) {
        current.push(piece);
      }
    }
  }

  flush();

  if (bubbles.length > maxBubbles) {
    const head = bubbles.slice(0, maxBubbles - 1).map(stripResidualSplitMarkers);
    const tail = stripResidualSplitMarkers(
      bubbles.slice(maxBubbles - 1).join("\n\n"),
    );
    return [...head, tail];
  }

  return bubbles;
}
