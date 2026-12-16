import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as realDelay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { importGatewayBundle } from "../src/backup.js";
import { LoopScheduler } from "../src/gateway/scheduler.js";
import {
  CURRENT_STATE_VERSION,
  GatewayStore,
  migratePersistedState,
} from "../src/gateway/store.js";
import type {
  ChannelAdapter,
  OutboundMessage,
  SessionInfo,
} from "../src/types.js";

const tempDirs: string[] = [];

async function createTempDir(prefix = "agw-wave11-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function readJson(file: string): Promise<Record<string, unknown>> {
  return JSON.parse(await fs.readFile(file, "utf8")) as Record<string, unknown>;
}

async function fileExists(file: string): Promise<boolean> {
  try {
    await fs.stat(file);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate: () => boolean, attempts = 400): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) {
      return;
    }
    await realDelay(5);
  }
  throw new Error("Timed out waiting for condition");
}

async function waitForPersistedLoops(file: string, expected: number): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    const parsed = await readJson(file).catch(() => undefined);
    if (Array.isArray(parsed?.loops) && parsed.loops.length === expected) {
      return;
    }
    await realDelay(5);
  }
  throw new Error(`Timed out waiting for ${expected} persisted loops`);
}

/**
 * Advance fake timers in steps until `predicate` holds. The scheduler persists a
 * failed attempt before rescheduling, so the retry timer may appear slightly
 * after the current tick has already been advanced.
 */
async function advanceUntil(
  stepMs: number,
  predicate: () => boolean,
  maxSteps = 40,
): Promise<void> {
  for (let i = 0; i < maxSteps; i += 1) {
    if (predicate()) {
      return;
    }
    await vi.advanceTimersByTimeAsync(stepMs);
    await realDelay(5);
  }
  if (predicate()) {
    return;
  }
  throw new Error("Timed out advancing timers");
}

function makeSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    chatId: "+15550001111",
    sessionId: "sess-a",
    cwd: "/tmp/workspace",
    approvalMode: "interactive",
    busyMode: "queue",
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

class ScriptedChannel implements ChannelAdapter {
  readonly name = "test";
  sent: OutboundMessage[] = [];
  failures: Error[] = [];
  sendAttempts = 0;

  async start(): Promise<void> {}

  async stop(): Promise<void> {}

  isConnected(): boolean {
    return true;
  }

  async sendMessage(msg: OutboundMessage): Promise<{ messageId?: string }> {
    this.sendAttempts += 1;
    const failure = this.failures.shift();
    if (failure) {
      throw failure;
    }
    this.sent.push(msg);
    return { messageId: `out-${this.sent.length}` };
  }
}

