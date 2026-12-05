import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse as parseDotenv } from "dotenv";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import {
  collectAgyCandidates,
  parseEnvFile,
  runSetupWizard,
  serializeEnvUpdates,
  type WizardPrompter,
} from "../src/wizard.js";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agw-wizard-"));
  tempDirs.push(dir);
  return dir;
}

class MockPrompter implements WizardPrompter {
  readonly printed: string[] = [];
  readonly questions: string[] = [];
  private index = 0;

  constructor(private readonly answers: Array<string | boolean>) {}

  async ask(question: string, defaultValue?: string): Promise<string> {
    this.questions.push(question);
    const next = this.answers[this.index++];
    if (next === undefined) return defaultValue ?? "";
    if (typeof next === "boolean") {
      throw new Error(`Boolean answer used for ask() at index ${this.index - 1}`);
    }
    return next;
  }

  async confirm(question: string, defaultYes = false): Promise<boolean> {
    this.questions.push(question);
    const next = this.answers[this.index++];
    if (next === undefined || (typeof next === "string" && next.trim() === "")) {
      return defaultYes;
    }
    if (typeof next === "boolean") return next;
    return ["y", "yes", "true", "1"].includes(next.trim().toLowerCase());
  }

  print(line: string): void {
    this.printed.push(line);
  }

