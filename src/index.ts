import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { AgyAgentBackend } from "./acp/sessions.js";
import { createConversationSyncFromEnv } from "./acp/conversation-sync.js";
import { MultiChannelHub } from "./channels/hub.js";
import { createEnabledAdapters } from "./channels/registry.js";
import { INBOUND_MEDIA_TTL_MS, pruneInboundMedia, resolveInboundMediaDir } from "./channels/utils.js";
import { getEnabledChannelNames, loadConfig } from "./config.js";
import { ConfigReloader, type ConfigReloadResult } from "./config-reload.js";
import { GatewayRouter } from "./gateway/router.js";
import { LoopScheduler } from "./gateway/scheduler.js";
import { GatewayStore } from "./gateway/store.js";
import { HealthServer } from "./health.js";
import { redactSecrets } from "./logger.js";
import {
  formatPidPayload,
  isGatewayProcess,
  parsePidContent,
  readPidFile,
} from "./pid.js";
import {
  RESTART_EXIT_CODE,
  consumeRestartRequest,
  detectRestartStrategy,
  writeRestartRequest,
} from "./restart.js";
import type { PendingPermission } from "./types.js";

const CLEAN_SHUTDOWN_SENTINEL = ".clean_shutdown";

async function acquirePidLock(dataDir: string): Promise<string> {
  await fsp.mkdir(dataDir, { recursive: true });
  const pidPath = path.join(dataDir, "gateway.pid");

  if (fs.existsSync(pidPath)) {
    const raw = await fsp.readFile(pidPath, "utf8").catch(() => "");
    const existing = parsePidContent(raw);
    if (
      existing &&
      existing.pid !== process.pid &&
      (await isGatewayProcess(existing))
    ) {
      throw new Error(
        `Antigravity gateway is already running (PID ${existing.pid}). Lock: ${pidPath}`,
      );
    }
    await fsp.rm(pidPath, { force: true }).catch(() => {});
  }

  await fsp.writeFile(pidPath, formatPidPayload(process.pid, process.argv[1]), {
    encoding: "utf8",
    flag: "wx",
  });
  return pidPath;
}

async function releasePidLock(pidPath: string | null): Promise<void> {
  if (!pidPath) {
    return;
  }
  try {
    if (readPidFile(pidPath) === process.pid) {
      await fsp.rm(pidPath, { force: true });
    }
  } catch {
    // Ignore if already removed
  }
}

