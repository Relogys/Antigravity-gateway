import http from "node:http";
import { describe, expect, it } from "vitest";
import { closeHttpServer, FETCH_BLOCKED_PORTS, listenHttpServer } from "../src/channels/utils.js";

/**
 * `fetch` (undici) refuses a fixed set of ports with `TypeError: fetch failed`
 * / `bad port`, whether or not a server is listening. A webhook that lands on
 * one accepts real platform traffic but is unreachable from any in-process
 * `fetch` client — including the gateway's own tests.
 */

async function bind(server: http.Server, port: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    server.once("error", (err: NodeJS.ErrnoException) =>
      // Privileged/occupied ports are still blocked; skip the probe.
      err.code === "EACCES" || err.code === "EADDRINUSE" ? resolve(false) : reject(err),
    );
    server.listen(port, "127.0.0.1", () => resolve(true));
  });
}

describe("listenHttpServer", () => {
  it("tracks ports fetch really refuses", async () => {
    for (const port of [1719, 5060, 6000, 6666]) {
      expect(FETCH_BLOCKED_PORTS.has(port)).toBe(true);
      const server = http.createServer();
      try {
        if (await bind(server, port)) {
          await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow(/fetch failed|bad port/);
        }
      } finally {
        await closeHttpServer(server);
      }
    }
  }, 15_000);

  it("retries past a rejected ephemeral port", async () => {
    let seen: number | undefined;
    const server = http.createServer();
    try {
      const port = await listenHttpServer(server, 0, "127.0.0.1", (bound) => {
        seen ??= bound;
        return bound === seen;
      });
      expect(port).not.toBe(seen);
    } finally {
      await closeHttpServer(server);
    }
  });

  it("never returns a fetch-blocked ephemeral port", async () => {
    for (let i = 0; i < 50; i += 1) {
      const server = http.createServer();
      try {
        const port = await listenHttpServer(server, 0, "127.0.0.1");
        expect(FETCH_BLOCKED_PORTS.has(port)).toBe(false);
      } finally {
        await closeHttpServer(server);
      }
    }
  }, 20_000);

  it("honours an explicit port without consulting the predicate", async () => {
    const probe = http.createServer();
    const port = await listenHttpServer(probe, 0, "127.0.0.1");
    await closeHttpServer(probe);

    let calls = 0;
    const server = http.createServer();
    try {
      expect(await listenHttpServer(server, port, "127.0.0.1", () => (calls += 1, true))).toBe(port);
      expect(calls).toBe(0);
    } finally {
      await closeHttpServer(server);
    }
  });
});