  get remainingAnswers(): number {
    return this.answers.length - this.index;
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("runSetupWizard", () => {
  it("writes a working .env for Photon + Telegram and passes loadConfig", async () => {
    const cwd = await createTempDir();
    const prompter = new MockPrompter([
      "1,2", // channel picker
      "proj-id",
      "proj-secret",
      "123:fake-telegram-token",
      "alice,bob",
      "", // ALLOWED_SENDERS -> safe pairing-code mode
      "", // APPROVAL_MODE -> interactive default
      "", // HEALTH_ENABLED -> default yes
    ]);

    const result = await runSetupWizard({ cwd, prompter });

    expect(result.wrote).toBe(true);
    expect(result.channels).toEqual(["photon", "telegram"]);
    expect(prompter.remainingAnswers).toBe(0);
    expect(prompter.printed.join("\n")).toContain("agygw doctor");

    const content = await fs.readFile(path.join(cwd, ".env"), "utf8");
    const values = parseEnvFile(content).values;

    expect(values.HEALTH_ENABLED).toBe("true");
    expect(values.HEALTH_HOST).toBe("127.0.0.1");
    expect(values.HEALTH_PORT).toBe("18790");
    expect(values.PHOTON_READ_RECEIPTS).toBe("true");
    expect(values.PHOTON_REACTIONS).toBe("true");
    expect(values.PHOTON_HEARTBEAT_TIMEOUT_MS).toBe("180000");
    expect(values.TELEGRAM_BOT_TOKEN).toBe("123:fake-telegram-token");
    expect(values.APPROVAL_MODE).toBe("interactive");

    const cfg = loadConfig(values, { loadDotenv: false });
    expect(cfg.healthEnabled).toBe(true);
    expect(cfg.healthHost).toBe("127.0.0.1");
    expect(cfg.healthPort).toBe(18790);
    expect(cfg.photon?.projectId).toBe("proj-id");
    expect(cfg.photon?.readReceipts).toBe(true);
    expect(cfg.photon?.reactions).toBe(true);
    expect(cfg.telegram?.botToken).toBe("123:fake-telegram-token");
    expect(cfg.telegram?.allowedUsers.has("alice")).toBe(true);
    expect(cfg.allowedSenders.size).toBe(0);
  });

  it("preserves existing secrets on Enter and keeps unrelated keys/comments", async () => {
    const cwd = await createTempDir();
    const envPath = path.join(cwd, ".env");
    const spectrumSecretKey = ["SPECTRUM", "PROJECT", "SECRET"].join("_");
    const original = [
      "# my custom config",
      "SPECTRUM_PROJECT_ID=old-id",
      `${spectrumSecretKey}=old-secret`,
      "PHOTON_READ_RECEIPTS=false",
      "TELEGRAM_BOT_TOKEN=old-token",
      "CUSTOM_UNRELATED_KEY=keep-me",
      'NOTE="hello # world"',
      "",
    ].join("\n");
    await fs.writeFile(envPath, original, "utf8");

    const prompter = new MockPrompter(["", "", "", "", "", "", ""]);
    const result = await runSetupWizard({
      cwd,
      prompter,
      presetChannels: ["photon", "telegram"],
    });

    expect(result.channels).toEqual(["photon", "telegram"]);

    const content = await fs.readFile(envPath, "utf8");
    const values = parseEnvFile(content).values;

    expect(values.SPECTRUM_PROJECT_ID).toBe("old-id");
    expect(values.SPECTRUM_PROJECT_SECRET).toBe("old-secret");
    expect(values.TELEGRAM_BOT_TOKEN).toBe("old-token");
    expect(values.PHOTON_READ_RECEIPTS).toBe("false");
    expect(values.CUSTOM_UNRELATED_KEY).toBe("keep-me");
    expect(values.NOTE).toBe("hello # world");
    expect(values.HEALTH_ENABLED).toBe("true");
    expect(content).toContain("# my custom config");
  });

  it("auto-generates a strong WEBHOOK_TOKEN when left blank", async () => {
    const cwd = await createTempDir();
    const prompter = new MockPrompter([
      "8", // channel picker -> Generic Webhook
      "", // WEBHOOK_TOKEN -> auto-generate
      "", // ALLOWED_SENDERS
      "", // APPROVAL_MODE
      "", // HEALTH_ENABLED default
    ]);

    const result = await runSetupWizard({ cwd, prompter });
    expect(result.channels).toEqual(["webhook"]);

    const values = parseEnvFile(await fs.readFile(path.join(cwd, ".env"), "utf8")).values;
    expect(values.WEBHOOK_ENABLED).toBe("true");
    expect(values.WEBHOOK_PORT).toBe("18791");
    expect(values.WEBHOOK_TOKEN).toMatch(/^[0-9a-f]{64}$/);

    const cfg = loadConfig(values, { loadDotenv: false });
    expect(cfg.webhook?.enabled).toBe(true);
    expect(cfg.webhook?.token).toBe(values.WEBHOOK_TOKEN);
  });
});

describe("runSetupWizard AGY discovery", () => {
  const telegramAnswers = ["123:fake-telegram-token", "", "", "", ""];

  function agyQuestions(prompter: MockPrompter): string[] {
    return prompter.questions.filter(
      (question) => question.includes("AGY executable") || question.includes("Write AGY_BIN"),
    );
  }

  it("collects only absolute agy candidates and the Windows install directory", () => {
    const candidates = collectAgyCandidates(
      { PATH: ".;relative;\\drive-relative;E:\\Tools;e:\\tools;", LOCALAPPDATA: "E:\\LocalAppData" },
      "win32",
    );
    expect(candidates).toHaveLength(2);
    expect(candidates[0]!.source).toBe("path");
    expect(candidates[0]!.path).toBe("E:\\Tools\\agy.exe");
    expect(candidates[1]!.source).toBe("windows-install");
    expect(candidates[1]!.path).toBe("E:\\LocalAppData\\agy\\bin\\agy.exe");
    expect(candidates.some((candidate) => /\.(cmd|bat)$/i.test(candidate.path))).toBe(false);
  });

  it("keeps an explicit AGY_BIN from .env and never asks to replace it", async () => {
    const cwd = await createTempDir();
    const envPath = path.join(cwd, ".env");
    const configured = path.join(cwd, "some dir", "agy.exe").replace(/\\/g, "/");
    await fs.writeFile(envPath, `AGY_BIN=${configured}\n`, "utf8");

    const prompter = new MockPrompter(telegramAnswers);
    const result = await runSetupWizard({
      cwd,
      prompter,
      presetChannels: ["telegram"],
      probeCommand: async (bin) => bin === configured,
      environment: {},
      platform: "win32",
    });

    expect(result.channels).toEqual(["telegram"]);
    expect(prompter.remainingAnswers).toBe(0);
    expect(prompter.printed.join("\n")).toContain("(AGY_BIN from .env)");
    expect(agyQuestions(prompter)).toHaveLength(0);

    const values = parseDotenv(await fs.readFile(envPath, "utf8"));
    expect(values.AGY_BIN).toBe(configured);
  });

  it("prefers AGY_BIN from the environment over discovery and leaves .env untouched", async () => {
    const cwd = await createTempDir();
    const fromProcess = "C:/tools/agy.exe";
    const prompter = new MockPrompter(telegramAnswers);
    const result = await runSetupWizard({
      cwd,
      prompter,
      presetChannels: ["telegram"],
      probeCommand: async (bin) => bin === fromProcess,
      environment: { AGY_BIN: fromProcess },
      platform: "win32",
    });

    expect(prompter.remainingAnswers).toBe(0);
    expect(prompter.printed.join("\n")).toContain("(AGY_BIN from the environment)");
    expect(agyQuestions(prompter)).toHaveLength(0);
    expect(result.values.AGY_BIN).toBeUndefined();
  });

  it("finds a synthetic agy on PATH, confirms it, and writes a normalized AGY_BIN", async () => {
    const cwd = await createTempDir();
    const installDir = "C:\\CLI tools\\工具";
    const synthetic = path.win32.join(installDir, "agy.exe");

    const prompter = new MockPrompter([
      "", // keep the detected executable
      "y", // confirm writing AGY_BIN
      ...telegramAnswers,
    ]);
    const result = await runSetupWizard({
      cwd,
      prompter,
      presetChannels: ["telegram"],
      probeCommand: async (bin) => bin === synthetic,
      environment: {
        PATH: `.;relative;${installDir};${path.join(cwd, "nowhere")}`,
        LOCALAPPDATA: "",
      },
      platform: "win32",
    });

    expect(prompter.remainingAnswers).toBe(0);
    expect(prompter.printed.join("\n")).toContain("Found AGY executable");
    const expected = synthetic.replace(/\\/g, "/");
    expect(result.values.AGY_BIN).toBe(expected);
    expect(parseDotenv(await fs.readFile(path.join(cwd, ".env"), "utf8")).AGY_BIN).toBe(expected);
    expect(loadConfig(result.values, { loadDotenv: false }).agyBin).toBe(expected);
  });

  it("accepts a custom absolute executable path with spaces and Unicode", async () => {
    const cwd = await createTempDir();
    const customNative = "C:\\Opt 目录 with space\\agy.exe";
    const normalizedCustom = customNative.replace(/\\/g, "/");

    const prompter = new MockPrompter([
      customNative,
      "y",
      ...telegramAnswers,
    ]);
    const result = await runSetupWizard({
      cwd,
      prompter,
      presetChannels: ["telegram"],
      probeCommand: async (bin) => bin === normalizedCustom,
      environment: { PATH: path.join(cwd, "empty"), LOCALAPPDATA: "" },
      platform: "win32",
    });

    expect(prompter.remainingAnswers).toBe(0);
    expect(result.values.AGY_BIN).toBe(normalizedCustom);
    expect(parseDotenv(await fs.readFile(path.join(cwd, ".env"), "utf8")).AGY_BIN).toBe(
      normalizedCustom,
    );
  });

  it("does not save a custom path when the version probe fails", async () => {
    const cwd = await createTempDir();
    const badPath = "C:\\missing dir\\agy.exe";
    const prompter = new MockPrompter([badPath, ...telegramAnswers]);
    const result = await runSetupWizard({
      cwd,
      prompter,
      presetChannels: ["telegram"],
      probeCommand: async () => false,
      environment: { PATH: path.join(cwd, "empty"), LOCALAPPDATA: "" },
      platform: "win32",
    });

    expect(prompter.remainingAnswers).toBe(0);
    expect(result.values.AGY_BIN).toBeUndefined();
    const output = prompter.printed.join("\n");
    expect(output).toContain("did not answer --version");
    expect(output).toContain("AGY_BIN not saved");
    expect(prompter.questions.some((question) => question.includes("Write AGY_BIN"))).toBe(false);
  });

  it("honors an explicit skip even when an AGY executable was found", async () => {
    const cwd = await createTempDir();
    const prompter = new MockPrompter(["-", ...telegramAnswers]);
    const result = await runSetupWizard({
      cwd,
      prompter,
      presetChannels: ["telegram"],
      probeCommand: async (bin) => bin === "C:\\Tools\\agy.exe",
      environment: { PATH: "C:\\Tools" },
      platform: "win32",
    });

    expect(prompter.remainingAnswers).toBe(0);
    expect(result.values.AGY_BIN).toBeUndefined();
    expect(agyQuestions(prompter)).toHaveLength(1);
    expect(prompter.printed.join("\n")).toContain("before 'agygw start'");
  });

  it("does not probe or prompt for AGY in non-interactive mode", async () => {
    const cwd = await createTempDir();
    let probed = false;
    const prompter = new MockPrompter([]);
    await runSetupWizard({
      cwd,
      prompter,
      nonInteractive: true,
      presetChannels: ["telegram"],
      probeCommand: async () => {
        probed = true;
        return true;
      },
    });

    expect(probed).toBe(false);
    expect(prompter.questions).toHaveLength(0);
  });
});

describe("parseEnvFile / serializeEnvUpdates", () => {
  it("parses comments, quotes, exports, inline comments, and special characters", () => {
    const content = [
      "# top comment",
      "PLAIN=value",
      'QUOTED="hello world"',
      "SINGLE='single value'",
      'SPECIAL="hash # inside"',
      'ESCAPED="line1\\nline2"',
      "export EXPORTED=ok",
      "UNMANAGED=keep",
      "INLINE=foo # trailing comment",
      "EMPTY=",
      "",
    ].join("\n");

    const parsed = parseEnvFile(content);
    expect(parsed.values.PLAIN).toBe("value");
    expect(parsed.values.QUOTED).toBe("hello world");
    expect(parsed.values.SINGLE).toBe("single value");
    expect(parsed.values.SPECIAL).toBe("hash # inside");
    expect(parsed.values.ESCAPED).toBe("line1\nline2");
    expect(parsed.values.EXPORTED).toBe("ok");
    expect(parsed.values.UNMANAGED).toBe("keep");
    expect(parsed.values.INLINE).toBe("foo");
    expect(parsed.values.EMPTY).toBe("");
  });

  it("serializes updates without duplicating keys or dropping unmanaged lines", () => {
    const content = [
      "# top comment",
      "PLAIN=value",
      'QUOTED="hello world"',
      "SINGLE='single value'",
      'SPECIAL="hash # inside"',
      "export EXPORTED=ok",
      "UNMANAGED=keep",
      "EMPTY=",
      "",
    ].join("\n");

    const parsed = parseEnvFile(content);
    const updated = serializeEnvUpdates(parsed, {
      PLAIN: "new value",
      QUOTED: "plain",
      SPECIAL: 'needs "quotes" & # hash',
      SINGLE: undefined,
      NEW_KEY: 'a"b\nc',
      EMPTY: "",
    });

    const reparsed = parseEnvFile(updated);
    expect(reparsed.values.PLAIN).toBe("new value");
    expect(reparsed.values.QUOTED).toBe("plain");
    expect(reparsed.values.SPECIAL).toBe('needs "quotes" & # hash');
    expect(reparsed.values.SINGLE).toBeUndefined();
    expect(reparsed.values.NEW_KEY).toBe('a"b\nc');
    expect(reparsed.values.EMPTY).toBe("");

    expect(updated).toContain("# top comment");
    expect(updated).toContain("UNMANAGED=keep");
    expect(updated).toContain("export EXPORTED=ok");
    expect(updated.match(/^PLAIN=/gm)?.length).toBe(1);
    expect(updated.endsWith("\n")).toBe(true);

    // Applying the same update again is a no-op.
    expect(serializeEnvUpdates(reparsed, { PLAIN: "new value" })).toBe(updated);
  });
});