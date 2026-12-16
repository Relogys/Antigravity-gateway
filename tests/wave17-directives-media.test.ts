import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  parseOutboundDirectives,
  resolveReactionToken,
  splitReplyBubbles,
} from "../src/gateway/directives.js";
import {
  buildDefaultMediaAllowDirs,
  extractOutboundMedia,
  extractOutboundMediaAsync,
  type OutboundMediaPolicy,
} from "../src/photon/format.js";

describe("resolveReactionToken", () => {
  it("maps named Tapback tokens case-insensitively", () => {
    expect(resolveReactionToken("love")).toBe("❤️");
    expect(resolveReactionToken("HEART")).toBe("❤️");
    expect(resolveReactionToken("like")).toBe("👍");
    expect(resolveReactionToken("ThumbsUp")).toBe("👍");
    expect(resolveReactionToken("thumbs_up")).toBe("👍");
    expect(resolveReactionToken("dislike")).toBe("👎");
    expect(resolveReactionToken("thumbsdown")).toBe("👎");
    expect(resolveReactionToken("thumbs_down")).toBe("👎");
    expect(resolveReactionToken("laugh")).toBe("😂");
    expect(resolveReactionToken("haha")).toBe("😂");
    expect(resolveReactionToken("LOL")).toBe("😂");
    expect(resolveReactionToken("emphasize")).toBe("‼️");
    expect(resolveReactionToken("exclaim")).toBe("‼️");
    expect(resolveReactionToken("important")).toBe("‼️");
    expect(resolveReactionToken("question")).toBe("❓");
    expect(resolveReactionToken("ask")).toBe("❓");
  });

  it("passes direct emoji tokens through and rejects invalid input", () => {
    expect(resolveReactionToken("🔥")).toBe("🔥");
    expect(resolveReactionToken(" 👍 ")).toBe("👍");
    expect(resolveReactionToken("")).toBeUndefined();
    expect(resolveReactionToken("   ")).toBeUndefined();
    expect(resolveReactionToken("not an emoji")).toBeUndefined();
    expect(resolveReactionToken("[heart]")).toBeUndefined();
    expect(resolveReactionToken("plain-word")).toBeUndefined();
  });
});

describe("parseOutboundDirectives", () => {
  it("parses and strips [[silent]]", () => {
    const parsed = parseOutboundDirectives("All done.\n[[silent]]");
    expect(parsed).toEqual({ cleanText: "All done.", silent: true });
  });

  it("parses named and literal reaction tokens", () => {
    expect(parseOutboundDirectives("Nice!\n[[react:love]]")).toEqual({
      cleanText: "Nice!",
      silent: false,
      reaction: "❤️",
    });
    expect(parseOutboundDirectives("Hilarious.\n[[react:laugh]]").reaction).toBe("😂");
    expect(parseOutboundDirectives("Fire.\n[[react:🔥]]").reaction).toBe("🔥");
  });

  it("parses and validates effect names", () => {
    const parsed = parseOutboundDirectives("Boom.\n[[effect:invisible]]");
    expect(parsed.cleanText).toBe("Boom.");
    expect(parsed.effect).toBe("invisible");

    const invalid = parseOutboundDirectives("Boom.\n[[effect:bad name!]]");
    expect(invalid.cleanText).toBe("Boom.");
    expect(invalid.effect).toBeUndefined();
  });

  it("keeps the last valid reaction/effect and ignores invalid overrides", () => {
    const parsed = parseOutboundDirectives(
      "[[react:love]] [[react:like]] [[effect:one]] [[effect:TWO]] [[effect:!!!]]",
    );
    expect(parsed.reaction).toBe("👍");
    expect(parsed.effect).toBe("two");
    expect(parsed.cleanText).toBe("");
  });

  it("combines directives and collapses excess blank lines", () => {
    const input = [
      "Here is the result.",
      "[[silent]]",
      "[[react:laugh]]",
      "[[effect:invisible]]",
      "",
      "Done.",
    ].join("\n");
    const parsed = parseOutboundDirectives(input);
    expect(parsed.cleanText).toBe("Here is the result.\n\nDone.");
    expect(parsed.silent).toBe(true);
    expect(parsed.reaction).toBe("😂");
    expect(parsed.effect).toBe("invisible");
  });

  it("is case-insensitive and preserves word spacing for inline directives", () => {
    const combined = parseOutboundDirectives(
      "[[SILENT]] [[REACT:Love]] [[Effect:Invisible]]",
    );
    expect(combined.silent).toBe(true);
    expect(combined.reaction).toBe("❤️");
    expect(combined.effect).toBe("invisible");

    const inline = parseOutboundDirectives("Hello [[react:love]] there");
    expect(inline.cleanText).toBe("Hello there");
    expect(inline.reaction).toBe("❤️");

    const invalidInline = parseOutboundDirectives("Hi [[react:banana]] there");
    expect(invalidInline.cleanText).toBe("Hi there");
    expect(invalidInline.reaction).toBeUndefined();
  });

  it("ignores directives inside fenced code blocks", () => {
    const backtick = [
      "Intro",
      "```",
      "[[silent]]",
      "[[react:love]]",
      "[[effect:invisible]]",
      "```",
      "Outro",
    ].join("\n");
    const parsed = parseOutboundDirectives(backtick);
    expect(parsed.silent).toBe(false);
    expect(parsed.reaction).toBeUndefined();
    expect(parsed.effect).toBeUndefined();
    expect(parsed.cleanText).toBe(backtick);

    const tilde = ["Intro", "~~~", "[[silent]]", "~~~", "Outro"].join("\n");
    const tildeParsed = parseOutboundDirectives(tilde);
    expect(tildeParsed.silent).toBe(false);
    expect(tildeParsed.cleanText).toBe(tilde);
  });

  it("ignores directives inside inline backtick spans", () => {
    const text = "Run `[[silent]]` and `[[react:love]]` to trigger them.";
    const parsed = parseOutboundDirectives(text);
    expect(parsed.silent).toBe(false);
    expect(parsed.reaction).toBeUndefined();
    expect(parsed.cleanText).toBe(text);
  });
});

