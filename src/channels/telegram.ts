import path from "node:path";
import type { GatewayConfig } from "../config.js";
import type {
  AttachmentKind,
  ChannelAdapter,
  ChannelCapabilities,
  InboundAttachment,
  InboundMessage,
  OutboundActionButton,
  OutboundAttachment,
  OutboundMessage,
} from "../types.js";
import { BaseChannelAdapter, type InboundHandler } from "./base.js";
import { markdownToTelegramHtml, stripMarkdownToReadableText } from "./format.js";
import { PerChatInboundDispatcher } from "./inbound-dispatcher.js";
import { MAX_INBOUND_MEDIA_BYTES, downloadInboundMedia } from "./media.js";
import {
  BoundedDedupeCache,
  MAX_INLINE_MEDIA_BYTES,
  actionCallbackToCommand,
  chunkText,
  downloadToBuffer,
  errorMessage,
  isMentioned,
  readFileWithinLimit,
  reconnectDelayMs,
  saveInboundMedia,
  sleepWithAbort,
  toArrayBufferView,
  type DownloadOptions,
  resolveInboundMediaDir,
} from "./utils.js";

const TELEGRAM_API = "https://api.telegram.org";
const TELEGRAM_MAX_TEXT = 4000;
const TELEGRAM_MARKDOWN_MAX_TEXT = 3500;
const TELEGRAM_EDIT_MAX_TEXT = 4096;
const DEFAULT_POLL_TIMEOUT_SEC = 30;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isTelegramParseError(err: unknown): boolean {
  return /can't parse entities|parse_mode|bad request|unsupported start tag|can't find end tag/i.test(
    errorText(err),
  );
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface TelegramAdapterOptions {
  /** Injected fetch (tests). Defaults to the global `fetch`. */
  fetchImpl?: FetchLike;
  /** Injected file downloader (tests). Defaults to `downloadToBuffer`. */
  download?: (url: string, options?: DownloadOptions) => Promise<Buffer>;
  /** Directory for saved inbound media. Defaults to `<dataDir>/media`. */
  mediaDir?: string;
  /** Override the Bot API base URL. */
  apiBase?: string;
  /** Override the error backoff (attempt -> ms). */
  backoffMs?: (attempt: number) => number;
  /** Maximum concurrent inbound media download tasks across chats. */
  maxInboundConcurrency?: number;
  /** Maximum pending inbound tasks before applying backpressure to pollLoop. */
  maxPendingInboundTasks?: number;
}

interface TgUser {
  id: number;
  is_bot?: boolean;
  username?: string;
}

interface TgFileRef {
  file_id: string;
  file_unique_id?: string;
  file_size?: number;
  file_name?: string;
  mime_type?: string;
  width?: number;
  height?: number;
}

interface TgMessage {
  message_id: number;
  date?: number;
  chat: { id: number | string; type: string };
  from?: TgUser;
  text?: string;
  caption?: string;
  quote?: { text?: string };
  photo?: TgFileRef[];
  document?: TgFileRef;
  voice?: TgFileRef;
  audio?: TgFileRef;
  video?: TgFileRef;
  reply_to_message?: {
    message_id: number;
    from?: TgUser;
    text?: string;
    caption?: string;
  };
}

interface TgCallbackQuery {
  id: string;
  from: TgUser;
  message?: TgMessage;
  data?: string;
}

interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: TgCallbackQuery;
}

interface TgApiResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function attachmentKindFromMime(mime: string | undefined, fallback: AttachmentKind): AttachmentKind {
  if (!mime) {
    return fallback;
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
  return fallback;
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp)$/i;

function isPhotoAttachment(att: OutboundAttachment): boolean {
  if (att.mimeType) {
    return /^image\/(png|jpe?g|webp)$/i.test(att.mimeType);
  }
  const name = att.name ?? att.path ?? att.url ?? "";
  return IMAGE_EXT_RE.test(name.split("?")[0] ?? "");
}

export class TelegramChannelAdapter extends BaseChannelAdapter {
  readonly name = "telegram";
  readonly capabilities: ChannelCapabilities = { outboundMedia: ["image", "file"] };

