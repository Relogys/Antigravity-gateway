import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GatewayConfig } from "../src/config.js";
import { loadConfig } from "../src/config.js";
import type { InboundMessage } from "../src/types.js";
import { DiscordChannelAdapter, awaitUntil } from "../src/channels/discord.js";
import {
  DISCORD_GATEWAY_COMMANDS,
  buildChoicePicker,
  buildDiscordCommandSpecs,
  commandButtonToText,
  effectivePassthroughNames,
  needsChoicePicker,
  nativeCommandToText,
  toDiscordCommandPayload,
} from "../src/channels/discord-commands.js";

let tmp: string;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "agw-discord-slash-"));
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

function makeConfig(discord: Partial<NonNullable<GatewayConfig["discord"]>> = {}): GatewayConfig {
  return {
    allowedSenders: new Set(),
    allowGroups: true,
    groupMentionPatterns: [],
    agyBin: "agy",
    defaultCwd: tmp,
    approvalMode: "auto",
    healthEnabled: false,
    healthHost: "127.0.0.1",
    healthPort: 0,
    quotaWarnThreshold: 0.1,
    dataDir: tmp,
    logLevel: "error",
    acpPassthroughCommands: new Set(["*", "swarm", "plan"]),
    discord: { botToken: "tok", allowedUsers: new Set(), allowGuilds: true, ...discord },
  } as GatewayConfig;
}

class FakeChannel {
  sent: Array<Record<string, unknown>> = [];
  async send(options: Record<string, unknown>) {
    this.sent.push(options);
    return { id: "900000000000000001" };
  }
}

class FakeClient extends EventEmitter {
  user = { id: "111111111111111111" };
  channel = new FakeChannel();
  channels = { fetch: async () => this.channel };
  sets: Array<{ commands: unknown[]; guildId?: string }> = [];
  /** Number of upcoming `set` calls that reject, simulating a Discord API blip. */
  failSets = 0;
  /** Every `set` attempt, including rejected ones. */
  attempts = 0;
  readyOnLogin = true;
  /** When true, `login()` never settles. */
  hangLogin = false;
  /** When set, every `set` call waits on its own deferred before landing. */
  holdSets = false;
  /** Only hold the first `set` (used to interleave a newer command update). */
  holdFirstSet = false;
  /** When true, a held `set` is never released (simulates a hung Discord API). */
  hangFirstSet = false;
  pendingSets: Array<{ commands: unknown[]; release: () => void }> = [];
  inFlight = 0;
  maxInFlight = 0;
  application = {
    commands: {
      set: async (commands: unknown[], guildId?: string) => {
        this.attempts += 1;
        if (this.failSets > 0) {
          this.failSets -= 1;
          throw new Error("Discord API unavailable");
        }
        if (this.holdSets || (this.holdFirstSet && this.sets.length === 0 && this.inFlight === 0)) {
          this.inFlight += 1;
          this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
          if (this.hangFirstSet && this.sets.length === 0) {
            await new Promise<void>(() => {}); // never resolves
          }
          await new Promise<void>((release) => this.pendingSets.push({ commands, release }));
          this.inFlight -= 1;
        }
        this.sets.push({ commands, guildId });
        return commands;
      },
    },
  };
  async login() {
    if (this.hangLogin) {
      await new Promise<void>(() => {});
      return;
    }
    if (this.readyOnLogin) {
      queueMicrotask(() => this.emit("clientReady"));
    }
  }
  async destroy() {}
  isReady() {
    return false;
  }
}

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("waitFor timed out");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function started(config: GatewayConfig, client = new FakeClient()) {
  const adapter = new DiscordChannelAdapter(config, {
    clientFactory: () => client,
    download: async () => Buffer.from(""),
    readyTimeoutMs: 500,
  });
  const received: InboundMessage[] = [];
  await adapter.start((m) => void received.push(m));
  await new Promise((r) => setTimeout(r, 10));
  return { client, adapter, received };
}