describe("splitReplyBubbles", () => {
  it("returns no bubbles for blank text", () => {
    expect(splitReplyBubbles("   \n\t ", "marker")).toEqual([]);
  });

  it("returns a single trimmed bubble in off mode or with maxBubbles <= 1", () => {
    const text = "One\n[[split]]\nTwo";
    expect(splitReplyBubbles(text, "off")).toEqual([text]);
    expect(splitReplyBubbles(text, "marker", 1)).toEqual([text]);
  });

  it("splits on standalone [[split]] marker lines", () => {
    const text = [
      "First bubble",
      "[[split]]",
      "Second bubble",
      "  [[SPLIT]]  ",
      "Third bubble",
    ].join("\n");
    expect(splitReplyBubbles(text, "marker")).toEqual([
      "First bubble",
      "Second bubble",
      "Third bubble",
    ]);
  });

  it("splits on standalone --- rules but not dashes inside text", () => {
    const text = ["Alpha", "---", "Beta", "a --- b", "-----", "Gamma"].join("\n");
    expect(splitReplyBubbles(text, "marker")).toEqual([
      "Alpha",
      "Beta\na --- b",
      "Gamma",
    ]);
  });

  it("splits inline [[split]] markers outside inline code only", () => {
    expect(splitReplyBubbles("Left [[split]] Right", "marker")).toEqual([
      "Left",
      "Right",
    ]);

    const withCode = "Use `[[split]]` here [[split]] Next";
    expect(splitReplyBubbles(withCode, "marker")).toEqual([
      "Use `[[split]]` here",
      "Next",
    ]);
  });

  it("splits on blank lines in paragraph mode in addition to markers", () => {
    const text = ["One", "", "Two", "[[split]]", "Three", "---", "Four"].join("\n");
    expect(splitReplyBubbles(text, "paragraph")).toEqual([
      "One",
      "Two",
      "Three",
      "Four",
    ]);
  });

  it("never splits inside fenced code blocks", () => {
    const backtick = [
      "Before",
      "```md",
      "---",
      "[[split]]",
      "",
      "still code",
      "```",
      "After",
    ].join("\n");
    expect(splitReplyBubbles(backtick, "marker")).toEqual([backtick]);
    expect(splitReplyBubbles(backtick, "paragraph")).toEqual([backtick]);

    const tilde = ["Before", "~~~", "---", "[[split]]", "", "code", "~~~", "After"].join(
      "\n",
    );
    expect(splitReplyBubbles(tilde, "paragraph")).toEqual([tilde]);
  });

  it("merges tail bubbles beyond maxBubbles without losing text", () => {
    const parts = ["P1", "P2", "P3", "P4", "P5"];
    const text = parts.join("\n[[split]]\n");
    const bubbles = splitReplyBubbles(text, "marker", 3);
    expect(bubbles).toHaveLength(3);
    expect(bubbles[0]).toBe("P1");
    expect(bubbles[1]).toBe("P2");
    expect(bubbles[2]).toBe("P3\n\nP4\n\nP5");

    const joined = bubbles.join("\n");
    for (const part of parts) {
      expect(joined).toContain(part);
    }
  });
});