  private readonly token: string;
  private readonly pollTimeoutSec: number;
  private readonly groupMentionPatterns: string[];
  private readonly fetchImpl: FetchLike;
  private readonly download: NonNullable<TelegramAdapterOptions["download"]>;
  private readonly mediaDir: string;
  private readonly useInboundMediaBridge: boolean;
  private readonly apiBase: string;
  private readonly backoff: (attempt: number) => number;
  private readonly dedupe = new BoundedDedupeCache();
  private readonly dispatcher: PerChatInboundDispatcher;

  private abort?: AbortController;
  private loop?: Promise<void>;
  private offset = 0;
  private botId?: number;
  private botUsername?: string;

  constructor(config: GatewayConfig, options: TelegramAdapterOptions = {}) {
    super();
    if (!config.telegram) {
      throw new Error("Telegram is not configured (TELEGRAM_BOT_TOKEN missing)");
    }
    this.token = config.telegram.botToken;
    this.pollTimeoutSec = Math.max(0, config.telegram.pollTimeoutSec ?? DEFAULT_POLL_TIMEOUT_SEC);
    this.groupMentionPatterns = config.groupMentionPatterns ?? [];
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.download = options.download ?? downloadToBuffer;
    this.mediaDir = options.mediaDir ?? resolveInboundMediaDir(config.dataDir);
    // An injected downloader is a test seam; production uses the media bridge.
    this.useInboundMediaBridge = options.download === undefined;
    this.apiBase = options.apiBase ?? TELEGRAM_API;
    this.backoff = options.backoffMs ?? ((attempt) => reconnectDelayMs(attempt));
    this.dispatcher = new PerChatInboundDispatcher({
      maxConcurrency: options.maxInboundConcurrency,
      maxPendingTasks: options.maxPendingInboundTasks,
      onError: (err) => this.noteError(err),
    });
  }

  async start(onMessage: InboundHandler): Promise<void> {
    if (this.abort) {
      return;
    }
    this.handler = onMessage;
    this.dispatcher.reset();
    const abort = new AbortController();
    this.abort = abort;

    // One bounded attempt to learn the bot identity; the loop retries on failure.
    try {
      await this.loadBotIdentity(abort.signal);
      if (abort.signal.aborted) {
        return;
      }
      this.setConnected(true);
    } catch (err) {
      if (abort.signal.aborted) {
        return;
      }
      this.noteError(err);
    }

    if (abort.signal.aborted) {
      return;
    }
    this.loop = this.pollLoop(abort.signal);
  }

  async stop(): Promise<void> {
    const abort = this.abort;
    this.abort = undefined;
    abort?.abort();
    this.dispatcher.cancel();
    this.setConnected(false);
    try {
      await this.loop;
    } catch {
      // loop errors are already recorded
    }
    await this.dispatcher.drain(2000);
    this.loop = undefined;
    this.handler = undefined;
  }

  // ---------------------------------------------------------------- outbound

  private buildInlineKeyboard(
    actions: OutboundActionButton[] | undefined,
  ): { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } | undefined {
    if (!actions || actions.length === 0) {
      return undefined;
    }
    const buttons = actions
      .filter((a) => a.id.trim() && a.label.trim())
      .map((a) => ({
        text: a.label.trim().slice(0, 64),
        // Telegram limits callback_data to 64 UTF-8 bytes.
        callback_data: a.id.trim().slice(0, 64),
      }));
    if (buttons.length === 0) {
      return undefined;
    }
    const rows: Array<Array<{ text: string; callback_data: string }>> = [];
    for (let i = 0; i < buttons.length; i += 2) {
      rows.push(buttons.slice(i, i + 2));
    }
    return { inline_keyboard: rows };
  }

  async sendMessage(msg: OutboundMessage): Promise<{ messageId?: string } | void> {
    let lastId: string | undefined;
    const markdown = msg.markdown === true;
    const chunks = chunkText(
      msg.text ?? "",
      markdown ? TELEGRAM_MARKDOWN_MAX_TEXT : TELEGRAM_MAX_TEXT,
    );
    const replyMarkup = this.buildInlineKeyboard(msg.actions);
    const replyTo = msg.replyToMessageId ? Number(msg.replyToMessageId) : undefined;
    let replyParams: Record<string, unknown> | undefined =
      replyTo !== undefined && Number.isFinite(replyTo)
        ? { message_id: replyTo, allow_sending_without_reply: true }
        : undefined;

    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i]!;
      const markup = i === chunks.length - 1 ? replyMarkup : undefined;
      const sent = markdown
        ? await this.sendMarkdownChunk(msg.chatId, chunk, replyParams, markup)
        : await this.call<{ message_id: number }>("sendMessage", {
            chat_id: msg.chatId,
            text: chunk,
            ...(replyParams ? { reply_parameters: replyParams } : {}),
            ...(markup ? { reply_markup: markup } : {}),
          });
      replyParams = undefined; // only the first chunk quotes the original
      lastId = String(sent.message_id);
    }

