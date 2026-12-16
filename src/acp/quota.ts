import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  QuotaBucket,
  QuotaGroup,
  QuotaSummary,
  SessionContextUsage,
} from "../types.js";

const execFileAsync = promisify(execFile);

interface RawUsageBucket {
  id?: string;
  name?: string;
  description?: string;
  window?: string;
  remaining_fraction?: number;
  reset_time?: string;
}

interface RawUsageGroup {
  name?: string;
  description?: string;
  buckets?: RawUsageBucket[];
}

interface RawUsageEnvelope {
  status?: string;
  error?: string;
  response?: string;
  command?: {
    name?: string;
    data?: {
      groups?: RawUsageGroup[];
    };
  };
}

const quotaCache = new Map<string, QuotaSummary>();
const inFlightQuotaFetches = new Map<string, Promise<QuotaSummary>>();
let quotaCacheEpoch = 0;

export function clearQuotaCache(): void {
  quotaCacheEpoch += 1;
  quotaCache.clear();
  inFlightQuotaFetches.clear();
}

function normalizeBuckets(rawBuckets: RawUsageBucket[] | undefined): QuotaBucket[] {
  if (!Array.isArray(rawBuckets)) {
    return [];
  }
  return rawBuckets
    .filter((b): b is RawUsageBucket => Boolean(b && typeof b === "object"))
    .map((b) => {
      const fraction =
        typeof b.remaining_fraction === "number" && Number.isFinite(b.remaining_fraction)
          ? Math.max(0, Math.min(1, b.remaining_fraction))
          : 0;
      return {
        id: b.id ?? "",
        name: b.name ?? b.id ?? "Unknown",
        window: b.window ?? "",
        remainingFraction: fraction,
        remainingPercent: Math.round(fraction * 100),
        resetTime: b.reset_time ?? "",
        description: b.description,
      };
    });
}

