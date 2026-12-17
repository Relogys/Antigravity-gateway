import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { normalizeAcpCwd } from "../acp/paths.js";
import { normalizeStoreSenderKey } from "../config.js";
import type { BoundChannelRecord, LoopJob, SessionInfo } from "../types.js";

const PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const PAIRING_CODE_LENGTH = 8;
const PAIRING_TTL_MS = 60 * 60 * 1000; // 1 hour
const PAIRING_RATE_LIMIT_MS = 10 * 60 * 1000; // 10 minutes per sender
const MAX_PENDING_PAIRINGS = 3;
const MAX_PAIRING_FAILED_ATTEMPTS = 5;
const PAIRING_LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes

const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 5_000;
const LOCK_MIN_BACKOFF_MS = 15;
const LOCK_MAX_BACKOFF_MS = 100;
const MAX_STALE_LOCK_RECOVERIES = 5;

/** Schema version of `<dataDir>/state.json` written by this build. */
export const CURRENT_STATE_VERSION = 1;

export interface PendingPairing {
  code: string;
  senderId: string;
  createdAt: number;
  expiresAt: number;
  lastNotifiedAt: number;
}

export interface PairingIssueResult {
  code?: string;
  expiresAt?: number;
  shouldNotify: boolean;
  reason: "created" | "rate_limited" | "max_pending";
}

export interface PairingApprovalResult {
  ok: boolean;
  senderId?: string;
  reason: "approved" | "invalid_code" | "expired" | "locked";
  remainingAttempts?: number;
  retryAfterMs?: number;
}

/** Outcome of {@link GatewayStore.loadPrimaryOnly}. */
export type PrimaryLoadStatus = "loaded" | "missing" | "unreadable";

export interface PersistedState {
  version: number;
  sessions: Record<string, SessionInfo>;
  approvedSenders: string[];
  pendingPairings: PendingPairing[];
  pairingFailedAttempts: number;
  pairingLockedUntil?: number;
  loops: LoopJob[];
  homeChatId?: string;
  boundChannels: Record<string, BoundChannelRecord>;
  /** Saved named workspace shortcuts (`alias -> resolved path`) used by `/cwd @alias`. */
  workspaces?: Record<string, string>;
}

class UnsupportedStateVersionError extends Error {}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalize a parsed `state.json` payload into the current schema shape.
 * Legacy unversioned/v0 files are lifted to {@link CURRENT_STATE_VERSION}; files
 * written by a newer build are rejected instead of being silently downgraded.
 */
export function migratePersistedState(raw: unknown): Partial<PersistedState> {
  if (!isPlainObject(raw)) {
    throw new Error("Invalid state.json: expected a JSON object");
  }

  const version = raw.version;
  if (version !== undefined && typeof version !== "number") {
    throw new Error("Invalid state.json: schema version must be a number");
  }
  if (typeof version === "number" && version > CURRENT_STATE_VERSION) {
    throw new UnsupportedStateVersionError(
      `Unsupported state.json schema version ${version} (max supported: ${CURRENT_STATE_VERSION})`,
    );
  }

  // v0 (unversioned) and v1 share the same field names; only the marker differs.
  return {
    version: CURRENT_STATE_VERSION,
    sessions: isPlainObject(raw.sessions)
      ? ({ ...raw.sessions } as Record<string, SessionInfo>)
      : {},
    approvedSenders: Array.isArray(raw.approvedSenders)
      ? raw.approvedSenders.filter((sender): sender is string => typeof sender === "string")
      : [],
    pendingPairings: Array.isArray(raw.pendingPairings)
      ? (raw.pendingPairings.filter(isPlainObject) as unknown as PendingPairing[])
      : [],
    pairingFailedAttempts:
      typeof raw.pairingFailedAttempts === "number" ? raw.pairingFailedAttempts : 0,
    pairingLockedUntil:
      typeof raw.pairingLockedUntil === "number" ? raw.pairingLockedUntil : undefined,
    loops: Array.isArray(raw.loops) ? (raw.loops.filter(isPlainObject) as unknown as LoopJob[]) : [],
    homeChatId:
      typeof raw.homeChatId === "string" && raw.homeChatId.length > 0
        ? raw.homeChatId
        : undefined,
    boundChannels: isPlainObject(raw.boundChannels)
      ? ({ ...raw.boundChannels } as Record<string, BoundChannelRecord>)
      : {},
    workspaces: isPlainObject(raw.workspaces)
      ? Object.fromEntries(
          Object.entries(raw.workspaces).filter(
            (entry): entry is [string, string] =>
              typeof entry[0] === "string" &&
              entry[0].trim().length > 0 &&
              typeof entry[1] === "string" &&
              entry[1].trim().length > 0,
          ),
        )
      : {},
  };
}

function emptyState(): PersistedState {
  return {
    version: CURRENT_STATE_VERSION,
    sessions: {},
    approvedSenders: [],
    pendingPairings: [],
    pairingFailedAttempts: 0,
    loops: [],
    boundChannels: {},
    workspaces: {},
  };
}

/**
 * Capture a shallow structural snapshot of `PersistedState` before disk I/O.
 *
 * Top-level collections are copied so subsequent map/array mutations do not
 * bleed into `syncedState`. Entry objects in `sessions`, `boundChannels`, and
 * `loops` are shared by reference and must stay copy-on-write (mutators replace
 * whole entries rather than mutating fields in place). `pendingPairings` items
 * are shallow-cloned because `createOrGetPairingLocked` updates `lastNotifiedAt`
 * in place.
 */
function snapshotPersistedState(state: PersistedState): PersistedState {
  return {
    version: state.version,
    sessions: { ...state.sessions },
    approvedSenders: [...state.approvedSenders],
    pendingPairings: state.pendingPairings.map((entry) => ({ ...entry })),
    pairingFailedAttempts: state.pairingFailedAttempts,
    pairingLockedUntil: state.pairingLockedUntil,
    loops: [...state.loops],
    homeChatId: state.homeChatId,
    boundChannels: { ...state.boundChannels },
    workspaces: state.workspaces ? { ...state.workspaces } : {},
  };
}

function delay(ms: number): Promise<void> {
  // Lock waiting must not depend on the (possibly fake) global timer clock.
  return sleep(ms);
}

/**
 * Change marker for `state.json`. An atomic replacement may reuse the previous
 * mtime tick, so size/inode/ctime (change time) are tracked alongside mtime.
 */
