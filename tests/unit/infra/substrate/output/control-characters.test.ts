import { describe, expect, it } from "bun:test";
import { heapStats } from "bun:jsc";

import { createStreamingSanitizer, createTerminalOutputSanitizer, sanitizeExternalText, sanitizeTerminalOutput, stripAnsiEscapes } from "../../../../../src/infra/substrate/output/control-characters.js";

const ESC = "\u001b";

describe("stripAnsiEscapes", () => {
  it("strips cursor and erase CSI sequences but keeps unescaped text", () => {
    expect(stripAnsiEscapes(`${ESC}[2K${ESC}[1Aplain [0m text`)).toBe("plain [0m text");
  });

  it("strips DCS-family control strings in 7-bit and C1 forms", () => {
    for (const control of [
      `${ESC}Ppayload${ESC}\\`,
      `${ESC}Xpayload${ESC}\\`,
      `${ESC}^payload${ESC}\\`,
      `${ESC}_payload${ESC}\\`,
      `\u0090payload\u009c`,
      `\u0098payload\u009c`,
      `\u009epayload\u009c`,
      `\u009fpayload\u009c`,
    ]) {
      expect(stripAnsiEscapes(`before${control}after`)).toBe("beforeafter");
    }
  });

  it("strips OSC and CSI in 7-bit and C1 forms", () => {
    for (const control of [`${ESC}]title\u0007`, `${ESC}]title${ESC}\\`, `\u009dtitle\u0007`, `\u009dtitle\u009c`, `${ESC}[31m`, `\u009b31m`]) {
      expect(stripAnsiEscapes(`before${control}after`)).toBe("beforeafter");
    }
  });

  it("strips general ESC sequences across the valid final-byte range", () => {
    expect(stripAnsiEscapes(`before${ESC}Mafter`)).toBe("beforeafter");
    expect(stripAnsiEscapes(`before${ESC}cafter`)).toBe("beforeafter");
    expect(stripAnsiEscapes(`before${ESC} 0after`)).toBe("beforeafter");
  });

  it("does not leak incomplete control-string payloads", () => {
    for (const control of [`${ESC}Ppayload`, `${ESC}]payload`, "\u0090payload", "\u009dpayload"]) {
      expect(stripAnsiEscapes(`before${control}`)).toBe("before");
    }
  });
});

describe("sanitizeTerminalOutput", () => {
  it("keeps the last frame of a redrawn line and ends a line at LF, CRLF, or the CR CR LF of Windows", () => {
    expect(sanitizeTerminalOutput("a 10%\rb 50%\rc 100%\n")).toBe("c 100%\n");
    expect(sanitizeTerminalOutput("one\r\ntwo\r\r\n\r\nthree")).toBe("one\ntwo\n\nthree");
    expect(sanitizeTerminalOutput(`done\r${ESC}[K\nnext 50%\r`)).toBe("done\nnext 50%");
    expect(sanitizeTerminalOutput(`${ESC}[32mok${ESC}[0m\tx\u0007\n`)).toBe("ok\tx\n");
  });

  it("holds at most 64 KiB of a line that never ends and emits the rest as it stands", () => {
    const emitted: string[] = [];
    const sanitizer = createTerminalOutputSanitizer((text) => { emitted.push(text); });
    for (let index = 0; index < 48; index++) sanitizer.push("x".repeat(64 * 1024));
    expect(sanitizer.openLine().length).toBeLessThanOrEqual(64 * 1024);
    sanitizer.push("\rdone\n");
    sanitizer.finish();
    expect(emitted.join("")).toBe(`${"x".repeat(48 * 64 * 1024)}done\n`);
  });
});

describe("sanitizeExternalText", () => {
  it("normalizes line endings and drops other C0 controls except tabs", () => {
    expect(sanitizeExternalText("a\r\nb\rc\u0007d\te\nf\u0000g")).toBe("a\nb\ncd\te\nfg");
  });

  it("normalizes ANSI-laden subprocess output to clean lines", () => {
    const raw = `${ESC}[0m03:36:35  Concurrency: 16 threads (target='sandbox')\n${ESC}[0m03:36:36  1 of 10 START ${ESC}[32m[RUN]${ESC}[0m`;
    expect(sanitizeExternalText(raw)).toBe(
      "03:36:35  Concurrency: 16 threads (target='sandbox')\n03:36:36  1 of 10 START [RUN]",
    );
  });

  it("keeps OSC state across raw newlines", () => {
    expect(sanitizeExternalText(`before${ESC}]title\nforged${ESC}\\after`)).toBe("beforeafter");
  });

  it("returns flat text, so a result nobody reads retains no per-character string nodes", () => {
    const strings = (): number => {
      Bun.gc(true);
      return heapStats().objectTypeCounts.string ?? 0;
    };
    const before = strings();
    const kept = Array.from({ length: 40 }, (_, index) => sanitizeExternalText(`${index} ${"x".repeat(8_000)}`));
    // A rope of one node per character would add about 320,000 strings here.
    expect(strings() - before).toBeLessThan(5_000);
    expect(kept).toHaveLength(40);
  });

  it("gives the same text for any chunking of input with and without control characters, in both renderings", () => {
    let seed = 7;
    const random = (limit: number): number => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % limit;
    };
    const clean = ["a", "b", " ", "[", "]", "\\", "m", "P", "\n", "\t", "界", "🙂"];
    const controls = ["\r", ESC, "\u0007", "\u0000", "\u007f", "\u009b", "\u009c", "\u009d", "\u0090"];
    let chunks = 0;
    while (chunks < 1_000) {
      const withControls = random(2) === 0;
      const alphabet = withControls ? [...clean, ...controls] : clean;
      const characters = Array.from({ length: 1 + random(80) }, () => alphabet[random(alphabet.length)]!);
      const input = characters.join("");
      // Splits keep code points whole: an escape that a chunk ends on the high
      // half of a surrogate pair takes only that half, which the whole-text
      // sanitizer never does.
      const parts: string[] = [];
      let start = 0;
      while (start < characters.length) {
        const end = Math.min(characters.length, start + 1 + random(12));
        parts.push(characters.slice(start, end).join(""));
        start = end;
      }
      const streamed: string[] = [];
      const sanitizer = createStreamingSanitizer((text) => { streamed.push(text); });
      const rendered: string[] = [];
      const terminal = createTerminalOutputSanitizer((text) => { rendered.push(text); });
      let read = "";
      for (const part of parts) {
        sanitizer.push(part);
        terminal.push(part);
        read += part;
        // A running command shows the current frame of its open line.
        expect(rendered.join("") + terminal.openLine()).toBe(sanitizeTerminalOutput(read));
      }
      sanitizer.finish();
      terminal.finish();
      expect(streamed.join("")).toBe(sanitizeExternalText(input));
      expect(rendered.join("")).toBe(sanitizeTerminalOutput(input));
      chunks += parts.length;
    }
  });
});