export function parseUsageJson(rawStdout: string, fetchedAt = Date.now()): QuotaSummary {
  const trimmed = rawStdout.trim();
  if (!trimmed) {
    return {
      available: false,
      fetchedAt,
      groups: [],
      error: "Empty output from agy /usage",
    };
  }

  let parsed: RawUsageEnvelope;
  try {
    parsed = JSON.parse(trimmed) as RawUsageEnvelope;
  } catch (err) {
    return {
      available: false,
      fetchedAt,
      groups: [],
      error: `Failed to parse agy /usage JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (parsed.status && parsed.status !== "SUCCESS") {
    return {
      available: false,
      fetchedAt,
      groups: [],
      rawText: parsed.response,
      error: parsed.error || `agy /usage returned status ${parsed.status}`,
    };
  }

  const rawGroups = parsed.command?.data?.groups;
  if (!Array.isArray(rawGroups)) {
    return {
      available: false,
      fetchedAt,
      groups: [],
      rawText: parsed.response,
      error: "No quota groups returned (likely API key mode)",
    };
  }

  const groups: QuotaGroup[] = rawGroups.map((g) => ({
    name: g.name ?? "Models",
    description: g.description,
    buckets: normalizeBuckets(g.buckets),
  }));

  // Prefer the Gemini Models group for headline 5h / weekly numbers, falling back to first group
  const primaryGroup =
    groups.find((g) => g.name.toLowerCase().includes("gemini")) ?? groups[0];
  const fiveHour = primaryGroup?.buckets.find((b) => b.window === "5h");
  const weekly = primaryGroup?.buckets.find((b) => b.window === "weekly");

  return {
    available: true,
    fetchedAt,
    groups,
    fiveHourRemainingPercent: fiveHour?.remainingPercent,
    fiveHourResetTime: fiveHour?.resetTime,
    weeklyRemainingPercent: weekly?.remainingPercent,
    weeklyResetTime: weekly?.resetTime,
    rawText: parsed.response,
  };
}

export async function fetchAgyQuota(
  agyBin: string,
  options: {
    env?: NodeJS.ProcessEnv;
    forceRefresh?: boolean;
    cacheTtlMs?: number;
  } = {},
): Promise<QuotaSummary> {
  const cacheTtlMs = options.cacheTtlMs ?? 60_000;
  const env = options.env ?? process.env;
  const cacheKey = `${agyBin}::${env.GEMINI_API_KEY ? "apikey" : "oauth"}`;

  if (!options.forceRefresh) {
    if (cacheTtlMs > 0) {
      const cached = quotaCache.get(cacheKey);
      if (cached && Date.now() - cached.fetchedAt < cacheTtlMs) {
        return cached;
      }
    }
    const inFlight = inFlightQuotaFetches.get(cacheKey);
    if (inFlight) {
      return inFlight;
    }
  }

  const fetchEpoch = quotaCacheEpoch;
  const cacheIfCurrent = (summary: QuotaSummary): QuotaSummary => {
    if (fetchEpoch === quotaCacheEpoch) {
      quotaCache.set(cacheKey, summary);
    }
    return summary;
  };

  let fetchPromise: Promise<QuotaSummary> | undefined;
  fetchPromise = (async () => {
    try {
      const { stdout } = await execFileAsync(
        agyBin,
        ["-p", "/usage", "--output-format", "json"],
        {
          env,
          timeout: 15_000,
          windowsHide: true,
          maxBuffer: 1024 * 1024,
        },
      );
      return cacheIfCurrent(parseUsageJson(stdout));
    } catch (err) {
      const execErr = err as Error & { code?: number | string; stdout?: string; stderr?: string };
      // agy -p /usage exits with code 2 when authenticated via GEMINI_API_KEY
      if (execErr.stdout && execErr.stdout.trim().startsWith("{")) {
        return cacheIfCurrent(parseUsageJson(execErr.stdout));
      }
      const reason =
        execErr.code === 2
          ? "Quota tracking unavailable (GEMINI_API_KEY mode)"
          : execErr.stderr?.trim() || execErr.message || "Failed to query agy /usage";
      const summary: QuotaSummary = {
        available: false,
        fetchedAt: Date.now(),
        groups: [],
        error: reason,
      };
      return cacheIfCurrent(summary);
    } finally {
      if (inFlightQuotaFetches.get(cacheKey) === fetchPromise) {
        inFlightQuotaFetches.delete(cacheKey);
      }
    }
  })();

  if (!options.forceRefresh) {
    inFlightQuotaFetches.set(cacheKey, fetchPromise);
  }

  return fetchPromise;
}

function formatResetHint(resetTime: string): string {
  if (!resetTime || resetTime.startsWith("1970-01-01")) {
    return "full";
  }
  const ms = Date.parse(resetTime);
  if (!Number.isFinite(ms)) {
    return resetTime;
  }
  const diffMs = ms - Date.now();
  if (diffMs <= 0) {
    return "resetting now";
  }
  const totalMinutes = Math.round(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const mins = totalMinutes % 60;
  if (days > 0) {
    return `resets in ${days}d ${hours}h`;
  }
  if (hours > 0) {
    return `resets in ${hours}h ${mins}m`;
  }
  return `resets in ${mins}m`;
}

export function formatTokenCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) {
    return "0";
  }
  if (n < 1000) {
    const rounded = Math.round(n);
    if (rounded < 1000) {
      return String(rounded);
    }
  }
  if (n < 1_000_000) {
    return `${(n / 1_000).toFixed(1)}k`;
  }
  return `${(n / 1_000_000).toFixed(2)}M`;
}

export function formatContextUsage(usage?: SessionContextUsage): string {
  if (!usage || !Number.isFinite(usage.size) || usage.size <= 0) {
    return "Context Window: unavailable (no turn data in current session yet)";
  }

  const ratio = Math.min(1, Math.max(0, usage.used / usage.size));
  const filled = Math.min(10, Math.max(0, Math.round(ratio * 10)));
  const bar = `${"█".repeat(filled)}${"░".repeat(10 - filled)}`;

  const lines: string[] = [
    "Context Window:",
    `${bar} ${formatTokenCount(usage.used)} / ${formatTokenCount(usage.size)} (${usage.usedPercent.toFixed(1)}% used · ${usage.remainingPercent.toFixed(1)}% left)`,
  ];

  const t = usage.lastTurnUsage;
  if (t) {
    const parts: string[] = [];
    if (typeof t.inputTokens === "number") {
      parts.push(`in ${formatTokenCount(t.inputTokens)}`);
    }
    if (typeof t.cachedReadTokens === "number" && t.cachedReadTokens > 0) {
      parts.push(`cached ${formatTokenCount(t.cachedReadTokens)}`);
    }
    if (typeof t.outputTokens === "number") {
      parts.push(`out ${formatTokenCount(t.outputTokens)}`);
    }
    if (typeof t.thoughtTokens === "number" && t.thoughtTokens > 0) {
      parts.push(`thought ${formatTokenCount(t.thoughtTokens)}`);
    }
    if (parts.length === 0 && typeof t.totalTokens === "number") {
      parts.push(`total ${formatTokenCount(t.totalTokens)}`);
    }
    if (parts.length > 0) {
      lines.push(`Last turn: ${parts.join(" · ")}`);
    }
  }

  return lines.join("\n");
}

function formatQuotaRemaining(summary: QuotaSummary): string {
  if (!summary.available) {
    return `Quota unavailable: ${summary.error ?? "unknown error"}`;
  }
  if (summary.groups.length === 0) {
    return "No quota data returned.";
  }

  const lines: string[] = ["Antigravity Quota:"];
  for (const group of summary.groups) {
    lines.push(`• ${group.name}`);
    for (const b of group.buckets) {
      const label = b.window === "5h" ? "5h" : b.window === "weekly" ? "Weekly" : b.name;
      lines.push(`  - ${label}: ${b.remainingPercent}% remaining (${formatResetHint(b.resetTime)})`);
    }
  }
  return lines.join("\n");
}

export function formatQuotaSummary(
  summary: QuotaSummary,
  options?: {
    contextUsage?: SessionContextUsage;
    includeContextSection?: boolean;
  },
): string {
  const quotaBlock = formatQuotaRemaining(summary);
  const shouldIncludeContext =
    Boolean(options?.includeContextSection) || options?.contextUsage !== undefined;
  if (!shouldIncludeContext) {
    return quotaBlock;
  }
  return `${formatContextUsage(options?.contextUsage)}\n\n${quotaBlock}`;
}