describe("GatewayStore persistence hardening", () => {
  it("keeps a state.json.bak snapshot of the previous writer's state", async () => {
    const dataDir = await createTempDir();
    const first = new GatewayStore(dataDir);
    await first.load();
    await first.upsertSession(makeSession({ sessionId: "sess-a" }));

    expect((await fs.readdir(dataDir)).sort()).toEqual(["state.json"]);
    expect(await fileExists(path.join(dataDir, "state.json.bak"))).toBe(false);

    // A second instance (e.g. the daemon after a restart) rolls the prior
    // snapshot into the backup before replacing it.
    const second = new GatewayStore(dataDir);
    await second.load();
    await second.setHomeChatId("+15550001111");

    const backup = await readJson(path.join(dataDir, "state.json.bak"));
    const backupSessions = backup.sessions as Record<string, { sessionId: string }>;
    expect(backupSessions["+15550001111"]?.sessionId).toBe("sess-a");
    expect(backup.homeChatId).toBeUndefined();

    const current = await readJson(path.join(dataDir, "state.json"));
    expect(current.homeChatId).toBe("+15550001111");
    expect((await fs.readdir(dataDir)).sort()).toEqual(["state.json", "state.json.bak"]);
  });

  it("quarantines a corrupt state.json and recovers the last known-good backup", async () => {
    const dataDir = await createTempDir();
    const seed = new GatewayStore(dataDir);
    await seed.load();
    await seed.upsertSession(makeSession({ sessionId: "sess-good" }));

    const backupWriter = new GatewayStore(dataDir);
    await backupWriter.load();
    await backupWriter.setHomeChatId("+15550001111");
    expect(await fileExists(path.join(dataDir, "state.json.bak"))).toBe(true);

    // Truncated JSON as left behind by a crashed writer.
    await fs.writeFile(path.join(dataDir, "state.json"), '{"version":1,"sessions":{');

    const recovered = new GatewayStore(dataDir);
    await recovered.load();

    expect(recovered.wasRecoveredFromBackup()).toBe(true);
    expect(recovered.getSession("+15550001111")?.sessionId).toBe("sess-good");

    const files = await fs.readdir(dataDir);
    expect(files.some((name) => name.startsWith("state.json.corrupt."))).toBe(true);

    // The primary file is rewritten from the backup and parses cleanly again.
    const restored = await readJson(path.join(dataDir, "state.json"));
    const restoredSessions = restored.sessions as Record<string, { sessionId: string }>;
    expect(restoredSessions["+15550001111"]?.sessionId).toBe("sess-good");

    // A store loading clean state reports no recovery.
    const clean = new GatewayStore(dataDir);
    await clean.load();
    expect(clean.wasRecoveredFromBackup()).toBe(false);
  });

  it("migrates legacy unversioned/v0 state to v1 and rejects future schema versions", async () => {
    expect(CURRENT_STATE_VERSION).toBe(1);

    const migrated = migratePersistedState({
      sessions: { "+15550001111": makeSession() },
      approvedSenders: ["+15552223333"],
      pendingPairings: [],
      loops: [
        {
          id: "loop01",
          chatId: "+15550001111",
          prompt: "check build",
          intervalMs: 60_000,
          enabled: true,
          createdAt: 1000,
        },
      ],
      homeChatId: "+15550001111",
      boundChannels: {
        photon: { channel: "photon", groupName: "photon", firstBoundAt: 5 },
      },
    });
    expect(migrated.version).toBe(1);
    expect(Object.keys(migrated.sessions ?? {})).toEqual(["+15550001111"]);
    expect(migrated.approvedSenders).toEqual(["+15552223333"]);
    expect(migrated.loops).toHaveLength(1);
    expect(migrated.homeChatId).toBe("+15550001111");
    expect(Object.keys(migrated.boundChannels ?? {})).toEqual(["photon"]);

    expect(migratePersistedState({ version: 0, sessions: {} }).version).toBe(1);
    expect(() => migratePersistedState({ version: 99 })).toThrow(
      /Unsupported state\.json schema version 99 \(max supported: 1\)/,
    );

    const dataDir = await createTempDir();
    await fs.writeFile(
      path.join(dataDir, "state.json"),
      JSON.stringify({
        sessions: {},
        approvedSenders: ["iMessage;-;+1 (555) 222-3333"],
        pendingPairings: [],
        loops: [],
        homeChatId: "+15550001111",
      }),
    );

    const legacy = new GatewayStore(dataDir);
    await legacy.load();
    expect(legacy.getHomeChatId()).toBe("+15550001111");
    expect(await legacy.isApprovedSender("+15552223333")).toBe(true);

    // The next write persists the upgraded marker.
    await legacy.ensureChannelBinding("photon");
    expect((await readJson(path.join(dataDir, "state.json"))).version).toBe(1);

    const futureDir = await createTempDir();
    await fs.writeFile(path.join(futureDir, "state.json"), JSON.stringify({ version: 99 }));
    const future = new GatewayStore(futureDir);
    await expect(future.load()).rejects.toThrow(
      /Unsupported state\.json schema version 99/,
    );
    // A future schema is never "recovered" by rewriting it as v1.
    expect((await readJson(path.join(futureDir, "state.json"))).version).toBe(99);
  });

  it("clears a malformed stale lockfile and serializes concurrent mutateAtomic updates", async () => {
    const dataDir = await createTempDir();
    const lockPath = path.join(dataDir, "state.json.lock");
    const store = new GatewayStore(dataDir);
    await store.load();

    // Lock left behind by a crashed process that never wrote owner metadata.
    // Only the age fallback can reclaim it, so plant a timestamp well past the
    // staleness window (pid 1 is a live process on Unix, so it cannot be used
    // to model a dead owner).
    await fs.writeFile(lockPath, "{ truncated", { mode: 0o600 });
    const old = new Date(Date.now() - 5 * 60_000);
    await fs.utimes(lockPath, old, old);

    await store.mutateAtomic(async () => {
      await store.addApprovedSender("+15550001001");
    });
    expect(await store.isApprovedSender("+15550001001")).toBe(true);
    expect(await fileExists(lockPath)).toBe(false);

    // Two independent instances (as would happen with a CLI + live daemon)
    // mutate under the same lock without losing either update.
    const other = new GatewayStore(dataDir);
    await Promise.all([
      store.mutateAtomic(async () => {
        await store.addApprovedSender("+15550001002");
      }),
      other.mutateAtomic(async () => {
        await other.addApprovedSender("+15550001003");
      }),
    ]);

    const reloaded = new GatewayStore(dataDir);
    await reloaded.load();
    expect(await reloaded.isApprovedSender("+15550001001")).toBe(true);
    expect(await reloaded.isApprovedSender("+15550001002")).toBe(true);
    expect(await reloaded.isApprovedSender("+15550001003")).toBe(true);
    expect(await fileExists(lockPath)).toBe(false);
  });

  it("reclaims a lock owned by a definitively dead process without waiting for the age window", async () => {
    const dataDir = await createTempDir();
    const lockPath = path.join(dataDir, "state.json.lock");
    const store = new GatewayStore(dataDir);
    await store.load();

    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    const ownerPid = child.pid!;
    await once(child, "exit");
    expect(ownerPid).toBeGreaterThan(0);

    // Freshly acquired, so only owner liveness (not age) can justify reclaim.
    await fs.writeFile(
      lockPath,
      JSON.stringify({ pid: ownerPid, acquiredAt: Date.now() }),
      { mode: 0o600 },
    );

    await store.mutateAtomic(async () => {
      await store.addApprovedSender("+15550001010");
    });
    expect(await store.isApprovedSender("+15550001010")).toBe(true);
    expect(await fileExists(lockPath)).toBe(false);
  });

  it("treats a live foreign owner's pid as authoritative past the stale window", async () => {
    const dataDir = await createTempDir();
    const lockPath = path.join(dataDir, "state.json.lock");
    const store = new GatewayStore(dataDir);
    const internals = store as unknown as {
      isLockStale(staleMs: number): Promise<boolean>;
    };

    // The test runner's parent is a live pid distinct from this process.
    const ownerPid = process.ppid;
    expect(() => process.kill(ownerPid, 0)).not.toThrow();
    await fs.writeFile(
      lockPath,
      JSON.stringify({ pid: ownerPid, acquiredAt: Date.now() - 5 * 60_000 }),
      { mode: 0o600 },
    );
    // Age alone must not make a live owner's lock reclaimable.
    expect(await internals.isLockStale(30_000)).toBe(false);
  });

  it("treats an unprobeable high Windows PID as a live owner instead of age-expiring it", async () => {
    const dataDir = await createTempDir();
    const lockPath = path.join(dataDir, "state.json.lock");
    const store = new GatewayStore(dataDir);
    const internals = store as unknown as {
      isLockStale(staleMs: number): Promise<boolean>;
    };

    // Windows PIDs are unsigned 32-bit DWORDs. Node's process.kill rejects
    // values above the signed int32 maximum, so they must neither be probed
    // nor coerced into a negative pid (which could look like a false ESRCH).
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    const killSpy = vi.spyOn(process, "kill");
    Object.defineProperty(process, "platform", {
      value: "win32",
      configurable: true,
      enumerable: true,
    });
    try {
      await fs.writeFile(
        lockPath,
        JSON.stringify({ pid: 0x8000_0000, acquiredAt: Date.now() - 5 * 60_000 }),
        { mode: 0o600 },
      );
      // Age alone must not expire a lock owned by a still-potentially-live PID.
      expect(await internals.isLockStale(30_000)).toBe(false);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, "platform", platformDescriptor);
      killSpy.mockRestore();
    }
  });

  it("falls back to age when the owner pid is unusable", async () => {
    const dataDir = await createTempDir();
    const lockPath = path.join(dataDir, "state.json.lock");
    const store = new GatewayStore(dataDir);
    const internals = store as unknown as {
      isLockStale(staleMs: number): Promise<boolean>;
    };

    for (const pid of ["not-a-pid", 0, -1, 1.5, 2 ** 32]) {
      await fs.writeFile(
        lockPath,
        JSON.stringify({ pid, acquiredAt: Date.now() - 5 * 60_000 }),
        { mode: 0o600 },
      );
      expect(await internals.isLockStale(30_000)).toBe(true);
    }
  });

  it("retains a live owner's lock while its virtual hold age exceeds the stale window", async () => {
    const dataDir = await createTempDir();
    const lockPath = path.join(dataDir, "state.json.lock");
    const holder = new GatewayStore(dataDir);
    const contender = new GatewayStore(dataDir);
    await holder.load();
    await contender.load();

    let releaseHold!: () => void;
    const holdGate = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    let markHeld!: () => void;
    const held = new Promise<void>((resolve) => {
      markHeld = resolve;
    });

    const holding = holder.mutateAtomic(async () => {
      await holder.addApprovedSender("+15550002001");
      markHeld();
      await holdGate;
    });
    await held;
    expect(await fileExists(lockPath)).toBe(true);

    // Synthetic clock: the holder's lock is now far past the 30s stale window
    // even though only milliseconds of real time have elapsed.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 5 * 60_000);

    let contenderSettled = false;
    const contending = contender.mutateAtomic(async () => {
      await contender.addApprovedSender("+15550002002");
    });
    contending.then(
      () => {
        contenderSettled = true;
      },
      () => {
        contenderSettled = true;
      },
    );

    try {
      // Real backoff retries must all observe the live owner, not steal the lock.
      await realDelay(150);
      expect(contenderSettled).toBe(false);
      expect(await fileExists(lockPath)).toBe(true);
    } finally {
      releaseHold();
      try {
        await Promise.all([holding, contending]);
      } finally {
        vi.useRealTimers();
      }
    }

    const reloaded = new GatewayStore(dataDir);
    await reloaded.load();
    expect(await reloaded.isApprovedSender("+15550002001")).toBe(true);
    expect(await reloaded.isApprovedSender("+15550002002")).toBe(true);
    expect(await fileExists(lockPath)).toBe(false);
  });

  it("skips fs.readFile and fs.mkdir on steady-state upsertSession saves", async () => {
    const dataDir = await createTempDir();
    const store = new GatewayStore(dataDir);
    await store.load();
    await store.upsertSession(makeSession({ sessionId: "sess-1" }));

    const readFileSpy = vi.spyOn(fs, "readFile");
    const mkdirSpy = vi.spyOn(fs, "mkdir");
    try {
      await store.upsertSession(makeSession({ sessionId: "sess-2", updatedAt: 3000 }));
      expect(readFileSpy).not.toHaveBeenCalled();
      expect(mkdirSpy).not.toHaveBeenCalled();
    } finally {
      readFileSpy.mockRestore();
      mkdirSpy.mockRestore();
    }

    const reloaded = new GatewayStore(dataDir);
    await reloaded.load();
    expect(reloaded.getSession("+15550001111")?.sessionId).toBe("sess-2");
  });

  it("coalesces 10 simultaneous upsertSession calls into 1 lock acquisition and 1 atomic rename", async () => {
    const dataDir = await createTempDir();
    const store = new GatewayStore(dataDir);
    await store.load();
    await store.upsertSession(makeSession({ chatId: "seed", sessionId: "sess-seed" }));

    const openSpy = vi.spyOn(fs, "open");
    const renameSpy = vi.spyOn(fs, "rename");
    try {
      await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          store.upsertSession(
            makeSession({
              chatId: `+155500010${i}`,
              sessionId: `sess-burst-${i}`,
              updatedAt: 3000 + i,
            }),
          ),
        ),
      );

      const lockOpens = openSpy.mock.calls.filter(
        ([target]) => String(target) === path.join(dataDir, "state.json.lock"),
      );
      const stateRenames = renameSpy.mock.calls.filter(
        ([, dest]) => String(dest) === path.join(dataDir, "state.json"),
      );
      expect(lockOpens).toHaveLength(1);
      expect(stateRenames).toHaveLength(1);
    } finally {
      openSpy.mockRestore();
      renameSpy.mockRestore();
    }

    expect(await fileExists(path.join(dataDir, "state.json.lock"))).toBe(false);
    const reloaded = new GatewayStore(dataDir);
    await reloaded.load();
    for (let i = 0; i < 10; i += 1) {
      expect(reloaded.getSession(`+155500010${i}`)?.sessionId).toBe(`sess-burst-${i}`);
    }
  });

  it("coalesces staggered concurrent upsertSession calls arriving during an in-flight write", async () => {
    const dataDir = await createTempDir();
    const store = new GatewayStore(dataDir);
    await store.load();
    await store.upsertSession(makeSession({ chatId: "seed", sessionId: "sess-seed" }));

    const origWriteFile = fs.writeFile.bind(fs);
    const writeStarted = Promise.withResolvers<void>();
    const releaseWrite = Promise.withResolvers<void>();
    let pausedOnce = false;

    const openSpy = vi.spyOn(fs, "open");
    const writeFileSpy = vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
      const target = String(args[0]);
      if (!pausedOnce && target.includes("state.json.") && target.endsWith(".tmp")) {
        pausedOnce = true;
        writeStarted.resolve();
        await releaseWrite.promise;
      }
      return origWriteFile(...args);
    });

    try {
      const first = store.upsertSession(
        makeSession({ chatId: "stagger-0", sessionId: "sess-0", updatedAt: 4000 }),
      );
      await writeStarted.promise;

      const staggered = Array.from({ length: 6 }, (_, i) =>
        store.upsertSession(
          makeSession({
            chatId: `stagger-${i + 1}`,
            sessionId: `sess-${i + 1}`,
            updatedAt: 4001 + i,
          }),
        ),
      );

      releaseWrite.resolve();
      await Promise.all([first, ...staggered]);

      const lockOpens = openSpy.mock.calls.filter(
        ([target]) => String(target) === path.join(dataDir, "state.json.lock"),
      );
      // 1 lock cycle for the in-flight batch + 1 coalesced follow-up cycle for all 6 staggered callers.
      expect(lockOpens).toHaveLength(2);
    } finally {
      releaseWrite.resolve();
      writeFileSpy.mockRestore();
      openSpy.mockRestore();
    }

    const reloaded = new GatewayStore(dataDir);
    await reloaded.load();
    for (let i = 0; i < 7; i += 1) {
      expect(reloaded.getSession(`stagger-${i}`)?.sessionId).toBe(`sess-${i}`);
    }
  });

  it("creates state.json.bak on the first write after load and after an external process modifies state.json", async () => {
    const dataDir = await createTempDir();
    const initial = new GatewayStore(dataDir);
    await initial.load();
    await initial.upsertSession(makeSession({ chatId: "chat-a", sessionId: "sess-a" }));
    expect(await fileExists(path.join(dataDir, "state.json.bak"))).toBe(false);

    // First write after load() must back up the previously persisted state.
    const daemon = new GatewayStore(dataDir);
    await daemon.load();
    await daemon.upsertSession(makeSession({ chatId: "chat-b", sessionId: "sess-b" }));

    const firstBackup = await readJson(path.join(dataDir, "state.json.bak"));
    expect((firstBackup.sessions as Record<string, SessionInfo>)["chat-a"]?.sessionId).toBe("sess-a");
    expect((firstBackup.sessions as Record<string, SessionInfo>)["chat-b"]).toBeUndefined();

    // Steady-state write by the same daemon does not overwrite state.json.bak.
    await daemon.upsertSession(makeSession({ chatId: "chat-c", sessionId: "sess-c" }));
    const steadyBackup = await readJson(path.join(dataDir, "state.json.bak"));
    expect((steadyBackup.sessions as Record<string, SessionInfo>)["chat-b"]).toBeUndefined();

    // External process modifies state.json; daemon's next write must back up the external state.
    const external = new GatewayStore(dataDir);
    await external.load();
    await external.upsertSession(makeSession({ chatId: "chat-ext", sessionId: "sess-ext" }));

    await daemon.upsertSession(makeSession({ chatId: "chat-d", sessionId: "sess-d" }));
    const postExternalBackup = await readJson(path.join(dataDir, "state.json.bak"));
    expect((postExternalBackup.sessions as Record<string, SessionInfo>)["chat-ext"]?.sessionId).toBe(
      "sess-ext",
    );
    expect((postExternalBackup.sessions as Record<string, SessionInfo>)["chat-d"]).toBeUndefined();

    const reloaded = new GatewayStore(dataDir);
    await reloaded.load();
    expect(reloaded.getSession("chat-ext")?.sessionId).toBe("sess-ext");
    expect(reloaded.getSession("chat-d")?.sessionId).toBe("sess-d");
  });

  it("recreates dataDir automatically if it is deleted between saves", async () => {
    const dataDir = await createTempDir();
    const store = new GatewayStore(dataDir);
    await store.load();
    await store.upsertSession(makeSession({ sessionId: "sess-before" }));

    await fs.rm(dataDir, { recursive: true, force: true });
    expect(await fileExists(dataDir)).toBe(false);

    const mkdirSpy = vi.spyOn(fs, "mkdir");
    try {
      await store.upsertSession(makeSession({ sessionId: "sess-after", updatedAt: 5000 }));
      expect(mkdirSpy).toHaveBeenCalledWith(dataDir, { recursive: true });
    } finally {
      mkdirSpy.mockRestore();
    }

    const reloaded = new GatewayStore(dataDir);
    await reloaded.load();
    expect(reloaded.getSession("+15550001111")?.sessionId).toBe("sess-after");
    expect(await fileExists(path.join(dataDir, "state.json.lock"))).toBe(false);
  });

  it("rejects waiters of a failing flush batch without wedging subsequent saves", async () => {
    const dataDir = await createTempDir();
    const store = new GatewayStore(dataDir);
    await store.load();
    await store.upsertSession(makeSession({ chatId: "seed", sessionId: "sess-seed" }));

    const origWriteFile = fs.writeFile.bind(fs);
    let failOnce = true;
    const writeFileSpy = vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
      const target = String(args[0]);
      if (failOnce && target.includes("state.json.") && target.endsWith(".tmp")) {
        failOnce = false;
        throw new Error("simulated disk failure");
      }
      return origWriteFile(...args);
    });

    try {
      const results = await Promise.allSettled([
        store.upsertSession(makeSession({ chatId: "fail-1", sessionId: "sess-f1" })),
        store.upsertSession(makeSession({ chatId: "fail-2", sessionId: "sess-f2" })),
      ]);
      expect(results).toHaveLength(2);
      for (const result of results) {
        expect(result.status).toBe("rejected");
        if (result.status === "rejected") {
          expect(String(result.reason)).toContain("simulated disk failure");
        }
      }
    } finally {
      writeFileSpy.mockRestore();
    }

    // Subsequent saves must succeed normally after the failed batch.
    await store.upsertSession(makeSession({ chatId: "recover-1", sessionId: "sess-ok" }));
    const reloaded = new GatewayStore(dataDir);
    await reloaded.load();
    expect(reloaded.getSession("recover-1")?.sessionId).toBe("sess-ok");
    expect(await fileExists(path.join(dataDir, "state.json.lock"))).toBe(false);
  });

  it("defers intermediate saves inside mutateAtomic so bulk import performs 1 write and 0 read-backs", async () => {
    const dataDir = await createTempDir();
    const store = new GatewayStore(dataDir);
    await store.load();
    await store.upsertSession(makeSession({ chatId: "seed", sessionId: "sess-seed" }));

    const bundle = {
      formatVersion: 1,
      exportedAt: "2026-01-01T00:00:00Z",
      homeChatId: "chat-0",
      sessions: Array.from({ length: 100 }, (_, i) =>
        makeSession({
          chatId: `chat-${i}`,
          sessionId: `sess-${i}`,
          updatedAt: 1000 + i,
        }),
      ),
      loops: Array.from({ length: 10 }, (_, i) => ({
        id: `loop-${i}`,
        chatId: `chat-${i}`,
        prompt: `prompt-${i}`,
        intervalMs: 60_000,
        enabled: true,
        createdAt: 1000 + i,
      })),
      workspaces: { main: "/tmp/main", docs: "/tmp/docs" },
      boundChannels: [{ channel: "telegram", groupName: "telegram", firstBoundAt: 1000 }],
    };

    const importer = new GatewayStore(dataDir);
    const writeFileSpy = vi.spyOn(fs, "writeFile");
    const renameSpy = vi.spyOn(fs, "rename");
    const readFileSpy = vi.spyOn(fs, "readFile");
    try {
      const summary = await importer.mutateAtomic(() =>
        importGatewayBundle(importer, bundle),
      );
      expect(summary.sessionsAdded).toBe(100);
      expect(summary.loopsAdded).toBe(10);
      expect(summary.workspacesImported).toBe(2);

      const tmpWrites = writeFileSpy.mock.calls.filter(([target]) =>
        String(target).endsWith(".tmp"),
      );
      const stateRenames = renameSpy.mock.calls.filter(
        ([, dest]) => String(dest) === path.join(dataDir, "state.json"),
      );
      const stateReadBacks = readFileSpy.mock.calls.filter(
        ([target]) => String(target) === path.join(dataDir, "state.json"),
      );
      expect(tmpWrites).toHaveLength(1);
      expect(stateRenames).toHaveLength(1);
      expect(stateReadBacks).toHaveLength(0);
    } finally {
      writeFileSpy.mockRestore();
      renameSpy.mockRestore();
      readFileSpy.mockRestore();
    }

    // Compact JSON (single line) with schema version 1 and backup of prior state.
    const raw = await fs.readFile(path.join(dataDir, "state.json"), "utf8");
    expect(raw.includes("\n")).toBe(false);
    expect(JSON.parse(raw).version).toBe(CURRENT_STATE_VERSION);
    expect(await fileExists(path.join(dataDir, "state.json.bak"))).toBe(true);

    const reloaded = new GatewayStore(dataDir);
    await reloaded.load();
    expect(reloaded.listSessions()).toHaveLength(101);
    expect(reloaded.getLoops()).toHaveLength(10);
    expect(reloaded.getHomeChatId()).toBe("chat-0");
  });

  it("rolls back in-memory state and leaves state.json untouched when mutateAtomic throws", async () => {
    const dataDir = await createTempDir();
    const store = new GatewayStore(dataDir);
    await store.load();
    await store.upsertSession(makeSession({ chatId: "orig", sessionId: "sess-orig" }));
    const beforeRaw = await fs.readFile(path.join(dataDir, "state.json"), "utf8");

    const renameSpy = vi.spyOn(fs, "rename");
    try {
      await expect(
        store.mutateAtomic(async () => {
          await store.upsertSession(makeSession({ chatId: "partial", sessionId: "sess-partial" }));
          await store.ensureChannelBinding("telegram");
          await store.setHomeChatId("partial");
          throw new Error("boom inside mutateAtomic");
        }),
      ).rejects.toThrow("boom inside mutateAtomic");

      expect(renameSpy).not.toHaveBeenCalled();
    } finally {
      renameSpy.mockRestore();
    }

    // Both disk and in-memory state are unchanged.
    expect(await fs.readFile(path.join(dataDir, "state.json"), "utf8")).toBe(beforeRaw);
    expect(store.getSession("orig")?.sessionId).toBe("sess-orig");
    expect(store.getSession("partial")).toBeUndefined();
    expect(store.getBoundChannels()).toEqual([]);
    expect(store.getHomeChatId()).toBeUndefined();
  });

  it("batches multi-step mutations in store.batch() into one write and rolls back on throw", async () => {
    const dataDir = await createTempDir();
    const store = new GatewayStore(dataDir);
    await store.load();
    await store.upsertSession(makeSession({ chatId: "seed", sessionId: "sess-seed" }));

    const renameSpy = vi.spyOn(fs, "rename");
    const readFileSpy = vi.spyOn(fs, "readFile");
    try {
      await store.batch(async () => {
        await store.upsertSession(makeSession({ chatId: "batched-1", sessionId: "sess-b1" }));
        await store.ensureChannelBinding("discord");
        await store.setWorkspace("proj", "/tmp/proj");
      });

      const stateRenames = renameSpy.mock.calls.filter(
        ([, dest]) => String(dest) === path.join(dataDir, "state.json"),
      );
      expect(stateRenames).toHaveLength(1);
      expect(readFileSpy).not.toHaveBeenCalled();
    } finally {
      renameSpy.mockRestore();
      readFileSpy.mockRestore();
    }

    const beforeRaw = await fs.readFile(path.join(dataDir, "state.json"), "utf8");
    await expect(
      store.batch(async () => {
        await store.upsertSession(makeSession({ chatId: "rolled-back", sessionId: "sess-rb" }));
        throw new Error("boom inside batch");
      }),
    ).rejects.toThrow("boom inside batch");

    expect(store.getSession("rolled-back")).toBeUndefined();
    expect(await fs.readFile(path.join(dataDir, "state.json"), "utf8")).toBe(beforeRaw);
  });
});

