import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import { CHANNEL_NAMES, loadConfig, type GatewayConfig } from "./config.js";

export interface ConfigReloadResult {
  ok: boolean;
  updatedFields: string[];
  restartRequiredFields: string[];
  error?: string;
}

/**
 * Read + parse a `.env` file. A missing file is treated as empty so removing
 * the file cleanly resets every dotenv-provided setting back to its base value.
 * Unreadable files (permissions, I/O errors) throw so the reload aborts atomically.
 */
export function parseDotenvFile(dotenvPath: string): Record<string, string> {
  let raw: string;
  try {
    raw = fs.readFileSync(dotenvPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return {};
    }
    throw err;
  }
  return dotenv.parse(raw);
}

/**
 * Build the environment a reload validates against: the freshly parsed `.env`
 * values with the pre-dotenv process environment snapshot (`baseEnv`) overlaid.
 *
 * The overlay order matches startup, where `dotenv.config()` does not override
 * variables that are already set: a real process/service environment variable
 * keeps priority over `.env`, and it keeps that priority on `/reload` too.
 * Variables deleted or commented out of `.env` therefore fall back to their
 * base value (or the schema default) instead of being retained.
 */
export function buildReloadEnv(
  baseEnv: Record<string, string | undefined>,
  dotenvPath: string,
): Record<string, string | undefined> {
  return { ...parseDotenvFile(dotenvPath), ...baseEnv };
}

/** Settings that are safe to mutate in place on the live shared config object. */
export const HOT_RELOAD_FIELDS: readonly string[] = [
  // Style & prompts
  "promptFile",
  "channelPromptFiles",
  "promptDynamicHeader",
  "promptCapabilityHints",
  "userTimezone",
  // Reply split & outbound media policy
  "replySplitMode",
  "replySplitDelayMs",
  "replySplitMaxBubbles",
  "outboundMediaAllowDirs",
  "outboundMediaAllowBrain",
  "outboundMediaAllowTypes",
  "outboundMediaAllowExtensions",
  // Access control & routing policies
  "allowedSenders",
  "adminSenders",
  "allowGroups",
  "defaultBusyMode",
  "defaultModel",
  "defaultEffort",
  "defaultModelInherit",
  "defaultEffortInherit",
  "defaultCwd",
  "channelDefaultCwds",
  "workspaceAliases",
  "ingressDebounceMs",
  "configWatchEnv",
  "configWatchDebounceMs",
  // Progress, streaming, retries & logging
  "progressSilenceMs",
  "sessionStallTimeoutMs",
  "toolProgressMode",
  "toolProgressKeep",
  "toolProgressEditIntervalMs",
  "streamIntermediateReplies",
  "turnMaxRetries",
  "quotaWarnThreshold",
];

/** Settings frozen into adapters/servers/process args at startup; a change needs a restart. */
export const RESTART_REQUIRED_FIELDS: readonly string[] = [
  "agyBin",
  "agyPassthroughEnv",
  "geminiApiKey",
  "dataDir",
  "logDir",
  "healthEnabled",
  "healthHost",
  "healthPort",
  "healthToken",
  "autoBootstrapChannelSession",
  // Frozen into the `agy acp` spawn args (`--dangerously-skip-permissions` /
  // `--sandbox`); mutating config cannot change how the running process was
  // launched, so claiming a hot update would be a security lie.
  "approvalMode",
  // Copied into adapter-private fields / registration payloads at construction.
  "groupMentionPatterns",
  "acpPassthroughCommands",
  // Fixed in the Photon connection options at startup.
  "logLevel",
];

/** Per-channel keys that can be hot-applied on ALREADY-ENABLED channels. */
const COMMON_CHANNEL_HOT_FIELDS: readonly string[] = ["allowedUsers"];
const CHANNEL_HOT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  photon: ["readReceipts", "reactions", "maxChunkChars", "nativeCommands", "surfaceReactions"],
  discord: ["allowGuilds"],
};

