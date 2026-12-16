import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { GatewayConfig } from "../config.js";
import type {
  AttachmentKind,
  ChannelAdapter,
  ChannelCapabilities,
  InboundAttachment,
  InboundMessage,
  OutboundActionButton,
  OutboundMessage,
} from "../types.js";
import { BaseChannelAdapter, type InboundHandler } from "./base.js";
import {
  buildDiscordCommandSpecs,
  nativeCommandToText,
  toDiscordCommandPayload,
  type DiscordCommandOptionsLike,
  buildChoicePicker,
  commandButtonToText,
  needsChoicePicker,
} from "./discord-commands.js";
import { stripIdeFileLinks } from "./format.js";
import { MAX_INBOUND_MEDIA_BYTES, downloadInboundMedia } from "./media.js";
import {
  BoundedDedupeCache,
  MAX_INLINE_MEDIA_BYTES,
  actionCallbackToCommand,
  chunkText,
  downloadToBuffer,
  isMentioned,
  mapWithConcurrency,
  reconnectDelayMs,
  saveInboundMedia,
  type DownloadOptions,
  resolveInboundMediaDir,
} from "./utils.js";

const DISCORD_MAX_TEXT = 1950;
const DISCORD_EDIT_MAX_TEXT = 2000;
const DISCORD_MAX_FILES_PER_MESSAGE = 10;
const MAX_CACHED_MESSAGES = 500;
const READY_WAIT_MS = 15_000;
/** Background attempts to register the slash picker before giving up until the next trigger. */
const COMMAND_SYNC_MAX_ATTEMPTS = 6;

/**
 * Await `promise` but never past `deadlineAt` (epoch ms). The timer is always
 * cleared, so a settled promise leaves nothing behind. Resolves `false` on
 * timeout — the caller must not claim readiness it did not observe.
 */
export function awaitUntil(promise: Promise<unknown>, deadlineAt: number): Promise<boolean> {
  const remaining = deadlineAt - Date.now();
  // An exhausted budget must NOT touch the promise: a never-settling
  // `commands.set()` would otherwise hang this call forever.
  if (remaining <= 0) {
    return Promise.resolve(false);
  }
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), remaining);
    timer.unref?.();
  });
  const settled = Promise.resolve(promise).then(
    () => true,
    () => true,
  );
  return Promise.race([settled, timeout]).finally(() => clearTimeout(timer));
}
const EPHEMERAL_FLAG = 64;

/** Ids the adapter mints for interactions (`int:` buttons, `slash:` commands) are not Discord message ids. */
function isRealMessageId(id: string | undefined): id is string {
  return typeof id === "string" && id.length > 0 && !/^(?:int|slash):/.test(id);
}

function describeSkippedAttachment(name: string, err: unknown): string {
  const reason = err instanceof Error && /exceeds/i.test(err.message) ? "too large" : "download failed";
  return `${name.replace(/[\r\n\]]/g, " ").slice(0, 100)} (${reason})`;
}

/* ------------------------------------------------------------------------ *
 * Minimal structural views of the discord.js objects this adapter touches,
 * so tests can inject lightweight fakes.
 * ------------------------------------------------------------------------ */

export interface DiscordAttachmentLike {
  id?: string;
  url: string;
  name?: string | null;
  contentType?: string | null;
  size?: number;
}

export interface DiscordReactionLike {
  users?: { remove(userId: string): Promise<unknown> };
}

export interface DiscordMessageLike {
  id: string;
  channelId: string;
  content: string;
  createdTimestamp?: number;
  author: { id: string; bot?: boolean };
  guild?: unknown | null;
  mentions: { has(target: unknown): boolean; repliedUser?: { id: string } | null };
  reference?: { messageId?: string | null } | null;
  attachments?: { values(): Iterable<DiscordAttachmentLike> } | Iterable<DiscordAttachmentLike>;
  reactions?: {
    cache?: Map<string, DiscordReactionLike> | { get(key: string): DiscordReactionLike | undefined };
  };
  react?(emoji: string): Promise<unknown>;
  edit?(content: string): Promise<unknown>;
  delete?(): Promise<unknown>;
  channel?: {
    messages?: { cache?: { get?(id: string): DiscordMessageLike | undefined } };
  };
}

export interface DiscordButtonInteractionLike {
  id: string;
  type?: number;
  customId?: string;
  channelId?: string | null;
  guildId?: string | null;
  user?: { id: string; bot?: boolean };
  message?: { id?: string };
  isButton?(): boolean;
  isChatInputCommand?(): boolean;
  commandName?: string;
  options?: DiscordCommandOptionsLike | null;
  deferUpdate?(): Promise<unknown>;
  update?(options: Record<string, unknown>): Promise<unknown>;
  reply?(options: Record<string, unknown>): Promise<unknown>;
}

