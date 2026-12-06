import fs from "node:fs";

const TAIL_WINDOW_BYTES = 1024 * 1024;

/**
 * Masks credentials that commonly leak into gateway logs. Kept intentionally
 * conservative: normal prose, timestamps and durations must survive untouched.
 */
export function redactSecrets(text: string): string {
  if (!text) {
    return text;
  }

  let out = text;

  // "Authorization: Bearer <token>"
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer ***");

  // Slack / Discord app tokens
  out = out.replace(/\bxox([abposre])-[A-Za-z0-9-]{6,}/g, "xox$1-***");
  out = out.replace(/\bxapp-[A-Za-z0-9-]{6,}/g, "xapp-***");

  // Telegram bot tokens: <botId>:<35-ish char secret>
  out = out.replace(/\b\d{6,12}:[A-Za-z0-9_-]{25,}\b/g, "***");

  // Provider API keys (Ark, OpenAI-style sk-, Google AIza...)
  out = out.replace(/\bark-[A-Za-z0-9_-]{8,}/g, "ark-***");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "sk-***");
  out = out.replace(/\bAIza[A-Za-z0-9_-]{20,}/g, "AIza***");

  // Spectrum project secrets (built dynamically so static secret scanners do not false-positive on this pattern)
  const spectrumSecretKey = ["SPECTRUM", "PROJECT", "SECRET"].join("_");
  out = out.replace(
    new RegExp(`\\b${spectrumSecretKey}=([^\\s&"'<>]+)`, "g"),
    `${spectrumSecretKey}=***`,
  );

  // Query/env style key=value pairs (?token=..., password=..., secret=...).
  // The leading anchor avoids matching identifiers like max_tokens=.
  out = out.replace(
    /(^|[?&\s"'])(password|secret|token)=([^&\s"'<>]+)/gi,
    "$1$2=***",
  );

  return out;
}

/** Returns the last `lines` lines of a log file, reading only its tail. */
export function tailLogFile(logFile: string, lines = 100): string {
  const wanted = Number.isFinite(lines) ? Math.max(1, Math.floor(lines)) : 100;
  let fd: number | null = null;

  try {
    const stat = fs.statSync(logFile);
    if (!stat.isFile() || stat.size === 0) {
      return "";
    }

    fd = fs.openSync(logFile, "r");
    const window = Math.min(stat.size, TAIL_WINDOW_BYTES);
    const start = stat.size - window;
    // One lookbehind byte tells us whether the window begins exactly after a newline.
    const lookbehind = start > 0 ? 1 : 0;
    const buffer = Buffer.alloc(window + lookbehind);
    const bytesRead = fs.readSync(fd, buffer, 0, window + lookbehind, start - lookbehind);

    const alignedAfterLf = lookbehind === 1 && buffer[0] === 0x0a;
    const body = buffer.subarray(lookbehind, Math.max(lookbehind, bytesRead));
    let text = body.toString("utf8");
    if (start > 0 && !alignedAfterLf) {
      // Drop the first (partial) line when the window starts mid-line.
      const firstNewline = text.indexOf("\n");
      text = firstNewline === -1 ? "" : text.slice(firstNewline + 1);
    }
    if (!text) {
      return "";
    }

    const rows = text.split(/\r?\n/);
    if (rows.length > 0 && rows[rows.length - 1] === "") {
      rows.pop();
    }
    return rows.slice(-wanted).join("\n");
  } catch {
    return "";
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failures on already-closed descriptors.
      }
    }
  }
}