import { describe, test, expect, spyOn } from "bun:test";
import { MAX_STREAMING_TOOL_INPUT_BYTES } from "../../../../../../src/infra/substrate/output/streaming/partial-json.js";
import { RuntimeEventProjector } from "../../../../../../src/infra/substrate/output/projector/runtime-event-projector.js";
import { OutputProjector } from "../../../../../../src/infra/substrate/output/projector/output-projector.js";
import { createRuntimeEvent } from "../../../../../../src/infra/substrate/runtime-facts/runtime-event-factory.js";
import type { RuntimeEvent } from "../../../../../../src/infra/substrate/runtime-facts/runtime-event-types.js";
import { StreamingToolInputs, type StreamingInputUpdate } from "../../../../../../src/infra/substrate/output/streaming/streaming-tool-inputs.js";
import { resolveToolRowPresentation } from "../../../../../../src/infra/substrate/output/tools/tool-display-registry.js";
import { selectFileChangeBody } from "../../../../../../src/protocol/client/chat/transcript/file-change-body.js";

describe("RuntimeEventProjector streaming tool input", () => {
  function assistantEvent(content: NonNullable<Extract<RuntimeEvent, { type: "model.assistant_message.recorded" }>["data"]["message"]>["content"]): RuntimeEvent {
    return createRuntimeEvent("model.assistant_message.recorded", {
      type: "model.assistant_message.recorded",
      message: { content },
    });
  }

  function toolInputDeltaEvent(toolUseId: string, partialJson: string): RuntimeEvent {
    return createRuntimeEvent("tool.input.delta", {
      type: "tool.input.delta",
      tool_use_id: toolUseId,
      partial_json: partialJson,
    });
  }

  function toolExecutionOutputEvent(toolUseId: string, output: string): RuntimeEvent {
    return createRuntimeEvent("tool.execution_output.delta", {
      type: "tool.execution_output.delta",
      tool_use_id: toolUseId,
      output,
    });
  }

  function toolInputCompleteEvent(id: string, name: string, input: { [key: string]: unknown }): RuntimeEvent {
    return createRuntimeEvent("tool.input.completed", {
      type: "tool.input.completed",
      tool_use: { id, name, input },
    });
  }

  function toolResultEvent(toolUseId: string, details?: unknown): RuntimeEvent {
    return createRuntimeEvent("tool.result.recorded", {
      type: "tool.result.recorded",
      tool_use_id: toolUseId,
      content: [{ type: "text", text: "ok" }],
      is_error: false,
      ...(details !== undefined ? { details } : {}),
    });
  }

  test("a write streams a selectable proposal without structural upserts and retains it on interruption", () => {
    const projector = new OutputProjector({ executionCwd: "/workspace", onChange: () => {} });
    const parser = new RuntimeEventProjector(projector);

    parser.dispatch(assistantEvent([
      { type: "tool_use", id: "tc-1", name: "write", input: {} },
    ]));
    expect(projector.getBlocks()).toMatchObject([
      { kind: "tool", id: "tc-1", name: "write", status: "streaming", fileChangeKind: "create", presentation: { name: "Write", detail: "" } },
    ]);

    parser.dispatch(toolInputDeltaEvent("tc-1", '{"path":"/workspace/test.ts","content":"h'));
    const firstProposal = projector.snapshot().streamingToolText["tc-1"];
    const row = projector.getBlocks()[0];
    if (row?.kind !== "tool") throw new Error("expected a streaming write");
    expect(row).toMatchObject({ id: "tc-1", status: "streaming", fileChangeKind: "create", presentation: { name: "Write", detail: "test.ts" } });
    expect(row).not.toHaveProperty("proposedDiff");
    expect(selectFileChangeBody(row, firstProposal)).toMatchObject({
      kind: "proposed",
      proposedDiff: {
        files: [{
          path: "test.ts",
          action: "add",
          hunks: [{ lines: [{ kind: "add", text: "h", partial: true }] }],
        }],
      },
    });
    projector.drainChanges();

    parser.dispatch(toolInputDeltaEvent("tc-1", "i"));
    expect(projector.snapshot().streamingToolText["tc-1"]).toMatchObject({
      proposedDiff: {
        files: [{
          hunks: [{ lines: [{ kind: "add", text: "hi", partial: true }] }],
        }],
      },
    });
    expect(projector.getBlocks()[0]).toBe(row);
    expect(projector.drainChanges()).toEqual({ changes: [], fullResync: false, changedTools: new Set(["tc-1"]) });

    projector.apply({ type: "end-turn", timestamp: 1, finalStatus: "paused" });
    expect(projector.snapshot().streamingToolText).toEqual({});
    expect(projector.getBlocks()[0]).toMatchObject({
      status: "interrupted",
      fileChangeKind: "create",
      proposedDiff: { files: [{ path: "test.ts", action: "add" }] },
    });
  });

  test("a Bash row ignores file previews and streams execution output until its result arrives", () => {
    const projector = new OutputProjector({ executionCwd: "/workspace" });
    const parser = new RuntimeEventProjector(projector);
    parser.dispatch(assistantEvent([{ type: "tool_use", id: "bash-stream", name: "bash", input: {} }]));
    parser.dispatch(toolInputDeltaEvent("bash-stream", '{"command":"printf output'));
    parser.dispatch(createRuntimeEvent("tool.preview.check", {
      tool_use_id: "bash-stream", operation: { type: "set", advice: "Review" },
    }));
    expect(projector.snapshot().streamingToolText).toEqual({});
    parser.dispatch(toolInputDeltaEvent("bash-stream", '"}'));
    parser.dispatch(toolInputCompleteEvent("bash-stream", "bash", { command: "printf output" }));
    expect(projector.getBlocks().find(b => b.kind === "tool")).toMatchObject({ id: "bash-stream", status: "pending" });
    parser.dispatch(toolExecutionOutputEvent("bash-stream", "output"));
    expect(projector.snapshot().streamingToolText["bash-stream"]).toEqual({ content: "output" });
    expect(projector.getBlocks()).toMatchObject([{ kind: "tool", name: "bash", status: "pending" }]);
    parser.dispatch(toolResultEvent("bash-stream"));
    expect(projector.snapshot().streamingToolText).toEqual({});
  });

  test("a Bash call declares mutation from its first field, before its command streams", () => {
    const projector = new OutputProjector({ executionCwd: "/workspace" });
    const parser = new RuntimeEventProjector(projector);
    parser.dispatch(assistantEvent([{ type: "tool_use", id: "bash-edit", name: "bash", input: {} }]));
    expect(projector.getBlocks().find(b => b.kind === "tool")).not.toHaveProperty("declaresMutation");
    parser.dispatch(toolInputDeltaEvent("bash-edit", '{"mutates":true,'));
    expect(projector.getBlocks().find(b => b.kind === "tool")).toMatchObject({ id: "bash-edit", status: "streaming", declaresMutation: true });
    parser.dispatch(toolInputDeltaEvent("bash-edit", '"command":"python3 reshape.py"}'));
    parser.dispatch(toolInputCompleteEvent("bash-edit", "bash", { mutates: true, command: "python3 reshape.py" }));
    expect(projector.getBlocks().find(b => b.kind === "tool")).toMatchObject({ id: "bash-edit", status: "pending", declaresMutation: true });
  });

  test("replays a recorded edits input as a mutation row", () => {
    const projector = new OutputProjector({ executionCwd: "/workspace" });
    const parser = new RuntimeEventProjector(projector);
    parser.dispatch(assistantEvent([{ type: "tool_use", id: "old-bash", name: "bash", input: { edits: true, command: "python3 reshape.py" } }]));
    expect(projector.getBlocks().find(b => b.kind === "tool")).toMatchObject({ id: "old-bash", declaresMutation: true });
  });

  test("background output survives turn boundaries until the command settles", () => {
    const projector = new OutputProjector({ executionCwd: "/workspace" });
    const parser = new RuntimeEventProjector(projector);

    parser.dispatch(toolInputCompleteEvent("bash-background", "bash", { command: "server", background: true }));
    parser.dispatch(toolExecutionOutputEvent("bash-background", "early\n"));
    parser.dispatch(toolResultEvent("bash-background", { background: true }));

    expect(projector.snapshot().streamingToolText["bash-background"]?.content).toBe("early\n");
    expect(projector.getBlocks().find((block) => block.kind === "tool")).toMatchObject({
      status: "completed",
      background: true,
    });

    projector.apply({ type: "end-turn", timestamp: Date.now(), finalStatus: "completed" });
    expect(projector.snapshot().streamingToolText["bash-background"]?.content).toBe("early\n");
    projector.apply({ type: "begin-turn" });
    parser.dispatch(toolExecutionOutputEvent("bash-background", "subsequent\n"));
    projector.apply({ type: "end-turn", timestamp: Date.now(), finalStatus: "paused" });
    expect(projector.snapshot().streamingToolText["bash-background"]?.content).toBe("subsequent\n");
    parser.dispatch(createRuntimeEvent("tool.execution_output.recorded", { tool_use_id: "bash-background", output: "final\n" }));
    expect(projector.snapshot().streamingToolText).toEqual({});
    expect(projector.getBlocks().find((block) => block.kind === "tool")).toMatchObject({ content: "final\n" });
  });

  test("tool_input_delta decodes escapes split across provider chunks", () => {
    const projector = new OutputProjector({ executionCwd: "/workspace" });
    const parser = new RuntimeEventProjector(projector);

    parser.dispatch(assistantEvent([
      { type: "tool_use", id: "tc-split", name: "write", input: {} },
    ]));
    parser.dispatch(toolInputDeltaEvent("tc-split", '{"path":"test.ts","content":"first\\'));
    parser.dispatch(toolInputDeltaEvent("tc-split", 'nsecond \\uD83D'));
    parser.dispatch(toolInputDeltaEvent("tc-split", '\\uDE00'));

    expect(projector.snapshot().streamingToolText["tc-split"]).toMatchObject({
      proposedDiff: { files: [{ hunks: [{ lines: expect.arrayContaining([
        expect.objectContaining({ kind: "add", text: "second 😀" }),
      ]) }] }] },
    });
  });

  test("malformed or oversized provisional input does not override authoritative completion", () => {
    const prefix = '{"path":"draft.ts","content":"';
    for (const [id, invalid] of [
      ["malformed", 'visible","ignored":[1,2}'],
      ["over-bound", "x".repeat(MAX_STREAMING_TOOL_INPUT_BYTES - prefix.length + 1)],
    ] as const) {
      const projector = new OutputProjector({ executionCwd: "/workspace" });
      const parser = new RuntimeEventProjector(projector);
      parser.dispatch(assistantEvent([{ type: "tool_use", id, name: "write", input: {} }]));
      parser.dispatch(toolInputDeltaEvent(id, prefix));
      parser.dispatch(toolInputDeltaEvent(id, invalid));
      expect(projector.snapshot().streamingToolText[id]).toMatchObject({
        proposedDiff: { unavailable: id },
      });
      parser.dispatch(toolInputCompleteEvent(id, "write", { path: "test.ts", content: "authoritative body" }));
      expect(projector.getBlocks().filter(b => b.kind === "tool")).toMatchObject([
        { id, status: "pending", fileChangeKind: "create", proposedDiff: { files: [{ path: "test.ts", action: "add", hunks: [{ lines: [{ text: "authoritative body" }] }] }] } },
      ]);
    }
  });

  test("empty authoritative completion has no body after malformed provisional input", () => {
    const projector = new OutputProjector({ executionCwd: "/workspace" });
    const parser = new RuntimeEventProjector(projector);
    parser.dispatch(assistantEvent([{ type: "tool_use", id: "empty", name: "write", input: {} }]));
    parser.dispatch(toolInputDeltaEvent("empty", '{"content":"visible","ignored":[1,2}'));
    parser.dispatch(toolInputCompleteEvent("empty", "write", {}));
    expect(projector.snapshot().streamingToolText).toEqual({});
    expect(projector.getBlocks().find(b => b.kind === "tool")).not.toHaveProperty("content");
  });

  test("a write without deltas becomes a pending proposal and settles on its result", () => {
    const projector = new OutputProjector({ executionCwd: "/workspace" });
    const parser = new RuntimeEventProjector(projector);

    parser.dispatch(assistantEvent([
      { type: "tool_use", id: "tc-1", name: "write", input: {} },
    ]));

    parser.dispatch(toolInputCompleteEvent("tc-1", "write", {
      path: "/scratch/streaming-test-file.ts",
      content: "const x = 1;",
    }));

    expect(projector.getBlocks()).toMatchObject([{
      id: "tc-1", name: "write", status: "pending", presentation: { name: "Write", detail: "../scratch/streaming-test-file.ts" },
      proposedDiff: { files: [{ path: "../scratch/streaming-test-file.ts", action: "add" }] },
    }]);
    expect(projector.snapshot().streamingToolText).toEqual({});
    parser.dispatch(toolResultEvent("tc-1"));
    expect(projector.getBlocks()).toMatchObject([{ id: "tc-1", status: "completed" }]);
  });

  test("tool_input_complete re-patches detail from the full input after early materialization", () => {
    const projector = new OutputProjector({ executionCwd: "/workspace" });
    const parser = new RuntimeEventProjector(projector);

    parser.dispatch(assistantEvent([
      { type: "tool_use", id: "tc-search", name: "search", input: {} },
    ]));

    expect(projector.getBlocks()).toMatchObject([
      { id: "tc-search", status: "streaming", presentation: { name: "Search", detail: "" } },
    ]);
    parser.dispatch(toolInputDeltaEvent("tc-search", '{"pattern":"priorBlocks"'));
    expect(projector.getBlocks()).toMatchObject([
      { id: "tc-search", status: "streaming", presentation: { name: "Search", detail: '"priorBlocks"' } },
    ]);

    parser.dispatch(toolInputCompleteEvent("tc-search", "search", {
      pattern: "priorBlocks",
      path: "src/orchestration",
      output_mode: "content",
    }));

    expect(projector.getBlocks()).toMatchObject([{
      id: "tc-search", status: "pending", linkUri: expect.any(String),
      presentation: { name: "Search", detail: '"priorBlocks" in src/orchestration' },
    }]);
  });

  test.each([
    ["edits list", ['{"path":"test.ts","edits":[{"old_string":"a",', '"new_string":"b"}]}']],
    ["single-edit shape", ['{"path":"test.ts","old_string":"a",', '"new_string":"b"}']],
  ])("string edit streams both sides of its %s as a provisional diff", (_input, deltas) => {
    const projector = new OutputProjector({ executionCwd: "/workspace" });
    const parser = new RuntimeEventProjector(projector);

    parser.dispatch(assistantEvent([
      { type: "tool_use", id: "tc-edit", name: "edit", input: {} },
    ]));

    expect(projector.getBlocks()).toMatchObject([
      { id: "tc-edit", status: "streaming", presentation: { name: "Edit", detail: "" } },
    ]);
    for (const delta of deltas) parser.dispatch(toolInputDeltaEvent("tc-edit", delta));
    expect(projector.getBlocks()).toMatchObject([
      { id: "tc-edit", name: "edit", status: "streaming", presentation: { name: "Edit", detail: "test.ts" } },
    ]);

    expect(projector.snapshot().streamingToolText["tc-edit"]).toMatchObject({
      proposedDiff: {
        files: [{ path: "test.ts", action: "update", hunks: [{ lines: [
          expect.objectContaining({ kind: "remove", text: "a" }),
          expect.objectContaining({ kind: "add", text: "b" }),
        ] }] }],
      },
    });
  });

  test("immediate edit input stays pending without a raw diff or content", () => {
    const projector = new OutputProjector({ executionCwd: "/workspace" });
    const parser = new RuntimeEventProjector(projector);
    parser.dispatch(assistantEvent([{
      type: "tool_use",
      id: "edit-immediate",
      name: "edit",
      input: { path: "src/a.ts", old_string: "old", new_string: "new" },
    }]));
    expect(projector.getBlocks().find(b => b.kind === "tool")).toMatchObject({
      id: "edit-immediate",
      status: "pending",
      presentation: { name: "Edit", detail: "src/a.ts" },
    });
    expect(projector.getBlocks().find(b => b.kind === "tool")).not.toHaveProperty("diff");
    expect(projector.getBlocks().find(b => b.kind === "tool")).not.toHaveProperty("content");
  });

});

