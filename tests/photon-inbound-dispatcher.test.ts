import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayConfig } from "../src/config.js";
import { resolveInboundMediaDir } from "../src/channels/utils.js";
import { materializeInboundAttachments } from "../src/gateway/attachments.js";
import type { InboundMessage } from "../src/types.js";

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) {
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
    } else {
      this.items.push(item);
    }
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()!({ value: undefined as unknown as T, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length > 0) {
          return Promise.resolve({ value: this.items.shift()!, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as unknown as T, done: true });
        }
        return new Promise<IteratorResult<T>>((resolve) => {
          this.waiters.push(resolve);
        });
      },
    };
  }
}

const holder = vi.hoisted(() => ({
  currentQueue: undefined as AsyncQueue<[any, any]> | undefined,
}));

vi.mock("spectrum-ts", () => ({
  Spectrum: vi.fn(async () => {
    const queue = new AsyncQueue<[any, any]>();
    holder.currentQueue = queue;
    return {
      messages: queue,
      stop: vi.fn(async () => {
        queue.close();
      }),
    };
  }),
  attachment: vi.fn((input: any, options?: any) => ({ __kind: "attachment", input, options })),
  markdown: vi.fn((content: string) => ({ __kind: "markdown", content })),
  richlink: vi.fn((content: string) => ({ __kind: "richlink", content })),
  text: vi.fn((content: string) => ({ __kind: "text", content })),
  voice: vi.fn((input: any, options?: any) => ({ __kind: "voice", input, options })),
  poll: vi.fn((title: string, options: string[]) => ({ __kind: "poll", title, options })),
}));

vi.mock("spectrum-ts/providers/imessage", () => ({
  effect: vi.fn((content: any, effectId: string) => ({ __kind: "effect", content, effectId })),
  background: vi.fn((input: any, options?: any) => ({ __kind: "background", input, options })),
  nativeContactCard: vi.fn(() => ({ __kind: "contactCard" })),
  imessage: Object.assign(vi.fn(() => ({ type: "dm", sender: { service: "iMessage" } })), {
    config: vi.fn((cfg: any) => ({ __provider: "imessage", cfg })),
    effect: { message: { slam: "com.apple.MobileSMS.expressivesend.impact" } },
  }),
}));

const { PhotonChannelAdapter } = await import("../src/photon/adapter.js");

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

let tmp = "";
const stops: Array<() => Promise<void>> = [];

function makeConfig(): GatewayConfig {
  return {
    allowedSenders: new Set(["+15550001111", "+15550002222"]),
    allowGroups: true,
    groupMentionPatterns: ["@agy"],
    agyBin: "agy",
    defaultCwd: tmp,
    approvalMode: "interactive",
    healthEnabled: false,
    healthHost: "127.0.0.1",
    healthPort: 0,
    quotaWarnThreshold: 0,
    dataDir: tmp,
    logLevel: "error",
    photon: {
      projectId: "proj-1",
      projectSecret: "sec-1",
      readReceipts: true,
      reactions: true,
    },
  } as GatewayConfig;
}

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "agw-photon-disp-"));
  stops.length = 0;
  holder.currentQueue = undefined;
});

afterEach(async () => {
  while (stops.length > 0) {
    await stops.pop()!().catch(() => {});
  }
  if (tmp) {
    await rm(tmp, { recursive: true, force: true });
    tmp = "";
  }
});