interface DiskSignature {
  mtimeMs: number;
  size: number;
  ctimeMs: number;
  ino: number;
}

function signatureOf(stat: DiskSignature): DiskSignature {
  return {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    ctimeMs: stat.ctimeMs,
    ino: stat.ino,
  };
}

function signaturesEqual(
  previous: DiskSignature | undefined,
  current: DiskSignature,
): boolean {
  return (
    previous !== undefined &&
    previous.mtimeMs === current.mtimeMs &&
    previous.size === current.size &&
    previous.ctimeMs === current.ctimeMs &&
    previous.ino === current.ino
  );
}

/**
 * Three-way merge a keyed record. A local add/update/delete wins when the local
 * copy diverged from the last observed disk state; otherwise the current disk
 * value is kept.
 */
function mergeRecord<T>(
  base: Record<string, T>,
  local: Record<string, T>,
  external: Record<string, T>,
): Record<string, T> {
  const entries: [string, T][] = [];
  const get = (record: Record<string, T>, key: string) =>
    Object.hasOwn(record, key) ? record[key] : undefined;
  for (const key of new Set([...Object.keys(external), ...Object.keys(local)])) {
    const value = get(local, key);
    const merged = isDeepStrictEqual(value, get(base, key)) ? get(external, key) : value;
    if (merged !== undefined) entries.push([key, merged]);
  }
  return Object.fromEntries(entries);
}

/** Keyed-array counterpart of {@link mergeRecord} (loops and other id lists). */
function mergeKeyedArray<T>(
  base: T[],
  local: T[],
  external: T[],
  keyOf: (item: T) => string,
): T[] {
  const keyed = (items: T[]): Record<string, T> =>
    Object.fromEntries(items.map((item) => [keyOf(item), item]));
  return Object.values(mergeRecord(keyed(base), keyed(local), keyed(external)));
}

/**
 * Lock paths currently held by *this* process. A same-pid lockfile that is not
 * tracked here is a leftover from a failed cleanup and can be reclaimed.
 */
const heldLockPaths = new Set<string>();

const MAX_PROBEABLE_PID = 0x7fff_ffff;

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // ESRCH is the only signal that the pid is definitively gone (EPERM => alive).
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Resolve the channel group a stored session belongs to.
 * Prefers the explicit `channelGroup`, then the `<channel>::` chatId prefix,
 * and finally "photon" for unqualified legacy Photon chat ids.
 */
function sessionChannelGroup(session: SessionInfo): string {
  if (session.channelGroup) {
    return session.channelGroup.toLowerCase();
  }
  const sepIdx = session.chatId.indexOf("::");
  if (sepIdx > 0) {
    return session.chatId.slice(0, sepIdx).toLowerCase();
  }
  return "photon";
}

function generatePairingCode(): string {
  let code = "";
  for (let i = 0; i < PAIRING_CODE_LENGTH; i++) {
    code += PAIRING_ALPHABET[crypto.randomInt(0, PAIRING_ALPHABET.length)];
  }
  return code;
}

function timingSafeCodeMatch(a: string, b: string): boolean {
  const da = crypto.createHash("sha256").update(a, "utf8").digest();
  const db = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(da, db);
}

/**
 * Atomic JSON state store persisted at `<dataDir>/state.json`.
 * Manages chat sessions, pairing allowlist/codes, scheduled loops, and home chat.
 *
 * Writes are guarded by a lightweight cross-process lockfile, keep a
 * `state.json.bak` snapshot of the previous on-disk state, and recover from a
 * corrupt/truncated primary file without losing the last good snapshot.
 */
interface BatchContext {
  dirty: boolean;
}

export class GatewayStore {
  private readonly filePath: string;
  private readonly backupFilePath: string;
  private readonly lockFilePath: string;
  private state: PersistedState = emptyState();
  private lockChain: Promise<void> = Promise.resolve();
  private recoveredFromBackup = false;
  /** Snapshot content this instance last wrote successfully. */
  private lastWrittenContent?: string;
  private lastWrittenSignature?: DiskSignature;
  /** Content last observed on disk, whether loaded, merged, or written. */
  private lastLoadedContent?: string;
  private lastSeenSignature?: DiskSignature;
  private inFlightRefresh?: Promise<void>;
  /** State as last observed on disk; used to derive local (unsaved) changes. */
  private syncedState: PersistedState = emptyState();
  private dirEnsured = false;
  private saveRequestedSeq = 0;
  private flushedSeq = 0;
  private saveWaiters: Array<{
    targetSeq: number;
    resolve: () => void;
    reject: (err: unknown) => void;
  }> = [];
  private activeFlush?: Promise<void>;

  private readonly lockContext = new AsyncLocalStorage<true>();
  private readonly batchContext = new AsyncLocalStorage<BatchContext>();

  constructor(private readonly dataDir: string) {
    this.filePath = path.join(dataDir, "state.json");
    this.backupFilePath = path.join(dataDir, "state.json.bak");
    this.lockFilePath = path.join(dataDir, "state.json.lock");
  }

  get stateFilePath(): string {
    return this.filePath;
  }

  get backupStateFilePath(): string {
    return this.backupFilePath;
  }

  /** True when the last {@link load} rebuilt state from `state.json.bak`. */
  wasRecoveredFromBackup(): boolean {
    return this.recoveredFromBackup;
  }

  async load(): Promise<void> {
    await this.ensureDataDir(true);

    const loaded = await this.readFileWithSignature(this.filePath);
    if (loaded === undefined) {
      this.resetDiskObservation();
      if (await this.tryRestoreBackup()) {
        return;
      }
      this.state = emptyState();
      this.syncedState = emptyState();
      return;
    }

    try {
      this.state = this.hydrateState(migratePersistedState(JSON.parse(loaded.content)));
    } catch (err) {
      if (err instanceof UnsupportedStateVersionError) {
        throw err;
      }
      await this.quarantineCorruptFile();
      if (await this.tryRestoreBackup()) {
        return;
      }
      throw err;
    }
    this.syncedState = structuredClone(this.state);
    this.recordDiskObservation(loaded.content, loaded.signature);
  }

