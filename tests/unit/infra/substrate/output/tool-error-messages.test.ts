import { describe, expect, test } from "bun:test";
import { extractErrorText, formatAgentFailureDisplay, launderToolError } from "../../../../../src/infra/substrate/output/output-formatter.js";
import { formatToolInputProblems } from "../../../../../src/orchestration/agent-runtime/tools/input/validate-input.js";

describe("launderToolError", () => {
  test.each([
    "Replacement would put memory at 1,568/1,500 chars - over the limit by 68 chars. Remove stale entries.",
    "After applying all 2 operations, memory would be at 1,568/1,500 chars - over the limit by 68 chars. Remove more entries.",
  ])("curates memory capacity failures without exposing the recovery envelope: %s", (error) => {
    expect(launderToolError(JSON.stringify({ success: false, error, current_entries: ["Private memory."] })))
      .toBe("Memory update exceeds the limit by 68 characters");
  });

  test("extracts the error from a JSON tool result before curating it", () => {
    expect(launderToolError(JSON.stringify({ success: false, error: "old_text cannot be empty." })))
      .toBe("Old_text cannot be empty");
  });

  test.each(['{"error":', '{"error":42}', '{"error":""}'])("does not show an unreadable error envelope: %s", (raw) => {
    expect(launderToolError(raw)).toBe("Tool failed");
  });

  test("InputValidationError is extracted without a redundant verb prefix", () => {
    const raw = "<tool_use_error>InputValidationError: missing file_path</tool_use_error>";
    expect(launderToolError(raw)).toBe("Invalid input: missing file_path");
  });

  test("a refused tool input states its first problem", () => {
    const refusal = "memory failed due to the following issue:\nThe parameter `action` is expected as one of \"add\" and \"replace\"\nThe tool was not executed. Correct the input.";
    expect(launderToolError(refusal)).toStartWith("Invalid input: The parameter `action` is expected as one of");
  });

  test("generic tool_use_error is surfaced as the bare cause", () => {
    const raw = "<tool_use_error>File not found: /tmp/foo.ts</tool_use_error>";
    expect(launderToolError(raw)).toBe("File not found: /tmp/foo.ts");
  });

  test("no-such-tool error extracts the tool name", () => {
    const raw = "Error: No such tool available: FooTool";
    expect(launderToolError(raw)).toBe("Tool not available: FooTool");
  });

  test("sensitive file edit is rejected with path", () => {
    const raw = "Claude requested permissions to edit /Users/me/.zshrc which is a sensitive file.";
    expect(launderToolError(raw)).toBe("Edit rejected: /Users/me/.zshrc is a protected file");
  });

  test("sensitive file write is rejected with path", () => {
    const raw = "Claude requested permissions to write to /Users/me/.bashrc which is a sensitive file.";
    expect(launderToolError(raw)).toBe("Write rejected: /Users/me/.bashrc is a protected file");
  });

  test("sensitive file read is rejected with path", () => {
    const raw = "Claude requested permissions to read from /Users/me/.ssh/id_rsa which is a sensitive file.";
    expect(launderToolError(raw)).toBe("Read rejected: /Users/me/.ssh/id_rsa is a protected file");
  });

  test("empty error falls back to a bare 'Failed'", () => {
    expect(launderToolError("")).toBe("Failed");
    expect(launderToolError("   \n  ")).toBe("Failed");
  });

  test("read failure surfaces the concise cause, dropping the verb, path lead and syscall tail", () => {
    const raw =
      "Failed to read 'src/tui/adapters/output-formatter.ts': ENOENT: no such file or directory, open '/Users/me/flywheel/src/tui/adapters/output-formatter.ts'. Common causes: file does not exist, permission denied, or the path points at a directory.";
    expect(launderToolError(raw)).toBe("No such file or directory");
  });

  test("peels stacked edit-rejection leads and trailing parenthetical, leaving the bare cause", () => {
    const raw =
      "Edit failed: Edit rejected: 6 anchors do not match the current file (marked *).\nThe edit was NOT applied, please use the updated file content shown below, and issue another edit tool-call.";
    expect(launderToolError(raw)).toBe("6 anchors do not match the current file");
  });

  test("search path-not-found drops the trailing resolved-path parenthetical", () => {
    const raw =
      "search path 'src/foo' does not exist (resolved to /Users/me/proj/src/foo). Check the directory name and retry; the project root is /Users/me/proj.";
    expect(launderToolError(raw)).toBe("Search path 'src/foo' does not exist");
  });

  test("unknown tool surfaces just the tool name, dropping the troubleshooting tail", () => {
    const raw =
      "Unknown tool 'write' — this tool is not registered in the current session. Available tools: bash, read, list. Either you misspelled the tool name or the tool is not loaded.";
    expect(launderToolError(raw)).toBe("Unknown tool 'write'");
  });

  // PI-INTERACTION-148
  test.each([
    ["Note: the text value of `open` was read as a list.\nNote: tool 'Web' was read as 'web'.\nEdit failed: 6 anchors do not match.", "6 anchors do not match"],
    ["[Path 'a.ts' does not exist in the execution directory; using '/p/a.ts' under the project root instead.]\nFailed to read '/p/a.ts': EACCES: permission denied, open '/p/a.ts'.", "Permission denied"],
    ["Note: `operations` was read as a list.\n" + JSON.stringify({ success: false, error: "old_text cannot be empty." }), "Old_text cannot be empty"],
    ["[Errno 2] No such file or directory", "[Errno 2] No such file or directory"],
    ["Note: the server is offline.", "Note: the server is offline"],
  ])("states the failure, never how the call was read: %s", (raw, shown) => {
    expect(launderToolError(raw)).toBe(shown);
  });

  test("keeps only the reason of a failed web operation, because its row names the page", () => {
    expect(launderToolError("Could not open https://bun.com/blog/release-notes/bun-v1.5.0: page not found (404).\nCould not open search9: the page is not accessible.")).toBe("Page not found");
    expect(launderToolError('Could not search for "what is bun? note: fast": Exa returned 500.')).toBe("Exa returned 500");
    expect(launderToolError("Could not reach the server: connection refused")).toBe("Could not reach the server: connection refused");
  });

  // PI-INTERACTION-224
  test.each([
    ["Failed to find expected lines in /Users/me/Documents/GitHub/project/src/orchestration/a.ts:\nconst a = 1\nActual file lines near the expected location:\n1|const b = 1", "Failed to find expected lines in a.ts"],
    ["Failed to find expected lines in src/orchestration/agent-runtime/tools/edit/write.ts:\nconst a = 1", "Failed to find expected lines in write.ts"],
    ["Failed to find expected lines in src/a.ts:\nconst a = 1", "Failed to find expected lines in src/a.ts"],
    ["write refused: /Users/me/Documents/GitHub/project/src/a.ts already exists, and this run has no verified version of it: no read tool read.", "Write refused: a.ts already exists, and this run has no ver…"],
    ["write refused: C:\\Users\\me\\Documents\\GitHub\\project\\a.ts differs from the version that this run last read or wrote.", "Write refused: a.ts differs from the version that this run …"],
    ["Failed to find context 'def main' in C:\\Users\\me\\Documents\\GitHub\\project\\a.ts", "Failed to find context 'def main' in a.ts"],
    ["Could not list /Users/me/Documents/GitHub/project/src/orchestration/ in the project", "Could not list orchestration/ in the project"],
    ["The server allows neither read/write access nor https://example.com/a/b.html for this account", "The server allows neither read/write access nor https://exa…"],
  ])("states the reason of a failed file change before the directories of its file: %s", (raw, shown) => {
    expect(launderToolError(raw)).toBe(shown);
  });

  test("caps an overlong handoff rejection at 60 characters", () => {
    const raw = "Your `summary` value contains an embedded tag (`</invoke>`), which means the entire handoff collapsed into a single argument.";
    expect(launderToolError(raw)).toBe("Your `summary` value contains an embedded tag (`</invoke>`)…");
  });
});