describe("PhotonChannelAdapter per-chat inbound dispatcher", () => {
  it("delivers /stop in chat B immediately while chat A attachment read() is pending", async () => {
    const adapter = new PhotonChannelAdapter(makeConfig(), { startupTimeoutMs: 1000 });
    stops.push(() => adapter.stop());

    const received: InboundMessage[] = [];
    await adapter.start(async (msg) => {
      await materializeInboundAttachments(msg.attachments, {
        mediaDir: resolveInboundMediaDir(tmp),
        channel: adapter.name,
        msgId: msg.id,
      });
      received.push(msg);
    });

    const gateA = deferred<Buffer>();
    let readStarted = false;

    holder.currentQueue!.push([
      { id: "any;-;+15550001111" },
      {
        id: "m-a-1",
        direction: "inbound",
        platform: "imessage",
        sender: { id: "any;-;+15550001111" },
        timestamp: new Date(1_700_000_000_000),
        content: {
          type: "attachment",
          id: "att-1",
          name: "photo.jpg",
          mimeType: "image/jpeg",
          size: 8,
          read: async () => {
            readStarted = true;
            return await gateA.promise;
          },
        },
      },
    ]);

    holder.currentQueue!.push([
      { id: "any;-;+15550002222" },
      {
        id: "m-b-1",
        direction: "inbound",
        platform: "imessage",
        sender: { id: "any;-;+15550002222" },
        timestamp: new Date(1_700_000_001_000),
        content: { type: "text", text: "/stop" },
      },
    ]);

    await waitFor(() => received.some((m) => m.chatId === "+15550002222" && m.text === "/stop"));
    expect(readStarted).toBe(true);
    expect(received).toHaveLength(1);

    gateA.resolve(Buffer.from("jpg-data"));
    await waitFor(() => received.length === 2);
    expect(received[1]!.chatId).toBe("+15550001111");
    expect(received[1]!.attachments).toHaveLength(1);
    expect(received[1]!.attachments[0]!.localPath).toBeDefined();
  });

  it("preserves strict FIFO ordering for sequential messages in the same chat", async () => {
    const adapter = new PhotonChannelAdapter(makeConfig(), { startupTimeoutMs: 1000 });
    stops.push(() => adapter.stop());

    const received: InboundMessage[] = [];
    await adapter.start(async (msg) => {
      await materializeInboundAttachments(msg.attachments, {
        mediaDir: resolveInboundMediaDir(tmp),
        channel: adapter.name,
        msgId: msg.id,
      });
      received.push(msg);
    });

    const gateA = deferred<Buffer>();

    holder.currentQueue!.push([
      { id: "any;-;+15550001111" },
      {
        id: "m-a-1",
        direction: "inbound",
        platform: "imessage",
        sender: { id: "any;-;+15550001111" },
        timestamp: new Date(1_700_000_000_000),
        content: {
          type: "attachment",
          id: "att-1",
          name: "photo.jpg",
          mimeType: "image/jpeg",
          size: 8,
          read: () => gateA.promise,
        },
      },
    ]);

    holder.currentQueue!.push([
      { id: "any;-;+15550001111" },
      {
        id: "m-a-2",
        direction: "inbound",
        platform: "imessage",
        sender: { id: "any;-;+15550001111" },
        timestamp: new Date(1_700_000_001_000),
        content: { type: "text", text: "follow-up question" },
      },
    ]);

    await flushMicrotasks(10);
    expect(received).toHaveLength(0);

    gateA.resolve(Buffer.from("jpg-data"));
    await waitFor(() => received.length === 2);
    expect(received.map((m) => m.id)).toEqual(["m-a-1", "m-a-2"]);
  });

  it("resolves group attachment items concurrently while preserving original item order", async () => {
    const adapter = new PhotonChannelAdapter(makeConfig(), { startupTimeoutMs: 1000 });
    stops.push(() => adapter.stop());

    const received: InboundMessage[] = [];
    await adapter.start(async (msg) => {
      await materializeInboundAttachments(msg.attachments, {
        mediaDir: resolveInboundMediaDir(tmp),
        channel: adapter.name,
        msgId: msg.id,
      });
      received.push(msg);
    });

    const gate1 = deferred<Buffer>();
    const gate2 = deferred<Buffer>();
    const started: string[] = [];

    holder.currentQueue!.push([
      { id: "any;-;+15550001111" },
      {
        id: "m-group-1",
        direction: "inbound",
        platform: "imessage",
        sender: { id: "any;-;+15550001111" },
        timestamp: new Date(1_700_000_000_000),
        content: {
          type: "group",
          items: [
            {
              id: "g-item-1",
              direction: "inbound",
              content: {
                type: "attachment",
                id: "att-1",
                name: "first.png",
                mimeType: "image/png",
                size: 5,
                read: async () => {
                  started.push("first");
                  return await gate1.promise;
                },
              },
            },
            {
              id: "g-item-2",
              direction: "inbound",
              content: {
                type: "attachment",
                id: "att-2",
                name: "second.png",
                mimeType: "image/png",
                size: 6,
                read: async () => {
                  started.push("second");
                  return await gate2.promise;
                },
              },
            },
          ],
        },
      },
    ]);

    // Both group item reads must start concurrently before either resolves.
    await waitFor(() => started.includes("first") && started.includes("second"));

    // Resolve second before first; output order must remain [first.png, second.png].
    gate2.resolve(Buffer.from("second"));
    await flushMicrotasks();
    gate1.resolve(Buffer.from("first"));

    await waitFor(() => received.length === 1);
    expect(received[0]!.attachments.map((a) => a.name)).toEqual(["first.png", "second.png"]);
  });

  it("stops cleanly while extraction is in flight and emits no messages after stop()", async () => {
    const adapter = new PhotonChannelAdapter(makeConfig(), { startupTimeoutMs: 1000 });
    const received: InboundMessage[] = [];
    await adapter.start((msg) => {
      received.push(msg);
    });

    const gate = deferred<{ caption: string }>();
    let layoutStarted = false;

    holder.currentQueue!.push([
      { id: "any;-;+15550001111" },
      {
        id: "m-inflight",
        direction: "inbound",
        platform: "imessage",
        sender: { id: "any;-;+15550001111" },
        timestamp: new Date(1_700_000_000_000),
        content: {
          type: "app",
          layout: async () => {
            layoutStarted = true;
            return await gate.promise;
          },
        },
      },
    ]);

    await waitFor(() => layoutStarted);

    // Resolve the in-flight extraction shortly after stop() begins so stop() drains cleanly.
    const stopPromise = adapter.stop();
    setTimeout(() => gate.resolve({ caption: "late-card" }), 20);
    await stopPromise;

    await flushMicrotasks(10);
    expect(received).toHaveLength(0);
  });

  it("keeps metadata-only fallback when rawContent.read() throws without stalling other chats", async () => {
    const adapter = new PhotonChannelAdapter(makeConfig(), { startupTimeoutMs: 1000 });
    stops.push(() => adapter.stop());

    const received: InboundMessage[] = [];
    await adapter.start(async (msg) => {
      await materializeInboundAttachments(msg.attachments, {
        mediaDir: resolveInboundMediaDir(tmp),
        channel: adapter.name,
        msgId: msg.id,
      });
      received.push(msg);
    });

    holder.currentQueue!.push([
      { id: "any;-;+15550001111" },
      {
        id: "m-err-1",
        direction: "inbound",
        platform: "imessage",
        sender: { id: "any;-;+15550001111" },
        timestamp: new Date(1_700_000_000_000),
        content: {
          type: "attachment",
          id: "att-err",
          name: "corrupt.jpg",
          mimeType: "image/jpeg",
          size: 8,
          read: async () => {
            throw new Error("read failed");
          },
        },
      },
    ]);

    holder.currentQueue!.push([
      { id: "any;-;+15550002222" },
      {
        id: "m-ok-2",
        direction: "inbound",
        platform: "imessage",
        sender: { id: "any;-;+15550002222" },
        timestamp: new Date(1_700_000_001_000),
        content: { type: "text", text: "other chat ok" },
      },
    ]);

    await waitFor(() => received.length === 2);
    const errMsg = received.find((m) => m.chatId === "+15550001111");
    const okMsg = received.find((m) => m.chatId === "+15550002222");
    expect(errMsg?.attachments).toHaveLength(1);
    expect(errMsg?.attachments[0]?.name).toBe("corrupt.jpg");
    expect(errMsg?.attachments[0]?.localPath).toBeUndefined();
    expect(okMsg?.text).toBe("other chat ok");
  });
});