async function main(): Promise<void> {
  // Snapshot the pre-dotenv environment so `/reload` can reset settings that
  // were removed or commented out of `.env` back to their base values.
  const baseEnv = { ...process.env };
  const dotenvPath = path.resolve(process.cwd(), ".env");
  const config = loadConfig(process.env, { dotenvPath });
  const cleanShutdownPath = path.join(config.dataDir, CLEAN_SHUTDOWN_SENTINEL);
  const pidPath = await acquirePidLock(config.dataDir);
  const mediaDir = resolveInboundMediaDir(config.dataDir);
  const pruneMedia = () => {
    void pruneInboundMedia(mediaDir).catch((err: Error) => {
      console.warn(`[gateway] Inbound media cleanup failed: ${redactSecrets(err.message)}`);
    });
  };
  const mediaPruneTimer = setInterval(pruneMedia, INBOUND_MEDIA_TTL_MS).unref();

  let router: GatewayRouter | undefined;
  let healthServer: HealthServer | undefined;
  let scheduler: LoopScheduler | undefined;
  let channel: MultiChannelHub | undefined;
  let backend: AgyAgentBackend | undefined;
  let reloader: ConfigReloader | undefined;
  let shuttingDown = false;
  let restarting = false;

  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    clearInterval(mediaPruneTimer);
    console.log(`[gateway] Received ${signal}; shutting down...`);

    if (signal === "SIGINT" || signal === "SIGTERM" || signal === "RESTART") {
      router?.stop();
    }
    if (signal === "SIGINT" || signal === "SIGTERM") {
      await fsp
        .writeFile(cleanShutdownPath, `${new Date().toISOString()}\n`, "utf8")
        .catch(() => {});
    }
    scheduler?.stop();
    reloader?.stopWatching();
    await channel?.stop().catch(() => {});
    await backend?.stop().catch(() => {});
    await healthServer?.stop().catch(() => {});
    await releasePidLock(pidPath);
  };

  const requestRestart = async (options: {
    chatId: string;
    force: boolean;
    sendAck?: (text: string) => Promise<void>;
  }) => {
    if (restarting || shuttingDown) {
      return { ok: false, message: "A restart or shutdown is already in progress." };
    }
    const strategy = detectRestartStrategy(process.env, Boolean(process.stdout.isTTY));
    if (strategy === "unsupported") {
      return {
        ok: false,
        message:
          "Gateway is running in interactive foreground mode without a supervisor. Restart it from your terminal (or start it via 'agygw start' / 'agygw service install').",
      };
    }

    restarting = true;
    await options.sendAck?.("🔄 Restarting Antigravity Gateway...").catch(() => {});

    await writeRestartRequest(config.dataDir, {
      chatId: options.chatId,
      requestedAt: Date.now(),
      pid: process.pid,
    }).catch(() => {});
    // Never leave a stale .clean_shutdown sentinel behind — supervisors check it.
    await fsp.rm(cleanShutdownPath, { force: true }).catch(() => {});

    await shutdown("RESTART");

    if (strategy === "supervised") {
      process.exit(RESTART_EXIT_CODE);
    }

    const logFile = process.env.AGYGW_LOG_FILE?.trim();
    let logFd: number | null = null;
    try {
      if (logFile) {
        fs.mkdirSync(path.dirname(logFile), { recursive: true });
        logFd = fs.openSync(logFile, "a");
      }
      const stdio: ["ignore", number | "ignore", number | "ignore"] =
        logFd !== null ? ["ignore", logFd, logFd] : ["ignore", "ignore", "ignore"];
      const child = spawn(process.execPath, process.argv.slice(1), {
        cwd: process.cwd(),
        env: process.env,
        detached: true,
        windowsHide: true,
        stdio,
      });
      child.unref();
    } catch (err) {
      console.error(
        `[gateway] Failed to respawn detached gateway: ${redactSecrets(err instanceof Error ? err.message : String(err))}`,
      );
      process.exit(1);
    } finally {
      if (logFd !== null) {
        try {
          fs.closeSync(logFd);
        } catch {
          // Ignore close error
        }
      }
    }
    process.exit(0);
  };

  process.once("SIGINT", () => {
    void shutdown("SIGINT").then(() => process.exit(0));
  });
  process.once("SIGTERM", () => {
    void shutdown("SIGTERM").then(() => process.exit(0));
  });

  try {
    pruneMedia();
    const store = new GatewayStore(config.dataDir);
    await store.load();

    const restartRequest = await consumeRestartRequest(config.dataDir);
    const previousHomeChatId = store.getHomeChatId();
    // A known home chat without the sentinel means the last run never shut down cleanly.
    // Suppress the crash notice if this startup fulfills an intentional /restart.
    const recoveredFromUncleanShutdown =
      !restartRequest &&
      Boolean(previousHomeChatId) &&
      !fs.existsSync(cleanShutdownPath);

    const { adapters, errors } = await createEnabledAdapters(config);
    for (const [name, reason] of Object.entries(errors)) {
      console.error(`[gateway] Channel "${name}" is configured but unavailable: ${reason}`);
    }
    if (adapters.length === 0) {
      throw new Error(
        `No channels available (configured: ${getEnabledChannelNames(config).join(", ") || "none"}). ` +
          "Set credentials for at least one channel in .env (see .env.example).",
      );
    }
    if (previousHomeChatId) {
      const photonAdapter = adapters.find((a) => a.name === "photon") as
        | { seedProbeSpaceId?: (spaceId: string) => void }
        | undefined;
      if (photonAdapter?.seedProbeSpaceId) {
        if (previousHomeChatId.startsWith("photon::")) {
          photonAdapter.seedProbeSpaceId(previousHomeChatId.slice("photon::".length));
        } else if (!previousHomeChatId.includes("::")) {
          photonAdapter.seedProbeSpaceId(previousHomeChatId);
        }
      }
    }
    channel = new MultiChannelHub(adapters, {
      // Unqualified legacy chat ids (pre-hub stores) belong to the iMessage channel.
      defaultChannel: config.photon ? "photon" : undefined,
    });
    if (config.autoBootstrapChannelSession) {
      for (const name of channel.listChannelNames()) {
        const bound = await store.ensureChannelBinding(name);
        if (bound.isNew) {
          console.log(
            `[gateway] Bound new channel session group [${bound.record.groupName}]`,
          );
        }
      }
    }
    backend = new AgyAgentBackend(config, {
      permissionNotifier: async (chatId: string, perm: PendingPermission) => {
        await router?.notifyPermission(chatId, perm);
      },
    });
    // Keep Discord's native slash picker in sync with commands `agy acp` advertises.
    backend.onAvailableCommandsChanged((names) => {
      for (const adapter of adapters) {
        const sync = (adapter as { updateAdvertisedCommands?: (n: string[]) => Promise<void> })
          .updateAdvertisedCommands;
        if (typeof sync === "function") {
          void sync.call(adapter, names).catch(() => {});
        }
      }
    });
    scheduler = new LoopScheduler({ store, channel });
    reloader = new ConfigReloader({
      config,
      dotenvPath,
      baseEnv,
      log: (message) => console.log(message),
      onReload: (result: ConfigReloadResult) => {
        const homeChatId = store.getHomeChatId();
        const hasNews =
          !result.ok ||
          result.updatedFields.length > 0 ||
          result.restartRequiredFields.length > 0;
        console.log(
          result.ok
            ? `[config] Watcher reload finished (updated=${result.updatedFields.length}, restart-required=${result.restartRequiredFields.length})`
            : "[config] Watcher reload failed; previous config retained",
        );
        if (!homeChatId || !hasNews) {
          return;
        }
        const lines = result.ok
          ? [
              result.updatedFields.length > 0
                ? `♻️ Config auto-reloaded. Updated: ${result.updatedFields.join(", ")}.`
                : "♻️ Config auto-reload ran (no hot-reloadable changes).",
              ...(result.restartRequiredFields.length > 0
                ? [
                    `⚠️ Restart gateway to apply: ${result.restartRequiredFields.join(", ")}.`,
                  ]
                : []),
            ]
          : [
              `⚠️ Config auto-reload failed (previous config retained): ${result.error ?? "unknown error"}`,
            ];
        void channel
          ?.sendMessage({ chatId: homeChatId, text: lines.join("\n"), markdown: true })
          .catch(() => {});
      },
    });
    router = new GatewayRouter({
      config,
      channel,
      backend,
      store,
      scheduler,
      reloadConfig: () => reloader!.reload(),
      requestRestart,
      conversationSync: createConversationSyncFromEnv(),
    });

    if (config.healthEnabled) {
      healthServer = new HealthServer(config, () => router!.getHealthSnapshot());
      await healthServer.start();
      const bound = healthServer.getBoundAddress();
      const endpoint = bound ? `http://${bound.host}:${bound.port}/healthz` : "/healthz";
      console.log(`[gateway] Health endpoint listening on ${endpoint}`);
    }

    await backend.start();
    scheduler.start();
    await channel.start((msg) => router!.handleInbound(msg));
    if (config.configWatchEnv) {
      reloader.startWatching();
    }
    router.markReady();

    // Startup succeeded: clear any stale sentinel and notify restart/recovery.
    await fsp.rm(cleanShutdownPath, { force: true }).catch(() => {});
    if (restartRequest) {
      await channel
        .sendMessage({
          chatId: restartRequest.chatId,
          text: `✅ Antigravity Gateway restarted successfully (channels: ${channel.listChannelNames().join(", ")}).`,
          markdown: true,
        })
        .catch(() => {});
      console.log(
        `[gateway] Sent restart confirmation to ${restartRequest.chatId}`,
      );
    } else if (recoveredFromUncleanShutdown && previousHomeChatId) {
      await channel
        .sendMessage({
          chatId: previousHomeChatId,
          text: `♻️ Antigravity Gateway recovered after unexpected restart (channels: ${channel.listChannelNames().join(", ")}).`,
          markdown: true,
        })
        .catch(() => {});
      console.log(
        `[gateway] Sent unclean-restart recovery notice to ${previousHomeChatId}`,
      );
    }

    const approvalLabel =
      config.approvalMode === "auto"
        ? "auto"
        : config.approvalMode === "sandbox"
          ? "sandbox"
          : "interactive";
    const allowlistCount = Math.max(0, Math.floor(Number(config.allowedSenders.size)));
    const pairedCount = (await store.listApprovedSenders()).length;
    console.log(
      `[gateway] Antigravity gateway started (channels=${channel.listChannelNames().join(",")}, approval=${approvalLabel}, allowlist=${allowlistCount}, paired=${pairedCount})`,
    );
  } catch (err) {
    await shutdown("startup-error");
    throw err;
  }
}

main().catch((err) => {
  console.error("[gateway] Fatal error:", redactSecrets(err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
