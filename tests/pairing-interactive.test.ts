import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runPairCommand } from "../src/cli.js";
import { GatewayStore, type PersistedState } from "../src/gateway/store.js";

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function fixture(...senders: string[]) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agw-pair-menu-"));
  dirs.push(dir);
  const daemon = new GatewayStore(dir);
  await daemon.load();
  for (const sender of senders) await daemon.createOrGetPairing(sender);
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  return { dir, daemon, output, errors, state: path.join(dir, "state.json") };
}

it("lists requests from both channels without codes and approves only the confirmed sender", async () => {
  const { dir, daemon, output } = await fixture("telegram:alice", "discord:bob");
  const pending = await daemon.listPendingPairings();
  const prompts: string[] = [];
  const answers = [String(pending.findIndex((p) => p.senderId === "discord:bob") + 1), "y"];
  const exit = await runPairCommand([], dir, async (question) => {
    prompts.push(question);
    expect(await daemon.isApprovedSender("discord:bob")).toBe(false);
    return answers.shift()!;
  });
  expect(exit).toBe(0);
  expect(prompts[1]).toContain("discord:bob");
  const printed = output.mock.calls.flat().join("\n") + prompts.join("\n");
  expect(printed).toContain("telegram:alice");
  expect(printed).toContain("discord:bob");
  expect(printed).toMatch(/expires in \d+m/);
  for (const { code } of pending) expect(printed).not.toContain(code);
  expect(await daemon.listApprovedSenders()).toEqual(["discord:bob"]);
  expect((await daemon.listPendingPairings()).map((p) => p.senderId)).toEqual(["telegram:alice"]);
});

it.each([[""], ["1", ""], ["1", undefined], ["1", "no"]])(
  "leaves the sole request pending without explicit confirmation (%s)",
  async (...args) => {
    const { dir, daemon, state } = await fixture("discord:owner");
    const before = await fs.readFile(state, "utf8");
    expect(await runPairCommand([], dir, async () => args.shift())).toBe(0);
    expect(await fs.readFile(state, "utf8")).toBe(before);
    expect(await daemon.isApprovedSender("discord:owner")).toBe(false);
  },
);

it("exits without prompting when there is no pending request", async () => {
  const { dir, output } = await fixture();
  const ask = vi.fn();
  expect(await runPairCommand([], dir, ask)).toBe(0);
  expect(ask).not.toHaveBeenCalled();
  expect(output.mock.calls.flat().join("\n")).toContain("No pending pairing requests");
});

it("rejects an invalid selection without entering confirmation", async () => {
  const { dir, daemon } = await fixture("discord:owner");
  const ask = vi.fn(async () => "1e0");
  expect(await runPairCommand([], dir, ask)).toBe(1);
  expect(ask).toHaveBeenCalledTimes(1);
  expect(await daemon.listApprovedSenders()).toEqual([]);
});

it.each(["replaced", "expired", "duplicate"])(
  "refuses a %s request under the approval lock without recording a failed guess",
  async (change) => {
    const { dir, daemon, state, errors } = await fixture("discord:owner");
    let modified = "";
    let prompts = 0;
    const exit = await runPairCommand([], dir, async () => {
      if (++prompts === 1) return "1";
      const current: PersistedState = JSON.parse(await fs.readFile(state, "utf8"));
      const entry = current.pendingPairings[0]!;
      if (change === "replaced") entry.senderId = "discord:someone-else";
      if (change === "expired") entry.expiresAt = Date.now() - 1;
      if (change === "duplicate") current.pendingPairings.push({ ...entry, senderId: "telegram:other" });
      modified = JSON.stringify(current, null, 2);
      await fs.writeFile(state, modified);
      return "y";
    });
    expect(exit).toBe(1);
    expect(prompts).toBe(2);
    expect(errors.mock.calls.flat().join("\n")).toContain("no longer available");
    expect(await fs.readFile(state, "utf8")).toBe(modified);
    expect(await daemon.listApprovedSenders()).toEqual([]);
  },
);

it("honors the existing lockout for interactive approvals", async () => {
  const { dir, daemon, errors, state } = await fixture("discord:owner");
  const current: PersistedState = JSON.parse(await fs.readFile(state, "utf8"));
  current.pairingLockedUntil = Date.now() + 60_000;
  await fs.writeFile(state, JSON.stringify(current, null, 2));
  const answers = ["1", "y"];
  expect(await runPairCommand([], dir, async () => answers.shift())).toBe(1);
  expect(errors.mock.calls.flat().join("\n")).toContain("locked");
  expect(await daemon.listApprovedSenders()).toEqual([]);
});

it("never falls back to state.json.bak when the primary state is corrupt", async () => {
  const { dir, errors } = await fixture("discord:owner");
  // A second store makes the first snapshot become state.json.bak.
  const second = new GatewayStore(dir);
  await second.load();
  await second.createOrGetPairing("telegram:other");
  const primary = path.join(dir, "state.json");
  const backupPath = path.join(dir, "state.json.bak");
  const backup = await fs.readFile(backupPath, "utf8");
  expect(backup).toContain("discord:owner");
  const corrupt = "{ this is not json";
  await fs.writeFile(primary, corrupt);

  const ask = vi.fn();
  expect(await runPairCommand([], dir, ask)).toBe(1);
  expect(ask).not.toHaveBeenCalled();
  expect(errors.mock.calls.flat().join("\n")).toContain("backup was not restored");
  // Refusing leaves both files exactly as found: no recovery, no quarantine.
  expect(await fs.readFile(primary, "utf8")).toBe(corrupt);
  expect(await fs.readFile(backupPath, "utf8")).toBe(backup);
});

it("escapes control characters in the displayed identity and shows no code", async () => {
  const dangerous = "discord:a\u001b[2Jb\u202e";
  const { dir, output } = await fixture(dangerous);
  const ask = vi.fn(async () => "");
  expect(await runPairCommand([], dir, ask)).toBe(0);
  const printed = output.mock.calls.flat().join("\n");
  expect(printed).toContain("\\u{1b}");
  expect(printed).toContain("\\u{202e}");
  expect(printed).not.toContain("\u001b");
});

it("labels a legacy unqualified Photon identity in the unified menu", async () => {
  const { dir, output } = await fixture("owner@example.test");
  expect(await runPairCommand([], dir, async () => "")).toBe(0);
  expect(output.mock.calls.flat().join("\n")).toContain("photon:owner@example.test");
});
