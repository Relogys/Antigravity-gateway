import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tailLogFile } from "../src/logger.js";

const TAIL_WINDOW_BYTES = 1024 * 1024;
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("tailLogFile window boundary", () => {
  it("keeps a complete first line when the window starts right after a newline", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "agw-tail-boundary-"));
    tempDirs.push(dir);
    const logFile = path.join(dir, "gateway.log");

    // The window is the last 1 MiB; it starts at byte 5, right after "head\n".
    const head = "head\n";
    const firstLine = "A-LINE\n";
    const lastLine = "Z\n";
    const filler = "f".repeat(TAIL_WINDOW_BYTES - firstLine.length - lastLine.length - 1);
    const tail = `${firstLine}${filler}\n${lastLine}`;
    expect(Buffer.byteLength(tail)).toBe(TAIL_WINDOW_BYTES);
    fs.writeFileSync(logFile, `${head}${tail}`);

    const rows = tailLogFile(logFile, 3).split("\n");

    // Assert counts and short strings only, so a failure never dumps the 1 MiB filler.
    expect(rows.length).toBe(3);
    expect(rows[0]).toBe("A-LINE");
    expect(rows[1] === filler).toBe(true);
    expect(rows[2]).toBe("Z");
  });
});
