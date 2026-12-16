import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PerChatInboundDispatcher } from "../src/channels/inbound-dispatcher.js";
import { MatrixChannelAdapter } from "../src/channels/matrix.js";
import { TelegramChannelAdapter } from "../src/channels/telegram.js";
import type { GatewayConfig } from "../src/config.js";
import type { InboundMessage } from "../src/types.js";

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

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

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function binary(bytes: Buffer, contentType: string): Response {
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: { "content-type": contentType },
  });
}

function pendingFetch(signal?: AbortSignal | null): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    signal?.addEventListener(
      "abort",
      () => reject(signal.reason ?? new DOMException("Aborted", "AbortError")),
      { once: true },
    );
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function flushMicrotasks(ticks = 5): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

let tmp = "";
const stops: Array<() => Promise<void>> = [];

function makeConfig(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  return {
    allowedSenders: new Set(["1001", "2002", "@alice:example.org", "@bob:example.org"]),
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
    ...overrides,
  } as GatewayConfig;
}

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "agw-dispatcher-test-"));
  stops.length = 0;
});

afterEach(async () => {
  while (stops.length > 0) {
    const fn = stops.pop()!;
    await fn().catch(() => {});
  }
  if (tmp) {
    await rm(tmp, { recursive: true, force: true });
    tmp = "";
  }
});

/* ------------------------------------------------ PerChatInboundDispatcher */

describe("PerChatInboundDispatcher", () => {
  it("preserves per-chat FIFO while running different chats concurrently", async () => {
    const dispatcher = new PerChatInboundDispatcher({ maxConcurrency: 4 });
    const events: string[] = [];
    const gateA = deferred<void>();

    await dispatcher.enqueue("chatA", async () => {
      events.push("A1:start");
      await gateA.promise;
      events.push("A1:end");
    });
    await dispatcher.enqueue("chatA", async () => {
      events.push("A2");
    });
    await dispatcher.enqueue("chatB", async () => {
      events.push("B1");
    });

    await waitFor(() => events.includes("B1"));
    expect(events).toEqual(["A1:start", "B1"]);

    gateA.resolve();
    await dispatcher.drain();
    expect(events).toEqual(["A1:start", "B1", "A1:end", "A2"]);
  });

  it("enforces maxConcurrency without allowing queued same-chat tasks to starve other chats", async () => {
    const dispatcher = new PerChatInboundDispatcher({ maxConcurrency: 2 });
    const gateA = deferred<void>();
    const gateB = deferred<void>();
    let activeNow = 0;
    let peakActive = 0;
    const ran: string[] = [];

    const track = async (label: string, gate?: Deferred<void>) => {
      activeNow += 1;
      peakActive = Math.max(peakActive, activeNow);
      ran.push(label);
      if (gate) {
        await gate.promise;
      }
      activeNow -= 1;
    };

    await dispatcher.enqueue("chatA", () => track("A1", gateA));
    // Queued behind A1; must NOT consume the second semaphore slot.
    await dispatcher.enqueue("chatA", () => track("A2"));
    await dispatcher.enqueue("chatA", () => track("A3"));
    // Chat B should immediately take slot 2.
    await dispatcher.enqueue("chatB", () => track("B1", gateB));
    // Chat C waits for a slot until A1 or B1 finishes.
    await dispatcher.enqueue("chatC", () => track("C1"));

    await waitFor(() => ran.includes("A1") && ran.includes("B1"));
    await flushMicrotasks();
    expect(ran).toEqual(["A1", "B1"]);
    expect(peakActive).toBe(2);

    gateB.resolve();
    await waitFor(() => ran.includes("C1"));
    expect(peakActive).toBe(2);

    gateA.resolve();
    await dispatcher.drain();
    expect(ran).toEqual(["A1", "B1", "C1", "A2", "A3"]);
    expect(peakActive).toBe(2);
  });

  it("applies bounded backpressure when pending reaches maxPendingTasks", async () => {
    const dispatcher = new PerChatInboundDispatcher({
      maxConcurrency: 2,
      maxPendingTasks: 2,
    });
    const gate1 = deferred<void>();
    const gate2 = deferred<void>();

    await dispatcher.enqueue("chat1", () => gate1.promise);
    await dispatcher.enqueue("chat2", () => gate2.promise);
    expect(dispatcher.pending).toBe(2);

    let thirdEnqueued = false;
    const thirdPromise = dispatcher.enqueue("chat3", () => undefined).then(() => {
      thirdEnqueued = true;
    });

    await flushMicrotasks();
    expect(thirdEnqueued).toBe(false);

    gate1.resolve();
    await thirdPromise;
    expect(thirdEnqueued).toBe(true);

    gate2.resolve();
    await dispatcher.drain();
    expect(dispatcher.pending).toBe(0);
  });

  it("isolates task errors via onError and continues processing the same chat", async () => {
    const errors: unknown[] = [];
    const ran: string[] = [];
    const dispatcher = new PerChatInboundDispatcher({
      onError: (err) => errors.push(err),
    });

    await dispatcher.enqueue("chatA", async () => {
      throw new Error("boom");
    });
    await dispatcher.enqueue("chatA", async () => {
      ran.push("after-error");
    });

    await dispatcher.drain();
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("boom");
    expect(ran).toEqual(["after-error"]);
  });

  it("cancels queued tasks and unblocks backpressure waiters cleanly", async () => {
    const dispatcher = new PerChatInboundDispatcher({
      maxConcurrency: 1,
      maxPendingTasks: 2,
    });
    const gate = deferred<void>();
    const ran: string[] = [];

    await dispatcher.enqueue("chatA", async () => {
      ran.push("A1");
      await gate.promise;
    });
    await dispatcher.enqueue("chatA", async () => {
      ran.push("A2-should-not-run");
    });

    let backpressuredResolved = false;
    const bp = dispatcher.enqueue("chatB", async () => {
      ran.push("B1-should-not-run");
    }).then(() => {
      backpressuredResolved = true;
    });

    await flushMicrotasks();
    expect(backpressuredResolved).toBe(false);

    dispatcher.cancel();
    await bp;
    expect(backpressuredResolved).toBe(true);

    gate.resolve();
    await dispatcher.drain();
    expect(ran).toEqual(["A1"]);
  });
});

