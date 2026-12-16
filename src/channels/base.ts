import type {
  ChannelAdapter,
  ChannelCapabilities,
  InboundMessage,
  OutboundMediaCategory,
  OutboundMessage,
  ResolvedChannelCapabilities,
} from "../types.js";
import { MAX_INLINE_MEDIA_BYTES } from "./utils.js";

export type InboundHandler = (msg: InboundMessage) => Promise<void> | void;

/** Every outbound attachment category the gateway understands. */
export const ALL_OUTBOUND_MEDIA_CATEGORIES: readonly OutboundMediaCategory[] = [
  "image",
  "audio",
  "voice",
  "video",
  "file",
];

/**
 * Duck-typed view of an adapter for capability resolution. Optional methods are
 * `unknown` so hubs, mocks, and `unknown`-typed adapters all fit.
 */
export interface CapabilityProbe {
  readonly capabilities?: ChannelCapabilities;
  readonly react?: unknown;
  readonly editMessage?: unknown;
  readonly sendTyping?: unknown;
  readonly sendPoll?: unknown;
  readonly setBackground?: unknown;
}

/**
 * Merge an adapter's declared `capabilities` with runtime method reflection.
 * Explicit declarations win; undeclared method-backed features are inferred.
 * Adapters that predate the capabilities contract (e.g. third-party or test
 * doubles) stay permissive for outbound media, while every bundled adapter
 * declares its exact media surface (plain-text-only channels declare `[]`).
 */
export function resolveAdapterCapabilities(
  adapter?: CapabilityProbe,
): ResolvedChannelCapabilities {
  const declared = adapter?.capabilities;
  const nativePhotonSurface =
    typeof adapter?.sendPoll === "function" &&
    typeof adapter?.setBackground === "function";
  return {
    outboundMedia: declared
      ? [...(declared.outboundMedia ?? [])]
      : [...ALL_OUTBOUND_MEDIA_CATEGORIES],
    voiceExtensions: declared?.voiceExtensions
      ? [...declared.voiceExtensions]
      : undefined,
    maxFileBytes: declared?.maxFileBytes ?? MAX_INLINE_MEDIA_BYTES,
    messageEffects: declared?.messageEffects ?? nativePhotonSurface,
    reactions: declared?.reactions ?? typeof adapter?.react === "function",
    editMessage: declared?.editMessage ?? typeof adapter?.editMessage === "function",
    sendTyping: typeof adapter?.sendTyping === "function",
  };
}

/**
 * Optional convenience base class for channel adapters: tracks connection state,
 * stats, and the inbound handler so subclasses only implement transport logic.
 *
 * Contract for adapters (base class or not):
 * - `name` MUST equal the channel name (e.g. "telegram").
 * - `capabilities` SHOULD declare the exact outbound surface `sendMessage` implements.
 * - Inbound `chatId` is the RAW platform chat id; the MultiChannelHub namespaces it.
 * - Inbound `senderId` is the RAW platform user id (router lowercases + namespaces it).
 * - Use `emit()` to deliver inbound messages (stats + error isolation included).
 * - `start()` should resolve once the transport is up (or after a bounded wait) and keep
 *   reconnecting in the background; it must not throw for transient network errors.
 */
export abstract class BaseChannelAdapter implements ChannelAdapter {
  abstract readonly name: string;

  readonly capabilities?: ChannelCapabilities;

  protected handler?: InboundHandler;
  protected connected = false;
  protected lastInboundAt?: number;
  protected lastOutboundAt?: number;
  protected lastError?: string;

  abstract start(onMessage: InboundHandler): Promise<void>;
  abstract stop(): Promise<void>;
  abstract sendMessage(msg: OutboundMessage): Promise<{ messageId?: string } | void>;

  isConnected(): boolean {
    return this.connected;
  }

  getStats(): { lastInboundAt?: number; lastOutboundAt?: number; lastError?: string } {
    return {
      lastInboundAt: this.lastInboundAt,
      lastOutboundAt: this.lastOutboundAt,
      lastError: this.lastError,
    };
  }

  protected setConnected(connected: boolean): void {
    this.connected = connected;
    if (connected) {
      this.lastError = undefined;
    }
  }

  protected noteOutbound(): void {
    this.lastOutboundAt = Date.now();
  }

  protected noteError(err: unknown): void {
    this.lastError = err instanceof Error ? err.message : String(err);
  }

  /** Deliver an inbound message to the gateway; handler errors never crash the transport. */
  protected async emit(msg: InboundMessage): Promise<void> {
    this.lastInboundAt = Date.now();
    if (!this.handler) {
      return;
    }
    try {
      await this.handler(msg);
    } catch (err) {
      this.noteError(err);
    }
  }
}