describe("extractOutboundMedia allowlist expansion", () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "wave17-media-"));

  afterAll(() => {
    try {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    } catch {
      // Temp cleanup is best-effort; some filesystems refuse recursive deletes.
    }
  });

  it("resolves cwd-relative targets when no allow roots are supplied", () => {
    const result = extractOutboundMedia("MEDIA:./relative.png");
    expect(result.mediaPaths).toEqual([
      path.resolve(process.cwd(), "./relative.png"),
    ]);
    expect(result.cleanText).toBe("");
  });

  it("allows targets under the primary allowed root", () => {
    const root = path.join(tmpBase, "sandbox");
    fs.mkdirSync(root, { recursive: true });
    const result = extractOutboundMedia("Chart:\nMEDIA:reports/chart.png", root);
    expect(result.cleanText).toBe("Chart:");
    expect(result.mediaPaths).toEqual([path.resolve(root, "reports/chart.png")]);
  });

  it("allows targets under extraAllowedRoots", () => {
    const primary = path.join(tmpBase, "primary");
    const extra = path.join(tmpBase, "extra");
    fs.mkdirSync(primary, { recursive: true });
    fs.mkdirSync(extra, { recursive: true });
    const extraFile = path.join(extra, "shot.png");
    fs.writeFileSync(extraFile, "png");

    const result = extractOutboundMedia(
      [`MEDIA:${path.join(primary, "local.png")}`, `MEDIA:${extraFile}`].join("\n"),
      primary,
      [extra],
    );
    expect(result.mediaPaths).toEqual([path.join(primary, "local.png"), extraFile]);
  });

  it("expands ~/ targets against the home directory", () => {
    const fileName = "wave17-home-expansion-check.png";
    const result = extractOutboundMedia(`MEDIA:~/${fileName}`, undefined, [os.homedir()]);
    expect(result.mediaPaths).toEqual([path.resolve(os.homedir(), fileName)]);
  });

  it("rejects targets outside every allowed root", () => {
    const primary = path.join(tmpBase, "jail");
    const extra = path.join(tmpBase, "extra-root");
    fs.mkdirSync(primary, { recursive: true });
    fs.mkdirSync(extra, { recursive: true });
    const outside = path.join(tmpBase, "outside", "leak.png");

    const absolute = extractOutboundMedia(`MEDIA:${outside}`, primary, [extra]);
    expect(absolute.mediaPaths).toEqual([]);

    const traversal = extractOutboundMedia("MEDIA:../outside/leak.png", primary, [extra]);
    expect(traversal.mediaPaths).toEqual([]);
  });

  it("blocks secrets and transcripts even inside allowed roots", () => {
    const root = path.join(tmpBase, "secure-root");
    const logDir = path.join(root, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const transcript = path.join(logDir, "transcript.jsonl");
    fs.writeFileSync(transcript, `${JSON.stringify({ role: "user" })}\n`);

    const message = [
      "Sending:",
      "MEDIA:.env",
      "MEDIA:.env.production",
      "MEDIA:.ssh/id_rsa",
      "MEDIA:certs/server.pem",
      "MEDIA:credentials.json",
      `MEDIA:${transcript}`,
      "MEDIA:transcript_full.jsonl",
      "MEDIA:safe/preview.png",
    ].join("\n");

    const result = extractOutboundMedia(message, root);
    expect(result.cleanText).toBe("Sending:");
    expect(result.mediaPaths).toEqual([path.resolve(root, "safe/preview.png")]);
  });

  it("blocks symlink escapes pointing outside the allowed root", () => {
    const jail = path.join(tmpBase, "symlink-jail");
    const vault = path.join(tmpBase, "symlink-vault");
    fs.mkdirSync(jail, { recursive: true });
    fs.mkdirSync(vault, { recursive: true });
    fs.writeFileSync(path.join(vault, "secret.png"), "data");

    const linkPath = path.join(jail, "escape");
    try {
      fs.symlinkSync(vault, linkPath, process.platform === "win32" ? "junction" : "dir");
    } catch {
      // The sandbox cannot create directory links; lexical containment is still covered above.
      return;
    }

    const target = path.join(linkPath, "secret.png");
    const result = extractOutboundMedia(`MEDIA:${target}`, jail);
    expect(result.mediaPaths).toEqual([]);
  });
});