export interface DiscordSendableChannel {
  send(options: Record<string, unknown>): Promise<{ id: string }>;
  sendTyping?(): Promise<unknown>;
  messages?: {
    fetch(id: string): Promise<DiscordMessageLike>;
    cache?: { get?(id: string): DiscordMessageLike | undefined };
  };
}

export interface DiscordClientLike {
  user: { id: string } | null;
  channels: { fetch(id: string): Promise<unknown> };
  on(event: string, listener: (...args: any[]) => void): unknown;
  once(event: string, listener: (...args: any[]) => void): unknown;
  login(token: string): Promise<unknown>;
  destroy(): Promise<void> | void;
  isReady?(): boolean;
  application?: {
    commands: { set(commands: unknown[], guildId?: string): Promise<unknown> };
  } | null;
}

export type DiscordClientFactory = (config: {
  token: string;
}) => DiscordClientLike | Promise<DiscordClientLike>;

export interface DiscordAdapterOptions {
  clientFactory?: DiscordClientFactory;
  download?: (url: string, options?: DownloadOptions) => Promise<Buffer>;
  fetchImpl?: typeof fetch;
  mediaDir?: string;
  /** Max wait for the gateway "ready" event after login (ms). */
  readyTimeoutMs?: number;
  /** Where the guild ids that received slash commands are remembered (default: `<dataDir>/discord-command-guilds.json`). */
  commandScopeFile?: string;
}