describe("LoopScheduler one-shot retry", () => {
  const chatId = "+15550001111";

  async function setup(options: { failures?: Error[]; maxRetries?: number } = {}) {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-26T12:00:00Z"));

    const dataDir = await createTempDir();
    const store = new GatewayStore(dataDir);
    await store.load();
    const channel = new ScriptedChannel();
    channel.failures.push(...(options.failures ?? []));

    const scheduler = new LoopScheduler({
      store,
      channel,
      maxOneShotRetries: options.maxRetries ?? 3,
      oneShotRetryDelaysMs: [1000, 2000, 3000],
    });
    scheduler.start();

    return { dataDir, store, channel, scheduler };
  }

  it("retries a transient reminder failure and deletes only after a successful send", async () => {
    const { dataDir, store, channel, scheduler } = await setup({
      failures: [new Error("503 Service Unavailable")],
    });

    const reminder = await scheduler.addReminder(chatId, 5000, "Drink water");
    await vi.advanceTimersByTimeAsync(5000);
    await waitFor(
      () => scheduler.listJobs().find((job) => job.id === reminder.id)?.failedAttempts === 1,
    );

    const failed = scheduler.listJobs().find((job) => job.id === reminder.id);
    expect(failed).toBeDefined();
    expect(failed?.failedAttempts).toBe(1);
    expect(failed?.lastError).toContain("503");
    expect(failed?.nextRunAt).toBe(Date.now() + 1000);
    expect(channel.sent).toHaveLength(0);
    // Reminder retries never spam the broken channel with loop failure notices.
    expect(channel.sendAttempts).toBe(1);
    await waitForPersistedLoops(path.join(dataDir, "state.json"), 1);

    // The retry timer is armed before the failed attempt is persisted, so one
    // backoff tick fires it.
    await vi.advanceTimersByTimeAsync(1000);
    await waitFor(() => channel.sent.length === 1);
    await waitFor(() => scheduler.listJobs().length === 0);

    expect(channel.sent[0]?.text).toBe("⏰ Reminder: Drink water");
    await waitForPersistedLoops(path.join(dataDir, "state.json"), 0);
    expect(store.getLoops()).toHaveLength(0);
    scheduler.stop();
  });

  it("stops retrying and cleans up once maxOneShotRetries is exhausted", async () => {
    const { channel, scheduler } = await setup({
      failures: [
        new Error("503 Service Unavailable"),
        new Error("request timed out"),
        new Error("502 Bad Gateway"),
        new Error("ECONNRESET"),
      ],
      maxRetries: 2,
    });

    const reminder = await scheduler.addReminder(chatId, 5000, "Buy milk");

    await vi.advanceTimersByTimeAsync(5000);
    await waitFor(
      () => scheduler.listJobs().find((job) => job.id === reminder.id)?.failedAttempts === 1,
    );
    await vi.advanceTimersByTimeAsync(1000);
    await waitFor(
      () => scheduler.listJobs().find((job) => job.id === reminder.id)?.failedAttempts === 2,
    );

    // Third failure exceeds the retry budget and removes the job.
    await vi.advanceTimersByTimeAsync(2000);
    await waitFor(() => scheduler.listJobs().length === 0);

    expect(channel.sendAttempts).toBe(3);
    expect(channel.sent).toHaveLength(0);

    // Nothing is re-scheduled after cleanup.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(scheduler.listJobs()).toHaveLength(0);
    expect(channel.sendAttempts).toBe(3);
    scheduler.stop();
  });

  it("stops immediately on a permanent dead-target failure without futile retries", async () => {
    const { channel, scheduler } = await setup({
      failures: [new Error("403 Forbidden: bot was blocked by the user")],
      maxRetries: 3,
    });

    const reminder = await scheduler.addReminder(chatId, 5000, "Stand up");
    await advanceUntil(5000, () => scheduler.listJobs().length === 0);

    expect(channel.sendAttempts).toBe(1);
    expect(channel.sent).toHaveLength(0);
    expect(channel.failures).toHaveLength(0);
    expect(scheduler.getDeadTargetRegistry().isDead(chatId).dead).toBe(true);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(scheduler.listJobs()).toHaveLength(0);
    expect(channel.sendAttempts).toBe(1);
    expect(scheduler.listJobs().find((job) => job.id === reminder.id)).toBeUndefined();
    scheduler.stop();
  });
});