/* ------------------------------------------------ TelegramChannelAdapter */

describe("TelegramChannelAdapter per-chat inbound dispatcher", () => {
  const tgConfig = () => ({ botToken: "12345:tg-token", pollTimeoutSec: 1 });

  it("delivers /stop in chat B immediately while chat A photo download is pending", async () => {
    const photoGate = deferred<void>();
    let photoStarted = false;
    let pollCount = 0;

    const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
      if (input.endsWith("/getMe")) {
        return json({ ok: true, result: { id: 99, is_bot: true, username: "testbot" } });
      }
      if (input.endsWith("/getUpdates")) {
        pollCount += 1;
        if (pollCount === 1) {
          return json({
            ok: true,
            result: [
              {
                update_id: 1,
                message: {
                  message_id: 10,
                  date: 1700000000,
                  chat: { id: 1001, type: "private" },
                  from: { id: 1001, is_bot: false },
                  caption: "slow photo",
                  photo: [{ file_id: "f_slow", width: 800, height: 600, file_size: 16 }],
                },
              },
              {
                update_id: 2,
                message: {
                  message_id: 11,
                  date: 1700000001,
                  chat: { id: 2002, type: "private" },
                  from: { id: 2002, is_bot: false },
                  text: "/stop",
                },
              },
            ],
          });
        }
        return pendingFetch(init?.signal);
      }
      if (input.endsWith("/getFile")) {
        return json({ ok: true, result: { file_path: "photos/slow.png" } });
      }
      if (input.includes("/file/bot")) {
        photoStarted = true;
        await photoGate.promise;
        return binary(PNG_BYTES, "image/png");
      }
      return json({ ok: true, result: true });
    };

    const adapter = new TelegramChannelAdapter(makeConfig({ telegram: tgConfig() }), {
      fetchImpl,
      backoffMs: () => 5,
    });
    stops.push(() => adapter.stop());

    const received: InboundMessage[] = [];
    await adapter.start((msg) => {
      received.push(msg);
    });

    await waitFor(() => received.some((m) => m.chatId === "2002" && m.text === "/stop"));
    expect(photoStarted).toBe(true);
    expect(received).toHaveLength(1);
    expect(received[0]!.chatId).toBe("2002");
    expect(received[0]!.text).toBe("/stop");

    photoGate.resolve();
    await waitFor(() => received.length === 2);
    expect(received[1]!.chatId).toBe("1001");
    expect(received[1]!.text).toBe("slow photo");
    expect(received[1]!.attachments).toHaveLength(1);
  });

  it("preserves strict FIFO ordering for sequential messages in the same chat", async () => {
    const photoGate = deferred<void>();
    let pollCount = 0;

    const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
      if (input.endsWith("/getMe")) {
        return json({ ok: true, result: { id: 99, is_bot: true, username: "testbot" } });
      }
      if (input.endsWith("/getUpdates")) {
        pollCount += 1;
        if (pollCount === 1) {
          return json({
            ok: true,
            result: [
              {
                update_id: 1,
                message: {
                  message_id: 10,
                  date: 1700000000,
                  chat: { id: 1001, type: "private" },
                  from: { id: 1001, is_bot: false },
                  caption: "first photo",
                  photo: [{ file_id: "f_1", width: 800, height: 600, file_size: 16 }],
                },
              },
              {
                update_id: 2,
                message: {
                  message_id: 11,
                  date: 1700000001,
                  chat: { id: 1001, type: "private" },
                  from: { id: 1001, is_bot: false },
                  text: "second follow-up",
                },
              },
            ],
          });
        }
        return pendingFetch(init?.signal);
      }
      if (input.endsWith("/getFile")) {
        return json({ ok: true, result: { file_path: "photos/first.png" } });
      }
      if (input.includes("/file/bot")) {
        await photoGate.promise;
        return binary(PNG_BYTES, "image/png");
      }
      return json({ ok: true, result: true });
    };

    const adapter = new TelegramChannelAdapter(makeConfig({ telegram: tgConfig() }), {
      fetchImpl,
      backoffMs: () => 5,
    });
    stops.push(() => adapter.stop());

    const received: InboundMessage[] = [];
    await adapter.start((msg) => {
      received.push(msg);
    });

    await flushMicrotasks(10);
    expect(received).toHaveLength(0);

    photoGate.resolve();
    await waitFor(() => received.length === 2);
    expect(received.map((m) => m.text)).toEqual(["first photo", "second follow-up"]);
  });

  it("downloads multiple attachments in a single message concurrently while preserving order", async () => {
    const gatePhoto = deferred<void>();
    const gateDoc = deferred<void>();
    const started: string[] = [];
    let pollCount = 0;

    const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
      if (input.endsWith("/getMe")) {
        return json({ ok: true, result: { id: 99, is_bot: true, username: "testbot" } });
      }
      if (input.endsWith("/getUpdates")) {
        pollCount += 1;
        if (pollCount === 1) {
          return json({
            ok: true,
            result: [
              {
                update_id: 1,
                message: {
                  message_id: 10,
                  date: 1700000000,
                  chat: { id: 1001, type: "private" },
                  from: { id: 1001, is_bot: false },
                  caption: "two files",
                  photo: [{ file_id: "id_photo", width: 800, height: 600, file_size: 16 }],
                  document: {
                    file_id: "id_doc",
                    file_name: "notes.pdf",
                    mime_type: "application/pdf",
                    file_size: 16,
                  },
                },
              },
            ],
          });
        }
        return pendingFetch(init?.signal);
      }
      if (input.endsWith("/getFile")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { file_id?: string };
        if (body.file_id === "id_photo") {
          started.push("photo");
          await gatePhoto.promise;
          return json({ ok: true, result: { file_path: "photos/p.png" } });
        }
        started.push("doc");
        await gateDoc.promise;
        return json({ ok: true, result: { file_path: "docs/notes.pdf" } });
      }
      if (input.includes("photos/p.png")) {
        return binary(PNG_BYTES, "image/png");
      }
      return json({ ok: true, result: true });
    };

    const adapter = new TelegramChannelAdapter(makeConfig({ telegram: tgConfig() }), {
      fetchImpl,
      download: async () => Buffer.from("pdf-bytes"),
      backoffMs: () => 5,
    });
    stops.push(() => adapter.stop());

    const received: InboundMessage[] = [];
    await adapter.start((msg) => {
      received.push(msg);
    });

    // Both getFile requests must start concurrently before either resolves.
    await waitFor(() => started.includes("photo") && started.includes("doc"));

    // Resolve second attachment first; output order must still be [photo, doc].
    gateDoc.resolve();
    await flushMicrotasks();
    gatePhoto.resolve();

    await waitFor(() => received.length === 1);
    expect(received[0]!.attachments.map((a) => a.type)).toEqual(["image", "file"]);
    expect(received[0]!.attachments.map((a) => a.name)).toEqual([
      "photo-10.jpg",
      "notes.pdf",
    ]);
  });

  it("aborts in-flight downloads on stop() and emits no messages after stop", async () => {
    let downloadSignal: AbortSignal | undefined;
    let pollCount = 0;

    const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
      if (input.endsWith("/getMe")) {
        return json({ ok: true, result: { id: 99, is_bot: true, username: "testbot" } });
      }
      if (input.endsWith("/getUpdates")) {
        pollCount += 1;
        if (pollCount === 1) {
          return json({
            ok: true,
            result: [
              {
                update_id: 1,
                message: {
                  message_id: 10,
                  date: 1700000000,
                  chat: { id: 1001, type: "private" },
                  from: { id: 1001, is_bot: false },
                  caption: "in-flight photo",
                  photo: [{ file_id: "f_abort", width: 800, height: 600, file_size: 16 }],
                },
              },
            ],
          });
        }
        return pendingFetch(init?.signal);
      }
      if (input.endsWith("/getFile")) {
        return json({ ok: true, result: { file_path: "photos/abort.png" } });
      }
      if (input.includes("/file/bot")) {
        downloadSignal = init?.signal ?? undefined;
        return pendingFetch(init?.signal);
      }
      return json({ ok: true, result: true });
    };

    const adapter = new TelegramChannelAdapter(makeConfig({ telegram: tgConfig() }), {
      fetchImpl,
      backoffMs: () => 5,
    });

    const received: InboundMessage[] = [];
    await adapter.start((msg) => {
      received.push(msg);
    });

    await waitFor(() => downloadSignal !== undefined);
    const t0 = Date.now();
    await adapter.stop();
    const elapsed = Date.now() - t0;

    expect(downloadSignal!.aborted).toBe(true);
    expect(elapsed).toBeLessThan(1000);
    expect(received).toHaveLength(0);
  });

  it("records media HTTP 500 errors via noteError without stalling other chats", async () => {
    let pollCount = 0;
    const fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
      if (input.endsWith("/getMe")) {
        return json({ ok: true, result: { id: 99, is_bot: true, username: "testbot" } });
      }
      if (input.endsWith("/getUpdates")) {
        pollCount += 1;
        if (pollCount === 1) {
          return json({
            ok: true,
            result: [
              {
                update_id: 1,
                message: {
                  message_id: 10,
                  date: 1700000000,
                  chat: { id: 1001, type: "private" },
                  from: { id: 1001, is_bot: false },
                  caption: "broken photo",
                  photo: [{ file_id: "f_500", width: 800, height: 600, file_size: 16 }],
                },
              },
              {
                update_id: 2,
                message: {
                  message_id: 11,
                  date: 1700000001,
                  chat: { id: 2002, type: "private" },
                  from: { id: 2002, is_bot: false },
                  text: "still alive",
                },
              },
            ],
          });
        }
        return pendingFetch(init?.signal);
      }
      if (input.endsWith("/getFile")) {
        return json({ ok: true, result: { file_path: "photos/broken.png" } });
      }
      if (input.includes("/file/bot")) {
        return new Response("server error", { status: 500 });
      }
      return json({ ok: true, result: true });
    };

    const adapter = new TelegramChannelAdapter(makeConfig({ telegram: tgConfig() }), {
      fetchImpl,
      backoffMs: () => 5,
    });
    stops.push(() => adapter.stop());

    const received: InboundMessage[] = [];
    await adapter.start((msg) => {
      received.push(msg);
    });

    await waitFor(() => received.length === 2);
    const broken = received.find((m) => m.chatId === "1001");
    const ok = received.find((m) => m.chatId === "2002");
    expect(broken?.text).toBe("broken photo");
    expect(broken?.attachments).toHaveLength(0);
    expect(ok?.text).toBe("still alive");
    expect(adapter.getStats().lastError).toContain("HTTP 500");
  });
});

