import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isPidAlive, readPidFile } from "../src/cli.js";
import { redactSecrets, tailLogFile } from "../src/logger.js";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "agw-daemon-"));
  tempDirs.push(dir);
  return dir;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("daemon startup", () => {
  it("starts the installed entry in the instance directory without freezing dotenv values in the child environment", async () => {
    const root = await createTempDir();
    const packageRoot = path.join(root, "node_modules", "antigravity-gateway");
    const instance = path.join(root, "separate instance");
    const sourceRoot = path.resolve(import.meta.dirname, "..");
    await fsp.mkdir(path.join(packageRoot, "dist"), { recursive: true });
    await fsp.mkdir(instance);
    await fsp.cp(path.join(sourceRoot, "src"), path.join(packageRoot, "src"), { recursive: true });
    await fsp.symlink(path.join(sourceRoot, "node_modules"), path.join(packageRoot, "node_modules"), "junction");
    await fsp.writeFile(path.join(packageRoot, "package.json"), '{"type":"module"}');
    await fsp.writeFile(path.join(instance, ".env"), "AGYGW_TEST_INSTANCE=from-file\nAGYGW_TEST_OVERRIDE=from-file\n");
    // The stub exits without starting any real gateway, network, or service.
    await fsp.writeFile(path.join(packageRoot, "dist", "index.js"), `
      import dotenv from "dotenv";
      const inherited = process.env.AGYGW_TEST_INSTANCE ?? null;
      dotenv.config({ quiet: true });
      console.log(JSON.stringify({
        cwd: process.cwd(), inherited,
        loaded: process.env.AGYGW_TEST_INSTANCE,
        override: process.env.AGYGW_TEST_OVERRIDE,
      }));
    `);

    const env = { ...process.env, AGYGW_TEST_OVERRIDE: "from-shell" };
    delete (env as NodeJS.ProcessEnv).AGYGW_TEST_INSTANCE;
    delete (env as NodeJS.ProcessEnv).DATA_DIR;
    delete (env as NodeJS.ProcessEnv).LOG_DIR;
    const output = execFileSync(process.execPath, [
      createRequire(import.meta.url).resolve("tsx/cli"),
      path.join(packageRoot, "src", "cli.ts"),
      "start", "--foreground",
    ], { cwd: instance, env, encoding: "utf8", timeout: 8_000 });

    const reported = JSON.parse(output.trimEnd().split(/\r?\n/).at(-1)!);
    // Windows may report the same directory using an 8.3 short name.
    expect({ ...reported, cwd: fs.realpathSync.native(reported.cwd) }).toEqual({
      cwd: fs.realpathSync.native(instance),
      inherited: null,
      loaded: "from-file",
      override: "from-shell",
    });
  }, 10_000);
});

describe("daemon command help", () => {
  const cases = [
    { command: "start", flag: "--help", usage: "agygw start [--foreground]" },
    { command: "start", flag: "-h", usage: "agygw start [--foreground]" },
    { command: "stop", flag: "--help", usage: "agygw stop" },
    { command: "stop", flag: "-h", usage: "agygw stop" },
    { command: "restart", flag: "--help", usage: "agygw restart [--foreground]" },
    { command: "restart", flag: "-h", usage: "agygw restart [--foreground]" },
  ];

  it.each(cases)("prints $command usage for $flag without touching the PID file", async ({ command, flag, usage }) => {
    const cwd = await createTempDir();
    const dataDir = path.join(cwd, "synthetic-data");
    await fsp.mkdir(dataDir);
    const pidFile = path.join(dataDir, "gateway.pid");
    // Malformed on purpose: any PID read/stop logic would change or report it.
    await fsp.writeFile(pidFile, "not-a-pid");

    // Stage the CLI without a daemon entry, so even a regression cannot start a gateway.
    const packageDir = path.join(cwd, "package");
    const sourceRoot = path.resolve(import.meta.dirname, "..");
    await fsp.mkdir(packageDir);
    await fsp.cp(path.join(sourceRoot, "src"), path.join(packageDir, "src"), { recursive: true });
    await fsp.symlink(path.join(sourceRoot, "node_modules"), path.join(packageDir, "node_modules"), "junction");
    await fsp.writeFile(path.join(packageDir, "package.json"), '{"type":"module"}');
    const env = { ...process.env, DATA_DIR: dataDir, LOG_DIR: path.join(cwd, "logs") };

    const output = execFileSync(process.execPath, [
      createRequire(import.meta.url).resolve("tsx/cli"),
      path.join(packageDir, "src", "cli.ts"),
      command, flag,
    ], { cwd, env, encoding: "utf8", timeout: 8_000 });

    expect(output).toContain(`Usage:`);
    expect(output).toContain(usage);
    expect(output).not.toContain("not running");
    expect(await fsp.readFile(pidFile, "utf8")).toBe("not-a-pid");
  }, 10_000);
});