    for (const att of msg.attachments ?? []) {
      const sentId = await this.sendAttachment(msg.chatId, att, replyParams);
      replyParams = undefined;
      if (sentId) {
        lastId = sentId;
      }
    }

    if (lastId === undefined && chunks.length === 0 && !(msg.attachments?.length)) {
      return;
    }
    this.noteOutbound();
    return lastId ? { messageId: lastId } : undefined;
  }

  private async sendMarkdownChunk(
    chatId: string,
    chunk: string,
    replyParams?: Record<string, unknown>,
    replyMarkup?: Record<string, unknown>,
  ): Promise<{ message_id: number }> {
    const base: Record<string, unknown> = {
      chat_id: chatId,
      ...(replyParams ? { reply_parameters: replyParams } : {}),
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    };
    try {
      return await this.call<{ message_id: number }>("sendMessage", {
        ...base,
        text: markdownToTelegramHtml(chunk),
        parse_mode: "HTML",
      });
    } catch (err) {
      if (!isTelegramParseError(err)) {
        throw err;
      }
      // Telegram rejected the entity markup: resend as readable plain text.
      return this.call<{ message_id: number }>("sendMessage", {
        ...base,
        text: stripMarkdownToReadableText(chunk),
      });
    }
  }

  async sendTyping(chatId: string, active: boolean): Promise<void> {
    if (!active) {
      return;
    }
    try {
      await this.call("sendChatAction", { chat_id: chatId, action: "typing" });
    } catch (err) {
      this.noteError(err);
    }
  }

  async react(chatId: string, messageId: string, emoji: string): Promise<void> {
    try {
      await this.call("setMessageReaction", {
        chat_id: chatId,
        message_id: Number(messageId),
        reaction: [{ type: "emoji", emoji }],
      });
    } catch (err) {
      this.noteError(err);
    }
  }

  async editMessage(
    chatId: string,
    messageId: string,
    text: string,
    options?: { markdown?: boolean },
  ): Promise<void> {
    if (options?.markdown === true) {
      const html = markdownToTelegramHtml(text).slice(0, TELEGRAM_EDIT_MAX_TEXT) || "…";
      try {
        await this.call("editMessageText", {
          chat_id: chatId,
          message_id: Number(messageId),
          text: html,
          parse_mode: "HTML",
        });
        return;
      } catch (err) {
        if (/message is not modified/i.test(errorText(err))) {
          return;
        }
        if (!isTelegramParseError(err)) {
          throw err;
        }
        const plain = stripMarkdownToReadableText(text).slice(0, TELEGRAM_EDIT_MAX_TEXT) || "…";
        try {
          await this.call("editMessageText", {
            chat_id: chatId,
            message_id: Number(messageId),
            text: plain,
          });
        } catch (fallbackErr) {
          if (!/message is not modified/i.test(errorText(fallbackErr))) {
            throw fallbackErr;
          }
        }
        return;
      }
    }

    try {
      await this.call("editMessageText", {
        chat_id: chatId,
        message_id: Number(messageId),
        text: text.slice(0, TELEGRAM_EDIT_MAX_TEXT) || "…",
      });
    } catch (err) {
      if (!/message is not modified/i.test(errorText(err))) {
        throw err;
      }
    }
  }

  async deleteMessage(chatId: string, messageId: string): Promise<void> {
    try {
      await this.call("deleteMessage", {
        chat_id: chatId,
        message_id: Number(messageId),
      });
    } catch (err) {
      if (!/message to delete not found/i.test(errorText(err))) {
        throw err;
      }
    }
  }

  // ----------------------------------------------------------------- inbound

  private async loadBotIdentity(signal?: AbortSignal): Promise<void> {
    const me = await this.call<TgUser>("getMe", {}, signal);
    this.botId = me.id;
    this.botUsername = me.username;
  }

  private async pollLoop(signal: AbortSignal): Promise<void> {
    let attempt = 0;
    while (!signal.aborted) {
      try {
        if (this.botId === undefined) {
          await this.loadBotIdentity(signal);
        }
        const updates = await this.call<TgUpdate[]>(
          "getUpdates",
          {
            offset: this.offset || undefined,
            timeout: this.pollTimeoutSec,
            allowed_updates: ["message", "callback_query"],
          },
          signal,
          (this.pollTimeoutSec + 15) * 1000,
        );
        this.setConnected(true);
        attempt = 0;
        for (const update of updates) {
          if (signal.aborted) {
            return;
          }
          this.offset = Math.max(this.offset, update.update_id + 1);
          try {
            await this.handleUpdate(update, signal);
          } catch (err) {
            this.noteError(err);
          }
        }
      } catch (err) {
        if (signal.aborted) {
          return;
        }
        this.setConnected(false);
        this.noteError(err);
        await sleepWithAbort(this.backoff(attempt), signal);
        attempt += 1;
      }
    }
  }

  private async handleUpdate(update: TgUpdate, signal: AbortSignal): Promise<void> {
    if (this.dedupe.seen(`update:${update.update_id}`)) {
      return;
    }

    if (update.callback_query) {
      const cb = update.callback_query;
      if (this.dedupe.seen(`cb:${cb.id}`)) {
        return;
      }
      if (cb.from?.is_bot) {
        return;
      }
      const cbKey = `cb:${cb.message?.chat?.id ?? cb.id}`;
      await this.dispatcher.enqueue(
        cbKey,
        () => this.handleCallbackQuery(cb, signal),
        signal,
      );
      return;
    }

    const message = update.message;
    if (!message) {
      return;
    }
    if (this.dedupe.seen(`msg:${message.chat.id}:${message.message_id}`)) {
      return;
    }
    if (message.from?.is_bot) {
      return;
    }

    const chatId = String(message.chat.id);
    await this.dispatcher.enqueue(
      chatId,
      async () => {
        const inbound = await this.toInbound(message, signal);
        if (!inbound || signal.aborted) {
          return;
        }
        await this.emit(inbound);
      },
      signal,
    );
  }

  private async handleCallbackQuery(cb: TgCallbackQuery, signal: AbortSignal): Promise<void> {
    const command = actionCallbackToCommand(cb.data ?? "");
    // Always acknowledge the callback query quickly so Telegram clears its loading spinner.
    await this.call(
      "answerCallbackQuery",
      {
        callback_query_id: cb.id,
        text: command ? "Sent" : "Unsupported action",
      },
      signal,
    ).catch(() => {});

    if (signal.aborted || !command || !cb.message?.chat) {
      return;
    }
    const chatId = String(cb.message.chat.id);
    const isGroup =
      cb.message.chat.type === "group" || cb.message.chat.type === "supergroup";
    await this.emit({
      id: `cb:${cb.id}`,
      channel: this.name,
      chatId,
      senderId: String(cb.from.id),
      isGroup,
      text: command,
      attachments: [],
      replyToMessageId: String(cb.message.message_id),
      timestamp: Date.now(),
      mentionsBot: true,
      raw: cb,
    });
  }

  private async toInbound(
    message: TgMessage,
    signal?: AbortSignal,
  ): Promise<InboundMessage | undefined> {
    const chatId = String(message.chat.id);
    const isGroup = message.chat.type === "group" || message.chat.type === "supergroup";
    const rawText = message.text ?? message.caption ?? "";
    const attachments = await this.collectAttachments(message, signal);

    if (!rawText.trim() && attachments.length === 0) {
      return undefined;
    }

    let text = rawText;
    let mentionsBot = true;
    if (isGroup) {
      const username = this.botUsername;
      const mentionRe = username ? new RegExp(`@${escapeRegExp(username)}\\b`, "gi") : undefined;
      const viaUsername = mentionRe ? new RegExp(mentionRe.source, "i").test(rawText) : false;
      const viaPattern = isMentioned(rawText, this.groupMentionPatterns);
      const reply = message.reply_to_message?.from;
      const viaReply =
        reply !== undefined &&
        ((this.botId !== undefined && reply.id === this.botId) ||
          (username !== undefined && reply.username?.toLowerCase() === username.toLowerCase()));
      mentionsBot = viaUsername || viaPattern || Boolean(viaReply);
      if (mentionRe) {
        text = rawText.replace(mentionRe, " ").replace(/[ \t]{2,}/g, " ").trim();
      }
    }

    const replyTarget = message.reply_to_message;
    const replyToText =
      message.quote?.text ?? replyTarget?.text ?? replyTarget?.caption;

    return {
      id: String(message.message_id),
      channel: this.name,
      chatId,
      senderId: String(message.from?.id ?? message.chat.id),
      isGroup,
      text: text.trim(),
      attachments,
      replyToMessageId: replyTarget ? String(replyTarget.message_id) : undefined,
      replyToText: replyToText?.trim() || undefined,
      replyToIsOwnMessage: replyTarget?.from?.is_bot,
      timestamp: (message.date ?? Math.floor(Date.now() / 1000)) * 1000,
      mentionsBot,
      raw: message,
    };
  }

  private async collectAttachments(
    message: TgMessage,
    signal?: AbortSignal,
  ): Promise<InboundAttachment[]> {
    const jobs: Array<{ ref: TgFileRef; kind: AttachmentKind; name: string; mime?: string }> = [];

    if (message.photo?.length) {
      const largest = message.photo.reduce((best, cur) => {
        const bestScore = best.file_size ?? (best.width ?? 0) * (best.height ?? 0);
        const curScore = cur.file_size ?? (cur.width ?? 0) * (cur.height ?? 0);
        return curScore >= bestScore ? cur : best;
      });
      jobs.push({ ref: largest, kind: "image", name: `photo-${message.message_id}.jpg`, mime: "image/jpeg" });
    }
    if (message.document) {
      const d = message.document;
      jobs.push({
        ref: d,
        kind: attachmentKindFromMime(d.mime_type, "file"),
        name: d.file_name ?? `document-${message.message_id}`,
        mime: d.mime_type,
      });
    }
    if (message.voice) {
      const v = message.voice;
      jobs.push({ ref: v, kind: "audio", name: `voice-${message.message_id}.ogg`, mime: v.mime_type ?? "audio/ogg" });
    }
    if (message.audio) {
      const a = message.audio;
      jobs.push({
        ref: a,
        kind: "audio",
        name: a.file_name ?? `audio-${message.message_id}.mp3`,
        mime: a.mime_type,
      });
    }
    if (message.video) {
      const v = message.video;
      jobs.push({
        ref: v,
        kind: "video",
        name: v.file_name ?? `video-${message.message_id}.mp4`,
        mime: v.mime_type,
      });
    }

    if (jobs.length === 0) {
      return [];
    }

    const results = await Promise.all(
      jobs.map(async (job): Promise<InboundAttachment | undefined> => {
        if (signal?.aborted) {
          return undefined;
        }
        if (this.useInboundMediaBridge && job.kind === "image") {
          try {
            if ((job.ref.file_size ?? 0) > MAX_INBOUND_MEDIA_BYTES) {
              throw new Error(`Telegram file ${job.name} exceeds ${MAX_INBOUND_MEDIA_BYTES} bytes`);
            }
            const file = await this.call<{ file_path?: string }>(
              "getFile",
              { file_id: job.ref.file_id },
              signal,
            );
            if (!file.file_path) {
              throw new Error("Telegram getFile returned no file_path");
            }
            const media = await downloadInboundMedia({
              url: `${this.apiBase}/file/bot${this.token}/${file.file_path}`,
              mediaDir: this.mediaDir,
              filenameHint: job.name,
              mimeTypeHint: job.mime,
              fetchImpl: this.fetchImpl as unknown as typeof fetch,
              signal,
            });
            return {
              type: "image",
              kind: "image",
              mimeType: media.mimeType,
              name: media.name,
              sizeBytes: media.sizeBytes,
              localPath: media.localPath,
            } as InboundAttachment;
          } catch (err) {
            if (!signal?.aborted) {
              this.noteError(err);
            }
            return undefined;
          }
        }

        try {
          if ((job.ref.file_size ?? 0) > MAX_INLINE_MEDIA_BYTES) {
            throw new Error(`Telegram file ${job.name} exceeds ${MAX_INLINE_MEDIA_BYTES} bytes`);
          }
          const file = await this.call<{ file_path?: string; file_size?: number }>(
            "getFile",
            { file_id: job.ref.file_id },
            signal,
          );
          if (!file.file_path) {
            throw new Error("Telegram getFile returned no file_path");
          }
          const data = await this.download(
            `${this.apiBase}/file/bot${this.token}/${file.file_path}`,
          );
          if (signal?.aborted) {
            return undefined;
          }
          const localPath = await saveInboundMedia(
            this.mediaDir,
            this.name,
            `${message.chat.id}-${message.message_id}`,
            job.name,
            data,
          );
          return {
            type: job.kind,
            mimeType: job.mime,
            name: job.name,
            sizeBytes: data.byteLength,
            data,
            localPath,
          };
        } catch (err) {
          if (!signal?.aborted) {
            this.noteError(err);
          }
          return undefined;
        }
      }),
    );

    return results.filter((att): att is InboundAttachment => att !== undefined);
  }

  // ----------------------------------------------------------------- helpers

  private async sendAttachment(
    chatId: string,
    att: OutboundAttachment,
    replyParams?: Record<string, unknown>,
  ): Promise<string | undefined> {
    const asPhoto = isPhotoAttachment(att);
    const method = asPhoto ? "sendPhoto" : "sendDocument";
    const field = asPhoto ? "photo" : "document";

    if (att.url && !att.buffer && !att.path) {
      const body: Record<string, unknown> = { chat_id: chatId, [field]: att.url };
      if (replyParams) {
        body.reply_parameters = replyParams;
      }
      const sent = await this.call<{ message_id: number }>(method, body);
      return String(sent.message_id);
    }

    let data: Buffer;
    if (att.buffer) {
      if (att.buffer.byteLength > MAX_INLINE_MEDIA_BYTES) {
        throw new Error(`Telegram outbound attachment exceeds ${MAX_INLINE_MEDIA_BYTES} bytes`);
      }
      data = att.buffer;
    } else if (att.path) {
      data = await readFileWithinLimit(att.path, MAX_INLINE_MEDIA_BYTES);
    } else {
      return undefined;
    }
    const filename = att.name ?? (att.path ? path.basename(att.path) : `attachment${asPhoto ? ".jpg" : ".bin"}`);
    const form = new FormData();
    form.append("chat_id", chatId);
    if (replyParams) {
      form.append("reply_parameters", JSON.stringify(replyParams));
    }
    form.append(
      field,
      new Blob([toArrayBufferView(data)], { type: att.mimeType ?? "application/octet-stream" }),
      filename,
    );
    const sent = await this.call<{ message_id: number }>(method, form);
    return String(sent.message_id);
  }

  private async call<T = unknown>(
    method: string,
    body: Record<string, unknown> | FormData,
    signal?: AbortSignal,
    timeoutMs = 30_000,
  ): Promise<T> {
    const signals = [AbortSignal.timeout(timeoutMs)];
    if (signal) {
      signals.push(signal);
    }
    const init: RequestInit = {
      method: "POST",
      signal: AbortSignal.any(signals),
    };
    if (body instanceof FormData) {
      init.body = body;
    } else {
      init.headers = { "content-type": "application/json" };
      init.body = JSON.stringify(body);
    }

    const res = await this.fetchImpl(`${this.apiBase}/bot${this.token}/${method}`, init);
    let payload: TgApiResponse<T> | undefined;
    try {
      payload = (await res.json()) as TgApiResponse<T>;
    } catch (err) {
      throw new Error(`Telegram ${method} returned a non-JSON response (HTTP ${res.status}): ${errorMessage(err)}`);
    }
    if (!res.ok || !payload?.ok) {
      throw new Error(
        `Telegram ${method} failed: ${payload?.description ?? `HTTP ${res.status}`}`,
      );
    }
    return payload.result as T;
  }
}

export function createAdapter(config: GatewayConfig): ChannelAdapter {
  return new TelegramChannelAdapter(config);
}