function slash(
  commandName: string,
  options: Array<{ name: string; value: unknown }> = [],
  extra: Record<string, unknown> = {},
) {
  const replies: Array<Record<string, unknown>> = [];
  return {
    replies,
    interaction: {
      id: `2${Math.floor(Math.random() * 1e15)}`,
      type: 2,
      commandName,
      options: { data: options },
      channelId: "222222222222222222",
      guildId: null,
      user: { id: "333333333333333333", bot: false },
      isChatInputCommand: () => true,
      isButton: () => false,
      reply: async (o: Record<string, unknown>) => {
        replies.push(o);
      },
      ...extra,
    },
  };
}

describe("Discord native command specs", () => {
  it("produces valid Discord command payloads", () => {
    const payload = toDiscordCommandPayload(buildDiscordCommandSpecs(new Set(["*", "swarm"])));
    const names = payload.map((c) => c.name as string);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain("status");
    expect(names).toContain("swarm");
    expect(names).not.toContain("*");
    expect(names).not.toContain("q"); // aliases stay text-only
    for (const cmd of payload) {
      expect(cmd.name).toMatch(/^[a-z0-9_-]{1,32}$/);
      expect((cmd.description as string).length).toBeLessThanOrEqual(100);
      for (const opt of (cmd.options as Array<Record<string, unknown>>) ?? []) {
        expect(opt.type).toBe(3);
        expect((opt.description as string).length).toBeLessThanOrEqual(100);
      }
    }
    const busy = payload.find((c) => c.name === "busy")!;
    expect((busy.options as any)[0].choices.map((c: any) => c.value)).toEqual([
      "steer",
      "queue",
      "interrupt",
    ]);
  });

  it("covers every canonical gateway command once", () => {
    const names = DISCORD_GATEWAY_COMMANDS.map((c) => c.name);
    expect(names).toEqual(expect.arrayContaining(["help", "stop", "new", "approve", "deny", "loop", "cwd"]));
    expect(new Set(names).size).toBe(names.length);
  });

  it("maps a native invocation back to router text", () => {
    expect(nativeCommandToText("status")).toBe("/status");
    expect(nativeCommandToText("model", { data: [{ name: "slug", value: " gemini-x " }] })).toBe(
      "/model gemini-x",
    );
    expect(nativeCommandToText("new", { data: [{ name: "title", value: "" }] })).toBe("/new");
  });
});