describe("logs command options", () => {
  async function setupLogs(): Promise<{ cwd: string; env: NodeJS.ProcessEnv; cli: string }> {
    const cwd = await createTempDir();
    const logDir = path.join(cwd, "logs");
    await fsp.mkdir(logDir);
    await fsp.writeFile(path.join(logDir, "gateway.log"), "line-one\nline-two\n");
    const env: NodeJS.ProcessEnv = { ...process.env, DATA_DIR: path.join(cwd, "data"), LOG_DIR: logDir };
    const cli = path.join(path.resolve(import.meta.dirname, ".."), "src", "cli.ts");
    return { cwd, env, cli };
  }

  function runLogs(ctx: { cwd: string; env: NodeJS.ProcessEnv; cli: string }, args: string[]) {
    return spawnSync(
      process.execPath,
      [createRequire(import.meta.url).resolve("tsx/cli"), ctx.cli, "logs", ...args],
      { cwd: ctx.cwd, env: ctx.env, encoding: "utf8", timeout: 8_000 },
    );
  }

  it.each([["--help"], ["-h"]])("prints usage for logs %s without reading the log", async (flag) => {
    const ctx = await setupLogs();
    const result = runLogs(ctx, [flag]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage: agygw logs [-n <lines>]");
    expect(result.stdout).not.toContain("line-one");
    expect(result.stdout).not.toContain("line-two");
  }, 10_000);

  it.each([
    [["-n", "1"], "line-two"],
    [["--lines=1"], "line-two"],
  ])("tails with logs %j", async (args, expected) => {
    const ctx = await setupLogs();
    const result = runLogs(ctx, args);
    expect(result.status).toBe(0);
    expect(result.stdout.trimEnd()).toBe(expected);
  }, 10_000);

  it.each([
    [["-n", "1garbage"]],
    [["-n"]],
    [["-n", "1", "--lines", "2"]],
    [["--bogus"]],
  ])("rejects logs %j with usage and no log content", async (args) => {
    const ctx = await setupLogs();
    const result = runLogs(ctx, args);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Usage: agygw logs [-n <lines>]");
    expect(result.stdout).not.toContain("line-one");
    expect(result.stdout).not.toContain("line-two");
  }, 10_000);
});

describe("doctor command help", () => {
  it.each([
    [["--help"]],
    [["--json", "-h"]],
  ])("prints doctor usage without diagnostics for doctor %j", async (args) => {
    const cwd = await createTempDir();
    const home = path.join(cwd, "home");
    await fsp.mkdir(home);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      AGY_BIN: path.join(cwd, "missing-agy-binary"),
      HEALTH_ENABLED: "false",
      DATA_DIR: path.join(cwd, "data"),
      LOG_DIR: path.join(cwd, "logs"),
      HOME: home,
      USERPROFILE: home,
    };
    const cli = path.join(path.resolve(import.meta.dirname, ".."), "src", "cli.ts");

    const result = spawnSync(
      process.execPath,
      [createRequire(import.meta.url).resolve("tsx/cli"), cli, "doctor", ...args],
      { cwd, env, encoding: "utf8", timeout: 8_000 },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("Usage: agygw doctor [--json] [--probe-acp]\n");
    expect(result.stderr).not.toContain("ENOENT");
  }, 10_000);
});

describe("redactSecrets", () => {
  it("redacts bearer tokens", () => {
    const out = redactSecrets(
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc-def_123",
    );
    expect(out).toBe("Authorization: Bearer ***");
    expect(out).not.toContain("eyJhbGciOiJIUzI1NiJ9");
  });

  it("redacts Slack and Discord app tokens", () => {
    const fakeSlackBot = ["xoxb", "1234567890", "ABCDEFGHIJKL"].join("-");
    const fakeSlackApp = ["xapp", "1", "A0123", "456789", "abcdefabcdef"].join("-");
    expect(redactSecrets(`slack ${fakeSlackBot}`)).toBe("slack xoxb-***");
    expect(redactSecrets(`app ${fakeSlackApp}`)).toBe("app xapp-***");
  });

  it("redacts Telegram bot tokens", () => {
    const fakeTg = ["123456789", "AAH-abcdefghijklmnopqrstuvwxyz_12345"].join(":");
    const out = redactSecrets(`telegram bot ${fakeTg} ready`);
    expect(out).toBe("telegram bot *** ready");
    expect(out).not.toContain("AAH-abcdefghijklmnopqrstuvwxyz_12345");
  });

  it("redacts provider API keys", () => {
    const fakeSk = ["sk", "ABCdef0123456789xyz"].join("-");
    const fakeGoogle = ["AIza", "SyD-1234567890abcdefghijklmnop"].join("");
    const fakeArk = ["ark", "1234abcd", "efgh"].join("-");
    expect(redactSecrets(`key ${fakeSk}`)).toBe("key sk-***");
    expect(redactSecrets(`key ${fakeGoogle}`)).toBe("key AIza***");
    expect(redactSecrets(`key ${fakeArk}`)).toBe("key ark-***");
  });

  it("redacts Spectrum project secrets and token query params", () => {
    const spectrumKey = ["SPECTRUM", "PROJECT", "SECRET"].join("_");
    expect(redactSecrets(`${spectrumKey}=deadbeefcafe`)).toBe(
      `${spectrumKey}=***`,
    );
    expect(redactSecrets("GET /hook?token=supersecret&page=2")).toBe(
      "GET /hook?token=***&page=2",
    );
    expect(redactSecrets("password=hunter2 secret=s3cr3t")).toBe(
      "password=*** secret=***",
    );
  });

  it("preserves ordinary log text", () => {
    const normal =
      '[gateway] channel "telegram" connected in 12:30:45 (channels=telegram, allowlist=2) used 1500 tokens in 2.5s';
    expect(redactSecrets(normal)).toBe(normal);
  });

  it("does not over-redact identifiers that merely contain 'token'", () => {
    expect(redactSecrets("max_tokens=4096")).toBe("max_tokens=4096");
  });
});

describe("tailLogFile", () => {
  it("returns the last N lines without a trailing blank line", async () => {
    const dir = await createTempDir();
    const file = path.join(dir, "tail.log");
    fs.writeFileSync(file, "a\nb\nc\nd\ne\n");

    expect(tailLogFile(file, 2)).toBe("d\ne");
    expect(tailLogFile(file, 10)).toBe("a\nb\nc\nd\ne");
    expect(tailLogFile(file)).toBe("a\nb\nc\nd\ne");
  });

  it("normalizes CRLF line endings", async () => {
    const dir = await createTempDir();
    const file = path.join(dir, "crlf.log");
    fs.writeFileSync(file, "x\r\ny\r\nz\r\n");
    expect(tailLogFile(file, 2)).toBe("y\nz");
  });

  it("handles missing and empty files without throwing", async () => {
    const dir = await createTempDir();
    expect(tailLogFile(path.join(dir, "missing.log"), 5)).toBe("");

    const empty = path.join(dir, "empty.log");
    fs.writeFileSync(empty, "");
    expect(tailLogFile(empty, 5)).toBe("");
  });
});

describe("readPidFile / isPidAlive", () => {
  it("returns null for missing, malformed, and non-positive pid files", async () => {
    const dir = await createTempDir();
    const pidFile = path.join(dir, "gateway.pid");

    expect(readPidFile(pidFile)).toBeNull();

    for (const raw of ["not-a-pid", "12abc", "", "-5", "0"]) {
      fs.writeFileSync(pidFile, raw);
      expect(readPidFile(pidFile)).toBeNull();
    }
  });

  it("reads a valid pid and tolerates surrounding whitespace", async () => {
    const dir = await createTempDir();
    const pidFile = path.join(dir, "gateway.pid");
    fs.writeFileSync(pidFile, ` ${process.pid}\n`);
    expect(readPidFile(pidFile)).toBe(process.pid);
  });

  it("reports the current process as alive and rejects invalid pids", () => {
    expect(isPidAlive(process.pid)).toBe(true);
    expect(isPidAlive(0)).toBe(false);
    expect(isPidAlive(-1)).toBe(false);
    expect(isPidAlive(Number.NaN)).toBe(false);
    expect(isPidAlive(1.5)).toBe(false);
  });

  it("reports an exited child process as dead", async () => {
    const child = spawn(process.execPath, ["-e", "process.exit(0)"], {
      stdio: "ignore",
    });
    const childPid = child.pid;
    expect(typeof childPid).toBe("number");
    await once(child, "close");
    await delay(150);
    expect(isPidAlive(childPid!)).toBe(false);
  });
});