  /**
   * Read the primary `state.json` for an interactive review without side
   * effects: unlike {@link load}, a missing or corrupt primary is reported
   * instead of restoring `state.json.bak` or quarantining the file, and
   * nothing is written. Decisions made afterwards apply to exactly the bytes
   * the operator was shown.
   */
  async loadPrimaryOnly(): Promise<PrimaryLoadStatus> {
    let loaded: { content: string; signature?: DiskSignature } | undefined;
    try {
      loaded = await this.readFileWithSignature(this.filePath);
    } catch {
      return "unreadable";
    }
    if (loaded === undefined) {
      return "missing";
    }

    let parsed: PersistedState;
    try {
      parsed = this.hydrateState(migratePersistedState(JSON.parse(loaded.content)));
    } catch (err) {
      if (err instanceof UnsupportedStateVersionError) throw err;
      return "unreadable";
    }

    this.state = parsed;
    this.syncedState = structuredClone(parsed);
    this.recordDiskObservation(loaded.content, loaded.signature);
    this.recoveredFromBackup = false;
    return "loaded";
  }

  async save(): Promise<void> {
    const batch = this.batchContext.getStore();
    if (batch) {
      batch.dirty = true;
      return;
    }

    if (this.lockContext.getStore()) {
      await this.flushOnceLocked();
      return;
    }

    this.saveRequestedSeq += 1;
    const targetSeq = this.saveRequestedSeq;
    const promise = new Promise<void>((resolve, reject) => {
      this.saveWaiters.push({ targetSeq, resolve, reject });
    });

    if (!this.activeFlush) {
      this.activeFlush = this.runFlushLoop();
    }

    return promise;
  }

  private async ensureDataDir(force = false): Promise<void> {
    if (this.dirEnsured && !force) {
      return;
    }
    await fs.mkdir(this.dataDir, { recursive: true });
    this.dirEnsured = true;
  }

  private async flushOnceLocked(): Promise<void> {
    await this.refreshStateFromDisk();
    const content = JSON.stringify(this.state);
    if (content !== this.lastLoadedContent) {
      const snapshot = snapshotPersistedState(this.state);
      await this.persistLocked(content, snapshot);
    }
  }

  private takeWaitersUpTo(seq: number): Array<{
    targetSeq: number;
    resolve: () => void;
    reject: (err: unknown) => void;
  }> {
    const settled: Array<{
      targetSeq: number;
      resolve: () => void;
      reject: (err: unknown) => void;
    }> = [];
    const remaining: Array<{
      targetSeq: number;
      resolve: () => void;
      reject: (err: unknown) => void;
    }> = [];
    for (const waiter of this.saveWaiters) {
      if (waiter.targetSeq <= seq) {
        settled.push(waiter);
      } else {
        remaining.push(waiter);
      }
    }
    this.saveWaiters = remaining;
    return settled;
  }

  private runFlushLoop(): Promise<void> {
    return this.executeFlushLoop();
  }

  private async executeFlushLoop(): Promise<void> {
    try {
      while (this.saveRequestedSeq > this.flushedSeq) {
        let batchSeq: number | undefined;
        try {
          if (!this.dirEnsured) {
            await this.ensureDataDir();
          }
          await this.withFileLock(async () => {
            batchSeq = this.saveRequestedSeq;
            await this.flushOnceLocked();
          });
          const completedSeq = batchSeq ?? this.saveRequestedSeq;
          this.flushedSeq = Math.max(this.flushedSeq, completedSeq);
          for (const waiter of this.takeWaitersUpTo(completedSeq)) {
            waiter.resolve();
          }
        } catch (err) {
          const failedSeq = batchSeq ?? this.saveRequestedSeq;
          this.flushedSeq = Math.max(this.flushedSeq, failedSeq);
          for (const waiter of this.takeWaitersUpTo(failedSeq)) {
            waiter.reject(err);
          }
        }
      }
    } finally {
      this.activeFlush = undefined;
    }
  }

  /**
   * Read-modify-write a fresh snapshot under the cross-process lock so CLI
   * invocations never clobber a concurrently running daemon. Intermediate
   * `save()` calls inside `fn` are deferred into a single flush on success;
   * if `fn` throws, in-memory state is rolled back and disk is left untouched.
   */
  async mutateAtomic<T>(fn: () => T | Promise<T>): Promise<T> {
    const existingBatch = this.batchContext.getStore();
    if (existingBatch) {
      const preBatchState = snapshotPersistedState(this.state);
      const prevDirty = existingBatch.dirty;
      try {
        return await fn();
      } catch (err) {
        this.state = preBatchState;
        existingBatch.dirty = prevDirty;
        throw err;
      }
    }

    await this.ensureDataDir();
    return this.withFileLock(async () => {
      await this.load();
      const preBatchState = snapshotPersistedState(this.state);
      const batch: BatchContext = { dirty: false };
      let result: T;
      try {
        result = await this.batchContext.run(batch, () => fn());
      } catch (err) {
        this.state = preBatchState;
        throw err;
      }
      if (batch.dirty) {
        await this.flushOnceLocked();
      }
      return result;
    });
  }

  /**
   * Batch same-process multi-step mutations under a single lock acquisition,
   * merging external disk changes once up front and persisting once at the end.
   * Nested calls reuse the enclosing batch; thrown errors roll back in-memory
   * mutations without touching disk.
   */
  async batch<T>(fn: () => T | Promise<T>): Promise<T> {
    const existingBatch = this.batchContext.getStore();
    if (existingBatch) {
      const preNestedState = snapshotPersistedState(this.state);
      const prevDirty = existingBatch.dirty;
      try {
        return await fn();
      } catch (err) {
        this.state = preNestedState;
        existingBatch.dirty = prevDirty;
        throw err;
      }
    }

    await this.ensureDataDir();
    return this.withFileLock(async () => {
      await this.refreshStateFromDisk();
      const preBatchState = snapshotPersistedState(this.state);
      const batch: BatchContext = { dirty: false };
      let result: T;
      try {
        result = await this.batchContext.run(batch, () => fn());
      } catch (err) {
        this.state = preBatchState;
        throw err;
      }
      if (batch.dirty) {
        await this.flushOnceLocked();
      }
      return result;
    });
  }

  /**
   * Run a pairing mutation with the current on-disk state loaded under the lock,
   * so decisions (was this sender approved? is this code still pending?) are
   * made against the live state instead of a stale daemon snapshot.
   */
  private async mutatePairings<T>(fn: () => T | Promise<T>): Promise<T> {
    await this.ensureDataDir();
    return this.withFileLock(async () => {
      await this.refreshStateFromDisk();
      return fn();
    });
  }