describe("Discord native command adapter", () => {
  it("registers commands globally on ready", async () => {
    const { client, adapter } = await started(makeConfig());
    expect(client.sets).toHaveLength(1);
    expect(client.sets[0]!.guildId).toBeUndefined();
    expect((client.sets[0]!.commands as any[]).some((c) => c.name === "plan")).toBe(true);
    await adapter.stop();
  });

  it("registers per guild and clears the global set when guild ids are given", async () => {
    const { client, adapter } = await started(
      makeConfig({ commandGuildIds: ["444444444444444444", "555555555555555555"] }),
    );
    expect(client.sets.map((s) => s.guildId)).toEqual([
      "444444444444444444",
      "555555555555555555",
      undefined,
    ]);
    expect(client.sets[2]!.commands).toEqual([]);
    await adapter.stop();
  });

  it("clears old guild commands when switching from guild to global registration", async () => {
    const guilds = ["444444444444444444", "555555555555555555"];
    const first = await started(makeConfig({ commandGuildIds: guilds }));
    await first.adapter.stop();
    const { client, adapter } = await started(makeConfig());
    expect(client.sets.map((s) => [s.guildId, (s.commands as unknown[]).length === 0])).toEqual([
      ["444444444444444444", true],
      ["555555555555555555", true],
      [undefined, false],
    ]);
    await adapter.stop();
    // Already cleaned: the next restart only touches the global scope.
    const again = await started(makeConfig());
    expect(again.client.sets.map((s) => s.guildId)).toEqual([undefined]);
    await again.adapter.stop();
  });

  it("clears old guild commands when disabled after guild ids are removed", async () => {
    const first = await started(makeConfig({ commandGuildIds: ["444444444444444444"] }));
    await first.adapter.stop();
    const { client, adapter } = await started(makeConfig({ slashCommands: false }));
    expect(client.sets).toEqual([
      { commands: [], guildId: "444444444444444444" },
      { commands: [], guildId: undefined },
    ]);
    await adapter.stop();
  });

  it("drops only the guilds removed from the list", async () => {
    const first = await started(
      makeConfig({ commandGuildIds: ["444444444444444444", "555555555555555555"] }),
    );
    await first.adapter.stop();
    const { client, adapter } = await started(makeConfig({ commandGuildIds: ["555555555555555555"] }));
    expect(client.sets.map((s) => [s.guildId, (s.commands as unknown[]).length === 0])).toEqual([
      ["444444444444444444", true],
      ["555555555555555555", false],
      [undefined, true],
    ]);
    await adapter.stop();
  });

  it("does not wedge the picker when the first registration fails", async () => {
    const client = new FakeClient();
    client.failSets = 99;
    const { adapter } = await started(makeConfig(), client);
    // start() still resolves: a failed registration must not fail the channel.
    expect(adapter.isConnected()).toBe(true);
    expect(adapter.getStats().lastError).toBe("Discord API unavailable");
    // An unchanged command set must still re-register: `commandsSynced` and
    // `lastCommandKey` are only recorded once the remote call succeeded, so a
    // failed first sync cannot suppress the retry as "nothing changed".
    client.failSets = 0;
    await adapter.updateAdvertisedCommands([]);
    expect(client.sets).toHaveLength(1);
    await adapter.stop();
  });

  it("retries a failed registration in the background", async () => {
    const client = new FakeClient();
    client.failSets = 1;
    const { adapter } = await started(makeConfig(), client);
    expect(client.sets).toHaveLength(0);
    // Backoff on attempt 0 is ~250-500ms.
    await waitFor(() => client.sets.length === 1, 4000);
    expect(client.sets[0]!.guildId).toBeUndefined();
    await adapter.stop();
  });

  it("stops retrying after stop()", async () => {
    const client = new FakeClient();
    client.failSets = 99;
    const { adapter } = await started(makeConfig(), client);
    const attemptsAtStop = client.attempts;
    expect(attemptsAtStop).toBe(1);
    await adapter.stop();
    // Well past the first backoff: a leaked timer would fire another attempt.
    await new Promise((r) => setTimeout(r, 900));
    expect(client.attempts).toBe(attemptsAtStop);
    expect(adapter.isConnected()).toBe(false);
  });

  it("retries a failed update after the first sync already succeeded", async () => {
    const { client, adapter } = await started(makeConfig());
    expect(client.sets).toHaveLength(1);
    const firstKey = (client.sets[0]!.commands as any[]).map((c) => c.name).join(",");

    // A changed set that fails once must still land: ACP may never emit again.
    client.failSets = 1;
    await adapter.updateAdvertisedCommands(["frobnicate"]);
    expect(client.sets).toHaveLength(1);
    expect(adapter.getStats().lastError).toBe("Discord API unavailable");

    await waitFor(
      () =>
        client.sets.length === 2 &&
        (client.sets[1]!.commands as any[]).some((c) => c.name === "frobnicate"),
      4000,
    );
    expect((client.sets[1]!.commands as any[]).map((c) => c.name).join(",")).not.toBe(firstKey);
    await adapter.stop();
  });

  it("C3: a late clientReady cannot revive a client discarded after login timeout", async () => {
    const client = new FakeClient();
    client.hangLogin = true;
    const adapter = new DiscordChannelAdapter(makeConfig(), {
      clientFactory: () => client,
      download: async () => Buffer.from(""),
      readyTimeoutMs: 80,
    });
    await adapter.start(() => {});
    expect(adapter.getStats().lastError).toMatch(/login timed out/);

    // A clientReady event queued just before cleanup must not reconnect the
    // adapter or register commands on the discarded client.
    client.emit("clientReady");
    await new Promise((r) => setTimeout(r, 30));
    expect(adapter.isConnected()).toBe(false);
    expect(client.sets).toHaveLength(0);
    expect(adapter.getStats().lastError).toMatch(/login timed out/);
  });

  it("C3: a discarded client keeps an error sink so a late error cannot crash startup", async () => {
    const client = new FakeClient();
    client.hangLogin = true;
    const adapter = new DiscordChannelAdapter(makeConfig(), {
      clientFactory: () => client,
      download: async () => Buffer.from(""),
      readyTimeoutMs: 80,
    });
    await adapter.start(() => {});

    // Startup listeners are gone, but an EventEmitter with no `error`
    // listener throws on emit. A late socket error must be swallowed by the
    // no-op sink left on the discarded client.
    expect(client.listenerCount("messageCreate")).toBe(0);
    expect(client.listenerCount("clientReady")).toBe(0);
    expect(client.listenerCount("error")).toBe(1);
    expect(() => client.emit("error", new Error("late socket failure"))).not.toThrow();
    expect(adapter.isConnected()).toBe(false);
  });

  it("C3: a never-settling login returns within the startup budget", async () => {
    const client = new FakeClient();
    client.hangLogin = true;
    const adapter = new DiscordChannelAdapter(makeConfig(), {
      clientFactory: () => client,
      download: async () => Buffer.from(""),
      readyTimeoutMs: 120,
    });
    const begun = Date.now();
    await adapter.start(() => {});
    expect(Date.now() - begun).toBeLessThan(3000);
    expect(adapter.getStats().lastError).toMatch(/login timed out/);
    await adapter.stop();
  });

  it("C3: an exhausted deadline returns false without awaiting the promise", async () => {
    const never = new Promise<void>(() => {});
    const begun = Date.now();
    // Deadline in the past: must resolve immediately, not await `never`.
    expect(await awaitUntil(never, Date.now() - 1)).toBe(false);
    expect(Date.now() - begun).toBeLessThan(200);
    // A live deadline still races correctly.
    expect(await awaitUntil(Promise.resolve(), Date.now() + 1000)).toBe(true);
    expect(await awaitUntil(new Promise<void>(() => {}), Date.now() + 30)).toBe(false);
  });

  it("start() is bounded even when commands.set never returns", async () => {
    const client = new FakeClient();
    client.holdFirstSet = true;
    client.hangFirstSet = true;
    const adapter = new DiscordChannelAdapter(makeConfig(), {
      clientFactory: () => client,
      download: async () => Buffer.from(""),
      readyTimeoutMs: 120,
    });
    const begun = Date.now();
    await adapter.start(() => {});
    expect(Date.now() - begun).toBeLessThan(3000);
    expect(adapter.getStats().lastError).toMatch(/timed out|did not become ready/);
    await adapter.stop();
  });

  it("waits for the newest queued command sync before start() resolves", async () => {
    const client = new FakeClient();
    client.holdFirstSet = true;
    const config = makeConfig();
    const adapter = new DiscordChannelAdapter(config, {
      clientFactory: () => client,
      download: async () => Buffer.from(""),
      readyTimeoutMs: 4000,
    });

    let startResolved = false;
    const starting = adapter.start(() => {}).then(() => {
      startResolved = true;
    });

    // The initial registration is in flight; ACP advertises a newer set.
    await waitFor(() => client.pendingSets.length === 1);
    void adapter.updateAdvertisedCommands(["frobnicate"]);
    await new Promise((r) => setTimeout(r, 20));
    expect(startResolved).toBe(false);

    client.pendingSets[0]!.release();
    await starting;
    expect(startResolved).toBe(true);
    // The picker ends on the latest generation, not the initial one.
    const final = client.sets.at(-1)!.commands as any[];
    expect(final.some((c) => c.name === "frobnicate")).toBe(true);
    expect(client.sets.length).toBeGreaterThanOrEqual(2);
    await adapter.stop();
  });

  it("registers commands when login reports an already-ready client", async () => {
    // A reconnect fast path: the client is already up, so `clientReady` never
    // fires and `start()` must still register the picker itself.
    const client = new FakeClient();
    client.readyOnLogin = false;
    client.isReady = () => true;
    const { adapter } = await started(makeConfig(), client);
    expect(client.sets).toHaveLength(1);
    expect(adapter.isConnected()).toBe(true);
    await adapter.stop();
  });

  it("clears registered commands when disabled", async () => {
    const { client, adapter } = await started(makeConfig({ slashCommands: false }));
    expect(client.sets).toEqual([{ commands: [], guildId: undefined }]);
    await adapter.stop();
  });

  it("acks ephemerally and emits the equivalent text command", async () => {
    const { client, adapter, received } = await started(makeConfig());
    const { interaction, replies } = slash("approve", [{ name: "scope", value: "session" }]);
    client.emit("interactionCreate", interaction);
    await new Promise((r) => setTimeout(r, 10));
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ content: "› /approve session", flags: 64 });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      text: "/approve session",
      chatId: "222222222222222222",
      senderId: "333333333333333333",
      isGroup: false,
      mentionsBot: true,
    });
    // Duplicate delivery is ignored.
    client.emit("interactionCreate", interaction);
    await new Promise((r) => setTimeout(r, 10));
    expect(received).toHaveLength(1);
    await adapter.stop();
  });

  it("does not reference or react to synthetic interaction ids", async () => {
    const { client, adapter } = await started(makeConfig());
    await adapter.sendMessage({ chatId: "222222222222222222", text: "ok", replyToMessageId: "slash:1" });
    expect(client.channel.sent[0]).toEqual({ content: "ok", allowedMentions: { parse: [] } });
    await adapter.react("222222222222222222", "slash:1", "👍");
    expect(adapter.getStats().lastError).toBeUndefined();
    await adapter.sendMessage({
      chatId: "222222222222222222",
      text: "re",
      replyToMessageId: "666666666666666666",
    });
    expect(client.channel.sent[1]).toMatchObject({
      reply: { messageReference: "666666666666666666" },
      allowedMentions: { parse: [], repliedUser: false },
    });
    await adapter.stop();
  });
});

