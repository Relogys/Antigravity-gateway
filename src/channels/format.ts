/**
 * Pure outbound-rendering helpers shared by channel adapters.
 *
 * The functions here never perform I/O; they only reshape Markdown into the
 * plain-text or Telegram-HTML forms each transport can display faithfully.
 */

const FENCE_LINE_RE = /^\s*(?:```|~~~)/;
const HORIZONTAL_RULE_RE = /^(?:[-*_]\s*){3,}$/;
const HEADING_RE = /^#{1,6}\s+(.+?)\s*#*\s*$/;
const FILE_LINK_RE = /\[([^\]]*)\]\((file:\/\/[^)\s]*)\)/g;
const LINE_FRAGMENT_RE = /#L(\d+)(?:-L?(\d+))?/;
const MARKDOWN_LINK_RE = /(?<!!)\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const INLINE_CODE_RE = /(`+)([^`\n]*?)\1/g;
const DOUBLE_UNDERSCORE_RE = /(?<![\w])__(?=\S)([^_\n]+?)__(?![\w])/g;
const SINGLE_ASTERISK_RE = /(?<![\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g;
const SINGLE_UNDERSCORE_RE = /(?<![\w])_(?=\S)([^_\n]*?\S)_(?![\w])/g;
const CODE_SENTINEL_RE = /\u0000(\d+)\u0000/g;
const LINK_SENTINEL_RE = /\u0001(\d+)\u0001/g;
const HTML_ESCAPE_RE = /[&<>]/g;

function splitCells(trimmedLine: string): string[] {
  return trimmedLine
    .slice(1, -1)
    .split("|")
    .map((cell) => cell.trim());
}

function isTableLine(trimmedLine: string): boolean {
  return (
    trimmedLine.startsWith("|") &&
    trimmedLine.endsWith("|") &&
    trimmedLine.length > 2
  );
}

function isSeparatorCell(cell: string): boolean {
  return /^:?-{2,}:?$/.test(cell);
}

function fileUrlBasename(url: string): string {
  const withoutFragment = url.split("#")[0] ?? url;
  const pathPart = withoutFragment.replace(/^file:\/\/\/?/i, "");
  let decoded = pathPart;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    // Keep the undecoded path when it contains malformed escapes.
  }
  const segments = decoded.split(/[\\/]/).filter(Boolean);
  return segments.at(-1) ?? decoded;
}

function inlineCodeFor(label: string, lineSpec: string): string {
  const trimmed = label.trim();
  const tickMatch = /^(`+)([\s\S]*?)\1$/.exec(trimmed);
  if (tickMatch) {
    const ticks = tickMatch[1]!;
    const inner = lineSpec ? `${tickMatch[2]}:${lineSpec}` : (tickMatch[2] ?? "");
    return `${ticks}${inner}${ticks}`;
  }
  const inner = lineSpec ? `${trimmed}:${lineSpec}` : trimmed;
  return `\`${inner}\``;
}

function replaceFileLinks(line: string): string {
  return line.replace(FILE_LINK_RE, (_match, rawLabel: string, url: string) => {
    const fragment = LINE_FRAGMENT_RE.exec(url);
    const lineSpec = fragment
      ? fragment[2]
        ? `${fragment[1]}-${fragment[2]}`
        : fragment[1]!
      : "";
    const label = rawLabel.trim() || fileUrlBasename(url);
    return inlineCodeFor(label, lineSpec);
  });
}

function splitLinesWithoutIdeFileLinks(text: string): string[] {
  const normalized = text.includes("\r\n") ? text.replace(/\r\n/g, "\n") : text;
  const lines = normalized.split("\n");
  if (!normalized.includes("file://")) {
    return lines;
  }
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (FENCE_LINE_RE.test(line.trim())) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && line.includes("file://")) {
      lines[i] = replaceFileLinks(line);
    }
  }
  return lines;
}

/**
 * Replace IDE `[label](file:///...#L10-L20)` links with concise inline code.
 * Content inside fenced code blocks is left byte-for-byte untouched.
 */
export function stripIdeFileLinks(text: string): string {
  if (!text) {
    return "";
  }
  if (!text.includes("file://")) {
    return text.includes("\r\n") ? text.replace(/\r\n/g, "\n") : text;
  }
  return splitLinesWithoutIdeFileLinks(text).join("\n");
}

function protectInlineCode(input: string): { text: string; spans: string[] } {
  const spans: string[] = [];
  const text = input.replace(INLINE_CODE_RE, (_match, _ticks, inner: string) => {
    spans.push(inner);
    return `\u0000${spans.length - 1}\u0000`;
  });
  return { text, spans };
}

const NON_WHITESPACE_RE = /\S/;

