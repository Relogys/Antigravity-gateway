import { DEFAULT_ACP_PASSTHROUGH_COMMANDS } from "../config.js";
/**
 * Discord native application (slash) commands.
 *
 * The gateway's commands are plain-text `/name args` strings handled by the
 * router. On Discord we additionally register them as native application
 * commands so users get the command picker, descriptions, and argument hints.
 * A native invocation is translated back into the same `/name args` text, so
 * every command keeps a single implementation in the router.
 */

/** Discord ApplicationCommandOptionType.String */
const OPTION_TYPE_STRING = 3;
/** Discord ApplicationCommandType.ChatInput */
const COMMAND_TYPE_CHAT_INPUT = 1;

const NAME_RE = /^[a-z0-9_-]{1,32}$/;
const MAX_DESCRIPTION = 100;
const MAX_CHOICES = 25;
/** Discord caps an application at 100 global chat-input commands. */
export const DISCORD_MAX_COMMANDS = 100;

export interface DiscordNativeCommandSpec {
  name: string;
  description: string;
  option?: {
    name: string;
    description: string;
    required?: boolean;
    choices?: readonly string[];
  };
}

/**
 * Canonical gateway commands exposed in Discord's picker. Aliases (/v, /q, /s,
 * /inject, /cancel, /reset, /compress, /commands) stay text-only so the menu is
 * not cluttered with duplicates.
 */
export const DISCORD_GATEWAY_COMMANDS: readonly DiscordNativeCommandSpec[] = [
  { name: "help", description: "List gateway commands" },
  { name: "status", description: "Show session, model, busy and queue state" },
  { name: "stop", description: "Cancel the active turn" },
  {
    name: "new",
    description: "Start a fresh session",
    option: { name: "title", description: "Optional session title" },
  },
  { name: "ping", description: "Health check (uptime and connection state)" },
  { name: "usage", description: "Context window usage and remaining Antigravity quota" },
  {
    name: "queue",
    description: "Manage the prompt queue",
    option: { name: "args", description: "A prompt to enqueue, or list / clear" },
  },
  {
    name: "steer",
    description: "Inject a mid-turn interjection",
    option: { name: "prompt", description: "What to tell the running turn", required: true },
  },
  {
    name: "busy",
    description: "Set the busy-turn policy",
    option: { name: "policy", description: "Policy", choices: ["steer", "queue", "interrupt"] },
  },
  {
    name: "approve",
    description: "Approve the pending tool permission",
    option: { name: "scope", description: "Approval scope", choices: ["once", "session", "always"] },
  },
  { name: "deny", description: "Deny the pending tool permission" },
  { name: "yolo", description: "Toggle auto-approval mode" },
  {
    name: "verbose",
    description: "Progress-pulse verbosity",
    option: { name: "level", description: "Level", choices: ["off", "brief", "full"] },
  },
  {
    name: "progress",
    description: "Live tool-call progress and cleanup policy",
    option: {
      name: "mode",
      description: "Mode",
      choices: ["auto", "edit", "silence", "off", "keep", "delete"],
    },
  },
  { name: "sethome", description: "Set this chat as the recovery home" },
  { name: "reload", description: "Re-read .env and hot-apply supported settings" },
  {
    name: "restart",
    description: "Restart the gateway process",
    option: { name: "args", description: "Optional: --force to cancel active turns" },
  },
  { name: "channels", description: "Show active channels and connection state" },
  { name: "whoami", description: "Show your sender id, channel and auth source" },
  { name: "version", description: "Show the gateway version" },
  { name: "retry", description: "Re-run the last prompt in this chat" },
  {
    name: "model",
    description: "View or switch model",
    option: { name: "slug", description: "Model slug (leave empty to view)" },
  },
  {
    name: "effort",
    description: "Set reasoning effort",
    option: { name: "level", description: "Effort", choices: ["low", "medium", "high", "xhigh"] },
  },
  {
    name: "mode",
    description: "Set ACP mode",
    option: {
      name: "mode",
      description: "Mode",
      choices: ["default", "accept-edits", "auto", "plan"],
    },
  },
  {
    name: "approvals",
    description: "Set permission mode",
    option: { name: "mode", description: "Mode", choices: ["auto", "interactive", "sandbox"] },
  },
  {
    name: "sessions",
    description: "List sessions",
    option: { name: "scope", description: "channel (default) or all" },
  },
  { name: "groups", description: "Summarize every IM channel session group" },
  {
    name: "resume",
    description: "Resume a saved session",
    option: { name: "session", description: "Session id or index from /sessions" },
  },
  {
    name: "title",
    description: "View or rename the session",
    option: { name: "name", description: "New title (leave empty to view)" },
  },
  {
    name: "compact",
    description: "Compact context natively via ACP",
    option: { name: "instructions", description: "Optional compaction instructions" },
  },
  {
    name: "cwd",
    description: "Switch or bookmark working directories",
    option: { name: "args", description: "path | @alias | save <alias> | rm <alias> | list" },
  },
  { name: "discard", description: "Discard the session and queue" },
  {
    name: "loop",
    description: "Scheduled prompts",
    option: {
      name: "args",
      description: "list | add <dur> <prompt> | daily <HH:MM> <prompt> | cron | rm | pause | resume",
    },
  },
  {
    name: "remind",
    description: "One-way reminder push",
    option: { name: "args", description: "<duration> <text>, e.g. 30m stretch", required: true },
  },
];

