import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import sharp from "sharp";

import { readDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/read/read.js";
import * as imageResize from "../../../../../../src/orchestration/agent-runtime/tools/read/image-resize.js";
import { executePreparedTool, prepareToolCall } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-dispatch.js";
import type { RuntimeToolInput } from "../../../../../../src/orchestration/agent-runtime/tools/types.js";
import { planToolExposure } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-exposure-planner.js";
import type { AgentPurpose } from "../../../../../../src/orchestration/agent-runtime/types.js";
import { NO_MODULE_RUNTIMES } from "../../../../../../src/infra/definitions/modules/module-runtime.js";
import { testKernelToolDeps, admitEveryTool } from "../../../../../helpers/request-tool-surface.js";
import { FileReadLedger } from "../../../../../../src/orchestration/agent-runtime/tools/files/file-read-ledger.js";
import { canonicalMutationPath } from "../../../../../../src/infra/process/locks/file-mutation-queue.js";
import { makeContext } from "../_fixtures.js";

const nameInterpolation = ["", "{name}"].join("$");


describe("read tool", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-read-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const dispatch = (input: RuntimeToolInput) => executePreparedTool(
    prepareToolCall({ id: "read", name: "read", input }, new Map([["read", readDefinition]]), admitEveryTool),
    makeContext({ executionCwd: tmpDir, projectRoot: tmpDir }),
  );

  it("reads several files in order with one header per path, while keeping an existing spaced path intact", async () => {
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "alpha");
    fs.writeFileSync(path.join(tmpDir, "b.txt"), "beta");
    fs.writeFileSync(path.join(tmpDir, "a.txt b.txt"), "literal");
    expect((await dispatch({ path: "a.txt b.txt" })).content).toBe("1|literal");
    for (const paths of ["a.txt,b.txt", "b.txt a.txt"]) {
      const result = await dispatch({ path: paths });
      expect(result.outcome).toBe("ok");
      const text = String(result.content);
      expect(text).toStartWith(`[Path '${paths}' names several paths; read each in order.]`);
      expect(text).toContain("### a.txt\n1|alpha");
      expect(text).toContain("### b.txt\n1|beta");
      expect(text.indexOf(paths.startsWith("b") ? "### b.txt" : "### a.txt")).toBeLessThan(text.indexOf(paths.startsWith("b") ? "### a.txt" : "### b.txt"));
    }
    fs.writeFileSync(path.join(tmpDir, "c.txt"), "gamma");
    const ambiguous = await dispatch({ path: "a.txt b.txt,c.txt" });
    expect(ambiguous.outcome).toBe("error");
    expect(ambiguous.content).toContain("can name different path lists");
    fs.writeFileSync(path.join(tmpDir, "a,"), "comma");
    fs.writeFileSync(path.join(tmpDir, "a"), "a");
    fs.writeFileSync(path.join(tmpDir, "b"), "b");
    for (const input of [{ path: "a, b" }, { path: "a, b", pattern: "a" }]) {
      const refused = await dispatch(input);
      expect(refused.outcome).toBe("error");
      expect(refused.content).toContain("can name different path lists");
    }
    const cwd = path.join(tmpDir, "worktree");
    fs.mkdirSync(cwd);
    for (const name of ["a.txt", "b.txt"]) fs.writeFileSync(path.join(cwd, name), "local");
    const refused = await executePreparedTool(
      prepareToolCall({ id: "read", name: "read", input: { path: "a.txt b.txt" } }, new Map([["read", readDefinition]]), admitEveryTool),
      makeContext({ executionCwd: cwd, projectRoot: tmpDir }),
    );
    expect(refused.outcome).toBe("error");
    expect(refused.content).toContain(path.join(tmpDir, "a.txt b.txt"));
    expect(refused.content).toContain("'a.txt', 'b.txt'");
  });

  it("reads each selected batch member and preserves a valid single-file multi-range selector", async () => {
    for (const name of ["a", "b"]) fs.writeFileSync(path.join(tmpDir, `${name}.txt`), `${name}1\n${name}2\n${name}3\n${name}4\n${name}5\n${name}6`);
    for (const paths of ["a.txt:1-1 b.txt:1-1", "a.txt:1-1,b.txt:1-1"]) {
      const result = await dispatch({ path: paths });
      expect(result.outcome).toBe("ok");
      expect(result.content).toStartWith(`[Path '${paths}' names several paths; read each in order.]`);
      expect(result.content).toContain("### a.txt:1-1\n1|a1");
      expect(result.content).toContain("### b.txt:1-1\n1|b1");
      expect(result.content).not.toContain("6|");
    }
    expect((await dispatch({ path: "a.txt:1-1,3-3" })).content).toBe("1|a1\n\n...\n\n3|a3");
  });

  it("lists a directory through the ordinary list implementation", async () => {
    fs.mkdirSync(path.join(tmpDir, "src"));
    fs.writeFileSync(path.join(tmpDir, "src", "app.ts"), "not returned");
    const result = await dispatch({ path: "src" });
    expect(result.outcome).toBe("ok");
    expect(result.content).toBe("[Path 'src' is a directory; listed its contents instead.]\nsrc/app.ts");
    fs.mkdirSync(path.join(tmpDir, "other", "src"), { recursive: true });
    const ambiguous = await dispatch({ path: "missing/src" });
    expect(ambiguous.outcome).toBe("error");
    expect(ambiguous.content).toContain("src/");
    expect(ambiguous.content).toContain("other/src/");
  });

  it("runs misplaced search arguments on the named file and still validates them", async () => {
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "before\nneedle\nafter");
    const result = await dispatch({ path: "a.txt", pattern: "needle", output_mode: "content", context: "1" });
    expect(result.outcome).toBe("ok");
    expect(result.content).toContain("[Search arguments were supplied to read; searched the named path instead.]");
    expect(result.content).toContain("needle");
    expect(result.content).toContain("before");
    const invalid = await dispatch({ path: "a.txt", pattern: "needle", context: {} });
    expect(invalid.outcome).toBe("error");
    const missing = await dispatch({ path: "a.txt", output_mode: "content" });
    expect(missing.outcome).toBe("error");
    expect(missing.content).toContain("pattern");
  });

  it("respects offset (0-based) and limit", async () => {
    const filePath = path.join(tmpDir, "lines.txt");
    const lines = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`);
    fs.writeFileSync(filePath, lines.join("\n"));

    const ctx = makeContext({ executionCwd: tmpDir });
    const result = await readDefinition.execute(
      { path: filePath, offset: 2, limit: 3 },
      ctx,
    );
    expect(result.outcome).toBe("ok");
    expect(result.content).toContain("3|line 3");
    expect(result.content).toContain("4|line 4");
    expect(result.content).toContain("5|line 5");
    expect(result.content).not.toContain("line 2\n");
    expect(result.content).not.toContain("|line 6");
    expect(result.content).toContain("Starting from line 3");
    expect(result.content).toContain("more line");
  });

  it("reads PNG file and returns structured image content parts", async () => {
    const imgPath = path.join(tmpDir, "test.png");
    const TINY_PNG = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    );
    fs.writeFileSync(imgPath, TINY_PNG);

    const ctx = makeContext({ executionCwd: tmpDir });
    const result = await readDefinition.execute({ path: imgPath }, ctx);
    expect(result.outcome).toBe("ok");
    if (!Array.isArray(result.content)) throw new Error("read must return image content parts");
    const parts = result.content;
    expect(parts[0]).toMatchObject({ type: "image", mediaType: "image/png" });
    const image = parts[0];
    if (image?.type !== "image") throw new Error("read must lead with an image part");
    expect(typeof image.data).toBe("string");
    expect(image.data.length).toBeGreaterThan(0);
    for (const p of parts) {
      if (p.type === "text") expect(p.text).not.toContain("data:image");
    }
  });

  it("refuses image bytes the decoder rejects, and sends them unchecked only when the decoder cannot load", async () => {
    const valid = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#00f" } }).png().toBuffer();
    const cases = [
      { name: "header-only.jpg", bytes: Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xFF, 0xD9]) },
      { name: "corrupt.png", bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]) },
      { name: "truncated.png", bytes: valid.subarray(0, Math.floor(valid.length / 2)) },
    ];
    for (const { name, bytes } of cases) {
      const filePath = path.join(tmpDir, name);
      fs.writeFileSync(filePath, bytes);
      const result = await readDefinition.execute({ path: filePath }, makeContext({ executionCwd: tmpDir }));
      expect(result.outcome).toBe("error");
      expect(typeof result.content).toBe("string");
      // The message carries the decoder's own reason and guesses no format.
      expect(result.content).toStartWith(`Cannot read ${filePath} as an image: `);
      expect(result.content).not.toContain("not a valid");
    }

    const withoutDecoder = spyOn(imageResize, "resizeImage").mockResolvedValue({ kind: "unavailable" });
    const corrupt = path.join(tmpDir, "corrupt.png");
    let passed;
    try {
      passed = await readDefinition.execute({ path: corrupt }, makeContext({ executionCwd: tmpDir }));
    } finally {
      withoutDecoder.mockRestore();
    }
    expect(passed).toEqual({ outcome: "ok", content: [{ type: "image", mediaType: "image/png", data: fs.readFileSync(corrupt).toString("base64") }] });
  });

  it("labels an image by its bytes, not its extension, and re-encodes a format providers refuse", async () => {
    const pixels = sharp({ create: { width: 2, height: 2, channels: 3, background: "#f00" } });
    const cases = [
      { name: "webp.png", bytes: await pixels.clone().webp().toBuffer(), mediaType: "image/webp", passthrough: true },
      { name: "tiff.png", bytes: await pixels.clone().tiff().toBuffer(), mediaType: "image/png", passthrough: false },
    ];
    for (const { name, bytes, mediaType, passthrough } of cases) {
      fs.writeFileSync(path.join(tmpDir, name), bytes);
      const result = await readDefinition.execute({ path: path.join(tmpDir, name) }, makeContext({ executionCwd: tmpDir }));
      if (!Array.isArray(result.content)) throw new Error("read must return image content parts");
      const [image] = result.content;
      if (image?.type !== "image") throw new Error("read must return the image first");
      expect(image.mediaType).toBe(mediaType);
      expect(image.data === bytes.toString("base64")).toBe(passthrough);
      expect(result.content[1]).toMatchObject({ type: "text", text: passthrough ? "(2x2)" : "(2x2, re-encoded as image/png)" });
    }
  });

  it("fits an image within 1568 px, sends a photo as WebP when that halves it, and keeps line art lossless", async () => {
    const photo = await sharp({ create: { width: 600, height: 400, channels: 3, background: "#888", noise: { type: "gaussian", mean: 128, sigma: 40 } } }).blur(1.5).png().toBuffer();
    // Hairlines without fonts, so the image is the same on every platform; lossy WebP blurs them and saves no space.
    const strokes = Array.from({ length: 80 }, (_, i) => `<rect x="${(i * 37) % 560}" y="${(i * 53) % 380}" width="${10 + (i * 13) % 30}" height="1"/><rect x="${(i * 29) % 560}" y="${(i * 41) % 380}" width="1" height="${8 + (i * 11) % 12}"/>`).join("");
    const lineArt = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400"><rect width="600" height="400" fill="#fff"/>${strokes}</svg>`)).png().toBuffer();
    const wide = await sharp({ create: { width: 3000, height: 1000, channels: 3, background: "#0a0" } }).png().toBuffer();
    const cases = [
      { name: "photo.png", bytes: photo, mediaType: "image/webp", note: "(600x400, re-encoded as image/webp)", size: [600, 400] },
      { name: "line-art.png", bytes: lineArt, mediaType: "image/png", note: "(600x400, re-encoded as image/png)", size: [600, 400] },
      { name: "wide.png", bytes: wide, mediaType: "image/webp", note: "(Image resized from 3000x1000 to 1568x523, re-encoded as image/webp)", size: [1568, 523] },
    ];
    for (const { name, bytes, mediaType, note, size } of cases) {
      fs.writeFileSync(path.join(tmpDir, name), bytes);
      const result = await readDefinition.execute({ path: path.join(tmpDir, name) }, makeContext({ executionCwd: tmpDir }));
      if (!Array.isArray(result.content)) throw new Error("read must return image content parts");
      const [image, text] = result.content;
      if (image?.type !== "image") throw new Error("read must return the image first");
      expect(image.mediaType).toBe(mediaType);
      expect(text).toMatchObject({ type: "text", text: note });
      const sent = Buffer.from(image.data, "base64");
      expect(sent.byteLength).toBeLessThan(bytes.byteLength);
      const { width, height, format } = await sharp(sent).metadata();
      expect([width, height]).toEqual(size);
      expect(`image/${format}`).toBe(mediaType);
    }
  });

  it("sends an EXIF-rotated photo upright and keeps an animation whole, or says that only its first frame is left", async () => {
    const read = async (name: string, bytes: Buffer) => {
      fs.writeFileSync(path.join(tmpDir, name), bytes);
      const result = await readDefinition.execute({ path: path.join(tmpDir, name) }, makeContext({ executionCwd: tmpDir }));
      if (!Array.isArray(result.content)) throw new Error("read must return image content parts");
      const [image, text] = result.content;
      if (image?.type !== "image" || text?.type !== "text") throw new Error("read must return the image and its note");
      const { width, height, pages, orientation } = await sharp(Buffer.from(image.data, "base64")).metadata();
      return { passthrough: image.data === bytes.toString("base64"), note: text.text, width, height, pages, orientation };
    };

    // Stored 300x200 with orientation 6, so it shows 200x300.
    const rotated = await sharp({ create: { width: 300, height: 200, channels: 3, background: "#36c" } }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    const upright = await read("rotated.jpg", rotated);
    expect(upright).toMatchObject({ passthrough: false, width: 200, height: 300 });
    expect(upright.orientation ?? 1).toBe(1);
    expect(upright.note).toStartWith("(200x300, re-encoded as ");

    const frame = (background: string, width: number) => sharp({ create: { width, height: 40, channels: 3, background } }).png().toBuffer();
    const animation = async (width: number) => sharp([await frame("#f00", width), await frame("#00f", width)], { join: { animated: true } }).gif().toBuffer();
    expect(await read("small.gif", await animation(40))).toMatchObject({ passthrough: true, note: "(40x40)", pages: 2 });
    expect(await read("large.gif", await animation(2000))).toMatchObject({
      passthrough: false,
      note: "(Image resized from 2000x40 to 1550x31, re-encoded as image/png, first frame only)",
      pages: undefined,
    });
  });

  it("treats non-image extensions as text even if binary", async () => {
    const binPath = path.join(tmpDir, "test.bin");
    const buf = Buffer.alloc(100);
    buf[10] = 0;
    fs.writeFileSync(binPath, buf);

    const ctx = makeContext({ executionCwd: tmpDir });
    const result = await readDefinition.execute({ path: binPath }, ctx);
    expect(result.outcome).toBe("error");
    expect(result.content).toContain("binary");
    expect(result.content).toContain("Use the bash tool to inspect binary files.");
    // An agent without the shell is not pointed at it.
    const unshelled = await readDefinition.execute({ path: binPath }, makeContext({ executionCwd: tmpDir, capabilities: (term) => term !== "bash" }));
    expect(unshelled.content).not.toContain("bash");
  });

  it("rejects an unsupported image format", async () => {
    const imgPath = path.join(tmpDir, "test.bmp");
    fs.writeFileSync(imgPath, Buffer.from([0x42, 0x4D]));

    const result = await readDefinition.execute({ path: imgPath }, makeContext());
    expect(result.outcome).toBe("error");
    expect(result.content).toContain("Unsupported image format");
  });

  it("rejects images over 20MB", async () => {
    const imgPath = path.join(tmpDir, "large.png");
    const fd = fs.openSync(imgPath, "w");
    fs.ftruncateSync(fd, 21 * 1024 * 1024);
    fs.closeSync(fd);

    const ctx = makeContext({ executionCwd: tmpDir });
    const result = await readDefinition.execute({ path: imgPath }, ctx);
    expect(result.outcome).toBe("error");
    expect(result.content).toContain("too large");
  });

  it("returns error for missing path parameter", async () => {
    const ctx = makeContext({ executionCwd: tmpDir });
    const result = await readDefinition.execute({}, ctx);
    expect(result.outcome).toBe("error");
    expect(result.content).toContain("'path' string");
  });

  it("returns error for nonexistent file", async () => {
    const ctx = makeContext({ executionCwd: tmpDir });
    const result = await readDefinition.execute(
      { path: path.join(tmpDir, "does-not-exist.txt") },
      ctx,
    );
    expect(result.outcome).toBe("error");
    expect(result.content).toContain("Failed to read");
    expect(result.content).toContain("Use list");
  });

  it("read with map: true includes structural map for a .ts file", async () => {
    const filePath = path.join(tmpDir, "mapped.ts");
    const tsContent = [
      "export function greet(name: string): string {",
      `  return \`Hello, ${nameInterpolation}\`;`,
      "}",
      "",
      "export class Calculator {",
      "  add(a: number, b: number): number {",
      "    return a + b;",
      "  }",
      "  subtract(a: number, b: number): number {",
      "    return a - b;",
      "  }",
      "}",
      "",
      "interface Config {",
      "  debug: boolean;",
      "  port: number;",
      "}",
      "",
      'type Status = "active" | "inactive";',
      "",
      "const DEFAULT_PORT = 3000;",
    ].join("\n");
    fs.writeFileSync(filePath, tsContent);

    const ctx = makeContext({ executionCwd: tmpDir });
    const result = await readDefinition.execute({ path: filePath, map: true }, ctx);
    expect(result.outcome).toBe("ok");
    expect(result.content).toContain("--- Structural Map (mapped.ts,");
    expect(result.content).toContain("function greet:");
    expect(result.content).toContain("class Calculator:");
    expect(result.content).toContain("  method add:");
  });

  it("truncated read auto-appends structural map", async () => {
    const filePath = path.join(tmpDir, "large.ts");
    const lines = [
      "export function topFunc(): void {",
      ...Array.from({ length: 2998 }, (_, i) => `  const x${i} = ${i};`),
      "}",
    ];
    fs.writeFileSync(filePath, lines.join("\n"));

    const ctx = makeContext({ executionCwd: tmpDir });
    const result = await readDefinition.execute({ path: filePath }, ctx);
    expect(result.outcome).toBe("ok");
    expect(result.content).toContain("ln elided");
    expect(result.content).toContain("export function topFunc(): void { … }");
    expect(result.content).not.toContain("--- Structural Map");
  });

  describe("within the byte budget of one result", () => {
    // The last numbered line a window returned, which its notice must name as the next offset.
    const lastShownLine = (text: string) => Math.max(...text.split("\n").flatMap((line) => /^(\d+)\|/u.exec(line)?.[1] ?? []).map(Number));
    const functions = (count: number) => Array.from({ length: count }, (_, i) => `function f${i}(): number { return ${i}; }`).join("\n");

    it("returns the first page of a symbol larger than the budget and records only that page", async () => {
      const filePath = path.join(tmpDir, "big.ts");
      const body = Array.from({ length: 40 }, (_, i) => `  const value${i} = ${i};`);
      fs.writeFileSync(filePath, ["export function big(): void {", ...body, "}", "const after = 1;"].join("\n"));
      const readLedger = new FileReadLedger();
      const budget = 400;
      const result = await readDefinition.execute({ path: filePath, symbol: "big" }, makeContext({ executionCwd: tmpDir, readLedger, outputByteBudget: budget }));
      const text = String(result.content);
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(budget);
      expect(text).toStartWith("[Symbol: big (function), lines 1-42 of 43 total]\n1|export function big(): void {\n");
      const last = lastShownLine(text);
      expect(text).toEndWith(`\n(Output limit reached at line ${last} of the requested 1-42. Use offset=${last} to continue reading.)`);
      const bytes = fs.readFileSync(filePath);
      expect(readLedger.staleness(canonicalMutationPath(filePath), bytes, { start: 1, end: last })).toBeUndefined();
      expect(readLedger.staleness(canonicalMutationPath(filePath), bytes, { start: last + 1, end: last + 1 })).toEqual({ kind: "uncovered", lines: { start: last + 1, end: last + 1 } });
    });

    it("sizes a requested map first, showing only the map, cut at a whole row, when no file line fits beside it", async () => {
      const filePath = path.join(tmpDir, "many.ts");
      fs.writeFileSync(filePath, functions(300));
      const cut = String((await readDefinition.execute({ path: filePath, map: true }, makeContext({ executionCwd: tmpDir, outputByteBudget: 1_000 }))).content);
      expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(1_000);
      expect(cut).toStartWith("--- Structural Map (many.ts, 300 lines) ---\nfunction f0: [1-1]\n");
      expect(cut).toMatch(/\n\(\d+ of 301 map rows shown; no file lines fit the output limit\.\)$/u);
      expect(cut).not.toContain("1|");

      // A map that fits the budget alone, but not beside one line and its notice.
      const unbounded = String((await readDefinition.execute({ path: filePath, map: true }, makeContext({ executionCwd: tmpDir }))).content);
      const map = unbounded.slice(unbounded.indexOf("--- Structural Map"));
      const nearCap = Buffer.byteLength(map) + 100;
      const mapAlone = String((await readDefinition.execute({ path: filePath, map: true }, makeContext({ executionCwd: tmpDir, outputByteBudget: nearCap }))).content);
      expect(mapAlone).toBe(`${map}\n(301 of 301 map rows shown; no file lines fit the output limit.)`);
      expect(Buffer.byteLength(mapAlone)).toBeLessThanOrEqual(nearCap);

      const budget = 12_000;
      const filled = String((await readDefinition.execute({ path: filePath, map: true }, makeContext({ executionCwd: tmpDir, outputByteBudget: budget }))).content);
      expect(Buffer.byteLength(filled)).toBeLessThanOrEqual(budget);
      expect(filled).toStartWith("1|function f0(): number { return 0; }\n");
      expect(filled).toContain("(Output limit reached at line");
      expect(filled).toEndWith("function f299: [300-300]");
    });

    it("appends the map of a truncated read only within one fifth of the budget", async () => {
      const filePath = path.join(tmpDir, "map-share.ts");
      fs.writeFileSync(filePath, functions(300));
      const omitted = String((await readDefinition.execute({ path: filePath, offset: 0, limit: 5 }, makeContext({ executionCwd: tmpDir }))).content);
      expect(omitted).not.toContain("--- Structural Map");
      expect(omitted).toEndWith("\n(Structural map omitted: it is larger than one fifth of the output limit. Read with map: true to get it.)");
      fs.writeFileSync(filePath, functions(100));
      const appended = String((await readDefinition.execute({ path: filePath, offset: 0, limit: 5 }, makeContext({ executionCwd: tmpDir }))).content);
      expect(appended).toContain("(95 more lines not shown. Use offset=5 to continue reading.)\n--- Structural Map (map-share.ts, 100 lines) ---");
    });

    it("pages the plain file when its structural summary exceeds the budget", async () => {
      const filePath = path.join(tmpDir, "summary-over.ts");
      const lines = [
        "export function alpha(): number {",
        "  const one = 1;",
        "  const two = 2;",
        "  return one + two;",
        "}",
        ...Array.from({ length: 96 }, (_, index) => `const padding${index} = ${index};`),
      ];
      fs.writeFileSync(filePath, lines.join("\n"));
      const budget = 1_500;
      const text = String((await readDefinition.execute({ path: filePath }, makeContext({ executionCwd: tmpDir, outputByteBudget: budget }))).content);
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(budget);
      expect(text).toStartWith("1|export function alpha(): number {\n2|  const one = 1;\n");
      expect(text).not.toContain("ln elided");
      const last = lastShownLine(text);
      expect(text).toContain(`\n(Output limit reached at line ${last} of the requested 1-101. Use offset=${last} to continue reading.)`);
    });

    it("pages a raw read without line numbers", async () => {
      const filePath = path.join(tmpDir, "raw.txt");
      fs.writeFileSync(filePath, Array.from({ length: 50 }, (_, i) => `row ${i + 1}`).join("\n"));
      const text = String((await readDefinition.execute({ path: `${filePath}:raw` }, makeContext({ executionCwd: tmpDir, outputByteBudget: 200 }))).content);
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(200);
      expect(text).toStartWith("row 1\nrow 2\n");
      expect(text).not.toContain("|");
      expect(text).toMatch(/\nrow (\d+)\n\(Output limit reached at line \1 of the requested 1-50\. Use offset=\1 to continue reading\.\)$/u);
    });

    it("pages within the route's tool result size when the serving route states one, and within the tool-output cap otherwise", async () => {
      const filePath = path.join(tmpDir, "wire.txt");
      fs.writeFileSync(filePath, Array.from({ length: 400 }, (_, i) => `wire line ${i + 1}`).join("\n"));
      const read = (toolResultWireBytes?: number) => executePreparedTool(
        prepareToolCall({ id: "read", name: "read", input: { path: filePath } }, new Map([["read", readDefinition]]), admitEveryTool),
        makeContext({ executionCwd: tmpDir, projectRoot: tmpDir, ...(toolResultWireBytes === undefined ? {} : { toolResultWireBytes }) }),
      ).then((result) => String(result.content));
      const paged = await read(2_000);
      expect(Buffer.byteLength(paged)).toBeLessThanOrEqual(2_000);
      const last = lastShownLine(paged);
      expect(paged).toEndWith(`\n(Output limit reached at line ${last} of the requested 1-400. Use offset=${last} to continue reading.)`);
      expect(await read()).toEndWith("\n400|wire line 400");
    });

    it("shares the budget across a path list in order and does not read a member with no room", async () => {
      fs.writeFileSync(path.join(tmpDir, "a.txt"), Array.from({ length: 100 }, (_, i) => `alpha line ${i + 1}`).join("\n"));
      fs.writeFileSync(path.join(tmpDir, "b.txt"), "beta");
      const budget = 1_400;
      const text = String((await readDefinition.execute({ path: ["a.txt", "b.txt"] }, makeContext({ executionCwd: tmpDir, outputByteBudget: budget }))).content);
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(budget);
      expect(text).toStartWith("### a.txt\n1|alpha line 1\n");
      expect(text).toContain("(Output limit reached at line");
      expect(text).toEndWith("\n\n[Not read: b.txt. This call reached its output limit. Read this path in a separate call.]");
      const both = String((await readDefinition.execute({ path: ["b.txt", "b.txt"] }, makeContext({ executionCwd: tmpDir, outputByteBudget: budget }))).content);
      expect(both).toBe("### b.txt\n1|beta\n\n### b.txt\n1|beta");

      // However many paths the call names, the members it cannot read share one notice.
      const many = String((await readDefinition.execute({ path: Array.from({ length: 400 }, () => "a.txt") }, makeContext({ executionCwd: tmpDir, outputByteBudget: 30_000 }))).content);
      expect(Buffer.byteLength(many)).toBeLessThanOrEqual(30_000);
      const read = many.split("### a.txt\n").length - 1;
      expect(read).toBeGreaterThan(0);
      expect(many).toEndWith(`\n\n[${400 - read} paths not read, from a.txt: this call reached its output limit. Read them in a separate call.]`);
    });
  });

  it("read with symbol dot notation returns method", async () => {
    const filePath = path.join(tmpDir, "cls.ts");
    const tsContent = [
      "export class Calculator {",
      "  add(a: number, b: number): number {",
      "    return a + b;",
      "  }",
      "  subtract(a: number, b: number): number {",
      "    return a - b;",
      "  }",
      "}",
    ].join("\n");
    fs.writeFileSync(filePath, tsContent);

    const ctx = makeContext({ executionCwd: tmpDir });
    const result = await readDefinition.execute({ path: filePath, symbol: "Calculator.add" }, ctx);
    expect(result.outcome).toBe("ok");
    expect(result.content).toContain("[Symbol: add (method)");
    expect(result.content).toContain("a + b");
    expect(result.content).not.toContain("a - b");
  });

  it("read with nonexistent symbol falls back with available symbols", async () => {
    const filePath = path.join(tmpDir, "avail.ts");
    const tsContent = [
      "export function greet(): string {",
      '  return "Hi";',
      "}",
    ].join("\n");
    fs.writeFileSync(filePath, tsContent);

    const ctx = makeContext({ executionCwd: tmpDir });
    const result = await readDefinition.execute({ path: filePath, symbol: "nonexistent" }, ctx);
    expect(result.outcome).toBe("ok");
    expect(result.content).toContain('symbol "nonexistent" not found');
    expect(result.content).toContain("greet");
    expect(result.content).toContain("Falling back to normal read");
  });

  it("reads a symbol and reports ignoring offset and limit", async () => {
    const filePath = path.join(tmpDir, "excl.ts");
    fs.writeFileSync(filePath, "const x = 1;");

    const result = await dispatch({ path: filePath, symbol: "x", offset: 5, limit: 1 });
    expect(result.outcome).toBe("ok");
    expect(result.content).toStartWith("[Read symbol 'x'; ignored offset and limit.]");
    expect(result.content).toContain("const x = 1;");
  });

  it("read with symbol and map returns error (mutually exclusive)", async () => {
    const filePath = path.join(tmpDir, "excl2.ts");
    fs.writeFileSync(filePath, "const x = 1;");

    const ctx = makeContext({ executionCwd: tmpDir });
    const result = await readDefinition.execute({ path: filePath, symbol: "x", map: true }, ctx);
    expect(result.outcome).toBe("error");
    expect(result.content).toContain("mutually exclusive");
  });

  it("rejects a zero limit instead of silently truncating to one line", async () => {
    const filePath = path.join(tmpDir, "ranges.txt");
    const lines = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`);
    fs.writeFileSync(filePath, lines.join("\n"));

    const ctx = makeContext({ executionCwd: tmpDir });
    const result = await readDefinition.execute({ path: filePath, limit: 0 }, ctx);
    expect(result.outcome).toBe("error");
    expect(result.content).toContain("limit must be at least 1");
    expect(result.content).not.toContain("|line 1");
  });

  it("rejects a negative offset", async () => {
    const filePath = path.join(tmpDir, "negoff.txt");
    fs.writeFileSync(filePath, "a\nb\nc");

    const ctx = makeContext({ executionCwd: tmpDir });
    const result = await readDefinition.execute({ path: filePath, offset: -1 }, ctx);
    expect(result.outcome).toBe("error");
    expect(result.content).toContain("offset must be at least 0");
  });
  it("summarizes only an option-free large code read", async () => {
    const filePath = path.join(tmpDir, "summary.ts");
    const lines = [
      "export function alpha(): number {",
      "  const one = 1;",
      "  const two = 2;",
      "  return one + two;",
      "}",
      ...Array.from({ length: 96 }, (_, index) => `const padding${index} = ${index};`),
    ];
    fs.writeFileSync(filePath, lines.join("\n"));
    const ctx = makeContext({ executionCwd: tmpDir });

    const summarized = await readDefinition.execute({ path: filePath }, ctx);
    expect(summarized.outcome).toBe("ok");
    expect(summarized.content).toContain("[…3ln elided; re-read needed ranges with");

    for (const input of [
      { path: filePath, offset: 0 },
      { path: filePath, limit: 2000 },
      { path: `${filePath}:1-1000` },
      { path: `${filePath}:raw` },
    ]) {
      const explicit = await readDefinition.execute(input, makeContext({ executionCwd: tmpDir }));
      expect(explicit.content).toContain("const one = 1;");
      expect(explicit.content).not.toContain("ln elided");
    }
  });

  it("gives a workflow step the whole file of a large code read, while a chat gets the summary, under one read definition", async () => {
    const filePath = path.join(tmpDir, "large.ts");
    const lines = [
      "export function alpha(): number {",
      "  const hiddenFromChat = 1;",
      "  const two = 2;",
      "  return hiddenFromChat + two;",
      "}",
      ...Array.from({ length: 295 }, (_, index) => `const padding${index} = ${index};`),
    ];
    fs.writeFileSync(filePath, lines.join("\n"));
    const advertised: string[] = [];
    const readFor = async (purpose: AgentPurpose) => {
      const planned = await planToolExposure({ kernel: testKernelToolDeps({ purpose }), modules: NO_MODULE_RUNTIMES });
      const read = planned.tools.get("read");
      if (!read) throw new Error(`no read tool for ${purpose.kind}`);
      advertised.push(JSON.stringify({ description: read.description, inputSchema: read.inputSchema }));
      return read.execute({ path: filePath }, makeContext({ executionCwd: tmpDir }));
    };

    const step = await readFor({ kind: "workflow-agent", briefScope: { briefId: "review" }, workflowAttemptId: "review-1" });
    expect(step.content).toContain("  const hiddenFromChat = 1;");
    expect(step.content).toContain("const padding294 = 294;");
    expect(step.content).not.toContain("ln elided");
    expect(step.content).not.toContain("more line");

    const chat = await readFor({ kind: "interactive-chat" });
    expect(chat.content).toContain("ln elided");
    expect(chat.content).not.toContain("const hiddenFromChat = 1;");
    // Every agent of a chat tree shares one engine host, which fixes the tool bytes.
    expect(advertised).toHaveLength(2);
    expect(new Set(advertised).size).toBe(1);
  });

  it("falls back to plain 2000-line windows for malformed code and unsupported prose", async () => {
    const filePath = path.join(tmpDir, "broken-large.ts");
    // Short lines keep 2000 lines within the size limit of one result, so the line limit ends the window.
    const text = `${Array.from({ length: 2100 }, (_, index) => `x${index};`).join("\n")}\nexport function broken( {`;
    fs.writeFileSync(filePath, text);
    const result = String((await readDefinition.execute({ path: filePath }, makeContext({ executionCwd: tmpDir }))).content);
    expect(result).toStartWith("1|x0;\n");
    expect(result).toContain("2000|x1999;\n(101 more lines not shown. Use offset=2000 to continue reading.)");
    expect(result).not.toContain("ln elided");

    const markdownPath = path.join(tmpDir, "long.md");
    const markdown = Array.from({ length: 2101 }, (_, index) => `L${index + 1}`).join("\n");
    fs.writeFileSync(markdownPath, markdown);
    const prose = String((await readDefinition.execute({ path: markdownPath }, makeContext({ executionCwd: tmpDir }))).content);
    expect(prose).toEndWith("2000|L2000\n(101 more lines not shown. Use offset=2000 to continue reading.)");
    expect(prose).not.toContain("ln elided");
  });
});