describe("formatAgentFailureDisplay", () => {
  test("keeps the provider reason without the instructions to the parent agent", () => {
    const cause = "Subagent 'explorer' (Read logs) failed: Model request failed: OpenAI Request validation failed: 400 The log is not readable.";
    expect(formatAgentFailureDisplay(cause + " The attempt failed; resume the child if its work is still needed.\n\nRecent calls: read")).toEqual(formatAgentFailureDisplay(cause));
  });
  test("preserves complete validation details without headline truncation", () => {
    const problem = "Parameter `kind` must be one of: dispatch, steer, resume, retry";
    const failure = formatAgentFailureDisplay(formatToolInputProblems("subagent", [problem]));

    expect(failure.message).toBe(`Invalid input: ${problem}`);
  });

  test("classifies a provider failure that follows a note about the input", () => {
    const failure = "Subagent 'explorer' failed: Authentication failed: the OpenAI API key was rejected.";
    expect(formatAgentFailureDisplay(`Note: the text value of \`fork\` was read as a boolean.\n${failure}`)).toEqual(formatAgentFailureDisplay(failure));
  });
});

describe("extractErrorText", () => {
  test("returns undefined for array without text items", () => {
    const content = [{ type: "image" as const, mediaType: "image/png", data: "abc" }];
    expect(extractErrorText(content)).toBeUndefined();
  });

  test("extracts first text item from mixed array", () => {
    const content = [
      { type: "image" as const, mediaType: "image/png", data: "abc" },
      { type: "text" as const, text: "\u001b[31mfound it\u001b[0m" },
      { type: "text" as const, text: "not the first" },
    ];
    expect(extractErrorText(content)).toBe("found it");
  });

  // Dispatch leads a result that has several parts with its notes as a part of their own.
  test("passes over a part that only notes how the input was read", () => {
    const note = { type: "text" as const, text: "Note: the text value of `ids` was read as a list." };
    expect(extractErrorText([note, { type: "text", text: "Server refused the query." }])).toBe("Server refused the query.");
    expect(extractErrorText([note])).toBe(note.text);
  });
});