  private resetDiskObservation(): void {
    this.lastLoadedContent = undefined;
    this.lastSeenSignature = undefined;
  }

  /** Record a content/signature pair obtained from the same stable file version. */
  private recordDiskObservation(content: string, signature?: DiskSignature): void {
    this.lastLoadedContent = content;
    this.lastSeenSignature = signature;
  }

  /**
   * Record the post-rename signature for a file we just wrote, verifying that
   * `this.filePath` still matches the full signature (inode, size, mtime, and
   * ctime) we renamed into place so a concurrent external replacement or
   * same-tick in-place modification can never be paired with our older written
   * content.
   */
  private async observeWrittenDisk(
    content: string,
    expected?: DiskSignature,
  ): Promise<void> {
    this.lastLoadedContent = content;
    if (!expected) {
      this.lastSeenSignature = undefined;
      return;
    }
    try {
      const actual = signatureOf(await fs.stat(this.filePath));
      this.lastSeenSignature = signaturesEqual(expected, actual)
        ? actual
        : undefined;
    } catch {
      this.lastSeenSignature = undefined;
    }
  }

  /**
   * Refresh in-memory state when another writer (pair CLI or import) has
   * replaced `state.json`. Unsaved local changes survive the merge, and a
   * locally unchanged field follows the on-disk value.
   *
   * Concurrent unlocked callers coalesce onto a single in-flight disk check.
   * Callers holding the cross-process file lock wait for any in-flight refresh
   * to settle and then run a fresh post-lock check so they never rely on a
   * pre-lock observation.
   */
  private async refreshStateFromDisk(): Promise<void> {
    if (this.lockContext.getStore()) {
      while (this.inFlightRefresh) {
        await this.inFlightRefresh.catch(() => {});
      }
      const run = this.performRefreshFromDisk().finally(() => {
        if (this.inFlightRefresh === run) {
          this.inFlightRefresh = undefined;
        }
      });
      this.inFlightRefresh = run;
      return run;
    }

    if (!this.inFlightRefresh) {
      const run = this.performRefreshFromDisk().finally(() => {
        if (this.inFlightRefresh === run) {
          this.inFlightRefresh = undefined;
        }
      });
      this.inFlightRefresh = run;
    }
    return this.inFlightRefresh;
  }

  private async performRefreshFromDisk(): Promise<void> {
    let stat: DiskSignature;
    try {
      stat = await fs.stat(this.filePath);
    } catch {
      return;
    }
    if (signaturesEqual(this.lastSeenSignature, signatureOf(stat))) {
      return;
    }

    let snapshot: { content: string; signature?: DiskSignature } | undefined;
    try {
      snapshot = await this.readFileWithSignature(this.filePath);
    } catch {
      return;
    }
    if (!snapshot) {
      return;
    }
    if (snapshot.content === this.lastLoadedContent) {
      this.lastSeenSignature = snapshot.signature;
      if (
        this.lastWrittenContent !== undefined &&
        this.lastLoadedContent === this.lastWrittenContent
      ) {
        this.lastWrittenSignature = snapshot.signature;
      }
      return;
    }

    const external = this.parseStateQuietly(snapshot.content);
    if (!external) {
      // Corrupt/partial content (e.g. a crashed non-atomic writer) must not
      // replace the in-memory state.
      return;
    }
    this.applyExternalState(external);
    this.recordDiskObservation(snapshot.content, snapshot.signature);
  }

  /** Three-way merge externally observed state into the local snapshot. */
  private applyExternalState(external: PersistedState): void {
    const base = this.syncedState;
    const local = this.state;

    local.sessions = mergeRecord(base.sessions, local.sessions, external.sessions);
    local.loops = mergeKeyedArray(
      base.loops,
      local.loops,
      external.loops,
      (loop) => loop.id,
    );
    local.boundChannels = mergeRecord(
      base.boundChannels,
      local.boundChannels,
      external.boundChannels,
    );
    local.workspaces = mergeRecord(
      base.workspaces ?? {},
      local.workspaces ?? {},
      external.workspaces ?? {},
    );
    local.homeChatId =
      local.homeChatId !== base.homeChatId
        ? local.homeChatId
        : external.homeChatId;

    local.approvedSenders = mergeKeyedArray(
      base.approvedSenders,
      local.approvedSenders,
      external.approvedSenders,
      (sender) => sender,
    );
    local.pendingPairings = mergeKeyedArray(
      base.pendingPairings,
      local.pendingPairings,
      external.pendingPairings,
      (entry) => entry.code,
    );

    // Counters only change inside pairing decisions (which refresh first), so a
    // locally untouched counter follows the disk value; this keeps a CLI clear
    // from re-arming a lockout that the daemon already saw reset.
    if (local.pairingFailedAttempts === base.pairingFailedAttempts) {
      local.pairingFailedAttempts = external.pairingFailedAttempts;
    }
    if (local.pairingLockedUntil === base.pairingLockedUntil) {
      local.pairingLockedUntil = external.pairingLockedUntil;
    }

    // The external snapshot becomes the new merge base; local differences kept
    // above remain unsaved local changes to be replayed by the next save.
    this.syncedState = structuredClone(external);
  }