// ---------------------------------------------------------------------------
// StreamingToolInputs: rows derived from each delta
// ---------------------------------------------------------------------------
describe("StreamingToolInputs row derivation", () => {
  type StreamedRow = NonNullable<Extract<StreamingInputUpdate, { kind: "decoded" }>["row"]>;

  /** Streams a call's JSON input `deltaLength` characters at a time and
   *  returns the row after each delta that changed a presentation field. */
  function streamRows(name: string, input: { [key: string]: unknown }, deltaLength = 1, cwd = "/workspace"): StreamedRow[] {
    const inputs = new StreamingToolInputs(cwd);
    inputs.start("call", name);
    const json = JSON.stringify(input);
    const rows: StreamedRow[] = [];
    for (let at = 0; at < json.length; at += deltaLength) {
      const update = inputs.append("call", json.slice(at, at + deltaLength));
      if (update?.kind === "decoded" && update.row) rows.push(update.row);
    }
    return rows;
  }

  interface MeteredSpy {
    readonly mock: { readonly calls: readonly (readonly unknown[])[]; readonly contexts: readonly unknown[] };
    mockClear(): void;
    mockRestore(): void;
  }

  /** Far below what one delta reads when it reads the input streamed before it. */
  const DELTA_READ_BOUND = 500;
  /** An input this many times the bound fails it on any delta that reads the
   *  input streamed before it, also one that does so only at a line end. A
   *  larger input proves nothing more and pays the metering on every delta. */
  const INPUT_PER_BOUND = 12;

  interface DeltaReads {
    readonly most: number;
    readonly rows: StreamedRow[];
  }

  /** A call whose input streams: each delta answers the call's row after it. */
  interface DeltaStream {
    readonly append: (delta: string) => StreamedRow | undefined;
  }

  /** Streams a call's input into a transcript. */
  function projectorStream(name: string): DeltaStream {
    const projector = new OutputProjector({ executionCwd: "/workspace" });
    const parser = new RuntimeEventProjector(projector);
    parser.dispatch(createRuntimeEvent("model.assistant_message.recorded", {
      type: "model.assistant_message.recorded",
      message: { content: [{ type: "tool_use", id: "call", name, input: {} }] },
    }));
    return {
      append: (delta) => {
        parser.dispatch(createRuntimeEvent("tool.input.delta", { type: "tool.input.delta", tool_use_id: "call", partial_json: delta }));
        const block = projector.getBlocks().find((candidate) => candidate.kind === "tool");
        return block?.kind === "tool" ? { presentation: block.presentation } : undefined;
      },
    };
  }

  /** Streams a call's input through `StreamingToolInputs` alone. */
  function decoderStream(name: string): DeltaStream {
    const inputs = new StreamingToolInputs("/workspace");
    inputs.start("call", name);
    return {
      append: (delta) => {
        const update = inputs.append("call", delta);
        return update?.kind === "decoded" ? update.row : undefined;
      },
    };
  }

  /** Meters the characters that string and regular-expression reads touch:
   *  one per character read, and the searched text for a call that scans a
   *  string. Returns the most that one delta read while `name` streamed
   *  `input` one character per delta, and the rows. A delta that reads the
   *  input streamed before it reads more with each delta. */
  function mostReadByOneDelta(name: string, input: { [key: string]: unknown }, through: "decoder" | "transcript" = "decoder"): DeltaReads {
    const length = (value: unknown): number => typeof value === "string" ? value.length : 0;
    const offset = (value: unknown, size: number): number => {
      const at = typeof value === "number" ? value : 0;
      return at < 0 ? Math.max(0, size + at) : Math.min(at, size);
    };
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the receiver of a spied built-in method
    const meters: { readonly spy: MeteredSpy; readonly cost: (self: unknown, args: readonly unknown[]) => number }[] = [
      { spy: spyOn(String.prototype, "charAt"), cost: () => 1 },
      { spy: spyOn(String.prototype, "charCodeAt"), cost: () => 1 },
      // A slice shares the characters of the string it cuts, so it reads none.
      { spy: spyOn(String.prototype, "slice"), cost: () => 1 },
      { spy: spyOn(String.prototype, "indexOf"), cost: (self, [, from]) => length(self) - offset(from, length(self)) },
      ...(["replace", "replaceAll", "trim", "trimEnd", "search", "split", "match", "matchAll", "includes", "startsWith", "endsWith"] as const)
        .map((key) => ({ spy: spyOn(String.prototype, key), cost: (self: unknown) => length(self) })),
      { spy: spyOn(RegExp.prototype, "exec"), cost: (_self, [text]) => length(text) },
      { spy: spyOn(RegExp.prototype, "test"), cost: (_self, [text]) => length(text) },
    ];
    const read = (): number => {
      let total = 0;
      for (const { spy, cost } of meters) {
        for (const [call, args] of spy.mock.calls.entries()) total += cost(spy.mock.contexts[call], args);
        spy.mockClear();
      }
      return total;
    };
    const stream = through === "decoder" ? decoderStream(name) : projectorStream(name);
    const rows: StreamedRow[] = [];
    let most = 0;
    try {
      for (const char of JSON.stringify(input)) {
        read();
        const row = stream.append(char);
        most = Math.max(most, read());
        // A delta that read too much already fails the bound; stop before the rest reads ever more.
        if (most >= DELTA_READ_BOUND) break;
        if (row) rows.push(row);
      }
    } finally {
      for (const { spy } of meters) spy.mockRestore();
    }
    return { most, rows };
  }

  test("a bash command streamed one character per delta shows each prefix as its visible command after each delta", () => {
    const command = 'rg -n "TODO" src | head -n 5 && git status --short';
    const rows = streamRows("bash", { command });
    expect(rows.slice(0, command.length).map((row) => row.presentation.detail)).toEqual([...command].map((_, index) => command.slice(0, index + 1).trimEnd()));
    expect(rows.every((row) => row.presentation.name === "Bash")).toBe(true);
  });

  test.each([
    ["a heredoc", { command: "cat > /workspace/notes.md <<'EOF'\n# Notes\nrun ./build.sh; rg TODO\nEOF\nwc -l notes.md" }],
    ["a multi-line script with cd", { mutates: true, command: "cd /workspace/web\n./build.sh --fast\ncat /workspace/web/out.txt | head -n 3\n" }],
    ["control characters", { command: "\u001b[31mecho\u001b[0m ‎hi\r\n\u0007ls\u2028 src\t\t" }],
    ["an escape string open across a script's start", { command: "printf '\u001b]0;';./a.sh x\u0007; ls" }],
    ["scripts in and after a substitution", { command: "echo $(./x.sh) ./y.sh; ./z.sh" }],
  ])("after the last delta, a streamed bash row with %s equals the settled row", (_case, input) => {
    for (const deltaLength of [1, 64]) {
      expect(streamRows("bash", input, deltaLength).at(-1)).toEqual(resolveToolRowPresentation("bash", input, "/workspace"));
    }
  });

  test.each([
    ["a V4A patch", { input: "*** Begin Patch\n*** Update File: /workspace/src/a.ts\n@@ function a()\n-old\n+new\n*** Add File: src/b.ts\n+b\n*** End Patch" }],
    ["one file", { input: "*** Begin Patch\r\n*** Update File: src/a.ts  \r\n+x\r\n*** End Patch" }],
    ["a hashline section", { input: "@@ src/old.ts\n+x" }],
    ["an explicit path", { path: "/workspace/src/c.ts", old_string: "a", new_string: "b" }],
  ])("after the last delta, a streamed edit row with %s equals the settled row", (_case, input) => {
    for (const deltaLength of [1, 5]) {
      expect(streamRows("edit", input, deltaLength).at(-1)).toEqual(resolveToolRowPresentation("edit", input, "/workspace"));
    }
  });

  test("over a long heredoc streamed one character per delta, no delta reads the command streamed before it, in the decoder or the transcript row", () => {
    const body = Array.from({ length: 160 }, (_, line) => `line ${line} ${"x".repeat(30)}`).join("\n");
    const command = `cat > out.txt <<'EOF'\n${body}\nEOF\n./publish.sh out.txt`;
    expect(command.length).toBeGreaterThan(INPUT_PER_BOUND * DELTA_READ_BOUND);
    for (const through of ["decoder", "transcript"] as const) {
      const { most, rows } = mostReadByOneDelta("bash", { command }, through);
      // One delta that read the command streamed before it would read thousands.
      expect(most).toBeLessThan(DELTA_READ_BOUND);
      expect(rows.at(-1)).toEqual(resolveToolRowPresentation("bash", { command }, "/workspace"));
    }
  });

  test.each(["decoder", "transcript"] as const)("over a long V4A patch streamed one character per delta, no delta reads the patch streamed before it, through the %s", (through) => {
    const lines = Array.from({ length: 60 }, (_, line) => `+${String(line).padEnd(99, "z")}`);
    const input = `*** Begin Patch\n*** Update File: src/a.ts\n${lines.join("\n")}\n*** End Patch`;
    expect(input.length).toBeGreaterThan(INPUT_PER_BOUND * DELTA_READ_BOUND);
    const { most, rows } = mostReadByOneDelta("edit", { input }, through);
    expect(most).toBeLessThan(DELTA_READ_BOUND);
    expect(rows.at(-1)).toEqual({ presentation: { name: "Edit", detail: "src/a.ts" } });
  });
});