function stableSerialize(value: unknown): string {
  if (value === undefined) {
    return "undefined";
  }
  if (value === null) {
    return "null";
  }
  if (value instanceof Set) {
    const entries = [...value].map((entry) => stableSerialize(entry)).sort();
    return `set{${entries.join(",")}}`;
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableSerialize(entry)).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${stableSerialize(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function valuesEqual(a: unknown, b: unknown): boolean {
  return stableSerialize(a) === stableSerialize(b);
}

export interface ConfigDiff {
  updatedFields: string[];
  restartRequiredFields: string[];
}

/** Classify every changed setting as hot-reloadable or restart-required. */
export function diffConfigs(current: GatewayConfig, next: GatewayConfig): ConfigDiff {
  const updatedFields: string[] = [];
  const restartRequiredFields: string[] = [];
  const currentRecord = current as unknown as Record<string, unknown>;
  const nextRecord = next as unknown as Record<string, unknown>;

  for (const field of HOT_RELOAD_FIELDS) {
    if (!valuesEqual(currentRecord[field], nextRecord[field])) {
      updatedFields.push(field);
    }
  }
  for (const field of RESTART_REQUIRED_FIELDS) {
    if (!valuesEqual(currentRecord[field], nextRecord[field])) {
      restartRequiredFields.push(field);
    }
  }

  for (const name of CHANNEL_NAMES) {
    const currentChannel = currentRecord[name] as Record<string, unknown> | undefined;
    const nextChannel = nextRecord[name] as Record<string, unknown> | undefined;
    if (!currentChannel && !nextChannel) {
      continue;
    }
    if (!currentChannel || !nextChannel) {
      // Enabling/disabling a channel always needs a restart.
      restartRequiredFields.push(name);
      continue;
    }
    const hotKeys = new Set([
      ...COMMON_CHANNEL_HOT_FIELDS,
      ...(CHANNEL_HOT_FIELDS[name] ?? []),
    ]);
    const keys = new Set([...Object.keys(currentChannel), ...Object.keys(nextChannel)]);
    for (const key of keys) {
      if (valuesEqual(currentChannel[key], nextChannel[key])) {
        continue;
      }
      const label = `${name}.${key}`;
      if (hotKeys.has(key)) {
        updatedFields.push(label);
      } else {
        restartRequiredFields.push(label);
      }
    }
  }

  return { updatedFields, restartRequiredFields };
}

/** Mutate only the hot-reloadable settings on the live shared config object. */
function applyHotFields(current: GatewayConfig, next: GatewayConfig): void {
  const currentRecord = current as unknown as Record<string, unknown>;
  const nextRecord = next as unknown as Record<string, unknown>;
  for (const field of HOT_RELOAD_FIELDS) {
    currentRecord[field] = nextRecord[field];
  }
  for (const name of CHANNEL_NAMES) {
    const currentChannel = currentRecord[name] as Record<string, unknown> | undefined;
    const nextChannel = nextRecord[name] as Record<string, unknown> | undefined;
    if (!currentChannel || !nextChannel) {
      continue;
    }
    const hotKeys = [
      ...COMMON_CHANNEL_HOT_FIELDS,
      ...(CHANNEL_HOT_FIELDS[name] ?? []),
    ];
    for (const key of hotKeys) {
      currentChannel[key] = nextChannel[key];
    }
  }
}

export interface ConfigReloaderOptions {
  config: GatewayConfig;
  dotenvPath: string;
  baseEnv: Record<string, string | undefined>;
  /** Invoked after watcher-triggered reloads (manual `reload()` calls never fire it). */
  onReload?: (result: ConfigReloadResult) => void | Promise<void>;
  log?: (message: string) => void;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Atomic `.env` hot-reloader: validates a freshly parsed environment first
 * (never mutating the live config on failure), then applies only the
 * hot-reloadable fields in place and reports restart-required changes.
 */
export class ConfigReloader {
  private readonly config: GatewayConfig;
  private readonly dotenvPath: string;
  private readonly baseEnv: Record<string, string | undefined>;
  private readonly onReload?: (result: ConfigReloadResult) => void | Promise<void>;
  private readonly log: (message: string) => void;
  private pending: Promise<void> = Promise.resolve();
  private watcher?: fs.FSWatcher;
  private debounceTimer?: ReturnType<typeof setTimeout>;

  constructor(options: ConfigReloaderOptions) {
    this.config = options.config;
    this.dotenvPath = options.dotenvPath;
    this.baseEnv = options.baseEnv;
    this.onReload = options.onReload;
    this.log = options.log ?? (() => {});
  }

  /** Serialized reload so concurrent `/reload` + `fs.watch` triggers never race. */
  reload(): Promise<ConfigReloadResult> {
    const run = this.pending.then(
      () => this.performReload(),
      () => this.performReload(),
    );
    this.pending = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  startWatching(): void {
    if (this.watcher) {
      return;
    }
    const dir = path.dirname(this.dotenvPath);
    const base = path.basename(this.dotenvPath);
    try {
      this.watcher = fs.watch(dir, { persistent: false }, (_event, filename) => {
        // A missing filename is not "no change": FSEvents reports events
        // without one when the directory entry is replaced (editors that
        // write-then-rename). Treat those as a possible `.env` edit; the
        // debounced reload re-reads and diffs, so a stray event is harmless.
        if (!filename) {
          this.scheduleWatchedReload();
          return;
        }
        const name = String(filename);
        const matches =
          process.platform === "win32"
            ? name.toLowerCase() === base.toLowerCase()
            : name === base;
        if (matches) {
          this.scheduleWatchedReload();
        }
      });
      this.watcher.on("error", (err) => {
        this.log(`[config] .env watcher error: ${errorMessage(err)}`);
        this.stopWatching();
      });
    } catch (err) {
      this.watcher = undefined;
      this.log(`[config] Failed to watch .env for changes: ${errorMessage(err)}`);
    }
  }

  stopWatching(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // Watcher shutdown is best-effort.
      }
      this.watcher = undefined;
    }
  }

  private scheduleWatchedReload(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    const configured = this.config.configWatchDebounceMs;
    const delay = Number.isFinite(configured) ? Math.max(0, configured) : 500;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      void this.reload()
        .then((result) => this.onReload?.(result))
        .catch(() => {});
    }, delay);
    this.debounceTimer.unref?.();
  }

  private performReload(): ConfigReloadResult {
    let nextConfig: GatewayConfig;
    try {
      const mergedEnv = buildReloadEnv(this.baseEnv, this.dotenvPath);
      nextConfig = loadConfig(mergedEnv, { loadDotenv: false });
    } catch (err) {
      const error = errorMessage(err);
      this.log(`[config] .env reload failed (previous config retained): ${error}`);
      return { ok: false, updatedFields: [], restartRequiredFields: [], error };
    }

    const { updatedFields, restartRequiredFields } = diffConfigs(this.config, nextConfig);
    applyHotFields(this.config, nextConfig);

    if (updatedFields.length > 0 || restartRequiredFields.length > 0) {
      this.log(
        `[config] .env hot-reload applied: updated=[${updatedFields.join(", ") || "none"}] restart-required=[${restartRequiredFields.join(", ") || "none"}]`,
      );
    }

    // Honor a `/reload`-toggled CONFIG_WATCH_ENV immediately.
    if (this.config.configWatchEnv === true) {
      this.startWatching();
    } else {
      this.stopWatching();
    }

    return { ok: true, updatedFields, restartRequiredFields };
  }
}
