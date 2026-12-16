import { execFileSync, spawnSync } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runPairCommand } from "../src/cli.js";
import { GatewayStore, type PersistedState } from "../src/gateway/store.js";
import type { SessionInfo } from "../src/types.js";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agw-pairing-sync-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function readState(dataDir: string): Promise<Record<string, unknown>> {
  return JSON.parse(
    await fs.readFile(path.join(dataDir, "state.json"), "utf8"),
  ) as Record<string, unknown>;
}

function session(chatId: string): SessionInfo {
  return {
    chatId,
    sessionId: `sess-${chatId}`,
    cwd: "C:/tmp",
    approvalMode: "interactive",
    busyMode: "queue",
    createdAt: 1,
    updatedAt: 2,
  };
}

describe("cross-process pairing state propagation", () => {
  it.each([
    ["clear", "--help"],
    ["clear", "-h"],
  ])("prints usage without clearing pending pairings for `pair %s %s`", async (...args) => {
    const dataDir = await createTempDir();
    const store = new GatewayStore(dataDir);
    await store.load();
    const issued = await store.createOrGetPairing("telegram:help-guard");
    expect(issued.code).toBeDefined();
    const before = await fs.readFile(path.join(dataDir, "state.json"), "utf8");
    expect(await store.listPendingPairings()).toHaveLength(1);

    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      logs.push(parts.map(String).join(" "));
    });
    try {
      expect(await runPairCommand(args, dataDir)).toBe(0);
    } finally {
      spy.mockRestore();
    }

    expect(logs.join("\n")).toContain("Usage:");
    expect(logs.join("\n")).not.toContain("Cleared");
    expect(await fs.readFile(path.join(dataDir, "state.json"), "utf8")).toBe(before);
    const reloaded = new GatewayStore(dataDir);
    await reloaded.load();
    expect((await reloaded.listPendingPairings()).map((p) => p.code)).toEqual([issued.code]);
  });

  it("does not replace state.json for a no-op transaction", async () => {
    const dir = await createTempDir();
    const store = new GatewayStore(dir);
    await store.upsertSession(session("telegram:home"));
    const file = path.join(dir, "state.json");
    const past = new Date("2026-01-01T00:00:00Z");
    await fs.utimes(file, past, past);
    const before = (await fs.stat(file)).mtimeMs;

    await store.mutateAtomic(() => {});

    expect((await fs.stat(file)).mtimeMs).toBe(before);
  });

  it("keeps independent transactions on the same store in order", async () => {
    const store = new GatewayStore(await createTempDir());
    await store.load();
    const events: string[] = [];
    const first = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const writing = store.mutateAtomic(async () => {
      events.push("first started");
      first.resolve();
      await finish.promise;
      await store.upsertSession(session("telegram:first"));
      events.push("first finished");
    });
    await first.promise;
    const next = store.mutateAtomic(() => {
      events.push("second started");
    });
    await Promise.race([next, new Promise<void>((resolve) => setTimeout(resolve, 50))]);
    finish.resolve();
    await Promise.all([writing, next]);
    expect(events).toEqual(["first started", "first finished", "second started"]);
  });

  it("preserves an updated loop when an older store later saves a session", async () => {
    const dir = await createTempDir();
    const writer = new GatewayStore(dir);
    const loop = {
      id: "loop-1", chatId: "telegram:home", prompt: "check build",
      intervalMs: 60_000, enabled: true, createdAt: 1,
    };
    await writer.upsertLoop(loop);
    const daemon = new GatewayStore(dir);
    await daemon.load();
    await writer.upsertLoop({ ...loop, enabled: false });

    await daemon.upsertSession(session("telegram:home"));
    await writer.load();
    expect(writer.getLoops()[0]?.enabled).toBe(false);
  });

  it("does not overwrite a newer state schema after loading", async () => {
    const dir = await createTempDir();
    const store = new GatewayStore(dir);
    await store.load();
    const file = path.join(dir, "state.json");
    const future = JSON.stringify({ version: 99 });
    await fs.writeFile(file, future);

    await expect(store.upsertSession(session("telegram:home"))).rejects.toThrow(/Unsupported state\.json schema/);
    expect(await fs.readFile(file, "utf8")).toBe(future);
  });

  it("makes a CLI approval immediately visible to a running store", async () => {
    const dataDir = await createTempDir();
    const daemon = new GatewayStore(dataDir);
    await daemon.load();

    const created = await daemon.createOrGetPairing("telegram:alice");
    expect(created.code).toBeDefined();

    expect(await runPairCommand(["approve", created.code!], dataDir)).toBe(0);

    // The already-loaded daemon must not need a restart to honour the CLI approval.
    expect(await daemon.isApprovedSender("telegram:alice")).toBe(true);
    expect(await daemon.listApprovedSenders()).toContain("telegram:alice");
    expect(await daemon.listPendingPairings()).toHaveLength(0);
  });

  it("does not resurrect a CLI-revoked sender on later daemon writes", async () => {
    const dataDir = await createTempDir();
    const daemon = new GatewayStore(dataDir);
    await daemon.load();
    await daemon.addApprovedSender("telegram:bob");

    expect(await runPairCommand(["revoke", "telegram:bob"], dataDir)).toBe(0);

    // A daemon write after the external revocation must not restore the stale copy.
    await daemon.upsertSession(session("telegram:bob"));
    await daemon.createOrGetPairing("telegram:bob");

    const reloaded = new GatewayStore(dataDir);
    await reloaded.load();
    expect(await reloaded.isApprovedSender("telegram:bob")).toBe(false);
    expect(reloaded.getSession("telegram:bob")?.sessionId).toBe(
      "sess-telegram:bob",
    );
    expect((await reloaded.listPendingPairings()).map((entry) => entry.senderId)).toEqual([
      "telegram:bob",
    ]);
  });

  it("preserves CLI-created pending codes and approvals across daemon writes", async () => {
    const dataDir = await createTempDir();
    const daemon = new GatewayStore(dataDir);
    await daemon.load();
    const alice = await daemon.createOrGetPairing("telegram:alice");
    expect(alice.code).toBeDefined();

    // A second process (the pair CLI store) approves alice and creates a new code.
    expect(await runPairCommand(["approve", alice.code!], dataDir)).toBe(0);
    const cli = new GatewayStore(dataDir);
    await cli.load();
    const carol = await cli.createOrGetPairing("telegram:carol");
    expect(carol.code).toBeDefined();

    await daemon.upsertSession(session("telegram:home"));

    const reloaded = new GatewayStore(dataDir);
    await reloaded.load();
    expect(await reloaded.isApprovedSender("telegram:alice")).toBe(true);
    expect((await reloaded.listPendingPairings()).map((entry) => entry.code)).toEqual([
      carol.code,
    ]);
    expect(reloaded.getSession("telegram:home")?.sessionId).toBe(
      "sess-telegram:home",
    );
  });

  it("clears pending codes created by another process and reports their count", async () => {
    const dataDir = await createTempDir();
    const daemon = new GatewayStore(dataDir);
    await daemon.load();
    await daemon.createOrGetPairing("telegram:daemon-local");

    const cli = new GatewayStore(dataDir);
    await cli.load();
    await cli.createOrGetPairing("telegram:external");

    expect(await daemon.clearPendingPairings()).toBe(2);
    expect(await daemon.listPendingPairings()).toHaveLength(0);

    const reloaded = new GatewayStore(dataDir);
    await reloaded.load();
    expect(await reloaded.listPendingPairings()).toHaveLength(0);
  });

  it("refreshes paired reads when another process rewrites state", async () => {
    const dataDir = await createTempDir();
    const daemon = new GatewayStore(dataDir);
    await daemon.load();

    const first = new GatewayStore(dataDir);
    await first.load();
    await first.addApprovedSender("telegram:alice");
    await first.addApprovedSender("telegram:bob");

    expect(await daemon.listApprovedSenders()).toEqual([
      "telegram:alice",
      "telegram:bob",
    ]);
    expect(await daemon.isApprovedSender("telegram:bob")).toBe(true);

    const second = new GatewayStore(dataDir);
    await second.load();
    await second.revokeApprovedSender("telegram:bob");

    expect(await daemon.listApprovedSenders()).toEqual(["telegram:alice"]);
    expect(await daemon.isApprovedSender("telegram:bob")).toBe(false);
  });

  it("does not resurrect pending codes after an external clear", async () => {
    const dataDir = await createTempDir();
    const daemon = new GatewayStore(dataDir);
    await daemon.load();
    await daemon.createOrGetPairing("telegram:daemon-local");

    const cli = new GatewayStore(dataDir);
    await cli.load();
    await cli.createOrGetPairing("telegram:external");
    expect(await runPairCommand(["clear"], dataDir)).toBe(0);

    await daemon.upsertSession(session("telegram:home"));

    const reloaded = new GatewayStore(dataDir);
    await reloaded.load();
    expect(await reloaded.listPendingPairings()).toHaveLength(0);
    expect(reloaded.getSession("telegram:home")?.sessionId).toBe(
      "sess-telegram:home",
    );
  });

  it("does not clobber sessions written by another process during a pairing update", async () => {
    const dataDir = await createTempDir();
    const daemon = new GatewayStore(dataDir);
    await daemon.load();

    const cli = new GatewayStore(dataDir);
    await cli.load();
    await cli.upsertSession(session("telegram:external"));

    await daemon.addApprovedSender("telegram:new");

    const reloaded = new GatewayStore(dataDir);
    await reloaded.load();
    expect(await reloaded.isApprovedSender("telegram:new")).toBe(true);
    expect(reloaded.getSession("telegram:external")?.sessionId).toBe(
      "sess-telegram:external",
    );
  });

  it("detects an equal-mtime, equal-size atomic-style replacement", async () => {
    const dataDir = await createTempDir();
    const statePath = path.join(dataDir, "state.json");
    const daemon = new GatewayStore(dataDir);
    await daemon.load();
    await daemon.addApprovedSender("telegram:aaaa");

    const before = await fs.stat(statePath);
    const state = await readState(dataDir);
    state.approvedSenders = ["telegram:bbbb"];
    const sameLengthJson = JSON.stringify(state, null, 2);
    expect(sameLengthJson.length).toBe(
      (await fs.readFile(statePath, "utf8")).length,
    );

    const replacement = `${statePath}.tmp`;
    await fs.writeFile(replacement, sameLengthJson, "utf8");
    await fs.utimes(replacement, before.atime, before.mtime);
    await fs.rename(replacement, statePath);

    expect(await daemon.isApprovedSender("telegram:bbbb")).toBe(true);
    expect(await daemon.isApprovedSender("telegram:aaaa")).toBe(false);
  });

  it("honours a lockout recorded by another process before deciding", async () => {
    const dataDir = await createTempDir();
    const daemon = new GatewayStore(dataDir);
    await daemon.load();
    const issued = await daemon.createOrGetPairing("telegram:dave");

    const cli = new GatewayStore(dataDir);
    await cli.load();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await cli.approvePairing("BADCODE9");
    }

    // The daemon decision must be made against the current (locked) state.
    const duringLock = await daemon.approvePairing(issued.code!);
    expect(duringLock.ok).toBe(false);
    expect(duringLock.reason).toBe("locked");

    // Daemon writes must not reset the lockout recorded on disk.
    await daemon.upsertSession(session("telegram:home"));
    const reloaded = new GatewayStore(dataDir);
    await reloaded.load();
    const stillLocked = await reloaded.approvePairing(issued.code!);
    expect(stillLocked.ok).toBe(false);
    expect(stillLocked.reason).toBe("locked");
  });

  it("accumulates failed attempts made by different processes", async () => {
    const dataDir = await createTempDir();
    const daemon = new GatewayStore(dataDir);
    await daemon.load();
    const cli = new GatewayStore(dataDir);
    await cli.load();

    const first = await cli.approvePairing("BADCODE1");
    expect(first.reason).toBe("invalid_code");
    expect(first.remainingAttempts).toBe(4);

    const second = await daemon.approvePairing("BADCODE2");
    expect(second.reason).toBe("invalid_code");
    expect(second.remainingAttempts).toBe(3);

    const reloaded = new GatewayStore(dataDir);
    await reloaded.load();
    const third = await reloaded.approvePairing("BADCODE3");
    expect(third.remainingAttempts).toBe(2);
  });

  it("preserves unrelated records written by another process", async () => {
    const dataDir = await createTempDir();
    const daemon = new GatewayStore(dataDir);
    await daemon.load();

    const cli = new GatewayStore(dataDir);
    await cli.load();
    await cli.upsertLoop({
      id: "loop-cli",
      chatId: "telegram:home",
      prompt: "check build",
      intervalMs: 60_000,
      enabled: true,
      createdAt: 1,
    });
    await cli.setWorkspace("project", "C:/tmp/project");
    await cli.setHomeChatId("telegram:home");
    const expectedWorkspace = cli.getWorkspace("project");

    // Daemon updates after those external writes must keep all of them.
    await daemon.upsertSession(session("telegram:home"));
    await daemon.addApprovedSender("telegram:new");

    const reloaded = new GatewayStore(dataDir);
    await reloaded.load();
    expect(await reloaded.isApprovedSender("telegram:new")).toBe(true);
    expect(reloaded.getLoops().map((loop) => loop.id)).toEqual(["loop-cli"]);
    expect(reloaded.getWorkspace("project")).toBe(expectedWorkspace);
    expect(reloaded.getHomeChatId()).toBe("telegram:home");
    expect(reloaded.getSession("telegram:home")?.sessionId).toBe(
      "sess-telegram:home",
    );
  });

  it("keeps an atomic import and pending codes written before it", async () => {
    const dataDir = await createTempDir();
    const daemon = new GatewayStore(dataDir);
    await daemon.load();
    const issued = await daemon.createOrGetPairing("telegram:alice");

    const bundle = {
      formatVersion: 1,
      exportedAt: "2026-01-01T00:00:00Z",
      sessions: [session("telegram:imported")],
      loops: [],
      workspaces: { project: "C:/tmp/project" },
      boundChannels: [],
    };
    const bundleFile = path.join(dataDir, "bundle.json");
    await fs.writeFile(bundleFile, JSON.stringify(bundle));
    const runImport = (...args: string[]) => execFileSync(process.execPath, [
      createRequire(import.meta.url).resolve("tsx/cli"),
      fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
      "import", bundleFile, ...args,
    ], { cwd: dataDir, env: { ...process.env, DATA_DIR: dataDir }, encoding: "utf8" });
    const statePath = path.join(dataDir, "state.json");
    const before = await fs.readFile(statePath, "utf8");
    expect(runImport("--dry-run")).toContain("[DRY RUN]");
    expect(await fs.readFile(statePath, "utf8")).toBe(before);
    expect(runImport()).toContain("Sessions:   +1 added");

    // A daemon write after the import must keep both sides' changes.
    await daemon.upsertSession(session("telegram:home"));

    const reloaded = new GatewayStore(dataDir);
    await reloaded.load();
    expect(reloaded.getSession("telegram:imported")?.sessionId).toBe(
      "sess-telegram:imported",
    );
    expect(reloaded.getWorkspace("project")).toBeDefined();
    expect(reloaded.getHomeChatId()).toBeUndefined();
    expect((await reloaded.listPendingPairings()).map((entry) => entry.code)).toEqual([
      issued.code,
    ]);
  });

  describe("import --dry-run primary-state guard", () => {
    async function setupBundle(): Promise<{ root: string; bundleFile: string }> {
      const root = await createTempDir();
      const bundleFile = path.join(root, "bundle.json");
      await fs.writeFile(bundleFile, JSON.stringify({
        formatVersion: 1,
        exportedAt: "2026-01-01T00:00:00Z",
        sessions: [session("telegram:dry")],
        loops: [],
        workspaces: {},
        boundChannels: [],
      }));
      return { root, bundleFile };
    }

    function runDryImport(bundleFile: string, dataDir: string) {
      return spawnSync(process.execPath, [
        createRequire(import.meta.url).resolve("tsx/cli"),
        fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
        "import", bundleFile, "--dry-run",
      ], { cwd: path.dirname(bundleFile), env: { ...process.env, DATA_DIR: dataDir }, encoding: "utf8" });
    }

    async function seedBackup(dataDir: string): Promise<Buffer> {
      await fs.mkdir(dataDir);
      const seed = new GatewayStore(path.join(path.dirname(dataDir), "seed"));
      await seed.upsertSession(session("telegram:backup"));
      const bytes = await fs.readFile(seed.stateFilePath);
      await fs.writeFile(path.join(dataDir, "state.json.bak"), bytes);
      return bytes;
    }

    it("reports counts for a valid primary without writing", async () => {
      const { root, bundleFile } = await setupBundle();
      const dataDir = path.join(root, "data");
      const store = new GatewayStore(dataDir);
      await store.load();
      await store.upsertSession(session("telegram:dry"));
      const before = await fs.readFile(path.join(dataDir, "state.json"), "utf8");

      const result = runDryImport(bundleFile, dataDir);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("[DRY RUN]");
      expect(result.stdout).toContain("Sessions:   +0 added, 0 updated, 1 skipped");
      expect(await fs.readFile(path.join(dataDir, "state.json"), "utf8")).toBe(before);
      expect(await fs.readdir(dataDir)).toEqual(["state.json"]);
    });

    it("leaves a missing data directory absent", async () => {
      const { root, bundleFile } = await setupBundle();
      const dataDir = path.join(root, "absent-data");

      const result = runDryImport(bundleFile, dataDir);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("[DRY RUN]");
      expect(result.stdout).toContain("Sessions:   +1 added");
      await expect(fs.lstat(dataDir)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("rejects backup-only state without creating a primary", async () => {
      const { root, bundleFile } = await setupBundle();
      const dataDir = path.join(root, "data");
      const backup = await seedBackup(dataDir);

      const result = runDryImport(bundleFile, dataDir);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain("Dry run does not restore backups");
      expect(await fs.readdir(dataDir)).toEqual(["state.json.bak"]);
      expect(await fs.readFile(path.join(dataDir, "state.json.bak"))).toEqual(backup);
    });

    it("rejects a corrupt primary with backup without quarantining", async () => {
      const { root, bundleFile } = await setupBundle();
      const dataDir = path.join(root, "data");
      const backup = await seedBackup(dataDir);
      const broken = Buffer.from("{not json");
      await fs.writeFile(path.join(dataDir, "state.json"), broken);

      const result = runDryImport(bundleFile, dataDir);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toMatch(/State file is unreadable or corrupt/);
      expect((await fs.readdir(dataDir)).sort()).toEqual(["state.json", "state.json.bak"]);
      expect(await fs.readFile(path.join(dataDir, "state.json"))).toEqual(broken);
      expect(await fs.readFile(path.join(dataDir, "state.json.bak"))).toEqual(backup);
    });
  });

  describe("async disk refresh & coalescing", () => {
    it("performs zero synchronous fs calls during load, reads, CLI sync, and save, and coalesces concurrent checks", async () => {
      const dataDir = await createTempDir();
      const seed = new GatewayStore(dataDir);
      await seed.load();
      const created = await seed.createOrGetPairing("telegram:async-user");
      expect(created.code).toBeDefined();

      const statSyncSpy = vi.spyOn(fsSync, "statSync");
      const readFileSyncSpy = vi.spyOn(fsSync, "readFileSync");
      const readFileSpy = vi.spyOn(fs, "readFile");
      const openSpy = vi.spyOn(fs, "open");
      const statSpy = vi.spyOn(fs, "stat");

      try {
        const daemon = new GatewayStore(dataDir);
        await daemon.load();

        // Cold post-load check on unchanged state.json must not re-read the file.
        readFileSpy.mockClear();
        openSpy.mockClear();
        expect(await daemon.isApprovedSender("telegram:async-user")).toBe(false);
        expect(await daemon.listApprovedSenders()).toEqual([]);
        expect(await daemon.listPendingPairings()).toHaveLength(1);
        expect(readFileSpy).not.toHaveBeenCalled();
        expect(openSpy).not.toHaveBeenCalled();

        // loadPrimaryOnly() must also record the signature so immediate reads skip readFile/open.
        const reviewer = new GatewayStore(dataDir);
        expect(await reviewer.loadPrimaryOnly()).toBe("loaded");
        readFileSpy.mockClear();
        openSpy.mockClear();
        expect(await reviewer.listPendingPairings()).toHaveLength(1);
        expect(readFileSpy).not.toHaveBeenCalled();
        expect(openSpy).not.toHaveBeenCalled();

        // External CLI approval becomes immediately visible without synchronous fs calls.
        expect(await runPairCommand(["approve", created.code!], dataDir)).toBe(0);
        expect(await daemon.isApprovedSender("telegram:async-user")).toBe(true);
        expect(await daemon.listApprovedSenders()).toContain("telegram:async-user");
        expect(await daemon.listPendingPairings()).toHaveLength(0);

        // Concurrent isApprovedSender() calls coalesce onto a single fs.stat call.
        statSpy.mockClear();
        const results = await Promise.all(
          Array.from({ length: 8 }, () => daemon.isApprovedSender("telegram:async-user")),
        );
        expect(results).toEqual(Array(8).fill(true));
        expect(statSpy).toHaveBeenCalledTimes(1);

        // Saving local changes also performs zero synchronous fs calls.
        await daemon.upsertSession(session("telegram:async-user"));

        expect(statSyncSpy).not.toHaveBeenCalled();
        expect(readFileSyncSpy).not.toHaveBeenCalled();
      } finally {
        statSyncSpy.mockRestore();
        readFileSyncSpy.mockRestore();
        readFileSpy.mockRestore();
        openSpy.mockRestore();
        statSpy.mockRestore();
      }
    });

    it("does not pair stale content with a replacement file's signature when state.json is replaced mid-load", async () => {
      const dataDir = await createTempDir();
      const seed = new GatewayStore(dataDir);
      await seed.load();
      await seed.addApprovedSender("telegram:revoked-user");
      const created = await seed.createOrGetPairing("telegram:raced-user");
      expect(created.code).toBeDefined();

      const statePath = seed.stateFilePath;
      const realOpen = fs.open.bind(fs);
      let injectedDuringLoad = false;
      let injectionError: unknown;

      const openSpy = vi.spyOn(fs, "open").mockImplementation(async (p, flags, mode) => {
        const handle = await realOpen(p, flags, mode);
        if (!injectedDuringLoad && String(p) === statePath && flags === "r") {
          injectedDuringLoad = true;
          const origClose = handle.close.bind(handle);
          handle.close = (async () => {
            await origClose();
            // Replace state.json externally right after the read handle closes
            // (so Windows permits renaming over state.json) but before load()
            // finishes recording the disk observation.
            try {
              const external = new GatewayStore(dataDir);
              await external.load();
              await external.approvePairing(created.code!);
              await external.revokeApprovedSender("telegram:revoked-user");
            } catch (err) {
              injectionError = err;
              throw err;
            }
          }) as typeof handle.close;
        }
        return handle;
      });

      try {
        const daemon = new GatewayStore(dataDir);
        await daemon.load();
        expect(injectedDuringLoad).toBe(true);
        expect(injectionError).toBeUndefined();

        // The replacement happened after open(), so daemon's cached signature
        // belongs to the old inode and the next read must detect the new file.
        expect(await daemon.isApprovedSender("telegram:raced-user")).toBe(true);
        expect(await daemon.isApprovedSender("telegram:revoked-user")).toBe(false);

        // A subsequent local save must preserve the external approval & revocation.
        await daemon.upsertSession(session("telegram:local-after-race"));
        const reloaded = new GatewayStore(dataDir);
        await reloaded.load();
        expect(await reloaded.isApprovedSender("telegram:raced-user")).toBe(true);
        expect(await reloaded.isApprovedSender("telegram:revoked-user")).toBe(false);
        expect(reloaded.getSession("telegram:local-after-race")?.sessionId).toBe(
          "sess-telegram:local-after-race",
        );
      } finally {
        openSpy.mockRestore();
      }
    });

    it("does not cache a mismatched signature when state.json is replaced between rename and post-write stat", async () => {
      const dataDir = await createTempDir();
      const daemon = new GatewayStore(dataDir);
      await daemon.load();
      await daemon.upsertSession(session("telegram:baseline"));

      const statePath = daemon.stateFilePath;
      const realStat = fs.stat.bind(fs);
      let sawTmpStat = false;
      let replacedBeforePostWriteStat = false;

      const statSpy = vi.spyOn(fs, "stat").mockImplementation(async (p, opts) => {
        const target = String(p);
        if (target.endsWith(".tmp")) {
          sawTmpStat = true;
        } else if (sawTmpStat && !replacedBeforePostWriteStat && target === statePath) {
          replacedBeforePostWriteStat = true;
          // Simulate an external atomic replacement landing between rename() and post-write stat().
          const state = await readState(dataDir);
          state.approvedSenders = ["telegram:external-after-rename"];
          const extTmp = `${statePath}.ext.tmp`;
          await fs.writeFile(extTmp, JSON.stringify(state, null, 2), "utf8");
          await fs.rename(extTmp, statePath);
        }
        return realStat(p, opts as Parameters<typeof fs.stat>[1]);
      });

      try {
        await daemon.upsertSession(session("telegram:daemon-write"));
        expect(replacedBeforePostWriteStat).toBe(true);

        // Because post-write stat saw a different inode/size/mtime/ctime than tmpPath,
        // lastSeenSignature was cleared and the next check must read the external state.
        expect(await daemon.isApprovedSender("telegram:external-after-rename")).toBe(true);
      } finally {
        statSpy.mockRestore();
      }
    });

    it("does not cache a mismatched signature when state.json is modified in place with the same size and mtimeMs after writtenStat", async () => {
      const dataDir = await createTempDir();
      const daemon = new GatewayStore(dataDir);
      await daemon.load();
      await daemon.addApprovedSender("telegram:aaaa");

      const statePath = daemon.stateFilePath;
      const realStat = fs.stat.bind(fs);
      const pinnedTime = new Date("2026-01-01T00:00:00Z");
      let tmpStat: Awaited<ReturnType<typeof fs.stat>> | undefined;
      let modifiedInPlace = false;
      let observedAfterModify: Awaited<ReturnType<typeof fs.stat>> | undefined;

      const statSpy = vi.spyOn(fs, "stat").mockImplementation(async (p, opts) => {
        const target = String(p);
        if (target.endsWith(".tmp")) {
          // Pin tmpPath to a whole-second timestamp so utimes() reproduces the exact
          // mtimeMs without sub-millisecond Date truncation on any platform.
          await fs.utimes(target, pinnedTime, pinnedTime);
          const stat = await realStat(p, opts as Parameters<typeof fs.stat>[1]);
          tmpStat = stat;
          return stat;
        }
        if (tmpStat && !modifiedInPlace && target === statePath) {
          modifiedInPlace = true;
          // Modify state.json in place with the exact same byte length and mtimeMs
          // so only ctimeMs distinguishes the modified file from writtenStat.
          const currentRaw = await fs.readFile(statePath, "utf8");
          const sameSizeModified = currentRaw.replace("telegram:aaaa", "telegram:bbbb");
          expect(sameSizeModified.length).toBe(currentRaw.length);
          expect(sameSizeModified).not.toBe(currentRaw);

          await new Promise((resolve) => setTimeout(resolve, 20));
          await fs.writeFile(statePath, sameSizeModified, "utf8");
          await fs.utimes(statePath, pinnedTime, pinnedTime);

          const after = await realStat(p, opts as Parameters<typeof fs.stat>[1]);
          observedAfterModify = after;
          return after;
        }
        return realStat(p, opts as Parameters<typeof fs.stat>[1]);
      });

      try {
        await daemon.upsertSession(session("telegram:in-place-race"));
        expect(modifiedInPlace).toBe(true);
        expect(tmpStat).toBeDefined();
        expect(observedAfterModify).toBeDefined();
        expect(observedAfterModify!.ino).toBe(tmpStat!.ino);
        expect(observedAfterModify!.size).toBe(tmpStat!.size);
        expect(observedAfterModify!.mtimeMs).toBe(tmpStat!.mtimeMs);
        expect(observedAfterModify!.ctimeMs).not.toBe(tmpStat!.ctimeMs);

        // Because observeWrittenDisk validates ctimeMs via signaturesEqual, the
        // mismatched post-rename signature is not cached and the in-place write
        // remains visible instead of being skipped or overwritten.
        expect(await daemon.isApprovedSender("telegram:bbbb")).toBe(true);
        expect(await daemon.isApprovedSender("telegram:aaaa")).toBe(false);

        // A subsequent daemon save must preserve the external in-place change.
        await daemon.upsertSession(session("telegram:after-in-place-race"));
        const reloaded = new GatewayStore(dataDir);
        await reloaded.load();
        expect(await reloaded.isApprovedSender("telegram:bbbb")).toBe(true);
        expect(await reloaded.isApprovedSender("telegram:aaaa")).toBe(false);
      } finally {
        statSpy.mockRestore();
      }
    });

    it("runs a fresh post-lock refresh when save() enters the lock during an in-flight unlocked refresh", async () => {
      const dataDir = await createTempDir();
      const daemon = new GatewayStore(dataDir);
      await daemon.load();
      await daemon.upsertSession(session("telegram:initial"));

      const statePath = daemon.stateFilePath;
      const realStat = fs.stat.bind(fs);
      const statEntered = Promise.withResolvers<void>();
      const releaseStat = Promise.withResolvers<void>();
      let interceptFirstStateStat = true;

      const statSpy = vi.spyOn(fs, "stat").mockImplementation(async (p, opts) => {
        if (interceptFirstStateStat && String(p) === statePath) {
          interceptFirstStateStat = false;
          statEntered.resolve();
          await releaseStat.promise;
        }
        return realStat(p, opts as Parameters<typeof fs.stat>[1]);
      });

      try {
        // Start an unlocked refresh and pause it mid-stat.
        const unlockedRead = daemon.isApprovedSender("telegram:external-approved");
        await statEntered.promise;

        // While the unlocked refresh is in flight, an external writer updates state.json.
        const cli = new GatewayStore(dataDir);
        await cli.load();
        await cli.addApprovedSender("telegram:external-approved");

        // Now daemon saves a local session; it acquires the lock, drains the in-flight
        // unlocked refresh, and runs a fresh post-lock refresh so it never drops the external write.
        const savePromise = daemon.upsertSession(session("telegram:local-update"));

        releaseStat.resolve();
        await Promise.all([unlockedRead, savePromise]);

        const reloaded = new GatewayStore(dataDir);
        await reloaded.load();
        expect(await reloaded.isApprovedSender("telegram:external-approved")).toBe(true);
        expect(reloaded.getSession("telegram:local-update")?.sessionId).toBe(
          "sess-telegram:local-update",
        );
      } finally {
        statSpy.mockRestore();
      }
    });
  });

  describe("shallow state snapshot on save", () => {
    it("does not call parseStateQuietly during save", async () => {
      const dataDir = await createTempDir();
      const store = new GatewayStore(dataDir);
      await store.load();

      const parseSpy = vi.spyOn(
        store as unknown as { parseStateQuietly: (content: string) => PersistedState | undefined },
        "parseStateQuietly",
      );
      try {
        await store.upsertSession(session("telegram:snap-1"));
        await store.addApprovedSender("telegram:alice");
        await store.createOrGetPairing("telegram:bob");
        expect(parseSpy).not.toHaveBeenCalled();
      } finally {
        parseSpy.mockRestore();
      }
    });

    it("isolates syncedState from mutations landing while writeFile is in flight", async () => {
      const dataDir = await createTempDir();
      const store = new GatewayStore(dataDir);
      await store.load();
      await store.upsertSession(session("telegram:initial"));
      await store.addApprovedSender("telegram:alice");
      const issued = await store.createOrGetPairing("telegram:pending-1");
      await store.upsertLoop({
        id: "loop-1",
        chatId: "telegram:initial",
        prompt: "initial prompt",
        intervalMs: 60_000,
        enabled: true,
        createdAt: 1,
      });

      const internal = store as unknown as {
        state: PersistedState;
        syncedState: PersistedState;
      };
      const originalNotifiedAt = internal.state.pendingPairings[0]!.lastNotifiedAt;

      // Prepare a new session so save() has a write to perform.
      internal.state.sessions["telegram:to-persist"] = session("telegram:to-persist");

      const originalWriteFile = fs.writeFile.bind(fs);
      let mutatedInFlight = false;
      const writeSpy = vi
        .spyOn(fs, "writeFile")
        .mockImplementation(async (...args) => {
          const target = String(args[0]);
          if (!mutatedInFlight && target.endsWith(".tmp")) {
            mutatedInFlight = true;
            // Mutate sessions, approvedSenders, pendingPairings (both array and in-place field), and loops.
            internal.state.sessions["telegram:in-flight"] = session("telegram:in-flight");
            internal.state.sessions["telegram:initial"] = {
              ...internal.state.sessions["telegram:initial"]!,
              updatedAt: 9999,
            };
            internal.state.approvedSenders.push("telegram:in-flight-sender");
            internal.state.pendingPairings[0]!.lastNotifiedAt = originalNotifiedAt + 123_456;
            internal.state.pendingPairings.push({
              code: "INFLIGHT",
              senderId: "telegram:pending-2",
              createdAt: 10,
              expiresAt: Date.now() + 60_000,
              lastNotifiedAt: 10,
            });
            internal.state.loops[0] = {
              ...internal.state.loops[0]!,
              enabled: false,
            };
            internal.state.loops.push({
              id: "loop-in-flight",
              chatId: "telegram:in-flight",
              prompt: "in-flight prompt",
              intervalMs: 30_000,
              enabled: true,
              createdAt: 2,
            });
          }
          return originalWriteFile(...args);
        });

      try {
        await store.save();
      } finally {
        writeSpy.mockRestore();
      }

      expect(mutatedInFlight).toBe(true);
      expect(internal.syncedState.sessions["telegram:to-persist"]).toBeDefined();
      expect(internal.syncedState.sessions["telegram:in-flight"]).toBeUndefined();
      expect(internal.syncedState.sessions["telegram:initial"]?.updatedAt).toBe(2);
      expect(internal.syncedState.approvedSenders).toEqual(["telegram:alice"]);
      expect(internal.syncedState.pendingPairings).toHaveLength(1);
      expect(internal.syncedState.pendingPairings[0]?.code).toBe(issued.code);
      expect(internal.syncedState.pendingPairings[0]?.lastNotifiedAt).toBe(originalNotifiedAt);
      expect(internal.syncedState.loops).toHaveLength(1);
      expect(internal.syncedState.loops[0]?.enabled).toBe(true);
    });

    it("leaves syncedState unchanged when renameWithRetry or writeFile rejects", async () => {
      const dataDir = await createTempDir();
      const store = new GatewayStore(dataDir);
      await store.load();
      await store.upsertSession(session("telegram:baseline"));

      const internal = store as unknown as {
        state: PersistedState;
        syncedState: PersistedState;
        renameWithRetry: (src: string, dest: string) => Promise<void>;
      };
      const syncedBefore = structuredClone(internal.syncedState);

      // 1. Reject renameWithRetry
      const renameSpy = vi
        .spyOn(internal, "renameWithRetry")
        .mockRejectedValueOnce(new Error("simulated rename failure"));
      try {
        await expect(
          store.upsertSession(session("telegram:failed-rename")),
        ).rejects.toThrow("simulated rename failure");
        expect(internal.syncedState).toEqual(syncedBefore);
      } finally {
        renameSpy.mockRestore();
      }

      // 2. Reject fs.writeFile on temp file
      const originalWriteFile = fs.writeFile.bind(fs);
      const writeSpy = vi
        .spyOn(fs, "writeFile")
        .mockImplementation(async (...args) => {
          if (String(args[0]).endsWith(".tmp")) {
            throw new Error("simulated write failure");
          }
          return originalWriteFile(...args);
        });
      try {
        await expect(
          store.upsertSession(session("telegram:failed-write")),
        ).rejects.toThrow("simulated write failure");
        expect(internal.syncedState).toEqual(syncedBefore);
      } finally {
        writeSpy.mockRestore();
      }
    });
  });
});
