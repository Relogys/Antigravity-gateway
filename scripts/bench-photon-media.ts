/**
 * Benchmark comparing eager Photon adapter downloads (before) vs deferred
 * GatewayRouter attachment materialization (after) on a mixed stream of:
 *   - 50 ignored group attachments (unmentioned group bubbles)
 *   - 10 authorized attachments (5 images <= 10 MiB, 2 images > 10 MiB, 3 PDFs)
 *
 * Usage:
 *   npx tsx scripts/bench-photon-media.ts
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MultiChannelHub } from "../src/channels/hub.js";
import { resolveInboundMediaDir, saveInboundMedia } from "../src/channels/utils.js";
import { loadConfig, type GatewayConfig } from "../src/config.js";
import { MAX_INLINE_ATTACHMENT_BYTES } from "../src/gateway/attachments.js";
import {
  GatewayRouter,
  type ExtendedAgentBackend,
} from "../src/gateway/router.js";
import { LoopScheduler } from "../src/gateway/scheduler.js";
import { GatewayStore } from "../src/gateway/store.js";
import { redactSecrets } from "../src/logger.js";
import { PhotonChannelAdapter } from "../src/photon/adapter.js";
import type {
  AgentTurnInput,
  AgentTurnResult,
  ChannelAdapter,
  InboundAttachment,
  OutboundMessage,
} from "../src/types.js";

interface SimulatedAttachmentSpec {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  authorized: boolean;
}

interface BenchmarkMetrics {
  downloadCalls: number;
  diskFilesWritten: number;
  diskBytesWritten: number;
  retainedBufferBytes: number;
}

function buildWorkload(): SimulatedAttachmentSpec[] {
  const specs: SimulatedAttachmentSpec[] = [];

  // 50 ignored group attachments (2 MiB each = 100 MiB of wasted I/O before)
  for (let i = 0; i < 50; i += 1) {
    const isPdf = i % 2 === 0;
    specs.push({
      id: `ignored-${i}`,
      name: isPdf ? `group-doc-${i}.pdf` : `group-photo-${i}.jpg`,
      mimeType: isPdf ? "application/pdf" : "image/jpeg",
      sizeBytes: 2 * 1024 * 1024,
      authorized: false,
    });
  }

  // 10 authorized attachments:
  // - 5 images <= 10 MiB (2 MiB each) -> retained in memory + cached on disk
  for (let i = 0; i < 5; i += 1) {
    specs.push({
      id: `auth-img-small-${i}`,
      name: `photo-${i}.png`,
      mimeType: "image/png",
      sizeBytes: 2 * 1024 * 1024,
      authorized: true,
    });
  }
  // - 2 images > 10 MiB (12 MiB each) -> cached on disk, data dropped
  for (let i = 0; i < 2; i += 1) {
    specs.push({
      id: `auth-img-large-${i}`,
      name: `raw-${i}.jpg`,
      mimeType: "image/jpeg",
      sizeBytes: 12 * 1024 * 1024,
      authorized: true,
    });
  }
  // - 3 PDFs (5 MiB each) -> cached on disk, data dropped
  for (let i = 0; i < 3; i += 1) {
    specs.push({
      id: `auth-pdf-${i}`,
      name: `report-${i}.pdf`,
      mimeType: "application/pdf",
      sizeBytes: 5 * 1024 * 1024,
      authorized: true,
    });
  }

  return specs;
}

async function measureDir(dir: string): Promise<{ files: number; bytes: number }> {
  try {
    const entries = await fs.readdir(dir);
    let bytes = 0;
    for (const entry of entries) {
      const st = await fs.stat(path.join(dir, entry));
      if (st.isFile()) bytes += st.size;
    }
    return { files: entries.length, bytes };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { files: 0, bytes: 0 };
    }
    throw err;
  }
}

/** Simulates the legacy eager behavior in PhotonChannelAdapter.extractLeafContent. */
async function runBeforeSimulation(
  specs: SimulatedAttachmentSpec[],
): Promise<BenchmarkMetrics> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agw-bench-before-"));
  const mediaDir = resolveInboundMediaDir(dir);
  let downloadCalls = 0;
  let retainedBufferBytes = 0;

  try {
    for (const spec of specs) {
      const att: InboundAttachment = {
        type: spec.mimeType.startsWith("image/") ? "image" : "file",
        mimeType: spec.mimeType,
        name: spec.name,
        sizeBytes: spec.sizeBytes,
        guid: spec.id,
      };
      // Legacy adapter downloaded & saved EVERY attachment before router filtering
      // and retained att.data for all of them.
      if (spec.sizeBytes <= MAX_INLINE_ATTACHMENT_BYTES) {
        downloadCalls += 1;
        const data = Buffer.alloc(spec.sizeBytes, 0x42);
        att.data = data;
        att.localPath = await saveInboundMedia(
          mediaDir,
          "photon",
          spec.id,
          spec.name,
          data,
        );
      }
      if (spec.authorized && att.data) {
        retainedBufferBytes += att.data.byteLength;
      }
    }

    const disk = await measureDir(path.join(mediaDir, "photon"));
    return {
      downloadCalls,
      diskFilesWritten: disk.files,
      diskBytesWritten: disk.bytes,
      retainedBufferBytes,
    };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** Runs the actual PhotonChannelAdapter + GatewayRouter deferred pipeline. */
async function runAfterBenchmark(
  specs: SimulatedAttachmentSpec[],
): Promise<BenchmarkMetrics> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agw-bench-after-"));
  const dataDir = path.join(dir, "data");
  await fs.mkdir(dataDir, { recursive: true });

  let downloadCalls = 0;
  let retainedBufferBytes = 0;

  const config: GatewayConfig = {
    ...loadConfig(
      {
        DATA_DIR: dataDir,
        DEFAULT_CWD: dir,
        PROMPT_DYNAMIC_HEADER: "false",
        PROMPT_CAPABILITY_HINTS: "false",
        INGRESS_DEBOUNCE_MS: "0",
      },
      { loadDotenv: false },
    ),
    allowedSenders: new Set(["+15550001111"]),
    allowGroups: true,
    groupMentionPatterns: ["@agy"],
    photon: {
      projectId: "proj-bench",
      projectSecret: "sec-bench",
      readReceipts: false,
      reactions: false,
    },
  };

  const noopChannel: ChannelAdapter = {
    name: "photon",
    async start() {},
    async stop() {},
    isConnected: () => true,
    async sendMessage(_msg: OutboundMessage) {
      return { messageId: "out-1" };
    },
  };

  const backend: ExtendedAgentBackend = {
    async stop() {},
    async sendTurn(input: AgentTurnInput): Promise<AgentTurnResult> {
      for (const att of input.attachments ?? []) {
        if (att.data) {
          retainedBufferBytes += att.data.byteLength;
        }
      }
      return { sessionId: "bench-sess", text: "ok", stopReason: "end_turn" };
    },
    async cancelTurn() {
      return false;
    },
    async resetSession() {},
    async listSessions() {
      return [];
    },
  };

  const hub = new MultiChannelHub([noopChannel]);
  const store = new GatewayStore(dataDir);
  await store.load();
  const scheduler = new LoopScheduler({ store, channel: hub });
  const router = new GatewayRouter({
    config,
    channel: hub,
    backend,
    store,
    scheduler,
    typingIntervalMs: 0,
    quotaFetcher: async () => ({
      available: false,
      fetchedAt: Date.now(),
      groups: [],
    }),
  });
  router.markReady();

  const adapter = new PhotonChannelAdapter(config);
  (adapter as any).onMessageHandler = async (msg: any) => {
    await router.handleInbound({
      ...msg,
      chatId: `photon::${msg.chatId}`,
    });
  };

  try {
    for (const spec of specs) {
      const spaceId = spec.authorized
        ? "any;-;+15550001111"
        : "iMessage;+;chat-noisy-group";
      await (adapter as any).handleRawMessage(
        { id: spaceId },
        {
          id: `msg-${spec.id}`,
          direction: "inbound",
          platform: "test",
          sender: { id: "any;-;+15550001111" },
          timestamp: new Date(),
          content: {
            type: "attachment",
            id: spec.id,
            name: spec.name,
            mimeType: spec.mimeType,
            size: spec.sizeBytes,
            read: async () => {
              downloadCalls += 1;
              return Buffer.alloc(spec.sizeBytes, 0x42);
            },
          },
        },
      );
    }

    const disk = await measureDir(
      path.join(resolveInboundMediaDir(dataDir), "photon"),
    );
    return {
      downloadCalls,
      diskFilesWritten: disk.files,
      diskBytesWritten: disk.bytes,
      retainedBufferBytes,
    };
  } finally {
    router.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

async function main(): Promise<void> {
  const workload = buildWorkload();
  const before = await runBeforeSimulation(workload);
  const after = await runAfterBenchmark(workload);

  console.log("Photon Inbound Media Benchmark (50 ignored group + 10 authorized attachments)");
  console.table([
    {
      Phase: "Before (eager adapter)",
      "Download Calls": before.downloadCalls,
      "Disk Files": before.diskFilesWritten,
      "Disk Bytes Written": formatMiB(before.diskBytesWritten),
      "Retained Buffer Bytes": formatMiB(before.retainedBufferBytes),
    },
    {
      Phase: "After (deferred router)",
      "Download Calls": after.downloadCalls,
      "Disk Files": after.diskFilesWritten,
      "Disk Bytes Written": formatMiB(after.diskBytesWritten),
      "Retained Buffer Bytes": formatMiB(after.retainedBufferBytes),
    },
  ]);

  if (after.downloadCalls !== 10) {
    throw new Error(`Expected 10 download calls after optimization, got ${after.downloadCalls}`);
  }
  if (after.diskFilesWritten !== 10) {
    throw new Error(`Expected 10 disk files written after optimization, got ${after.diskFilesWritten}`);
  }
  if (after.diskBytesWritten >= before.diskBytesWritten) {
    throw new Error("Expected disk bytes written to decrease");
  }
  if (after.retainedBufferBytes >= before.retainedBufferBytes) {
    throw new Error("Expected retained buffer bytes to decrease");
  }
}

main().catch((err) => {
  console.error(
    "Benchmark failed:",
    redactSecrets(err instanceof Error ? err.message : String(err)),
  );
  process.exit(1);
});