  private hydrateState(parsed: Partial<PersistedState>): PersistedState {
    const approved = new Set<string>();
    for (const sender of parsed.approvedSenders ?? []) {
      const norm = normalizeStoreSenderKey(sender);
      if (norm) {
        approved.add(norm);
      }
    }

    const now = Date.now();
    const pending = (parsed.pendingPairings ?? []).filter(
      (entry) =>
        typeof entry?.code === "string" &&
        typeof entry?.senderId === "string" &&
        typeof entry?.expiresAt === "number" &&
        entry.expiresAt > now,
    );

    const sessions: Record<string, SessionInfo> = {};
    if (parsed.sessions && typeof parsed.sessions === "object") {
      for (const [chatId, session] of Object.entries(parsed.sessions)) {
        if (!session || typeof session !== "object") {
          continue;
        }
        sessions[chatId] = {
          ...session,
          cwd:
            typeof session.cwd === "string" && session.cwd
              ? normalizeAcpCwd(session.cwd)
              : session.cwd,
        };
      }
    }

    const workspaces: Record<string, string> = {};
    if (parsed.workspaces && typeof parsed.workspaces === "object") {
      for (const [alias, dirPath] of Object.entries(parsed.workspaces)) {
        if (typeof dirPath === "string" && dirPath.trim()) {
          workspaces[alias] = normalizeAcpCwd(dirPath);
        }
      }
    }

    return {
      version: CURRENT_STATE_VERSION,
      sessions,
      approvedSenders: [...approved],
      pendingPairings: pending,
      pairingFailedAttempts:
        typeof parsed.pairingFailedAttempts === "number" ? parsed.pairingFailedAttempts : 0,
      pairingLockedUntil:
        typeof parsed.pairingLockedUntil === "number" ? parsed.pairingLockedUntil : undefined,
      loops: Array.isArray(parsed.loops) ? [...parsed.loops] : [],
      homeChatId:
        typeof parsed.homeChatId === "string" && parsed.homeChatId.length > 0
          ? parsed.homeChatId
          : undefined,
      boundChannels:
        parsed.boundChannels && typeof parsed.boundChannels === "object"
          ? Object.fromEntries(
              Object.entries(parsed.boundChannels).filter(
                ([, value]) =>
                  value &&
                  typeof value === "object" &&
                  typeof (value as BoundChannelRecord).channel === "string",
              ),
            )
          : {},
      workspaces,
    };
  }

  private async readFileIfPresent(file: string): Promise<string | undefined> {
    try {
      return await fs.readFile(file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return undefined;
      }
      throw err;
    }
  }

  /**
   * Read a file together with the `DiskSignature` of the exact same open file
   * descriptor. Calling `handle.stat()` before and after `handle.readFile()`
   * guarantees that:
   * - an atomic rename replacement cannot pair old content with the new file's
   *   signature (the fd stays pinned to the original inode), and
   * - an in-place write during the read drops the signature (`undefined`) so
   *   the next refresh re-reads rather than trusting a mismatched marker.
   */
  private async readFileWithSignature(
    file: string,
  ): Promise<{ content: string; signature?: DiskSignature } | undefined> {
    let handle: FileHandle;
    try {
      handle = await fs.open(file, "r");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return undefined;
      }
      throw err;
    }

