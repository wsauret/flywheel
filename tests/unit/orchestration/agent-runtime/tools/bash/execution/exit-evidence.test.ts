/** What a settled command's result adds to its exit code, over the status that
 *  its script recorded. The integration tier proves what Bash records. */

import { describe, expect, it } from "bun:test";
import { readdirSync } from "node:fs";

import { createBashDefinition, parseBashResultDetails } from "../../../../../../../src/orchestration/agent-runtime/tools/bash/bash.js";
import { exitStatusPath } from "../../../../../../../src/orchestration/agent-runtime/tools/bash/bash-script.js";
import { createBackgroundWorkRegistry } from "../../../../../../../src/orchestration/session/control/background-work/background-work.js";
import { backgroundLogPath } from "../../../../../../helpers/background-log-path.js";
import { temporaryDirectories } from "../../../../../../helpers/directories.js";
import { capabilityAccessHolding, makeContext } from "../../_fixtures.js";
import { bashExecution, dispatchTool, makeMockOps, makeMockOwnedProcess, ownedSpawnProbe, type OwnedExit } from "../_bash-fixtures.js";

const temporaryDirectory = temporaryDirectories();

interface Run {
  readonly code: number;
  /** What the script's EXIT trap wrote; absent when it wrote nothing. */
  readonly recorded?: string;
  readonly output?: string;
  readonly platform?: NodeJS.Platform;
}

function shell({ code, recorded, output = "text\n", platform = "linux" }: Run, enqueueNotification: (text: string) => void = () => {}) {
  const scratchDir = temporaryDirectory("exit-evidence-");
  const def = createBashDefinition({
    ...bashExecution(createBackgroundWorkRegistry({ kind: "chat", enqueueNotification })),
    platform,
    writeGuard: false,
    operations: makeMockOps({
      async writeScript(_path, content) {
        const log = backgroundLogPath(content);
        if (!log) throw new Error("the script names its log");
        await Bun.write(log, output);
        if (recorded !== undefined) await Bun.write(exitStatusPath(log), recorded);
        return content.length;
      },
    }),
  });
  const exited = Promise.resolve<OwnedExit>({ code, signal: null, statusOf: "payload", ownership: "surrendered" });
  const context = makeContext({
    executionCwd: "/scratch", scratchDir, toolUseId: "toolu_evidence", capabilityAccess: capabilityAccessHolding(["background-commands"]),
    spawnOwned: ownedSpawnProbe(() => makeMockOwnedProcess({ exited })).spawnOwned,
  });
  return { def, context, scratchDir };
}

async function settle(command: string, run: Run) {
  const { def, context, scratchDir } = shell(run);
  const result = await dispatchTool(def, { command }, context);
  return { content: String(result.content), ...parseBashResultDetails(result.details), files: readdirSync(scratchDir).filter((name) => name.startsWith("flywheel-agent-")) };
}

const hidden = (codes: string) => `[${codes.includes(" and ") ? "Earlier commands" : "An earlier command"} of the last pipeline failed with exit code${codes.includes(" and ") ? "s" : ""} ${codes}. Exit code 0 is from its last command.]`;