describe("extractOutboundMediaAsync parity and regression", () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "wave17-media-async-"));

  afterAll(() => {
    try {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    } catch {
      // Temp cleanup is best-effort; some filesystems refuse recursive deletes.
    }
  });

  it("matches extractOutboundMedia for symlink escapes, sensitive paths, policy blocks, non-existent targets, duplicates, and cleanText", async () => {
    const primary = path.join(tmpBase, "primary");
    const extra = path.join(tmpBase, "extra");
    const vault = path.join(tmpBase, "vault");
    const logDir = path.join(primary, ".system_generated", "logs");
    fs.mkdirSync(primary, { recursive: true });
    fs.mkdirSync(extra, { recursive: true });
    fs.mkdirSync(vault, { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });

    const existingPng = path.join(primary, "chart.png");
    const extraPng = path.join(extra, "photo.png");
    const blockedExt = path.join(primary, "notes.pdf");
    const envFile = path.join(primary, ".env");
    const transcript = path.join(logDir, "transcript.jsonl");
    const vaultSecret = path.join(vault, "leak.png");
    const missingPng = path.join(primary, "missing.png");
    const enotdirPng = path.join(existingPng, "nested.png");

    fs.writeFileSync(existingPng, "png");
    fs.writeFileSync(extraPng, "png");
    fs.writeFileSync(blockedExt, "pdf");
    fs.writeFileSync(envFile, "SECRET=1");
    fs.writeFileSync(transcript, "{}\n");
    fs.writeFileSync(vaultSecret, "leak");

    const escapeLink = path.join(primary, "escape");
    const envLink = path.join(primary, "harmless.png");
    let symlinksCreated = false;
    try {
      fs.symlinkSync(vault, escapeLink, process.platform === "win32" ? "junction" : "dir");
      fs.symlinkSync(envFile, envLink, "file");
      symlinksCreated = true;
    } catch {
      // Sandbox cannot create symlinks; non-symlink cases still verify full parity.
    }

    const lines = [
      "Report ready:",
      `MEDIA:${existingPng}`,
      `MEDIA:${existingPng}`,
      `MEDIA:${extraPng}`,
      `MEDIA:${missingPng}`,
      `MEDIA:${enotdirPng}`,
      `MEDIA:${blockedExt}`,
      "MEDIA:.env",
      "MEDIA:.ssh/id_rsa",
      `MEDIA:${transcript}`,
      `MEDIA:${path.join(vault, "outside.png")}`,
      ...(symlinksCreated
        ? [
            `MEDIA:${path.join(escapeLink, "leak.png")}`,
            `MEDIA:${path.join(escapeLink, "leak.png")}`,
            `MEDIA:${envLink}`,
          ]
        : []),
      "",
      "Done.",
    ];
    const message = lines.join("\n");
    const policy: OutboundMediaPolicy = {
      allowedCategories: ["image"],
    };

    const syncResult = extractOutboundMedia(message, primary, [extra], policy);
    const asyncResult = await extractOutboundMediaAsync(message, primary, [extra], policy);

    expect(asyncResult).toEqual(syncResult);
    expect(asyncResult.cleanText).toBe("Report ready:\n\nDone.");
    expect(asyncResult.mediaPaths).toEqual([existingPng, extraPng, missingPng, enotdirPng]);
    expect(asyncResult.blockedCount).toBe(symlinksCreated ? 8 : 5);
    expect(asyncResult.blockedReasons).toEqual([
      "category_not_allowed",
      "sensitive_path",
      "outside_allowed_roots",
    ]);
  });

  it("never calls synchronous fs.existsSync or fs.realpathSync", async () => {
    const primary = path.join(tmpBase, "no-sync-primary");
    const extra1 = path.join(tmpBase, "no-sync-extra1");
    const extra2 = path.join(tmpBase, "no-sync-extra2");
    fs.mkdirSync(primary, { recursive: true });
    fs.mkdirSync(extra1, { recursive: true });
    fs.mkdirSync(extra2, { recursive: true });

    const f1 = path.join(primary, "a.png");
    const f2 = path.join(extra1, "b.png");
    const f3 = path.join(extra2, "c.png");
    fs.writeFileSync(f1, "a");
    fs.writeFileSync(f2, "b");
    fs.writeFileSync(f3, "c");

    const existsSpy = vi.spyOn(fs, "existsSync");
    const realpathSyncSpy = vi.spyOn(fs, "realpathSync");
    const realpathAsyncSpy = vi.spyOn(fs.promises, "realpath");

    try {
      const text = `Here are your files:\nMEDIA:${f1}\nMEDIA:${f2}\nMEDIA:${f3}`;
      const result = await extractOutboundMediaAsync(text, primary, [extra1, extra2]);

      expect(result.cleanText).toBe("Here are your files:");
      expect(result.mediaPaths).toEqual([f1, f2, f3]);
      expect(result.blockedCount).toBe(0);
      expect(existsSpy).not.toHaveBeenCalled();
      expect(realpathSyncSpy).not.toHaveBeenCalled();
      // 3 distinct targets + 3 roots resolved once each = 6 calls (not 3 + 3*3 = 12).
      expect(realpathAsyncSpy).toHaveBeenCalledTimes(6);
    } finally {
      existsSpy.mockRestore();
      realpathSyncSpy.mockRestore();
      realpathAsyncSpy.mockRestore();
    }
  });

  it("performs zero filesystem calls when no MEDIA directives are present", async () => {
    const existsSpy = vi.spyOn(fs, "existsSync");
    const realpathSyncSpy = vi.spyOn(fs, "realpathSync");
    const realpathAsyncSpy = vi.spyOn(fs.promises, "realpath");

    try {
      const result = await extractOutboundMediaAsync(
        "Plain text reply with no attachments.",
        tmpBase,
        [path.join(tmpBase, "extra")],
      );

      expect(result).toEqual({
        cleanText: "Plain text reply with no attachments.",
        mediaPaths: [],
        blockedCount: 0,
        blockedReasons: [],
      });
      expect(existsSpy).not.toHaveBeenCalled();
      expect(realpathSyncSpy).not.toHaveBeenCalled();
      expect(realpathAsyncSpy).not.toHaveBeenCalled();
    } finally {
      existsSpy.mockRestore();
      realpathSyncSpy.mockRestore();
      realpathAsyncSpy.mockRestore();
    }
  });
});

describe("buildDefaultMediaAllowDirs", () => {
  it("includes both media dirs and both brain dirs by default", () => {
    const dataDir = path.join(os.tmpdir(), "wave17-data");
    const dirs = buildDefaultMediaAllowDirs(dataDir);
    expect(dirs).toContain(path.resolve(path.join(dataDir, "media")));
    expect(dirs).toContain(
      path.resolve(os.homedir(), ".gemini", "antigravity", "brain"),
    );
    expect(dirs).toContain(
      path.resolve(os.homedir(), ".gemini", "antigravity-cli", "brain"),
    );
    expect(dirs).toContain(path.resolve(dataDir, "inbound-media"));
    expect(dirs).toHaveLength(4);
  });

  it("omits brain dirs when allowBrain is false and dedupes extras", () => {
    const dataDir = path.join(os.tmpdir(), "wave17-data");
    const extra = path.join(os.tmpdir(), "wave17-extra");
    const dirs = buildDefaultMediaAllowDirs(
      dataDir,
      [path.join(dataDir, "media"), extra, extra],
      false,
    );
    expect(dirs).toEqual([
      path.resolve(path.join(dataDir, "media")),
      path.resolve(dataDir, "inbound-media"),
      path.resolve(extra),
    ]);
  });
});