function replaceDelimitedEmphasis(
  input: string,
  delimiter: string,
  openTag: string,
  closeTag: string,
): string {
  const delimLen = delimiter.length;
  let openIdx = input.indexOf(delimiter);
  if (openIdx === -1) {
    return input;
  }

  let out = "";
  let pos = 0;

  while (openIdx !== -1 && openIdx + delimLen * 2 < input.length) {
    if (!NON_WHITESPACE_RE.test(input[openIdx + delimLen]!)) {
      openIdx = input.indexOf(delimiter, openIdx + delimLen);
      continue;
    }

    let searchFrom = openIdx + delimLen + 1;
    let closeIdx = -1;
    while (searchFrom < input.length) {
      const candidate = input.indexOf(delimiter, searchFrom);
      if (candidate === -1) {
        break;
      }
      if (NON_WHITESPACE_RE.test(input[candidate - 1]!)) {
        closeIdx = candidate;
        break;
      }
      searchFrom = candidate + 1;
    }

    if (closeIdx === -1) {
      // No valid closer exists anywhere in the remainder, so no later opener can close either.
      break;
    }

    out +=
      input.slice(pos, openIdx) +
      openTag +
      input.slice(openIdx + delimLen, closeIdx) +
      closeTag;
    pos = closeIdx + delimLen;
    openIdx = input.indexOf(delimiter, pos);
  }

  if (pos === 0) {
    return input;
  }
  return out + input.slice(pos);
}

function unwrapEmphasis(input: string): string {
  const hasAsterisk = input.includes("*");
  const hasUnderscore = input.includes("_");
  const hasTilde = input.includes("~");
  if (!hasAsterisk && !hasUnderscore && !hasTilde) {
    return input;
  }

  let text = input;
  if (hasAsterisk) {
    text = replaceDelimitedEmphasis(text, "**", "", "");
  }
  if (hasUnderscore && text.includes("__")) {
    // Intraword underscores (foo_bar_baz) are excluded by the word-boundary guards.
    text = text.replace(DOUBLE_UNDERSCORE_RE, "$1");
  }
  if (hasTilde) {
    text = replaceDelimitedEmphasis(text, "~~", "", "");
  }
  if (hasAsterisk && text.includes("*")) {
    text = text.replace(SINGLE_ASTERISK_RE, "$1");
  }
  if (hasUnderscore && text.includes("_")) {
    text = text.replace(SINGLE_UNDERSCORE_RE, "$1");
  }
  return text;
}

function formatInlineText(input: string): string {
  if (!input) {
    return "";
  }
  let text = input;
  let spans: string[] | null = null;
  if (text.includes("`")) {
    const protectedCode = protectInlineCode(text);
    text = protectedCode.text;
    if (protectedCode.spans.length > 0) {
      spans = protectedCode.spans;
    }
  }
  if (text.includes("](") && text.includes("[")) {
    text = text.replace(
      MARKDOWN_LINK_RE,
      (_match, label: string, url: string) =>
        label.trim() === url.trim() ? url : `${label} (${url})`,
    );
  }
  text = unwrapEmphasis(text);
  if (spans) {
    text = text.replace(CODE_SENTINEL_RE, (_match, idx: string) => spans[Number(idx)] ?? "");
  }
  return text;
}

function renderPlainTableRow(formattedHeaders: string[], cells: string[]): string[] {
  const formattedCells = cells.map(formatInlineText);
  if (formattedHeaders.length <= 2) {
    const pairs = formattedCells.map((value, idx) => {
      const header = formattedHeaders[idx];
      return header ? `${header}: ${value}` : value;
    });
    const compact = `• ${pairs.join(" | ")}`;
    if (compact.length <= 60) {
      return [compact];
    }
  }

  const lines = [`▸ ${formattedCells[0] ?? ""}`];
  for (let idx = 1; idx < formattedCells.length; idx += 1) {
    const header = formattedHeaders[idx];
    const value = formattedCells[idx] ?? "";
    lines.push(header ? `  • ${header}: ${value}` : `  • ${value}`);
  }
  return lines;
}

/**
 * Convert Markdown into crisp readable plain text for transports without rich
 * rendering, and as a fallback when rich Markdown rendering is rejected.
 */