describe("a failure that a pipeline hides", () => {
  it.each([
    ["sh -c 'exit 3' | tail -1", "0 3 0 ", "3"],
    ["a | b | c | tail", "0 4 0 5 0 ", "4 and 5"],
    ["cd x && bun test 2>&1 | tail -5", "0 1 0 ", "1"],
    ["python3 - <<'EOF' | tail -5\nraise SystemExit(1)\nEOF", "0 1 0 ", "1"],
    ["cat missing | rg x | head", "0 1 1 0 ", "1"],
    ["rg '(' file | head", "0 2 0 ", "2"],
    ["diff missing b | head", "0 2 0 ", "2"],
    // The last pipeline is not the last statement, so its programs are unknown.
    ["if true; then make | tail; fi", "0 2 0 ", "2"],
  ])("names the exit code of an earlier stage: %s", async (command, recorded, codes) => {
    const { content, files, hiddenFailure } = await settle(command, { code: 0, recorded });
    expect(content).toBe(`text\n${hidden(codes)}\n[exit code: 0]`);
    expect(hiddenFailure).toBe(true);
    expect(files).toEqual([]);
  });

  it.each([
    ["yes | head -1", "0 141 0 "],
    ["rg nothing file | head", "0 1 0 "],
    ["cd x && timeout 5 git -C y grep nothing | sort", "0 1 0 "],
    ["fd . | xargs grep nothing | head", "0 0 123 0 "],
    ["diff a b | head", "0 1 0 "],
    ["cmp a b | head", "0 1 0 "],
    ["if true; then diff a b | head; fi", "0 1 0 "],
    ["false | true || rg x | head", "0 1 0 "],
    ["false; echo done", "0 0 "],
    ["false | true", undefined],
    ["false | true", ""],
    ["false | true", "0 3"],
    ["false | true", "0 three 0 "],
  ])("adds no line: %s, recorded %p", async (command, recorded) => {
    const { content, hiddenFailure } = await settle(command, { code: 0, ...(recorded === undefined ? {} : { recorded }) });
    expect(hiddenFailure).toBeUndefined();
    expect(content).toBe("text\n[exit code: 0]");
  });

  it("shows the line to a script, and in the completion of a background command and of a watch that no policy parsed", async () => {
    const recorded = "0 1 0 ";
    const foreground = shell({ code: 0, recorded });
    const result = await foreground.def.execute({ command: "bun test | tail -5" }, foreground.context);
    expect(JSON.parse(String(foreground.def.codeModeOutput?.encode(result).content))).toMatchObject({ output: `text\n${hidden("1")}`, exit_code: 0 });

    const completion = async (mode: "background" | "watch"): Promise<string> => {
      const ended = Promise.withResolvers<string>();
      const { def, context } = shell({ code: 0, recorded }, (text) => { if (!text.includes("<watch_event>")) ended.resolve(text); });
      await def.execute({ command: "bun test | tail -5", [mode]: true }, context);
      return ended.promise;
    };
    expect(await completion("background")).toContain(`: bun test | tail -5\n${hidden("1")}\n`);
    expect(await completion("watch")).toMatch(/The watched command exited with code 0 after .*failed with exit code 1\. Exit code 0 is from its last command\.\]/);
  });
});

describe("a search that found nothing", () => {
  const marks = async (command: string, run: Partial<Run> = {}) => (await settle(command, { code: 1, ...run })).noMatch === true;

  it.each([
    "rg nothing src",
    "cat missing | grep -c nothing 2>/dev/null",
    "cd x; FOO=1 timeout 5 /usr/bin/egrep nothing file 2>&1",
    "git --no-pager grep nothing",
  ])("marks %s", async (command) => {
    expect(await marks(command)).toBe(true);
  });

  it.each([
    "cd x && rg y",
    "cd x && echo a 2>&1 | rg y",
    "rg y || false",
    "! rg y",
    "! rg y | rg z",
    "set -euo pipefail\nmake\nrg y",
    "set -o errexit; rg y",
    "test -f x || exit 1; rg y",
    "rg y <<'EOF' && make\ny\nEOF",
    "if true; then rg y; fi",
    "rg y | sort",
    "command -v rg",
    "git diff --exit-code",
    "diff a b",
  ])("does not mark %s, whose exit code something else can set", async (command) => {
    expect(await marks(command)).toBe(false);
  });

  it("marks no other exit code", async () => {
    expect(await marks("rg '('", { code: 2 })).toBe(false);
    expect(await marks("rg y", { code: 0 })).toBe(false);
  });

  it("marks a search whose wrapper or redirection can fail with the same code only when nothing was printed", async () => {
    for (const command of ["fd . | xargs rg y", "sudo grep y file", "rg y > out.txt", "rg y < in.txt"]) {
      expect(await marks(command)).toBe(false);
      expect(await marks(command, { output: "" })).toBe(true);
    }
    expect(await marks("fd . | xargs rg y", { code: 123, output: "" })).toBe(true);
    // PowerShell exits with 1 when it cannot find the program, and says so.
    expect(await marks("rg y", { platform: "win32" })).toBe(false);
    expect(await marks("rg y", { platform: "win32", output: "" })).toBe(true);
  });
});