    try {
      const before = signatureOf(await handle.stat());
      const content = await handle.readFile("utf8");
      const after = signatureOf(await handle.stat());
      return {
        content,
        signature: signaturesEqual(before, after) ? after : undefined,
      };
    } finally {
      await handle.close().catch(() => {});
    }
  }

  /** Rebuild in-memory state from `state.json.bak`, restoring it as the primary file. */
  private async tryRestoreBackup(): Promise<boolean> {
    const raw = await this.readFileIfPresent(this.backupFilePath).catch(() => undefined);
    if (raw === undefined) {
      return false;
    }

    let migrated: Partial<PersistedState>;
    try {
      migrated = migratePersistedState(JSON.parse(raw));
    } catch {
      return false;
    }

    this.state = this.hydrateState(migrated);
    this.syncedState = structuredClone(this.state);
    this.recordDiskObservation(raw, undefined);
    try {
      await this.writeAtomic(raw, snapshotPersistedState(this.state));
    } catch {
      // Recovery still succeeds in memory even if the primary file cannot be rewritten.
    }
    this.recoveredFromBackup = true;
    return true;
  }

  private async quarantineCorruptFile(): Promise<void> {
    const quarantinePath = `${this.filePath}.corrupt.${Date.now()}`;
    try {
      await fs.rename(this.filePath, quarantinePath);
    } catch {
      await fs.copyFile(this.filePath, quarantinePath).catch(() => {});
      await fs.rm(this.filePath, { force: true }).catch(() => {});
    }
  }

  private async writeAtomic(content: string, snapshot?: PersistedState): Promise<void> {
    await this.ensureDataDir();
    await this.withFileLock(() => this.persistLocked(content, snapshot));
  }

  private async maybeBackupBeforeOverwrite(): Promise<void> {
    // Keep a known-good snapshot of state written by someone else (e.g. a daemon
    // restart or another process) before overwriting it. Re-writing this
    // instance's own last snapshot does not need another rollback copy.
    let stat: DiskSignature;
    try {
      stat = await fs.stat(this.filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      const existing = await this.readFileIfPresent(this.filePath).catch(() => undefined);
      if (existing !== undefined && existing !== this.lastWrittenContent) {
        await fs.copyFile(this.filePath, this.backupFilePath).catch(() => {});
      }
      return;
    }

    const currentSignature = signatureOf(stat);
    if (
      this.lastWrittenContent !== undefined &&
      this.lastLoadedContent === this.lastWrittenContent &&
      signaturesEqual(this.lastWrittenSignature, currentSignature)
    ) {
      return;
    }

    if (
      this.lastLoadedContent !== undefined &&
      signaturesEqual(this.lastSeenSignature, currentSignature)
    ) {
      if (this.lastLoadedContent !== this.lastWrittenContent) {
        await fs.copyFile(this.filePath, this.backupFilePath).catch(() => {});
      }
      return;
    }

    const existing = await this.readFileIfPresent(this.filePath).catch(() => undefined);
    if (existing !== undefined && existing !== this.lastWrittenContent) {
      await fs.copyFile(this.filePath, this.backupFilePath).catch(() => {});
    }
  }

  /** Must run while the state lock is held (reentrant or freshly acquired). */
  private async persistLocked(content: string, snapshot?: PersistedState): Promise<void> {
    await this.maybeBackupBeforeOverwrite();

    const tmpName = `state.json.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    const tmpPath = path.join(this.dataDir, tmpName);
    try {
      try {
        await fs.writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          this.dirEnsured = false;
          await this.ensureDataDir();
          await fs.writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600 });
        } else {
          throw err;
        }
      }
      const writtenStat = await fs.stat(tmpPath).catch(() => undefined);
      await this.renameWithRetry(tmpPath, this.filePath);
      this.lastWrittenContent = content;
      // Base the next merge on exactly what reached disk. Mutations that land
      // while the write is in flight stay local changes for the next save.
      this.syncedState =
        snapshot ?? this.parseStateQuietly(content) ?? snapshotPersistedState(this.state);
      await this.observeWrittenDisk(
        content,
        writtenStat ? signatureOf(writtenStat) : undefined,
      );
      this.lastWrittenSignature = this.lastSeenSignature;
    } catch (err) {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
  }

  private parseStateQuietly(content: string): PersistedState | undefined {
    try {
      return this.hydrateState(migratePersistedState(JSON.parse(content)));
    } catch (err) {
      if (err instanceof UnsupportedStateVersionError) throw err;
      return undefined;
    }
  }

  private async renameWithRetry(src: string, dest: string): Promise<void> {
    // Windows scanners can hold the destination briefly; budget ~0.4s of retries.
    const delays = [10, 25, 50, 100, 200];
    for (let attempt = 0; ; attempt += 1) {
      try {
        await fs.rename(src, dest);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (
          process.platform === "win32" &&
          (code === "EPERM" || code === "EBUSY" || code === "EACCES") &&
          attempt < delays.length
        ) {
          // Real time, not the global timer clock: rename retries must still
          // progress when callers (or tests) fake timers.
          await delay(delays[attempt]);
          continue;
        }
        throw err;
      }
    }
  }

  /**
   * Run `fn` while holding the cross-process state lock. Calls nested inside an
   * already-locked async context reuse that lock instead of deadlocking.
   */
  private async withFileLock<T>(
    fn: () => Promise<T>,
  ): Promise<T> {
    if (this.lockContext.getStore()) {
      return fn();
    }

    const next = this.lockChain.then(async () => {
      const release = await this.acquireFileLock();
      try {
        return await this.lockContext.run(true, fn);
      } finally {
        await release();
      }
    });
    this.lockChain = next.then(() => {}, () => {});
    return next;
  }

  private async acquireFileLock(): Promise<() => Promise<void>> {
    const staleMs = LOCK_STALE_MS;
    const timeoutMs = LOCK_TIMEOUT_MS;
    const startedAt = Date.now();
    let waitMs = LOCK_MIN_BACKOFF_MS;
    let staleRecoveries = 0;
    let dirRecreated = false;

    for (;;) {
      let handle: FileHandle;
      try {
        handle = await fs.open(this.lockFilePath, "wx", 0o600);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT" && !dirRecreated) {
          dirRecreated = true;
          this.dirEnsured = false;
          await this.ensureDataDir();
          continue;
        }
        if (code !== "EEXIST") {
          throw err;
        }
        if (await this.isLockStale(staleMs)) {
          staleRecoveries += 1;
          if (staleRecoveries > MAX_STALE_LOCK_RECOVERIES) {
            throw new Error(
              `Unable to clear stale state lock at ${this.lockFilePath}`,
            );
          }
          await this.removeLockFile();
          continue;
        }
        if (Date.now() - startedAt >= timeoutMs) {
          throw new Error(
            `Timed out after ${timeoutMs}ms waiting for state lock at ${this.lockFilePath}`,
          );
        }
        await delay(waitMs);
        waitMs = Math.min(
          LOCK_MAX_BACKOFF_MS,
          waitMs + LOCK_MIN_BACKOFF_MS + Math.floor(Math.random() * LOCK_MIN_BACKOFF_MS),
        );
        continue;
      }

      try {
        await handle.writeFile(
          JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }),
          "utf8",
        );
      } catch (err) {
        await handle.close().catch(() => {});
        await fs.rm(this.lockFilePath, { force: true }).catch(() => {});
        throw err;
      }

      heldLockPaths.add(this.lockFilePath);
      let released = false;
      return async () => {
        if (released) {
          return;
        }
        released = true;
        await handle.close().catch(() => {});
        await this.removeLockFile();
        // Only after the cleanup attempt: a same-pid lockfile that survived is
        // treated as reclaimable instead of blocking this process forever.
        heldLockPaths.delete(this.lockFilePath);
      };
    }
  }

  /** Best-effort lockfile removal; Windows can briefly refuse deletes after close. */
  private async removeLockFile(): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await fs.rm(this.lockFilePath, { force: true });
        return;
      } catch {
        await delay(5);
      }
    }
  }

  private async isLockStale(staleMs: number): Promise<boolean> {
    let mtimeMs: number;
    try {
      mtimeMs = (await fs.stat(this.lockFilePath)).mtimeMs;
    } catch {
      // Lock vanished between open() and stat() — retry immediately.
      return true;
    }

    let meta: { pid?: unknown; acquiredAt?: unknown } | undefined;
    try {
      const parsed = JSON.parse(await fs.readFile(this.lockFilePath, "utf8")) as unknown;
      if (isPlainObject(parsed)) {
        meta = parsed;
      }
    } catch {
      meta = undefined;
    }

    const pid = typeof meta?.pid === "number" ? meta.pid : undefined;
    if (pid === process.pid) {
      // Same process: an untracked same-pid lock is a leftover from a cleanup
      // that could not delete it and stays reclaimable.
      return !heldLockPaths.has(this.lockFilePath);
    }
    const maxPid = process.platform === "win32" ? 0xffff_ffff : MAX_PROBEABLE_PID;
    if (pid !== undefined && Number.isInteger(pid) && pid > 0 && pid <= maxPid) {
      // Node cannot probe the upper half of the Windows DWORD range. Wait
      // rather than reclaim a lock that may still have a live owner.
      return pid <= MAX_PROBEABLE_PID && !isProcessAlive(pid);
    }

    // No usable owner metadata (missing or invalid pid): fall back to age.
    const acquiredAt =
      typeof meta?.acquiredAt === "number" ? meta.acquiredAt : mtimeMs;
    return Date.now() - acquiredAt > staleMs;
  }

  getSession(chatId: string): SessionInfo | undefined {
    const existing = this.state.sessions[chatId];
    return existing ? { ...existing } : undefined;
  }

  listSessions(): SessionInfo[] {
    return Object.values(this.state.sessions)
      .map((s) => ({ ...s }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /**
   * Sessions sorted by `updatedAt` desc, optionally filtered to a channel group.
   * A session belongs to a group via its `channelGroup`, the `<channel>::` chatId
   * prefix, or "photon" for unqualified legacy chat ids.
   */
  listSessionsByChannel(channelGroup?: string): SessionInfo[] {
    if (!channelGroup) {
      return this.listSessions();
    }
    const target = channelGroup.trim().toLowerCase();
    const matched: SessionInfo[] = [];
    for (const session of Object.values(this.state.sessions)) {
      if (sessionChannelGroup(session) === target) {
        matched.push({ ...session });
      }
    }
    return matched.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /**
   * Count stored sessions belonging to a channel group in a single pass
   * without cloning or sorting.
   */
  countSessionsByChannel(channelGroup: string, excludeChatId?: string): number {
    const target = channelGroup.trim().toLowerCase();
    let count = 0;
    for (const session of Object.values(this.state.sessions)) {
      if (
        session.chatId !== excludeChatId &&
        sessionChannelGroup(session) === target
      ) {
        count += 1;
      }
    }
    return count;
  }

  /**
   * Count stored sessions per normalized channel group in a single pass
   * without cloning or sorting.
   */
  countSessionsByChannelGroup(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const session of Object.values(this.state.sessions)) {
      const group = sessionChannelGroup(session);
      counts.set(group, (counts.get(group) ?? 0) + 1);
    }
    return counts;
  }

  private applyChannelBinding(
    channel: string,
  ): { isNew: boolean; record: BoundChannelRecord } {
    const name = channel.trim().toLowerCase();
    if (!name) {
      return {
        isNew: false,
        record: { channel: name, groupName: name, firstBoundAt: Date.now() },
      };
    }
    const existing = this.state.boundChannels[name];
    if (existing) {
      return { isNew: false, record: { ...existing } };
    }
    const record: BoundChannelRecord = {
      channel: name,
      groupName: name,
      firstBoundAt: Date.now(),
    };
    this.state.boundChannels[name] = record;
    return { isNew: true, record: { ...record } };
  }

  /**
   * Register a channel as a bound session group (idempotent). Returns whether the
   * binding was newly created so callers can log first-time bindings.
   */
  async ensureChannelBinding(
    channel: string,
  ): Promise<{ isNew: boolean; record: BoundChannelRecord }> {
    const result = this.applyChannelBinding(channel);
    if (result.isNew) {
      await this.save();
    }
    return result;
  }

  getBoundChannels(): BoundChannelRecord[] {
    return Object.values(this.state.boundChannels).map((record) => ({ ...record }));
  }

  async upsertSession(
    info: SessionInfo,
    options?: { ensureChannelBinding?: string },
  ): Promise<void> {
    this.state.sessions[info.chatId] = {
      ...info,
      cwd: info.cwd ? normalizeAcpCwd(info.cwd) : info.cwd,
    };
    if (options?.ensureChannelBinding) {
      this.applyChannelBinding(options.ensureChannelBinding);
    }
    await this.save();
  }

  async deleteSession(chatId: string): Promise<boolean> {
    if (!(chatId in this.state.sessions)) {
      return false;
    }
    delete this.state.sessions[chatId];
    await this.save();
    return true;
  }

  async isApprovedSender(senderId: string): Promise<boolean> {
    await this.refreshStateFromDisk();
    const norm = normalizeStoreSenderKey(senderId);
    if (!norm) {
      return false;
    }
    return this.state.approvedSenders.includes(norm);
  }

  async addApprovedSender(senderId: string): Promise<boolean> {
    return this.mutatePairings(() => this.addApprovedSenderLocked(senderId));
  }

  private async addApprovedSenderLocked(senderId: string): Promise<boolean> {
    const norm = normalizeStoreSenderKey(senderId);
    if (!norm) {
      return false;
    }
    if (this.state.approvedSenders.includes(norm)) {
      return false;
    }
    this.state.approvedSenders.push(norm);
    await this.save();
    return true;
  }

  async revokeApprovedSender(senderId: string): Promise<boolean> {
    return this.mutatePairings(() => this.revokeApprovedSenderLocked(senderId));
  }

  private async revokeApprovedSenderLocked(senderId: string): Promise<boolean> {
    const norm = normalizeStoreSenderKey(senderId);
    if (!norm) {
      return false;
    }
    const before = this.state.approvedSenders.length;
    this.state.approvedSenders = this.state.approvedSenders.filter(
      (item) => item !== norm,
    );
    if (this.state.approvedSenders.length === before) {
      return false;
    }
    await this.save();
    return true;
  }

  async listApprovedSenders(): Promise<string[]> {
    await this.refreshStateFromDisk();
    return [...this.state.approvedSenders];
  }

  /** Return a copy of the currently loaded approved senders without hitting disk. */
  getApprovedSendersSnapshot(): string[] {
    return [...this.state.approvedSenders];
  }

  private pruneExpiredPairings(now: number): boolean {
    const before = this.state.pendingPairings.length;
    this.state.pendingPairings = this.state.pendingPairings.filter(
      (entry) => entry.expiresAt > now,
    );
    return this.state.pendingPairings.length !== before;
  }

  async createOrGetPairing(senderId: string): Promise<PairingIssueResult> {
    return this.mutatePairings(() => this.createOrGetPairingLocked(senderId));
  }

  private async createOrGetPairingLocked(senderId: string): Promise<PairingIssueResult> {
    const norm = normalizeStoreSenderKey(senderId);
    if (!norm) {
      return { shouldNotify: false, reason: "max_pending" };
    }

    const now = Date.now();
    const pruned = this.pruneExpiredPairings(now);

    const existing = this.state.pendingPairings.find(
      (entry) => entry.senderId === norm,
    );
    if (existing) {
      if (now - existing.lastNotifiedAt < PAIRING_RATE_LIMIT_MS) {
        if (pruned) {
          await this.save();
        }
        return {
          code: existing.code,
          expiresAt: existing.expiresAt,
          shouldNotify: false,
          reason: "rate_limited",
        };
      }
      existing.lastNotifiedAt = now;
      await this.save();
      return {
        code: existing.code,
        expiresAt: existing.expiresAt,
        shouldNotify: true,
        reason: "created",
      };
    }

    if (this.state.pendingPairings.length >= MAX_PENDING_PAIRINGS) {
      if (pruned) {
        await this.save();
      }
      return { shouldNotify: false, reason: "max_pending" };
    }

    let code = generatePairingCode();
    const existingCodes = new Set(
      this.state.pendingPairings.map((p) => p.code),
    );
    while (existingCodes.has(code)) {
      code = generatePairingCode();
    }

    const entry: PendingPairing = {
      code,
      senderId: norm,
      createdAt: now,
      expiresAt: now + PAIRING_TTL_MS,
      lastNotifiedAt: now,
    };
    this.state.pendingPairings.push(entry);
    await this.save();

    return {
      code: entry.code,
      expiresAt: entry.expiresAt,
      shouldNotify: true,
      reason: "created",
    };
  }

  async approvePairing(request: string | PendingPairing): Promise<PairingApprovalResult> {
    if (typeof request !== "string") {
      await this.ensureDataDir();
      return this.withFileLock(async () => {
        // Re-read the primary under the lock; a menu selection is only valid
        // for the request that was shown. Missing/corrupt primary, a replaced
        // entry, a duplicate code or an expired request are refusals, not
        // failed guesses, so they never count toward the lockout.
        if ((await this.loadPrimaryOnly()) !== "loaded") {
          return { ok: false, reason: "invalid_code" };
        }
        return this.approvePairingLocked(request);
      });
    }
    return this.mutatePairings(() => this.approvePairingLocked(request));
  }

  private async approvePairingLocked(request: string | PendingPairing): Promise<PairingApprovalResult> {
    const selected = typeof request === "string" ? undefined : request;
    const normalizedCode = (typeof request === "string" ? request : request.code).trim().toUpperCase();
    const now = Date.now();

    if (
      this.state.pairingLockedUntil !== undefined &&
      this.state.pairingLockedUntil > now
    ) {
      return {
        ok: false,
        reason: "locked",
        retryAfterMs: this.state.pairingLockedUntil - now,
      };
    }

    let idx = -1;
    for (let i = 0; i < this.state.pendingPairings.length; i += 1) {
      if (timingSafeCodeMatch(this.state.pendingPairings[i]!.code, normalizedCode)) {
        if (selected && idx !== -1) return { ok: false, reason: "invalid_code" };
        idx = i;
      }
    }

    const entry = this.state.pendingPairings[idx];
    // The menu confirms a specific request. A stale selection is not a failed guess.
    if (selected && (
      !entry || entry.senderId !== selected.senderId || entry.createdAt !== selected.createdAt ||
      entry.expiresAt !== selected.expiresAt || entry.expiresAt <= now
    )) {
      return { ok: false, reason: "invalid_code" };
    }

    if (
      this.state.pairingLockedUntil !== undefined &&
      this.state.pairingLockedUntil <= now
    ) {
      this.state.pairingLockedUntil = undefined;
      this.state.pairingFailedAttempts = 0;
    }

    if (!entry) {
      this.pruneExpiredPairings(now);
      return await this.recordFailedApproval(now, "invalid_code");
    }

    if (entry.expiresAt <= now) {
      this.state.pendingPairings.splice(idx, 1);
      return await this.recordFailedApproval(now, "expired");
    }

    this.state.pendingPairings.splice(idx, 1);
    this.state.pairingFailedAttempts = 0;
    this.state.pairingLockedUntil = undefined;

    const senderNorm = normalizeStoreSenderKey(entry.senderId);
    if (senderNorm && !this.state.approvedSenders.includes(senderNorm)) {
      this.state.approvedSenders.push(senderNorm);
    }

    await this.save();
    return {
      ok: true,
      senderId: senderNorm || entry.senderId,
      reason: "approved",
    };
  }

  private async recordFailedApproval(
    now: number,
    baseReason: "invalid_code" | "expired",
  ): Promise<PairingApprovalResult> {
    this.state.pairingFailedAttempts += 1;
    if (this.state.pairingFailedAttempts >= MAX_PAIRING_FAILED_ATTEMPTS) {
      this.state.pairingLockedUntil = now + PAIRING_LOCKOUT_MS;
      await this.save();
      return {
        ok: false,
        reason: "locked",
        remainingAttempts: 0,
        retryAfterMs: PAIRING_LOCKOUT_MS,
      };
    }

    await this.save();
    return {
      ok: false,
      reason: baseReason,
      remainingAttempts:
        MAX_PAIRING_FAILED_ATTEMPTS - this.state.pairingFailedAttempts,
    };
  }

  async listPendingPairings(): Promise<PendingPairing[]> {
    await this.refreshStateFromDisk();
    const now = Date.now();
    return this.state.pendingPairings
      .filter((entry) => entry.expiresAt > now)
      .map((entry) => ({ ...entry }));
  }

  async clearPendingPairings(): Promise<number> {
    return this.mutatePairings(() => this.clearPendingPairingsLocked());
  }

  private async clearPendingPairingsLocked(): Promise<number> {
    const count = this.state.pendingPairings.length;
    this.state.pendingPairings = [];
    this.state.pairingFailedAttempts = 0;
    this.state.pairingLockedUntil = undefined;
    await this.save();
    return count;
  }

  getLoops(): LoopJob[] {
    return this.state.loops.map((job) => ({ ...job }));
  }

  async upsertLoop(job: LoopJob): Promise<void> {
    const idx = this.state.loops.findIndex((item) => item.id === job.id);
    if (idx === -1) {
      this.state.loops.push({ ...job });
    } else {
      this.state.loops[idx] = { ...job };
    }
    await this.save();
  }

  async deleteLoop(id: string): Promise<boolean> {
    const before = this.state.loops.length;
    this.state.loops = this.state.loops.filter((item) => item.id !== id);
    if (this.state.loops.length === before) {
      return false;
    }
    await this.save();
    return true;
  }

  getHomeChatId(): string | undefined {
    return this.state.homeChatId;
  }

  async setHomeChatId(chatId: string | undefined): Promise<void> {
    this.state.homeChatId = chatId;
    await this.save();
  }

  getWorkspaces(): Record<string, string> {
    return { ...(this.state.workspaces ?? {}) };
  }

  getWorkspace(alias: string): string | undefined {
    const key = alias.trim().toLowerCase().replace(/^@+/, "");
    if (!key) return undefined;
    return this.state.workspaces?.[key];
  }

  async setWorkspace(alias: string, dirPath: string): Promise<string> {
    const key = alias.trim().toLowerCase().replace(/^@+/, "");
    if (!key || !/^[a-z0-9._-]+$/.test(key)) {
      throw new Error("Workspace alias must match [a-z0-9._-]+");
    }
    this.state.workspaces ??= {};
    this.state.workspaces[key] = normalizeAcpCwd(dirPath);
    await this.save();
    return key;
  }

  async deleteWorkspace(alias: string): Promise<boolean> {
    const key = alias.trim().toLowerCase().replace(/^@+/, "");
    if (!key || !this.state.workspaces || !(key in this.state.workspaces)) {
      return false;
    }
    delete this.state.workspaces[key];
    await this.save();
    return true;
  }
}