export function stripMarkdownToReadableText(text: string): string {
  if (!text) {
    return "";
  }
  const lines = splitLinesWithoutIdeFileLinks(text);
  const out: string[] = [];
  let inFence = false;
  let tableHeaders: string[] | null = null;

  const pushBlank = (): void => {
    const last = out[out.length - 1];
    if (last !== undefined && last.trim() !== "") {
      out.push("");
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (FENCE_LINE_RE.test(trimmed)) {
      tableHeaders = null;
      if (inFence) {
        inFence = false;
        pushBlank();
      } else {
        pushBlank();
        inFence = true;
      }
      continue;
    }

    if (inFence) {
      out.push(line);
      continue;
    }

    if (!trimmed) {
      tableHeaders = null;
      out.push("");
      continue;
    }

    if (HORIZONTAL_RULE_RE.test(trimmed)) {
      tableHeaders = null;
      out.push("———");
      continue;
    }

    if (isTableLine(trimmed)) {
      const cells = splitCells(trimmed);
      const nextLine = (lines[i + 1] ?? "").trim();

      if (cells.every(isSeparatorCell)) {
        continue;
      }

      if (
        !tableHeaders &&
        isTableLine(nextLine) &&
        splitCells(nextLine).every(isSeparatorCell)
      ) {
        tableHeaders = cells.map((header) => (header ? formatInlineText(header) : ""));
        continue;
      }

      if (tableHeaders && tableHeaders.length === cells.length) {
        out.push(...renderPlainTableRow(tableHeaders, cells));
        continue;
      }

      out.push(`• ${cells.map(formatInlineText).join(" | ")}`);
      continue;
    }

    tableHeaders = null;

    const heading = HEADING_RE.exec(trimmed);
    if (heading?.[1]) {
      out.push(`【${formatInlineText(heading[1])}】`);
      continue;
    }

    if (/^>\s?/.test(trimmed)) {
      const quote = trimmed.replace(/^>\s?/, "");
      out.push(`│ ${formatInlineText(quote)}`);
      continue;
    }

    const bullet = line.match(/^(\s*)[-*+]\s+(\S.*)$/);
    if (bullet) {
      out.push(`${bullet[1] ?? ""}• ${formatInlineText(bullet[2]!)}`);
      continue;
    }

    out.push(formatInlineText(line));
  }

  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// --------------------------------------------------------------- Telegram HTML

function escapeHtml(text: string): string {
  if (!text.includes("&") && !text.includes("<") && !text.includes(">")) {
    return text;
  }
  return text.replace(HTML_ESCAPE_RE, (ch) =>
    ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : "&gt;",
  );
}

function escapeAttribute(text: string): string {
  return escapeHtml(text).replace(/"/g, "&quot;");
}

function sanitizeLanguage(lang: string): string {
  return lang.replace(/[^a-zA-Z0-9_+-]/g, "");
}

function renderEmphasis(escapedText: string): string {
  const hasAsterisk = escapedText.includes("*");
  const hasUnderscore = escapedText.includes("_");
  const hasTilde = escapedText.includes("~");
  if (!hasAsterisk && !hasUnderscore && !hasTilde) {
    return escapedText;
  }

  let text = escapedText;
  if (hasAsterisk) {
    text = replaceDelimitedEmphasis(text, "**", "<b>", "</b>");
  }
  if (hasUnderscore && text.includes("__")) {
    text = text.replace(DOUBLE_UNDERSCORE_RE, "<b>$1</b>");
  }
  if (hasTilde) {
    text = replaceDelimitedEmphasis(text, "~~", "<s>", "</s>");
  }
  if (hasAsterisk && text.includes("*")) {
    text = text.replace(SINGLE_ASTERISK_RE, "<i>$1</i>");
  }
  if (hasUnderscore && text.includes("_")) {
    text = text.replace(SINGLE_UNDERSCORE_RE, "<i>$1</i>");
  }
  return text;
}

const SAFE_LINK_SCHEME_RE = /^(?:https?:\/\/|mailto:|tg:\/\/)/i;

function renderTelegramInline(input: string): string {
  if (!input) {
    return "";
  }
  let text = input;
  let spans: string[] | null = null;
  if (text.includes("`")) {
    const protectedCode = protectInlineCode(text);
    text = protectedCode.text;
    if (protectedCode.spans.length > 0) {
      spans = protectedCode.spans;
    }
  }

  const restoreCode = (value: string): string =>
    spans
      ? value.replace(CODE_SENTINEL_RE, (_match, idx: string) => {
          const raw = escapeHtml(spans[Number(idx)] ?? "");
          return `<code>${raw}</code>`;
        })
      : value;

  let links: string[] | null = null;
  if (text.includes("](") && text.includes("[")) {
    const collectedLinks: string[] = [];
    text = text.replace(
      MARKDOWN_LINK_RE,
      (_match, label: string, url: string) => {
        if (!SAFE_LINK_SCHEME_RE.test(url)) {
          return `[${label}](${url})`;
        }
        const renderedLabel = restoreCode(renderEmphasis(escapeHtml(label)));
        collectedLinks.push(`<a href="${escapeAttribute(url)}">${renderedLabel}</a>`);
        return `\u0001${collectedLinks.length - 1}\u0001`;
      },
    );
    if (collectedLinks.length > 0) {
      links = collectedLinks;
    }
  }

  text = escapeHtml(text);
  text = renderEmphasis(text);
  if (spans) {
    text = restoreCode(text);
  }
  if (links) {
    text = text.replace(LINK_SENTINEL_RE, (_match, idx: string) => links[Number(idx)] ?? "");
  }
  return text;
}

function renderTelegramTableRow(formattedHeaders: string[], cells: string[]): string[] {
  const formattedCells = cells.map(renderTelegramInline);
  if (formattedHeaders.length <= 2) {
    const pairs = formattedCells.map((value, idx) => {
      const header = formattedHeaders[idx];
      return header ? `<b>${header}</b>: ${value}` : value;
    });
    const joined = pairs.join(" | ");
    if (joined.length + 2 <= 60) {
      return [`• ${joined}`];
    }
  }

  const lines = [`▸ <b>${formattedCells[0] ?? ""}</b>`];
  for (let idx = 1; idx < formattedCells.length; idx += 1) {
    const header = formattedHeaders[idx];
    const value = formattedCells[idx] ?? "";
    lines.push(header ? `  <b>${header}</b>: ${value}` : `  ${value}`);
  }
  return lines;
}

/**
 * Convert CommonMark/GFM into Telegram Bot API HTML (`parse_mode: "HTML"`).
 * Plain text is escaped before any markup is emitted so user content cannot
 * inject tags.
 */
export function markdownToTelegramHtml(text: string): string {
  if (!text) {
    return "";
  }
  const lines = splitLinesWithoutIdeFileLinks(text);
  const out: string[] = [];
  let inFence = false;
  let fenceLang = "";
  let fenceBody: string[] = [];
  let tableHeaders: string[] | null = null;
  let quoteLines: string[] | null = null;

  const flushQuote = (): void => {
    if (quoteLines) {
      out.push(`<blockquote>${quoteLines.join("\n")}</blockquote>`);
      quoteLines = null;
    }
  };

  const emitFence = (): void => {
    const body = escapeHtml(fenceBody.join("\n"));
    const lang = sanitizeLanguage(fenceLang);
    out.push(
      lang
        ? `<pre><code class="language-${escapeAttribute(lang)}">${body}</code></pre>`
        : `<pre>${body}</pre>`,
    );
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    const fence = /^(?:```|~~~)\s*([^\s]*)\s*$/.exec(trimmed);
    if (fence) {
      tableHeaders = null;
      flushQuote();
      if (inFence) {
        emitFence();
        inFence = false;
        fenceLang = "";
        fenceBody = [];
      } else {
        inFence = true;
        fenceLang = fence[1] ?? "";
        fenceBody = [];
      }
      continue;
    }

    if (inFence) {
      fenceBody.push(line);
      continue;
    }

    if (!trimmed) {
      tableHeaders = null;
      flushQuote();
      out.push("");
      continue;
    }

    if (/^>\s?/.test(trimmed)) {
      tableHeaders = null;
      const quote = line.replace(/^\s*>\s?/, "");
      if (!quoteLines) {
        quoteLines = [];
      }
      quoteLines.push(quote ? renderTelegramInline(quote) : "");
      continue;
    }

    flushQuote();

    if (HORIZONTAL_RULE_RE.test(trimmed)) {
      tableHeaders = null;
      out.push("———");
      continue;
    }

    if (isTableLine(trimmed)) {
      const cells = splitCells(trimmed);
      const nextLine = (lines[i + 1] ?? "").trim();

      if (cells.every(isSeparatorCell)) {
        continue;
      }

      if (
        !tableHeaders &&
        isTableLine(nextLine) &&
        splitCells(nextLine).every(isSeparatorCell)
      ) {
        tableHeaders = cells.map((header) => (header ? renderTelegramInline(header) : ""));
        continue;
      }

      if (tableHeaders && tableHeaders.length === cells.length) {
        out.push(...renderTelegramTableRow(tableHeaders, cells));
        continue;
      }

      out.push(`• ${cells.map(renderTelegramInline).join(" | ")}`);
      continue;
    }

    tableHeaders = null;

    const heading = HEADING_RE.exec(trimmed);
    if (heading?.[1]) {
      out.push(`<b>${renderTelegramInline(heading[1])}</b>`);
      continue;
    }

    const bullet = line.match(/^(\s*)[-*+]\s+(\S.*)$/);
    if (bullet) {
      out.push(`${bullet[1] ?? ""}• ${renderTelegramInline(bullet[2]!)}`);
      continue;
    }

    out.push(renderTelegramInline(line));
  }

  if (inFence) {
    emitFence();
  }
  flushQuote();

  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}