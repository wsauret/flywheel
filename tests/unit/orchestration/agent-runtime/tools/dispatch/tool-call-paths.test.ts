import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";

import { withMutationQueueKey } from "../../../../../../src/infra/process/locks/file-mutation-queue.js";
import { executePreparedTool, prepareToolCall, preparedToolAdmission } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-dispatch.js";
import { applyPatchDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/edit/apply-patch.js";
import { LOCAL_ENVIRONMENT } from "../../../../../../src/orchestration/agent-runtime/tools/environment/local-environment.js";
import { FileReadLedger } from "../../../../../../src/orchestration/agent-runtime/tools/files/file-read-ledger.js";
import { temporaryDirectories } from "../../../../../helpers/directories.js";
import { admitEveryTool, testBaseTools } from "../../../../../helpers/request-tool-surface.js";
import { makeContext } from "../_fixtures.js";

// Compose prepare + execute exactly as the agent loop's dispatcher does.
const runTool = (
  call: Parameters<typeof prepareToolCall>[0],
  ctx: Parameters<typeof executePreparedTool>[1],
  tools: Parameters<typeof prepareToolCall>[1],
  options?: Parameters<typeof executePreparedTool>[2],
) => executePreparedTool(prepareToolCall(call, tools, admitEveryTool), ctx, options);

function toolCall(name: string, input: { [key: string]: unknown }) {
  return { id: `test-${name}`, name, input };
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const temporaryDirectory = temporaryDirectories();

describe("the paths of a tool call", () => {
  const tools = new Map([...testBaseTools(), [applyPatchDefinition.name, applyPatchDefinition]]);

  function project(): string {
    const root = fs.realpathSync.native(temporaryDirectory("tool-call-paths-"));
    fs.mkdirSync(path.join(root, "src", "deep"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "deep", "a.txt"), "alpha\nbeta\n");
    fs.writeFileSync(path.join(root, "src", "deep", "taken\u00A0at noon.txt"), "gamma\n");
    fs.mkdirSync(path.join(root, "src", "deep", "old\u00A0notes"));
    return root;
  }

  // A call that changes a file is checked only until its handler runs: the handler opens the directory that it holds
  // for the edit, and that open is synchronous on Windows by design.
  it.each([
    ["read", { path: "src/deep/a.txt" }, "result"],
    ["read", { path: "src/deep/taken at noon.txt" }, "result"],
    ["read", { path: "deep/a.txt" }, "result"],
    ["read", { path: "src/deep/a.txt src/deep/a.txt" }, "result"],
    ["list", { path: "src/deep" }, "result"],
    ["search", { pattern: "alpha", path: "src", output_mode: "content" }, "result"],
    ["search", { pattern: "alpha", path: "src/**/*.txt" }, "result"],
    ["write", { path: "src/deep/new.txt", content: "one\n" }, "admission"],
    ["write", { path: "src/fresh folder/new\\ file.txt", content: "one\n" }, "admission"],
    ["edit", { path: "src/deep/a.txt", edits: [{ old_string: "alpha", new_string: "ALPHA" }] }, "admission"],
    ["apply_patch", { input: "*** Begin Patch\n*** Add File: src/deep/patched.txt\n+one\n*** End Patch" }, "admission"],
  ])("resolves the path of %s %j without a blocking file call up to its %s", async (name, input, end) => {
    const context = makeContext({ executionCwd: project(), readLedger: new FileReadLedger() });
    // The first call loads what a tool loads once, such as the native search addon.
    await runTool(toolCall("search", { pattern: "alpha", path: "src" }), context, tools);
    await using cleanup = new AsyncDisposableStack();
    // Spied on the real function first: the spy that replaces `realpathSync` has no `native` of its own.
    const native = cleanup.use(spyOn(fs.realpathSync, "native"));
    const blocking = (["existsSync", "statSync", "lstatSync", "readdirSync", "realpathSync"] as const).map((call) => cleanup.use(spyOn(fs, call)));
    Object.assign(fs.realpathSync, { native });
    const blockingCalls = () => [...blocking, native].flatMap((spy) => spy.mock.calls.map(([target]) => String(target)));
    let beforeHandler: string[] | undefined;

    // The gate is the dispatcher's last step before the handler, after the admission and the second canonicalization.
    const result = await runTool(toolCall(name, input), context, tools, { gate: () => { beforeHandler = blockingCalls(); return { kind: "allow" }; } });

    expect(result.outcome, String(result.content)).toBe("ok");
    expect(beforeHandler).toEqual([]);
    if (end === "result") expect(blockingCalls()).toEqual([]);
  });

  // Only a reading of a path that has a second spelling lists the folder, so the listings count the readings.
  it.each([
    ["read", { path: "src/deep/taken at noon.txt" }],
    ["list", { path: "src/deep/old notes" }],
    ["search", { pattern: "gamma", path: "src/deep/taken at noon.txt" }],
    ["write", { path: "src/deep/new file.txt", content: "one\n" }],
    ["edit", { path: "src/deep/taken at noon.txt", edits: [{ old_string: "gamma", new_string: "GAMMA" }] }],
  ])("reads the path of %s %j once, from its preparation to its result", async (name, input) => {
    const root = project();
    const context = makeContext({ executionCwd: root, readLedger: new FileReadLedger() });
    using listing = spyOn(fsPromises, "readdir");
    const prepared = prepareToolCall(toolCall(name, input), tools, admitEveryTool);
    await preparedToolAdmission(prepared, context);

    const result = await executePreparedTool(prepared, context);

    expect(result.outcome, String(result.content)).toBe("ok");
    const folder = path.join(root, "src", "deep");
    expect(listing.mock.calls.filter(([target]) => String(target) === folder)).toHaveLength(1);
  });

  // On Windows a name that ends in a space means different files to the runtime and to Win32 programs, so the case
  // runs on POSIX only.
  it.skipIf(process.platform === "win32").each([
    ["write", { path: " ", content: "one" }],
    ["edit", { path: " ", edits: [{ old_string: "a", new_string: "b" }] }],
  ])("shows the gate the target of %s %j, a file whose name is one space", async (name, input) => {
    const root = project();
    const target = path.join(root, " ");
    fs.writeFileSync(target, "a");
    const judged: string[] = [];

    await runTool(toolCall(name, input), makeContext({ executionCwd: root }), tools, { gate: ({ preparedReservedPaths }) => { judged.push(...preparedReservedPaths); return { kind: "veto", reason: "sealed" }; } });

    expect(judged).toEqual([target]);
  });

  it.each(["write", "edit"])("shows the gate where the path of %s leads when the call runs, not where it led before the call waited", async (name) => {
    const root = project();
    const alias = path.join(root, "alias");
    const linkTo = (folder: string) => {
      fs.rmSync(alias, { force: true });
      fs.symlinkSync(folder, alias, process.platform === "win32" ? "junction" : "dir");
    };
    fs.mkdirSync(path.join(root, "sealed"));
    linkTo(path.join(root, "src", "deep"));
    const context = makeContext({ executionCwd: root });
    const input = name === "write" ? { path: "alias/new.txt", content: "one" } : { path: "alias/new.txt", edits: [{ old_string: "a", new_string: "b" }] };
    const prepared = prepareToolCall(toolCall(name, input), tools, admitEveryTool);
    expect(await preparedToolAdmission(prepared, context)).toEqual({ kind: "paths", paths: [path.join(root, "src", "deep", "new.txt")] });

    // An earlier call of the same message, such as a shell command, runs while this call waits for its permit.
    linkTo(path.join(root, "sealed"));
    const judged: string[] = [];
    await executePreparedTool(prepared, context, { gate: ({ preparedReservedPaths }) => { judged.push(...preparedReservedPaths); return { kind: "veto", reason: "sealed" }; } });

    expect(judged).toEqual([path.join(root, "sealed", "new.txt")]);
  });

  it("reserves and judges the path that the agent's environment resolves, not the one of the project's computer", async () => {
    const root = project();
    const real = path.join(root, "real.txt");
    const moved = path.join(root, "moved.txt");
    // A link that only the environment holds.
    const links = new Map([[path.join(root, "link.txt"), real]]);
    const executionEnvironment = { ...LOCAL_ENVIRONMENT, mutationPath: async (target: string) => links.get(target) ?? target };
    const context = makeContext({ executionCwd: root, executionEnvironment });
    const write = (name: string) => prepareToolCall(toolCall("write", { path: name, content: "one" }), tools, admitEveryTool);
    const linked = write("link.txt");
    expect(await preparedToolAdmission(write("real.txt"), context)).toEqual({ kind: "paths", paths: [real] });
    expect(await preparedToolAdmission(linked, context)).toEqual({ kind: "paths", paths: [real] });

    links.set(path.join(root, "link.txt"), moved);
    const judged: string[] = [];
    await executePreparedTool(linked, context, { gate: ({ preparedReservedPaths }) => { judged.push(...preparedReservedPaths); return { kind: "veto", reason: "sealed" }; } });

    expect(judged).toEqual([moved]);
  });

  it("waits in the file-mutation queue under the path that it reserved, for a new file behind a linked folder", async () => {
    const root = project();
    fs.symlinkSync(path.join(root, "src"), path.join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
    const context = makeContext({ executionCwd: root });
    const prepared = prepareToolCall(toolCall("write", { path: "alias/fresh/new.txt", content: "one" }), tools, admitEveryTool);
    const target = path.join(root, "src", "fresh", "new.txt");
    expect(await preparedToolAdmission(prepared, context)).toEqual({ kind: "paths", paths: [target] });

    let written: Promise<unknown> | undefined;
    await withMutationQueueKey(target, async () => {
      written = executePreparedTool(prepared, context);
      await wait(20);
      expect(fs.existsSync(target)).toBe(false);
    });
    expect(await written).toMatchObject({ outcome: "ok" });
    expect(fs.readFileSync(target, "utf8")).toBe("one");
  });
});