function button(customId: string) {
  const updates: Array<Record<string, unknown>> = [];
  const replies: Array<Record<string, unknown>> = [];
  return {
    updates,
    replies,
    interaction: {
      id: `3${Math.floor(Math.random() * 1e15)}`,
      type: 3,
      customId,
      channelId: "222222222222222222",
      guildId: null,
      user: { id: "333333333333333333", bot: false },
      message: { id: "777777777777777777" },
      isChatInputCommand: () => false,
      isButton: () => true,
      update: async (o: Record<string, unknown>) => {
        updates.push(o);
      },
      reply: async (o: Record<string, unknown>) => {
        replies.push(o);
      },
    },
  };
}

describe("Discord button pickers", () => {
  it("opens a picker only for choice commands invoked without a value", () => {
    expect(needsChoicePicker("busy")).toBe(true);
    expect(needsChoicePicker("busy", { data: [{ name: "policy", value: "queue" }] })).toBe(false);
    expect(needsChoicePicker("status")).toBe(false);
    expect(needsChoicePicker("model")).toBe(false);
  });

  it("builds valid button rows with Current and Cancel", () => {
    for (const spec of DISCORD_GATEWAY_COMMANDS.filter((c) => c.option?.choices)) {
      const picker = buildChoicePicker(spec.name)!;
      expect(picker.components.length).toBeLessThanOrEqual(5);
      const buttons = picker.components.flatMap((r: any) => r.components);
      expect(buttons).toHaveLength(spec.option!.choices!.length + 2);
      for (const row of picker.components as any[]) {
        expect(row.components.length).toBeLessThanOrEqual(5);
      }
      for (const b of buttons) {
        expect(b.custom_id.length).toBeLessThanOrEqual(100);
        expect(commandButtonToText(b.custom_id)?.kind).not.toBe("invalid");
      }
    }
  });

  it("resolves button ids fail-closed", () => {
    expect(commandButtonToText("cmd:busy:queue")).toEqual({ kind: "command", text: "/busy queue" });
    expect(commandButtonToText("cmd:verbose:_")).toEqual({ kind: "command", text: "/verbose" });
    expect(commandButtonToText("cmd:_cancel")).toEqual({ kind: "cancel" });
    expect(commandButtonToText("cmd:busy:rm -rf")).toEqual({ kind: "invalid" });
    expect(commandButtonToText("cmd:shell:ls")).toEqual({ kind: "invalid" });
    expect(commandButtonToText("cmd:busy:queue:x")).toEqual({ kind: "invalid" });
    expect(commandButtonToText("perm:once")).toBeUndefined();
  });

  it("replies with an ephemeral picker and routes the clicked choice", async () => {
    const { client, adapter, received } = await started(makeConfig());
    const { interaction, replies } = slash("busy");
    client.emit("interactionCreate", interaction);
    await new Promise((r) => setTimeout(r, 10));
    expect(received).toHaveLength(0);
    expect(replies[0]).toMatchObject({ flags: 64 });
    expect((replies[0]!.components as any[])[0].components[1].custom_id).toBe("cmd:busy:queue");

    const click = button("cmd:busy:queue");
    client.emit("interactionCreate", click.interaction);
    await new Promise((r) => setTimeout(r, 10));
    expect(click.updates[0]).toMatchObject({ content: "› /busy queue", components: [] });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ text: "/busy queue", senderId: "333333333333333333" });
    await adapter.stop();
  });

  it("closes the picker on cancel and acks unknown buttons without routing", async () => {
    const { client, adapter, received } = await started(makeConfig());
    const cancel = button("cmd:_cancel");
    client.emit("interactionCreate", cancel.interaction);
    const forged = button("cmd:busy:evil");
    client.emit("interactionCreate", forged.interaction);
    const unknown = button("foo:bar");
    client.emit("interactionCreate", unknown.interaction);
    await new Promise((r) => setTimeout(r, 10));
    expect(cancel.updates[0]).toMatchObject({ content: "Cancelled", components: [] });
    expect(forged.updates[0]).toMatchObject({ components: [] });
    expect(unknown.replies[0]).toMatchObject({ flags: 64 });
    expect(received).toHaveLength(0);
    await adapter.stop();
  });
});