/* -------------------------------------------------- MatrixChannelAdapter */

describe("MatrixChannelAdapter per-chat inbound dispatcher", () => {
  const matrixConfig = () => ({
    homeserverUrl: "https://matrix.example.org",
    accessToken: "test-access-token",
    userId: "@bot:example.org",
  });

  it("delivers /stop in room B immediately while room A MXC download is pending", async () => {
    const mxcGate = deferred<void>();
    let mxcStarted = false;
    let syncCount = 0;

    const fetchImpl = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/account_data/m.direct")) {
        return json({});
      }
      if (url.includes("/_matrix/client/v3/sync")) {
        syncCount += 1;
        if (!new URL(url).searchParams.get("since")) {
          return json({ next_batch: "s1" });
        }
        if (syncCount === 2) {
          return json({
            next_batch: "s2",
            rooms: {
              join: {
                "!roomA:example.org": {
                  summary: { "m.joined_member_count": 2 },
                  timeline: {
                    events: [
                      {
                        type: "m.room.message",
                        event_id: "$imgA",
                        sender: "@alice:example.org",
                        origin_server_ts: 1000,
                        content: {
                          msgtype: "m.image",
                          body: "slow.png",
                          filename: "slow.png",
                          url: "mxc://example.org/slow1",
                          info: { mimetype: "image/png", size: PNG_BYTES.byteLength },
                        },
                      },
                    ],
                  },
                },
                "!roomB:example.org": {
                  summary: { "m.joined_member_count": 2 },
                  timeline: {
                    events: [
                      {
                        type: "m.room.message",
                        event_id: "$stopB",
                        sender: "@bob:example.org",
                        origin_server_ts: 1001,
                        content: {
                          msgtype: "m.text",
                          body: "/stop",
                        },
                      },
                    ],
                  },
                },
              },
            },
          });
        }
        return pendingFetch(init?.signal);
      }
      if (url.includes("/_matrix/client/v1/media/download/example.org/slow1")) {
        mxcStarted = true;
        await mxcGate.promise;
        return binary(PNG_BYTES, "image/png");
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    const adapter = new MatrixChannelAdapter(makeConfig({ matrix: matrixConfig() }), {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    stops.push(() => adapter.stop());

    const received: InboundMessage[] = [];
    await adapter.start((msg) => {
      received.push(msg);
    });

    await waitFor(() => received.some((m) => m.chatId === "!roomB:example.org" && m.text === "/stop"));
    expect(mxcStarted).toBe(true);
    expect(received).toHaveLength(1);

    mxcGate.resolve();
    await waitFor(() => received.length === 2);
    expect(received[1]!.chatId).toBe("!roomA:example.org");
    expect(received[1]!.attachments[0]?.localPath).toBeDefined();
  });

  it("preserves strict FIFO ordering for sequential events in the same room", async () => {
    const mxcGate = deferred<void>();
    let syncCount = 0;

    const fetchImpl = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/account_data/m.direct")) {
        return json({});
      }
      if (url.includes("/_matrix/client/v3/sync")) {
        syncCount += 1;
        if (!new URL(url).searchParams.get("since")) {
          return json({ next_batch: "s1" });
        }
        if (syncCount === 2) {
          return json({
            next_batch: "s2",
            rooms: {
              join: {
                "!roomA:example.org": {
                  summary: { "m.joined_member_count": 2 },
                  timeline: {
                    events: [
                      {
                        type: "m.room.message",
                        event_id: "$img1",
                        sender: "@alice:example.org",
                        origin_server_ts: 1000,
                        content: {
                          msgtype: "m.image",
                          body: "first.png",
                          filename: "first.png",
                          url: "mxc://example.org/first",
                          info: { mimetype: "image/png", size: PNG_BYTES.byteLength },
                        },
                      },
                      {
                        type: "m.room.message",
                        event_id: "$txt2",
                        sender: "@alice:example.org",
                        origin_server_ts: 1001,
                        content: {
                          msgtype: "m.text",
                          body: "follow-up",
                        },
                      },
                    ],
                  },
                },
              },
            },
          });
        }
        return pendingFetch(init?.signal);
      }
      if (url.includes("/_matrix/client/v1/media/download/example.org/first")) {
        await mxcGate.promise;
        return binary(PNG_BYTES, "image/png");
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    const adapter = new MatrixChannelAdapter(makeConfig({ matrix: matrixConfig() }), {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    stops.push(() => adapter.stop());

    const received: InboundMessage[] = [];
    await adapter.start((msg) => {
      received.push(msg);
    });

    await flushMicrotasks(10);
    expect(received).toHaveLength(0);

    mxcGate.resolve();
    await waitFor(() => received.length === 2);
    expect(received.map((m) => m.id)).toEqual(["$img1", "$txt2"]);
  });

  it("aborts in-flight MXC fetch on stop() and emits nothing after stop", async () => {
    let mxcSignal: AbortSignal | undefined;
    let syncCount = 0;

    const fetchImpl = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/account_data/m.direct")) {
        return json({});
      }
      if (url.includes("/_matrix/client/v3/sync")) {
        syncCount += 1;
        if (!new URL(url).searchParams.get("since")) {
          return json({ next_batch: "s1" });
        }
        if (syncCount === 2) {
          return json({
            next_batch: "s2",
            rooms: {
              join: {
                "!roomA:example.org": {
                  summary: { "m.joined_member_count": 2 },
                  timeline: {
                    events: [
                      {
                        type: "m.room.message",
                        event_id: "$imgAbort",
                        sender: "@alice:example.org",
                        origin_server_ts: 1000,
                        content: {
                          msgtype: "m.image",
                          body: "abort.png",
                          filename: "abort.png",
                          url: "mxc://example.org/abort1",
                        },
                      },
                    ],
                  },
                },
              },
            },
          });
        }
        return pendingFetch(init?.signal);
      }
      if (url.includes("/_matrix/client/v1/media/download/example.org/abort1")) {
        mxcSignal = init?.signal ?? undefined;
        return pendingFetch(init?.signal);
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    const adapter = new MatrixChannelAdapter(makeConfig({ matrix: matrixConfig() }), {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const received: InboundMessage[] = [];
    await adapter.start((msg) => {
      received.push(msg);
    });

    await waitFor(() => mxcSignal !== undefined);
    const t0 = Date.now();
    await adapter.stop();
    const elapsed = Date.now() - t0;

    expect(mxcSignal!.aborted).toBe(true);
    expect(elapsed).toBeLessThan(1000);
    expect(received).toHaveLength(0);
  });

  it("records MXC HTTP 500 error via noteError without stalling other rooms", async () => {
    let syncCount = 0;

    const fetchImpl = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/account_data/m.direct")) {
        return json({});
      }
      if (url.includes("/_matrix/client/v3/sync")) {
        syncCount += 1;
        if (!new URL(url).searchParams.get("since")) {
          return json({ next_batch: "s1" });
        }
        if (syncCount === 2) {
          return json({
            next_batch: "s2",
            rooms: {
              join: {
                "!roomA:example.org": {
                  summary: { "m.joined_member_count": 2 },
                  timeline: {
                    events: [
                      {
                        type: "m.room.message",
                        event_id: "$errA",
                        sender: "@alice:example.org",
                        origin_server_ts: 1000,
                        content: {
                          msgtype: "m.image",
                          body: "broken.png",
                          filename: "broken.png",
                          url: "mxc://example.org/err500",
                        },
                      },
                    ],
                  },
                },
                "!roomB:example.org": {
                  summary: { "m.joined_member_count": 2 },
                  timeline: {
                    events: [
                      {
                        type: "m.room.message",
                        event_id: "$okB",
                        sender: "@bob:example.org",
                        origin_server_ts: 1001,
                        content: { msgtype: "m.text", body: "ok" },
                      },
                    ],
                  },
                },
              },
            },
          });
        }
        return pendingFetch(init?.signal);
      }
      if (url.includes("/_matrix/client/v1/media/download/example.org/err500")) {
        return new Response("upstream error", { status: 500 });
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    const adapter = new MatrixChannelAdapter(makeConfig({ matrix: matrixConfig() }), {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    stops.push(() => adapter.stop());

    const received: InboundMessage[] = [];
    await adapter.start((msg) => {
      received.push(msg);
    });

    await waitFor(() => received.length === 2);
    const broken = received.find((m) => m.chatId === "!roomA:example.org");
    const ok = received.find((m) => m.chatId === "!roomB:example.org");
    expect(broken?.attachments[0]?.localPath).toBeUndefined();
    expect(ok?.text).toBe("ok");
    expect(adapter.getStats().lastError).toContain("HTTP 500");
  });
});
