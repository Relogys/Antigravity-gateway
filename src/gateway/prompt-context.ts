import fs from "node:fs/promises";
import { ALL_OUTBOUND_MEDIA_CATEGORIES } from "../channels/base.js";
import { isPhotonChannel, type GatewayConfig } from "../config.js";
import { getEffectiveOutboundMediaCategories } from "../photon/format.js";
import type { ResolvedChannelCapabilities } from "../types.js";

const DEFAULT_PROMPT_FILE_MAX_CHARS = 16_000;

/** True when the prompt is a native ACP slash command that must reach `agy acp` unprefixed. */
export function isNativeSlashPrompt(text: string): boolean {
  return text.trimStart().startsWith("/");
}

/** `photon-imessage` -> `photon`, `TELEGRAM:chat-1` -> `telegram`. */
function normalizeChannelName(channel: string): string {
  let name = channel.trim().toLowerCase();
  const colonIdx = name.indexOf(":");
  if (colonIdx > 0) {
    name = name.slice(0, colonIdx);
  }
  if (name === "photon" || name.startsWith("photon-")) {
    return "photon";
  }
  return name;
}

/**
 * Resolves the prompt file for a channel with strict override semantics: a
 * configured `<CHANNEL>_PROMPT_FILE` replaces (never appends to) the global
 * `promptFile`; channels without an override fall back to the global file.
 */
export function resolvePromptFilePath(
  config: GatewayConfig,
  channel: string,
): string | undefined {
  const normalized = normalizeChannelName(channel);
  const channelFiles = config.channelPromptFiles as
    | Partial<Record<string, string>>
    | undefined;
  const overridePath = normalized ? channelFiles?.[normalized] : undefined;
  if (overridePath && overridePath.trim()) {
    return overridePath;
  }
  return config.promptFile;
}

/** Reads a UTF-8 prompt file; missing/unreadable files degrade to `undefined` instead of failing a turn. */
export async function loadPromptFileContent(
  filePath: string,
  maxChars = DEFAULT_PROMPT_FILE_MAX_CHARS,
): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const trimmed = raw.trim();
    if (!trimmed) {
      return undefined;
    }
    if (trimmed.length <= maxChars) {
      return trimmed;
    }
    return trimmed.slice(0, maxChars).trimEnd();
  } catch {
    return undefined;
  }
}

/**
 * Compact (<= 6 lines) description of active gateway reply features so the
 * model knows which reply markers the gateway will honor on this channel.
 * `channelCapabilities` is the resolved live surface; when omitted, sensible
 * defaults are assumed while still honoring the configured media policy.
 */
export function buildChannelCapabilityHint(
  config: GatewayConfig,
  channel: string,
  channelCapabilities?: ResolvedChannelCapabilities,
): string {
  const photon = isPhotonChannel(normalizeChannelName(channel));
  const lines: string[] = ["[Gateway reply capabilities]"];

  if (config.replySplitMode !== "off") {
    lines.push(
      "- Reply split: put a standalone [[split]] line (or a standalone --- line) between separate chat bubbles; never inside code fences.",
    );
  }
  lines.push("- [[silent]]: end the turn silently without sending any message.");
  const reactionsOn = channelCapabilities
    ? channelCapabilities.reactions && (!photon || config.photon?.reactions !== false)
    : true;
  if (reactionsOn) {
    lines.push(
      "- [[react:<emoji|love|like|dislike|laugh|emphasize|question>]]: react to the user's message; combine with no text for a react-only reply without triggering a stop icon.",
    );
  }
  const effectsOn = channelCapabilities ? channelCapabilities.messageEffects : photon;
  if (effectsOn) {
    lines.push(
      "- Apple message effects: [[effect:<name>]] with one of invisible, slam, loud, gentle, confetti, fireworks, echo, heart, lasers, sparkles, spotlight.",
    );
  }

  const mediaCategories = getEffectiveOutboundMediaCategories(
    channelCapabilities ? channelCapabilities.outboundMedia : ALL_OUTBOUND_MEDIA_CATEGORIES,
    config,
  );
  if (mediaCategories.length > 0) {
    const voiceNote = mediaCategories.includes("voice")
      ? photon
        ? " (Photon: .m4a renders as a voice bubble)"
        : " (.m4a renders as a voice bubble)"
      : "";
    const extensionNote = config.outboundMediaAllowExtensions
      ? ` Allowed extensions: ${config.outboundMediaAllowExtensions.join(", ")}.`
      : "";
    lines.push(
      `- Media: a MEDIA:<path> line sends a local attachment (${mediaCategories.join(", ")}).${voiceNote}${extensionNote}`,
    );
  }

  return lines.join("\n");
}

/** Single-line per-turn metadata header, e.g. `[Channel: telegram | Group: false | TZ: UTC]`. */
export function buildDynamicTurnHeader(
  config: GatewayConfig,
  channel: string,
  isGroup: boolean,
): string {
  const timezone = config.userTimezone || "UTC";
  return `[Channel: ${channel} | Group: ${isGroup} | TZ: ${timezone}]`;
}

export interface ComposeOutboundPromptParams {
  text: string;
  config: GatewayConfig;
  channel: string;
  isGroup: boolean;
  includeFirstTurnPreamble: boolean;
  isLoop?: boolean;
  /** Resolved live channel surface used to tailor the capability hints. */
  channelCapabilities?: ResolvedChannelCapabilities;
}

export interface ComposedOutboundPrompt {
  text: string;
  preambleInjected: boolean;
}

/**
 * Composes the final outbound prompt sent to ACP. Native slash commands and
 * scheduled loop prompts pass through untouched; ordinary turns may receive a
 * one-time `<gateway_context>` preamble (prompt file + capability hint) and a
 * compact per-turn dynamic header.
 */
export async function composeOutboundPrompt(
  params: ComposeOutboundPromptParams,
): Promise<ComposedOutboundPrompt> {
  const {
    text,
    config,
    channel,
    isGroup,
    includeFirstTurnPreamble,
    isLoop,
    channelCapabilities,
  } = params;

  if (isNativeSlashPrompt(text) || isLoop === true) {
    return { text, preambleInjected: false };
  }

  const parts: string[] = [];

  if (includeFirstTurnPreamble) {
    const preambleSections: string[] = [];
    const promptFilePath = resolvePromptFilePath(config, channel);
    if (promptFilePath) {
      const promptFileContent = await loadPromptFileContent(promptFilePath);
      if (promptFileContent) {
        preambleSections.push(promptFileContent);
      }
    }
    if (config.promptCapabilityHints !== false) {
      preambleSections.push(buildChannelCapabilityHint(config, channel, channelCapabilities));
    }
    const preamble = preambleSections.join("\n\n");
    if (preamble) {
      parts.push(`<gateway_context>\n${preamble}\n</gateway_context>`);
    }
  }

  if (config.promptDynamicHeader !== false) {
    parts.push(buildDynamicTurnHeader(config, channel, isGroup));
  }

  parts.push(text);

  return { text: parts.join("\n\n"), preambleInjected: includeFirstTurnPreamble };
}