describe("Discord picker follows the router's passthrough allowlist", () => {
  it("includes advertised commands under * and the unset default", () => {
    const star = buildDiscordCommandSpecs(new Set(["*", "swarm"]), ["/Frobnicate"]).map((c) => c.name);
    expect(star).toContain("frobnicate");
    expect(star).toContain("swarm");
    const unset = effectivePassthroughNames(undefined, ["frobnicate"]);
    expect(unset).toContain("frobnicate");
    expect(unset.length).toBeGreaterThan(1); // defaults too
  });

  it("does not expose advertised commands under an explicit allowlist", () => {
    const explicit = buildDiscordCommandSpecs(new Set(["swarm"]), ["frobnicate"]).map((c) => c.name);
    expect(explicit).toContain("swarm");
    expect(explicit).not.toContain("frobnicate");
    expect(buildDiscordCommandSpecs(new Set(), ["frobnicate"]).map((c) => c.name)).not.toContain(
      "frobnicate",
    );
  });

  it("re-registers when agy advertises a new command, and only when the set changes", async () => {
    const { client, adapter } = await started(makeConfig());
    expect(client.sets).toHaveLength(1);
    await adapter.updateAdvertisedCommands(["frobnicate"]);
    expect(client.sets).toHaveLength(2);
    expect((client.sets[1]!.commands as any[]).some((c) => c.name === "frobnicate")).toBe(true);
    await adapter.updateAdvertisedCommands(["frobnicate"]);
    expect(client.sets).toHaveLength(2);
    await adapter.stop();
  });

  it("lets only the newest command set win when registrations would finish out of order", async () => {
    const { client, adapter } = await started(makeConfig());
    expect(client.sets).toHaveLength(1);
    client.holdSets = true;
    const names = (entry: { commands: unknown[] }) => (entry.commands as any[]).map((c) => c.name);

    // An older update is in flight when a newer one arrives.
    const older = adapter.updateAdvertisedCommands(["alpha"]);
    await waitFor(() => client.pendingSets.length === 1);
    const newer = adapter.updateAdvertisedCommands(["beta"]);
    await new Promise((r) => setTimeout(r, 20));

    // Finish registrations newest-first: an unserialized adapter would let the
    // obsolete "alpha" payload land last and record it as synced.
    while (client.pendingSets.length > 0) {
      client.pendingSets.pop()!.release();
      await new Promise((r) => setTimeout(r, 20));
    }
    await Promise.all([older, newer]);

    expect(client.maxInFlight).toBe(1);
    const last = client.sets.at(-1)!;
    expect(names(last)).toContain("beta");
    expect(names(last)).not.toContain("alpha");

    // The recorded key is the newest set: re-advertising it is a no-op, while
    // the obsolete set is treated as a change.
    client.holdSets = false;
    const count = client.sets.length;
    await adapter.updateAdvertisedCommands(["beta"]);
    expect(client.sets).toHaveLength(count);
    await adapter.updateAdvertisedCommands(["alpha"]);
    expect(client.sets).toHaveLength(count + 1);
    await adapter.stop();
  });

  it("ignores advertised commands with an explicit allowlist", async () => {
    const config = makeConfig();
    config.acpPassthroughCommands = new Set(["swarm"]);
    const { client, adapter } = await started(config);
    await adapter.updateAdvertisedCommands(["frobnicate"]);
    expect(client.sets).toHaveLength(1);
    expect((client.sets[0]!.commands as any[]).some((c) => c.name === "frobnicate")).toBe(false);
    await adapter.stop();
  });
});

