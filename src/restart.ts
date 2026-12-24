import fsp from "node:fs/promises";
import path from "node:path";

/** Dedicated exit code signaling supervisors to restart immediately (EX_TEMPFAIL). */
export const RESTART_EXIT_CODE = 75;

/** Marker file written before an intentional /restart so startup can confirm it. */
export const RESTART_REQUEST_FILE = ".restart_request.json";

/** Maximum age for a restart confirmation marker (5 minutes). */
export const RESTART_REQUEST_TTL_MS = 5 * 60 * 1000;

export type RestartStrategy = "supervised" | "detached" | "unsupported";

export interface RestartRequestRecord {
  chatId: string;
  requestedAt: number;
  pid: number;
}

export interface GatewayRestartResult {
  ok: boolean;
  mode?: "supervised" | "detached";
  message?: string;
}

/**
 * Determine how the running gateway process should restart itself without
 * risking a double launch alongside an OS supervisor.
 */
export function detectRestartStrategy(
  env: NodeJS.ProcessEnv = process.env,
  isTTY: boolean = Boolean(process.stdout.isTTY),
  platform: NodeJS.Platform = process.platform,
): RestartStrategy {
  if (
    env.AGYGW_SUPERVISED === "1" ||
    Boolean(env.INVOCATION_ID) ||
    Boolean(env.XPC_SERVICE_NAME?.includes("com.antigravity.gateway")) ||
    Boolean(env.LAUNCH_JOB_LABEL) ||
    (platform === "win32" && env.AGYGW_LAUNCHED_BY !== "cli" && !isTTY)
  ) {
    return "supervised";
  }
  if (env.AGYGW_LAUNCHED_BY === "cli") {
    return "detached";
  }
  return "unsupported";
}

export function getRestartRequestPath(dataDir: string): string {
  return path.join(dataDir, RESTART_REQUEST_FILE);
}

/** Best-effort atomic write of the restart confirmation marker. */
export async function writeRestartRequest(
  dataDir: string,
  record: RestartRequestRecord,
): Promise<void> {
  await fsp.mkdir(dataDir, { recursive: true });
  const target = getRestartRequestPath(dataDir);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, `${JSON.stringify(record)}\n`, "utf8");
  try {
    await fsp.rename(tmp, target);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Read and always delete `.restart_request.json`. Returns the record only when
 * well-formed and within `maxAgeMs`.
 */
export async function consumeRestartRequest(
  dataDir: string,
  now: number = Date.now(),
  maxAgeMs: number = RESTART_REQUEST_TTL_MS,
): Promise<RestartRequestRecord | null> {
  const target = getRestartRequestPath(dataDir);
  let raw: string;
  try {
    raw = await fsp.readFile(target, "utf8");
  } catch {
    return null;
  } finally {
    await fsp.rm(target, { force: true }).catch(() => {});
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  if (
    typeof obj.chatId !== "string" ||
    obj.chatId.trim().length === 0 ||
    typeof obj.requestedAt !== "number" ||
    !Number.isFinite(obj.requestedAt) ||
    typeof obj.pid !== "number" ||
    !Number.isInteger(obj.pid) ||
    obj.pid <= 0
  ) {
    return null;
  }
  if (now - obj.requestedAt > maxAgeMs) {
    return null;
  }
  return {
    chatId: obj.chatId,
    requestedAt: obj.requestedAt,
    pid: obj.pid,
  };
}