/** Static fallback descriptions for well-known ACP passthrough commands. */
const ACP_PASSTHROUGH_DESCRIPTIONS: Record<string, string> = {
  swarm: "Antigravity: run a multi-agent swarm",
  plan: "Antigravity: plan before acting",
  "grill-me": "Antigravity: have the agent question you",
  boost: "Antigravity: boost the current task",
  goal: "Antigravity: set a goal",
  learn: "Antigravity: learn from this session",
  teamwork: "Antigravity: teamwork mode",
  browser: "Antigravity: use the browser tool",
  schedule: "Antigravity: schedule work",
};

function clip(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}…`;
}

/**
 * Build the command list to register: the gateway commands plus whichever ACP
 * passthrough commands are explicitly enabled. Invalid names are skipped and
 * the list is capped at Discord's limit.
 */
/**
 * Names the router would actually pass through to `agy acp`, mirroring
 * GatewayRouter: an unset config means the defaults plus advertised commands;
 * `*` adds whatever `agy acp` advertised; an explicit list is exact.
 */
export function effectivePassthroughNames(
  acpPassthrough: ReadonlySet<string> | undefined,
  advertised: readonly string[] = [],
): string[] {
  const configured = acpPassthrough ?? new Set(["*", ...DEFAULT_ACP_PASSTHROUGH_COMMANDS]);
  const names = [...configured].filter((n) => n !== "*");
  if (configured.has("*")) {
    names.push(...advertised.map((c) => c.trim().toLowerCase().replace(/^\/+/, "")));
  }
  return names;
}

export function buildDiscordCommandSpecs(
  acpPassthrough?: ReadonlySet<string>,
  advertised: readonly string[] = [],
): DiscordNativeCommandSpec[] {
  const specs: DiscordNativeCommandSpec[] = [...DISCORD_GATEWAY_COMMANDS];
  const taken = new Set(specs.map((s) => s.name));
  for (const raw of effectivePassthroughNames(acpPassthrough, advertised)) {
    const name = raw.toLowerCase();
    if (!name || taken.has(name) || !NAME_RE.test(name)) {
      continue;
    }
    taken.add(name);
    specs.push({
      name,
      description: ACP_PASSTHROUGH_DESCRIPTIONS[name] ?? `Antigravity: /${name}`,
      option: { name: "prompt", description: "Optional text passed to the command" },
    });
  }
  return specs.slice(0, DISCORD_MAX_COMMANDS);
}

/** Convert specs to the JSON body accepted by `application.commands.set()`. */
export function toDiscordCommandPayload(
  specs: readonly DiscordNativeCommandSpec[],
): Array<Record<string, unknown>> {
  return specs.map((spec) => {
    const body: Record<string, unknown> = {
      type: COMMAND_TYPE_CHAT_INPUT,
      name: spec.name,
      description: clip(spec.description, MAX_DESCRIPTION),
    };
    if (spec.option) {
      const option: Record<string, unknown> = {
        type: OPTION_TYPE_STRING,
        name: spec.option.name,
        description: clip(spec.option.description, MAX_DESCRIPTION),
        required: spec.option.required === true,
      };
      if (spec.option.choices && spec.option.choices.length > 0) {
        option.choices = spec.option.choices
          .slice(0, MAX_CHOICES)
          .map((c) => ({ name: c, value: c }));
      }
      body.options = [option];
    }
    return body;
  });
}

/** Minimal view of a chat-input interaction's options. */
export interface DiscordCommandOptionsLike {
  data?: ReadonlyArray<{ name?: string; value?: unknown }>;
}

/** Turn a native invocation back into the router's `/name args` text. */
export function nativeCommandToText(
  commandName: string,
  options?: DiscordCommandOptionsLike | null,
): string {
  const values = (options?.data ?? [])
    .map((o) => (o.value === undefined || o.value === null ? "" : String(o.value).trim()))
    .filter(Boolean);
  const args = values.join(" ");
  return args ? `/${commandName} ${args}` : `/${commandName}`;
}

/* ------------------------------------------------------------------------ *
 * Button pickers (Hermes-style): a choice command invoked without its
 * argument answers with an ephemeral row of buttons instead of guessing.
 * ------------------------------------------------------------------------ */

export const DISCORD_COMMAND_BUTTON_PREFIX = "cmd:";
const CURRENT_CHOICE = "_";
const CANCEL_ID = "cmd:_cancel";

function findChoiceSpec(name: string): DiscordNativeCommandSpec | undefined {
  const spec = DISCORD_GATEWAY_COMMANDS.find((c) => c.name === name);
  return spec?.option?.choices && spec.option.choices.length > 0 ? spec : undefined;
}

/** Whether a native invocation should open a button picker (choice command, no value given). */
export function needsChoicePicker(
  commandName: string,
  options?: DiscordCommandOptionsLike | null,
): boolean {
  if (!findChoiceSpec(commandName)) {
    return false;
  }
  return !(options?.data ?? []).some(
    (o) => o.value !== undefined && o.value !== null && String(o.value).trim() !== "",
  );
}

/**
 * Ephemeral picker payload: one button per choice, plus "Current" (the bare
 * command, which shows state) and "Cancel". Max 5 rows x 5 buttons.
 */
export function buildChoicePicker(
  commandName: string,
): { content: string; components: Array<Record<string, unknown>> } | undefined {
  const spec = findChoiceSpec(commandName);
  if (!spec || !spec.option?.choices) {
    return undefined;
  }
  const buttons: Array<Record<string, unknown>> = spec.option.choices.map((choice) => ({
    type: 2,
    style: 1,
    label: choice.slice(0, 80),
    custom_id: `${DISCORD_COMMAND_BUTTON_PREFIX}${spec.name}:${choice}`.slice(0, 100),
  }));
  buttons.push(
    { type: 2, style: 2, label: "Current", custom_id: `${DISCORD_COMMAND_BUTTON_PREFIX}${spec.name}:${CURRENT_CHOICE}` },
    { type: 2, style: 4, label: "Cancel", custom_id: CANCEL_ID },
  );
  const components: Array<Record<string, unknown>> = [];
  for (let i = 0; i < buttons.length && components.length < 5; i += 5) {
    components.push({ type: 1, components: buttons.slice(i, i + 5) });
  }
  return {
    content: `/${spec.name}: choose ${spec.option.name}`,
    components,
  };
}

export type CommandButtonResult =
  | { kind: "command"; text: string }
  | { kind: "cancel" }
  | { kind: "invalid" };

/**
 * Resolve a `cmd:<name>:<choice>` button id. Fails closed: only commands and
 * choices declared in DISCORD_GATEWAY_COMMANDS are accepted, so a forged
 * custom_id cannot smuggle arbitrary text into the router.
 */
export function commandButtonToText(customId: string): CommandButtonResult | undefined {
  const id = customId.trim();
  if (!id.toLowerCase().startsWith(DISCORD_COMMAND_BUTTON_PREFIX)) {
    return undefined;
  }
  if (id === CANCEL_ID) {
    return { kind: "cancel" };
  }
  const [name = "", choice = "", ...rest] = id.slice(DISCORD_COMMAND_BUTTON_PREFIX.length).split(":");
  const spec = findChoiceSpec(name);
  if (!spec || rest.length > 0) {
    return { kind: "invalid" };
  }
  if (choice === CURRENT_CHOICE) {
    return { kind: "command", text: `/${spec.name}` };
  }
  if (!spec.option?.choices?.includes(choice)) {
    return { kind: "invalid" };
  }
  return { kind: "command", text: `/${spec.name} ${choice}` };
}