describe("Discord outbound mentions and dropped attachments", () => {
  it("disables mention parsing on every outbound chunk", async () => {
    const { client, adapter } = await started(makeConfig());
    await adapter.sendMessage({ chatId: "222222222222222222", text: `@everyone ${"x".repeat(2100)}` });
    expect(client.channel.sent.length).toBeGreaterThan(1);
    for (const p of client.channel.sent) {
      expect(p.allowedMentions).toEqual({ parse: [] });
    }
    await adapter.stop();
  });

  it("tells the agent when an attachment could not be read instead of dropping the message", async () => {
    const client = new FakeClient();
    const adapter = new DiscordChannelAdapter(makeConfig(), {
      clientFactory: () => client,
      download: async () => {
        throw new Error("boom");
      },
      readyTimeoutMs: 500,
    });
    const received: InboundMessage[] = [];
    await adapter.start((m) => void received.push(m));
    await new Promise((r) => setTimeout(r, 10));
    const atts = new Map([
      ["a1", { id: "a1", url: "https://cdn.discordapp.com/x/report.pdf", name: "report.pdf", size: 10, contentType: "application/pdf" }],
      ["a2", { id: "a2", url: "https://cdn.discordapp.com/x/huge.zip", name: "huge.zip", size: 10 ** 10, contentType: "application/zip" }],
    ]);
    client.emit("messageCreate", {
      id: "888888888888888888",
      channelId: "222222222222222222",
      content: "",
      author: { id: "333333333333333333", bot: false },
      guild: null,
      mentions: { has: () => false },
      attachments: atts,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(received).toHaveLength(1);
    expect(received[0]!.text).toBe(
      "[Attachment not received: report.pdf (download failed); huge.zip (too large)]",
    );
    expect(received[0]!.attachments).toEqual([]);
    await adapter.stop();
  });
});

describe("Discord slash command config", () => {
  it("parses DISCORD_SLASH_COMMANDS and DISCORD_COMMAND_GUILD_IDS", () => {
    const on = loadConfig(
      { DISCORD_BOT_TOKEN: "t", DATA_DIR: tmp, DEFAULT_CWD: tmp },
      { loadDotenv: false },
    );
    expect(on.discord?.slashCommands).toBe(true);
    expect(on.discord?.commandGuildIds).toEqual([]);
    const off = loadConfig(
      {
        DISCORD_BOT_TOKEN: "t",
        DATA_DIR: tmp,
        DEFAULT_CWD: tmp,
        DISCORD_SLASH_COMMANDS: "false",
        DISCORD_COMMAND_GUILD_IDS: "444444444444444444, bad, 555555555555555555",
      },
      { loadDotenv: false },
    );
    expect(off.discord?.slashCommands).toBe(false);
    expect(off.discord?.commandGuildIds).toEqual(["444444444444444444", "555555555555555555"]);
  });
});