async function defaultClientFactory(): Promise<DiscordClientLike> {
  const { Client, GatewayIntentBits, Partials } = await import("discord.js");
  const client = new Client({
    intents:
      GatewayIntentBits.Guilds |
      GatewayIntentBits.GuildMessages |
      GatewayIntentBits.DirectMessages |
      GatewayIntentBits.MessageContent,
    partials: [Partials.Channel, Partials.Message],
  });
  return client as unknown as DiscordClientLike;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function kindFromMime(mime: string | null | undefined): AttachmentKind {
  if (!mime) {
    return "file";
  }
  if (mime.startsWith("image/")) {
    return "image";
  }
  if (mime.startsWith("audio/")) {
    return "audio";
  }
  if (mime.startsWith("video/")) {
    return "video";
  }
  return "file";
}

function iterateAttachments(
  source: DiscordMessageLike["attachments"],
): DiscordAttachmentLike[] {
  if (!source) {
    return [];
  }
  const maybeValues = (source as { values?: () => Iterable<DiscordAttachmentLike> }).values;
  if (typeof maybeValues === "function") {
    return [...maybeValues.call(source)];
  }
  return [...(source as Iterable<DiscordAttachmentLike>)];
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;

function isInboundImage(att: DiscordAttachmentLike): boolean {
  if (att.contentType?.toLowerCase().startsWith("image/")) {
    return true;
  }
  const name = att.name ?? att.url.split("?")[0] ?? "";
  return IMAGE_EXT_RE.test(name);
}

export class DiscordChannelAdapter extends BaseChannelAdapter {
  readonly name = "discord";
  readonly capabilities: ChannelCapabilities = {
    outboundMedia: ["image", "audio", "voice", "video", "file"],
  };

  private readonly token: string;
  private readonly groupMentionPatterns: string[];
  private readonly clientFactory: DiscordClientFactory;
  private readonly download: NonNullable<DiscordAdapterOptions["download"]>;
  private readonly fetchImpl: typeof fetch;
  private readonly mediaDir: string;
  private readonly useInboundMediaBridge: boolean;
  private readonly readyTimeoutMs: number;
  private readonly slashCommands: boolean;
  private readonly commandGuildIds: string[];
  private readonly acpPassthrough?: ReadonlySet<string>;
  private advertisedCommands: string[] = [];
  private readonly commandScopeFile: string;
  private commandsSynced = false;
  private readyFired = false;
  private lastCommandKey?: string;
  /** Tail of the serialized command-registration queue. */
  private commandSyncChain: Promise<void> = Promise.resolve();
  /** Bumped per requested sync; only the newest queued request runs. */
  private commandSyncGeneration = 0;
  private resyncTimer?: ReturnType<typeof setTimeout>;
  private readonly dedupe = new BoundedDedupeCache();
  private readonly recentMessages = new Map<
    string,
    { message: DiscordMessageLike; lastReaction?: string }
  >();

  private client?: DiscordClientLike;
  private cancelReadyWait?: () => void;

  constructor(config: GatewayConfig, options: DiscordAdapterOptions = {}) {
    super();
    if (!config.discord) {
      throw new Error("Discord is not configured (DISCORD_BOT_TOKEN missing)");
    }
    this.token = config.discord.botToken;
    this.groupMentionPatterns = config.groupMentionPatterns ?? [];
    this.clientFactory = options.clientFactory ?? defaultClientFactory;
    this.download = options.download ?? downloadToBuffer;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.mediaDir = options.mediaDir ?? resolveInboundMediaDir(config.dataDir);
    this.commandScopeFile =
      options.commandScopeFile ?? path.join(config.dataDir, "discord-command-guilds.json");
    // An injected downloader is a test seam; production uses the media bridge.
    this.useInboundMediaBridge = options.download === undefined;
    this.readyTimeoutMs = options.readyTimeoutMs ?? READY_WAIT_MS;
    this.slashCommands = config.discord.slashCommands ?? true;
    this.commandGuildIds = config.discord.commandGuildIds ?? [];
    this.acpPassthrough = config.acpPassthroughCommands;
  }

  async start(onMessage: InboundHandler): Promise<void> {
    if (this.client) {
      return;
    }
    this.handler = onMessage;
    const client = await this.clientFactory({ token: this.token });
    this.client = client;
    // One total budget for readiness plus every command-sync generation.
    const startDeadlineAt = Date.now() + this.readyTimeoutMs;
    let readyHandled = false;
    let startupInvalidated = false;
    /** Drop all listeners from a client we have decided not to use. */
    const invalidate = () => {
      startupInvalidated = true;
      const removable = client as {
        removeAllListeners?: () => void;
        on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
      };
      try {
        removable.removeAllListeners?.();
        // discord.js emits `error` on a discarded client; an EventEmitter with
        // no `error` listener throws. Keep a no-op sink after cleanup.
        removable.on?.("error", () => {});
      } catch {
        // Some client implementations do not expose EventEmitter methods.
      }
    };

    const onReady = () => {
      // A late `clientReady` from a timed-out, stopped or replaced client must
      // not reconnect the adapter or start syncing commands on a dead client.
      if (readyHandled || startupInvalidated || this.client !== client) {
        return;
      }
      readyHandled = true;
      this.readyFired = true;
      this.setConnected(true);
      // A rejected registration leaves the adapter unsynced; the background
      // retry and the next advertised-command update re-register it, rather
      // than failing an otherwise usable channel.
      void this.syncNativeCommands(client).catch((err) => {
        this.noteError(err);
        this.scheduleCommandResync(client, 0);
      });
      finish();
    };

    let finish!: () => void;
    const ready = new Promise<void>((resolve) => {
      let done = false;
      finish = () => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          if (this.cancelReadyWait === finish) {
            this.cancelReadyWait = undefined;
          }
          resolve();
        }
      };
      this.cancelReadyWait = finish;
      const timer = setTimeout(finish, this.readyTimeoutMs);
      timer.unref?.();
      client.once("clientReady", onReady);
    });

    client.on("messageCreate", (message: DiscordMessageLike) => {
      void this.handleMessage(message).catch((err) => this.noteError(err));
    });
    client.on("interactionCreate", (interaction: DiscordButtonInteractionLike) => {
      void this.handleInteraction(interaction).catch((err) => this.noteError(err));
    });
    client.on("shardResume", () => this.setConnected(true));
    client.on("shardReconnecting", () => this.setConnected(false));
    client.on("shardDisconnect", () => this.setConnected(false));
    client.on("error", (err: unknown) => this.noteError(err));

    // C3: one absolute budget covers login, readiness, and every queued
    // registration. No await in start() may outlive it.
    let loginError: unknown;
    const loginDone = Promise.resolve()
      .then(() => client.login(this.token))
      .then(
        () => undefined,
        (err) => {
          loginError = err;
        },
      );
    if (!(await awaitUntil(loginDone, startDeadlineAt))) {
      invalidate();
      this.cancelReadyWait?.();
      this.noteError(new Error("Discord login timed out"));
      // Cleanup is best-effort and must not introduce another unbounded await.
      void Promise.resolve(client.destroy()).catch(() => {});
      this.client = undefined;
      this.handler = undefined;
      return;
    }
    if (loginError !== undefined) {
      invalidate();
      this.cancelReadyWait?.();
      this.noteError(loginError);
      this.client = undefined;
      this.handler = undefined;
      try {
        await client.destroy();
      } catch {
        // ignore teardown errors
      }
      throw loginError;
    }
    if (!this.client) {
      invalidate();
      this.cancelReadyWait?.();
      return;
    }
    if (client.isReady?.()) {
      // Already connected (a reconnect fast path): `clientReady` may never
      // fire, so drive the same readiness work explicitly.
      this.cancelReadyWait?.();
      onReady();
    }
    // One budget covers readiness, the initial sync, and every generation
    // queued while it was in flight. `awaitUntil` races each wait against the
    // same absolute deadline, so a `commands.set()` that never returns cannot
    // hang startup (a `while (Date.now() < deadline)` guard alone cannot: it
    // is never re-checked while the awaited promise is pending).
    if (!(await awaitUntil(ready, startDeadlineAt)) && !readyHandled) {
      this.noteError(new Error("Discord client did not become ready in time"));
      return;
    }
    for (;;) {
      const latest = this.commandSyncChain;
      if (!(await awaitUntil(latest, startDeadlineAt))) {
        this.noteError(new Error("Discord command registration timed out"));
        return;
      }
      if (latest === this.commandSyncChain) {
        return;
      }
    }
  }

  async stop(): Promise<void> {
    this.cancelReadyWait?.();
    this.readyFired = false;
    if (this.resyncTimer) {
      clearTimeout(this.resyncTimer);
      this.resyncTimer = undefined;
    }
    this.commandsSynced = false;
    this.lastCommandKey = undefined;
    const client = this.client;
    this.client = undefined;
    this.handler = undefined;
    this.recentMessages.clear();
    this.setConnected(false);
    if (client) {
      try {
        await client.destroy();
      } catch (err) {
        this.noteError(err);
      }
    }
  }

  // ---------------------------------------------------------------- outbound

  async sendMessage(msg: OutboundMessage): Promise<{ messageId?: string } | void> {
    const channel = await this.fetchChannel(msg.chatId);
    const text =
      msg.markdown === true ? stripIdeFileLinks(msg.text ?? "") : (msg.text ?? "");
    const chunks = chunkText(text, DISCORD_MAX_TEXT);

    const files = (msg.attachments ?? [])
      .map((att) => {
        const attachment = att.buffer ?? att.path ?? att.url;
        if (!attachment) {
          return undefined;
        }
        const name =
          att.name ??
          (att.path ? path.basename(att.path) : att.url ? path.basename(att.url.split("?")[0] ?? "") : undefined);
        return name ? { attachment, name } : { attachment };
      })
      .filter((f): f is NonNullable<typeof f> => f !== undefined);

    const fileGroups: Array<typeof files> = [];
    for (let i = 0; i < files.length; i += DISCORD_MAX_FILES_PER_MESSAGE) {
      fileGroups.push(files.slice(i, i + DISCORD_MAX_FILES_PER_MESSAGE));
    }

    const payloads: Array<Record<string, unknown>> = chunks.map((content) => ({ content }));
    if (fileGroups.length > 0) {
      if (payloads.length > 0) {
        // Attach the first batch of files to the final text chunk.
        payloads[payloads.length - 1]!.files = fileGroups.shift();
      }
      for (const group of fileGroups) {
        payloads.push({ files: group });
      }
    }
    if (payloads.length === 0) {
      return;
    }

    const components = this.buildActionRows(msg.actions);
    if (components && payloads.length > 0) {
      payloads[payloads.length - 1]!.components = components;
    }

    // Agent output must never ping @everyone/@here, roles or users.
    for (const payload of payloads) {
      payload.allowedMentions = { parse: [] };
    }
    if (isRealMessageId(msg.replyToMessageId)) {
      payloads[0]!.reply = {
        messageReference: msg.replyToMessageId,
        failIfNotExists: false,
      };
      payloads[0]!.allowedMentions = { parse: [], repliedUser: false };
    }

    let lastId: string | undefined;
    for (const payload of payloads) {
      const sent = await channel.send(payload);
      lastId = sent.id;
    }
    this.noteOutbound();
    return lastId ? { messageId: lastId } : undefined;
  }

  private buildActionRows(
    actions: OutboundActionButton[] | undefined,
  ): Array<Record<string, unknown>> | undefined {
    if (!actions || actions.length === 0) {
      return undefined;
    }
    const buttons = actions
      .filter((a) => a.id.trim() && a.label.trim())
      .map((a) => ({
        type: 2, // Discord ComponentType.Button
        custom_id: a.id.trim().slice(0, 100),
        label: a.label.trim().slice(0, 80),
        style: a.style === "danger" ? 4 : a.style === "primary" ? 1 : 2,
      }));
    if (buttons.length === 0) {
      return undefined;
    }
    const rows: Array<Record<string, unknown>> = [];
    for (let i = 0; i < buttons.length && rows.length < 5; i += 5) {
      rows.push({
        type: 1, // Discord ComponentType.ActionRow
        components: buttons.slice(i, i + 5),
      });
    }
    return rows;
  }

  /**
   * Register (or, when disabled, clear) the native slash commands. Global
   * registration can take up to an hour to propagate; per-guild registration
   * via DISCORD_COMMAND_GUILD_IDS is instant and clears the global set so the
   * picker does not list every command twice.
   */
  syncNativeCommands(client: DiscordClientLike | undefined = this.client): Promise<void> {
    // Registrations are serialized: every `available_commands_update`, the
    // ready sync, and the background retry queue behind the one in flight, and
    // each builds its payload from the latest advertised set when it runs. An
    // older `commands.set()` can therefore never finish after a newer one and
    // overwrite the picker (or record its obsolete key as synced). A queued
    // sync that a newer one has already superseded is skipped.
    const generation = ++this.commandSyncGeneration;
    const run = this.commandSyncChain
      .catch(() => undefined)
      .then(() => {
        if (generation !== this.commandSyncGeneration) {
          return;
        }
        return this.runNativeCommandSync(client);
      });
    this.commandSyncChain = run.catch(() => undefined);
    return run;
  }

  private async runNativeCommandSync(client: DiscordClientLike | undefined): Promise<void> {
    const commands = client?.application?.commands;
    if (!commands || typeof commands.set !== "function") {
      return;
    }
    const payload = this.slashCommands
      ? toDiscordCommandPayload(buildDiscordCommandSpecs(this.acpPassthrough, this.advertisedCommands))
      : [];
    // Any failure below must leave the adapter unsynced so the next
    // `available_commands_update` (or the background retry) re-registers the
    // picker instead of a stale `lastCommandKey` suppressing it.
    this.commandsSynced = false;

    // Guilds that got commands on an earlier run. Clearing them when the guild
    // list shrinks, moves to global, or slash commands are disabled keeps the
    // documented DISCORD_SLASH_COMMANDS=false guarantee and avoids duplicates.
    const previous = await this.readCommandGuilds();
    const target = this.slashCommands ? this.commandGuildIds : [];
    for (const guildId of previous) {
      if (!target.includes(guildId)) {
        await commands.set([], guildId);
      }
    }
    if (target.length > 0) {
      for (const guildId of target) {
        await commands.set(payload, guildId);
      }
      await commands.set([]);
    } else {
      await commands.set(payload);
    }
    await this.writeCommandGuilds(target);

    // Recorded only after the remote registration actually succeeded.
    this.lastCommandKey = JSON.stringify(payload.map((c) => c.name));
    this.commandsSynced = true;
  }

  /**
   * Retry a failed command registration in the background with exponential
   * backoff. Registration failures are transient (Discord rate limits, API
   * blips) and must not fail an otherwise usable channel, so this stays
   * detached from `start()`. The timer is cleared on `stop()`.
   */
  private scheduleCommandResync(client: DiscordClientLike, attempt: number): void {
    if (this.client !== client || attempt >= COMMAND_SYNC_MAX_ATTEMPTS) {
      return;
    }
    if (this.resyncTimer) {
      clearTimeout(this.resyncTimer);
    }
    this.resyncTimer = setTimeout(() => {
      this.resyncTimer = undefined;
      void this.syncNativeCommands(client).catch((err) => {
        this.noteError(err);
        this.scheduleCommandResync(client, attempt + 1);
      });
    }, reconnectDelayMs(attempt));
    this.resyncTimer.unref?.();
  }

  private async readCommandGuilds(): Promise<string[]> {
    try {
      const parsed = JSON.parse(await readFile(this.commandScopeFile, "utf8")) as unknown;
      return Array.isArray(parsed) ? parsed.filter((g): g is string => typeof g === "string") : [];
    } catch {
      return [];
    }
  }

  private async writeCommandGuilds(guildIds: readonly string[]): Promise<void> {
    try {
      await mkdir(path.dirname(this.commandScopeFile), { recursive: true });
      await writeFile(this.commandScopeFile, JSON.stringify([...guildIds]), "utf8");
    } catch (err) {
      this.noteError(err);
    }
  }

  /**
   * Called when `agy acp` advertises its slash commands. Under the default
   * `ACP_PASSTHROUGH_COMMANDS` (`*`) the router accepts these, so they are
   * added to the picker too; an explicit allowlist ignores them. Re-registers
   * only when the resulting command set actually changes.
   */
  async updateAdvertisedCommands(names: readonly string[]): Promise<void> {
    this.advertisedCommands = [...names];
    // Before ready there is no registration to compare against; the ready
    // handler syncs with whatever was advertised by then.
    if (!this.slashCommands || !this.readyFired) {
      return;
    }
    const key = JSON.stringify(
      buildDiscordCommandSpecs(this.acpPassthrough, this.advertisedCommands).map((c) => c.name),
    );
    // `lastCommandKey` is only recorded after a successful registration, so an
    // adapter whose first sync failed retries here on the next update.
    if (this.commandsSynced && key === this.lastCommandKey) {
      return;
    }
    await this.syncNativeCommands().catch((err) => {
      this.noteError(err);
      // A failed update leaves the picker stale; ACP may never emit another
      // `available_commands_update`, so drive the same bounded retry as the
      // initial-ready path instead of waiting for a later one.
      const client = this.client;
      if (client) {
        this.scheduleCommandResync(client, 0);
      }
    });
  }

  private async handleInteraction(
    interaction: DiscordButtonInteractionLike,
  ): Promise<void> {
    if (!interaction || !interaction.id) {
      return;
    }
    const isSlash =
      typeof interaction.isChatInputCommand === "function"
        ? interaction.isChatInputCommand()
        : interaction.type === 2 && typeof interaction.commandName === "string";
    if (isSlash) {
      await this.handleSlashInteraction(interaction);
      return;
    }
    const isBtn =
      typeof interaction.isButton === "function"
        ? interaction.isButton()
        : interaction.type === 3 && typeof interaction.customId === "string";
    if (!isBtn) {
      return;
    }
    if (this.dedupe.seen(`int:${interaction.id}`)) {
      return;
    }
    if (!interaction.user || interaction.user.bot) {
      return;
    }
    const customId = interaction.customId ?? "";
    const picked = commandButtonToText(customId);
    let command: string | undefined;
    if (picked) {
      // Picker buttons live on an ephemeral message: close it in place so the
      // choice cannot be clicked twice, then route like a typed command.
      const content =
        picked.kind === "command" ? `› ${picked.text}` : picked.kind === "cancel" ? "Cancelled" : "This button has expired.";
      await this.ackComponent(interaction, { content, components: [], allowedMentions: { parse: [] } });
      if (picked.kind !== "command") {
        return;
      }
      command = picked.text;
    } else {
      command = actionCallbackToCommand(customId);
      if (!command) {
        // Unknown button: acknowledge so Discord does not show "interaction failed".
        if (typeof interaction.reply === "function") {
          await interaction
            .reply({ content: "This button is no longer supported.", flags: EPHEMERAL_FLAG })
            .catch((err) => this.noteError(err));
        }
        return;
      }
      if (typeof interaction.deferUpdate === "function") {
        await interaction.deferUpdate().catch(() => {});
      } else if (typeof interaction.reply === "function") {
        await interaction.reply({ content: "Sent", flags: EPHEMERAL_FLAG }).catch(() => {});
      }
    }

    const chatId = interaction.channelId;
    if (!chatId) {
      return;
    }
    await this.emit({
      id: `int:${interaction.id}`,
      channel: this.name,
      chatId,
      senderId: interaction.user.id,
      isGroup: Boolean(interaction.guildId),
      text: command,
      attachments: [],
      replyToMessageId: interaction.message?.id,
      timestamp: Date.now(),
      mentionsBot: true,
      raw: interaction,
    });
  }

  private async ackComponent(
    interaction: DiscordButtonInteractionLike,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (typeof interaction.update === "function") {
      await interaction.update(payload).catch((err) => this.noteError(err));
    } else if (typeof interaction.deferUpdate === "function") {
      await interaction.deferUpdate().catch(() => {});
    }
  }

  /**
   * A native slash command is acknowledged with an ephemeral echo (only the
   * invoker sees it, so unauthorized or ignored invocations leak nothing) and
   * then routed as the equivalent `/name args` text. Gateway replies arrive as
   * normal channel messages.
   */
  private async handleSlashInteraction(
    interaction: DiscordButtonInteractionLike,
  ): Promise<void> {
    if (this.dedupe.seen(`slash:${interaction.id}`)) {
      return;
    }
    const name = interaction.commandName?.trim().toLowerCase();
    const chatId = interaction.channelId;
    if (!name || !chatId || !interaction.user || interaction.user.bot) {
      return;
    }
    if (needsChoicePicker(name, interaction.options)) {
      const picker = buildChoicePicker(name);
      if (picker && typeof interaction.reply === "function") {
        await interaction
          .reply({ ...picker, flags: EPHEMERAL_FLAG, allowedMentions: { parse: [] } })
          .catch((err) => this.noteError(err));
        return;
      }
    }
    const text = nativeCommandToText(name, interaction.options);
    if (typeof interaction.reply === "function") {
      await interaction
        .reply({
          content: `› ${text}`.slice(0, DISCORD_EDIT_MAX_TEXT),
          flags: EPHEMERAL_FLAG,
          allowedMentions: { parse: [] },
        })
        .catch((err) => this.noteError(err));
    }
    await this.emit({
      id: `slash:${interaction.id}`,
      channel: this.name,
      chatId,
      senderId: interaction.user.id,
      isGroup: Boolean(interaction.guildId),
      text,
      attachments: [],
      timestamp: Date.now(),
      mentionsBot: true,
      raw: interaction,
    });
  }

  async sendTyping(chatId: string, active: boolean): Promise<void> {
    if (!active) {
      return;
    }
    try {
      const channel = await this.fetchChannel(chatId);
      await channel.sendTyping?.();
    } catch (err) {
      this.noteError(err);
    }
  }

  async react(chatId: string, messageId: string, emoji: string): Promise<void> {
    if (!isRealMessageId(messageId)) {
      return;
    }
    try {
      const cached = this.recentMessages.get(messageId);
      const message = cached?.message ?? (await this.fetchMessage(chatId, messageId));
      const previous = cached?.lastReaction;
      if (previous === emoji) {
        return;
      }
      if (previous) {
        await this.removeBotReaction(message, previous).catch(() => undefined);
      }
      await message.react?.(emoji);
      this.cacheRecentMessage(message, emoji);
    } catch (err) {
      this.noteError(err);
    }
  }

  async editMessage(
    chatId: string,
    messageId: string,
    text: string,
    _options?: { markdown?: boolean },
  ): Promise<void> {
    const message = await this.fetchMessage(chatId, messageId);
    if (typeof message.edit !== "function") {
      throw new Error("Discord message is not editable");
    }
    const next =
      _options?.markdown === true ? stripIdeFileLinks(text) : text;
    // Edits never trigger new mention notifications on Discord, so plain text is safe here.
    await message.edit(next.slice(0, DISCORD_EDIT_MAX_TEXT) || "…");
  }

  async deleteMessage(chatId: string, messageId: string): Promise<void> {
    const cached = this.recentMessages.get(messageId)?.message;
    const message = cached ?? (await this.fetchMessage(chatId, messageId));
    await message.delete?.();
  }

  // ----------------------------------------------------------------- inbound

  private async handleMessage(message: DiscordMessageLike): Promise<void> {
    const client = this.client;
    if (!client) {
      return;
    }
    if (message.author.bot || message.author.id === client.user?.id) {
      return;
    }
    if (this.dedupe.seen(message.id)) {
      return;
    }

    const isGroup = Boolean(message.guild);
    const botUser = client.user;
    let text = message.content ?? "";
    let mentionsBot = true;

    if (isGroup) {
      const direct = botUser ? message.mentions.has(botUser) : false;
      mentionsBot = direct || isMentioned(text, this.groupMentionPatterns);
    }
    if (botUser) {
      const mentionRe = new RegExp(`<@!?${escapeRegExp(botUser.id)}>\\s*`, "g");
      text = text.replace(mentionRe, " ");
    }
    text = text.trim();

    const skipped: string[] = [];
    const attachments = await this.collectAttachments(message, skipped);
    if (skipped.length > 0) {
      // Surface dropped files instead of silently losing them. This rides the
      // normal inbound path, so authorization and group gating still apply and
      // the agent can tell the sender what it could not read.
      const note = `[Attachment not received: ${skipped.join("; ")}]`;
      text = text ? `${text}\n\n${note}` : note;
    }
    if (!text && attachments.length === 0) {
      return;
    }

    const replyToMessageId = message.reference?.messageId ?? undefined;
    const referenced = replyToMessageId
      ? this.resolveReferencedMessage(message, replyToMessageId)
      : undefined;

    const inbound: InboundMessage = {
      id: message.id,
      channel: this.name,
      chatId: message.channelId,
      senderId: message.author.id,
      isGroup,
      text,
      attachments,
      replyToMessageId,
      replyToText: referenced?.content?.trim() || undefined,
      replyToIsOwnMessage: referenced ? Boolean(referenced.author?.bot) : undefined,
      timestamp: message.createdTimestamp ?? Date.now(),
      mentionsBot,
      raw: message,
    };
    this.cacheRecentMessage(message);
    await this.emit(inbound);
  }

  private async collectAttachments(
    message: DiscordMessageLike,
    skipped: string[] = [],
  ): Promise<InboundAttachment[]> {
    const items = Array.from(iterateAttachments(message.attachments));
    const results = await mapWithConcurrency<
      DiscordAttachmentLike,
      { attachment: InboundAttachment } | { skipped: string }
    >(items, async (att, idx) => {
      const label = att.name || "attachment";
      if (this.useInboundMediaBridge && isInboundImage(att)) {
        try {
          if ((att.size ?? 0) > MAX_INBOUND_MEDIA_BYTES) {
            throw new Error(`Discord attachment exceeds ${MAX_INBOUND_MEDIA_BYTES} bytes`);
          }
          const media = await downloadInboundMedia({
            url: att.url,
            mediaDir: this.mediaDir,
            filenameHint: att.name ?? undefined,
            mimeTypeHint: att.contentType ?? undefined,
            fetchImpl: this.fetchImpl,
          });
          return {
            attachment: {
              type: "image",
              kind: "image",
              mimeType: media.mimeType,
              name: media.name,
              sizeBytes: media.sizeBytes,
              localPath: media.localPath,
              url: att.url,
            } as InboundAttachment,
          };
        } catch (err) {
          this.noteError(err);
          return { skipped: describeSkippedAttachment(label, err) };
        }
      }

      try {
        if ((att.size ?? 0) > MAX_INLINE_MEDIA_BYTES) {
          throw new Error(`Discord attachment exceeds ${MAX_INLINE_MEDIA_BYTES} bytes`);
        }
        const data = await this.download(att.url);
        const name = att.name ?? undefined;
        const localPath = await saveInboundMedia(
          this.mediaDir,
          this.name,
          `${message.id}-${att.id ?? idx}`,
          name,
          data,
        );
        return {
          attachment: {
            type: kindFromMime(att.contentType),
            mimeType: att.contentType ?? undefined,
            name,
            sizeBytes: data.byteLength,
            data,
            localPath,
            url: att.url,
          },
        };
      } catch (err) {
        this.noteError(err);
        return { skipped: describeSkippedAttachment(label, err) };
      }
    });

    const out: InboundAttachment[] = [];
    for (const res of results) {
      if ("attachment" in res) {
        out.push(res.attachment);
      } else {
        skipped.push(res.skipped);
      }
    }
    return out;
  }

  // ----------------------------------------------------------------- helpers

  private async fetchChannel(chatId: string): Promise<DiscordSendableChannel> {
    const client = this.client;
    if (!client) {
      throw new Error("Discord adapter is not started");
    }
    const channel = (await client.channels.fetch(chatId)) as DiscordSendableChannel | null;
    if (!channel || typeof channel.send !== "function") {
      throw new Error(`Discord channel ${chatId} is not available for sending`);
    }
    return channel;
  }

  private async fetchMessage(chatId: string, messageId: string): Promise<DiscordMessageLike> {
    const channel = await this.fetchChannel(chatId);
    if (!channel.messages) {
      throw new Error(`Discord channel ${chatId} does not support message lookup`);
    }
    return channel.messages.fetch(messageId);
  }

  /** Resolve a replied-to message from the inbound cache or the channel's message cache. */
  private resolveReferencedMessage(
    message: DiscordMessageLike,
    messageId: string,
  ): DiscordMessageLike | undefined {
    const cached = this.recentMessages.get(messageId)?.message;
    if (cached) {
      return cached;
    }
    return message.channel?.messages?.cache?.get?.(messageId);
  }

  private cacheRecentMessage(message: DiscordMessageLike, lastReaction?: string): void {
    const previous = this.recentMessages.get(message.id);
    this.recentMessages.delete(message.id);
    this.recentMessages.set(message.id, {
      message,
      lastReaction: lastReaction ?? previous?.lastReaction,
    });
    while (this.recentMessages.size > MAX_CACHED_MESSAGES) {
      const oldest = this.recentMessages.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.recentMessages.delete(oldest);
    }
  }

  private async removeBotReaction(
    message: DiscordMessageLike,
    emoji: string,
  ): Promise<void> {
    const cache = message.reactions?.cache;
    if (!cache) {
      return;
    }
    const reaction =
      cache instanceof Map ? cache.get(emoji) : cache.get?.(emoji);
    const botId = this.client?.user?.id;
    const users = reaction?.users;
    if (reaction && botId && users && typeof users.remove === "function") {
      await users.remove(botId);
    }
  }
}

export function createAdapter(config: GatewayConfig): ChannelAdapter {
  return new DiscordChannelAdapter(config);
}
