/** What a plain `bash` command is credited for in Git AI, through the dispatcher, with a shell that a fake launch stands for. */

import { beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { createGitAiAttributionService } from "../../../../../../src/orchestration/agent-runtime/git-ai-attribution-service.js";
import { createBashDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/bash/bash.js";
import { loadBashParser } from "../../../../../../src/orchestration/agent-runtime/tools/bash/policy/bash-parser.js";
import type { RuntimeToolInput, ToolAttributionIdentity } from "../../../../../../src/orchestration/agent-runtime/tools/types.js";
import { temporaryDirectories, projectFolders } from "../../../../../helpers/directories.js";
import { recordingAttribution } from "../../../../../helpers/git-ai-attribution.js";
import { ownedCommandResult } from "../../../../../helpers/owned-command-fake.js";
import { capabilityAccessHolding, makeContext } from "../_fixtures.js";
import { bashExecution, dispatchTool, makeMockOps, makeMockOwnedProcess, ownedSpawnProbe } from "./_bash-fixtures.js";

import { repositoryCommands } from "../../../../../../src/orchestration/agent-runtime/tools/bash/bash-write-credit.js";
import { interceptBashCommand, type ResolvedShellCommands } from "../../../../../../src/orchestration/agent-runtime/tools/bash/policy/bash-command-policy.js";

it("observes literal Git placement independently of the commit message and redirections", async () => {
  async function commands(command: string, cwd?: string) {
    let resolved: ResolvedShellCommands | undefined;
    await interceptBashCommand(command, { ...(cwd === undefined ? {} : { placement: { cwd, env: {} } }), onResolved: parsed => { resolved = parsed; } });
    return repositoryCommands(command, resolved);
  }
  for (const message of ['-m "$msg"', '-m "$(cat <<EOF\nbody\nEOF\n)"', '-F - <<EOF\nbody\nEOF', '-m "title\nbody"']) {
    expect((await commands(`git -C ../wt commit ${message}`))[0]?.slice(0, 3)).toEqual(["-C", "../wt", "commit"]);
  }
  expect(await commands('git -C "$dir" commit -m change')).toEqual([["-C", "", "commit"]]);
  expect(await commands("git worktree add -b task ../wt 2>&1")).toEqual([["worktree", "add", "-b", "task", "../wt"]]);
  // Only a command that can change a checkout or a remote is observed, wherever it runs.
  expect(await commands('git -C "$dir" log && git -C "$dir" status && git -C ../wt diff')).toEqual([]);
  expect(await commands('git -C ../wt restore . && git -C ../wt push -q origin "$branch"')).toEqual([["-C", "../wt", "restore"], ["-C", "../wt", "push", "-q", "origin", ""]]);

  const root = fs.realpathSync(os.tmpdir());
  expect(await commands('W=wt; for n in a b; do git -C "$W" worktree add -b "task-$n" "../$n"; done', root)).toEqual(["a", "b"].map(name =>
    ["-C", root, "-C", "wt", "worktree", "add", "-b", `task-${name}`, `../${name}`]));
  // The directory may be missing when the command starts, so the commit can run in both places.
  expect(await commands("cd not-there; git commit -m change", root)).toEqual([path.join(root, "not-there"), root].map(cwd => ["-C", cwd, "commit"]));
  expect(await commands("cd $(mktemp -d); git commit -m change", root)).toEqual([["-C", "", "commit"]]);
  // A command that does not parse still says which Git commands it holds, and no other word does.
  expect(await commands('git commit -m "push" && git push && (')).toEqual([["-C", "", "commit"], ["-C", "", "push", ""]]);
});
beforeAll(async () => {
  await loadBashParser();
});

describe("Git AI credit of a plain bash command", () => {
  const directory = temporaryDirectories();

  function project(files: { readonly [name: string]: string }) {
    const root = fs.realpathSync(directory("bash-credit-"));
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, name), text);
    return root;
  }

  /** Dispatches `input` in `root` with a launch that does `effect` in place of the shell. */
  function run(root: string, input: RuntimeToolInput, effect: () => void, attributionIdentity?: ToolAttributionIdentity, signal?: AbortSignal) {
    const spawn = ownedSpawnProbe(() => { effect(); return makeMockOwnedProcess(); });
    return dispatchTool(createBashDefinition({ ...bashExecution(), operations: makeMockOps(), postExitDrainGraceMs: 0, executionOutputThrottleMs: 0 }), input, makeContext({
      executionCwd: root, ...projectFolders(root), spawnOwned: spawn.spawnOwned, capabilityAccess: capabilityAccessHolding(["background-commands"]), ...(attributionIdentity ? { attributionIdentity } : {}),
    }), signal);
  }

  const script = "python3 - <<'EOF'\nfrom pathlib import Path\np = Path('kept.txt')\np.write_text(p.read_text().upper())\nEOF";

  it.each([
    ["a heredoc to a new file", "cat > new.txt <<'EOF'\nmade\nEOF", "new.txt", "", "made\n"],
    ["an in-place edit", "sed -i 's/one/two/' kept.txt", "kept.txt", "one\n", "two\n"],
    ["an inline script that rewrites a file it names", script, "kept.txt", "one\n", "ONE\n"],
    ["a removal", "rm kept.txt", "kept.txt", "one\n", ""],
  ])("credits %s with the exact text before and after", async (_name, command, file, beforeContent, afterContent) => {
    const root = project({ "kept.txt": "one\n", "other.txt": "other\n" });
    const { identity, offered } = recordingAttribution();
    const target = path.join(root, file);
    const result = await run(root, { command }, () => {
      if (afterContent === "") fs.rmSync(target);
      else fs.writeFileSync(target, afterContent);
      // The command does not name this file, so its change belongs to someone else.
      fs.writeFileSync(path.join(root, "other.txt"), "saved by the person\n");
    }, identity);

    expect(result.outcome).toBe("ok");
    expect(offered).toEqual([{ identity, files: [{ path: target, beforeContent, afterContent }] }]);
  });

  it("credits a file outside the project that an inline script names", async () => {
    const root = project({});
    const outside = path.join(project({ "a.txt": "one\n" }), "a.txt");
    const { identity, offered } = recordingAttribution();
    await run(root, { command: `bun -e 'await Bun.write("${outside.replaceAll("\\", "/")}", "two\\n")'` }, () => { fs.writeFileSync(outside, "two\n"); }, identity);
    expect(offered.flatMap(({ files }) => files)).toEqual([{ path: outside, beforeContent: "one\n", afterContent: "two\n" }]);
  });

  it.each([
    ["that Git rewrites", { command: "git checkout main -- kept.txt" }, true],
    ["while the setting is off", { command: "sed -i 's/one/two/' kept.txt" }, false],
  ])("gives no credit for a file %s", async (_name, input, attributed) => {
    const root = project({ "kept.txt": "one\n" });
    const { identity, offered } = recordingAttribution();
    let launched = false;
    await run(root, input, () => { launched = true; fs.writeFileSync(path.join(root, "kept.txt"), "two\n"); }, attributed ? identity : undefined);
    expect(launched).toBe(true);
    expect(offered).toEqual([]);
  });

  it("starts a commit after the report of the earlier edit, no commit that is interrupted while it waits, and a read-only Git command without a wait", async () => {
    const root = project({ "kept.txt": "one\n" });
    fs.mkdirSync(path.join(root, ".git"));
    const order: string[] = [];
    const reporting = Promise.withResolvers<void>();
    const service = createGitAiAttributionService({
      resolveExecutable: () => "git-ai",
      runDaemonizingCommand: async () => { order.push("service"); return 0; },
      runOwnedCommand: async (_command, options) => { await reporting.promise; order.push(JSON.parse(options?.stdin ?? "null").type); return ownedCommandResult(); },
    });
    const identity: ToolAttributionIdentity = { service, model: "model-1", conversationId: "conversation-1" };
    try {
      service.direct({ identity, files: [{ path: path.join(root, "kept.txt"), beforeContent: "", afterContent: "one\n" }] });
      await run(root, { command: "git status --short && git log -1" }, () => { order.push("read"); }, identity);
      const commit = run(root, { command: "git add -A && git -c core.pager=cat commit -m change" }, () => { order.push("commit"); }, identity);
      const interrupt = new AbortController();
      const interrupted = run(root, { command: "git commit -m stopped", background: true }, () => { order.push("interrupted commit"); }, identity, interrupt.signal);
      await Bun.sleep(20);
      interrupt.abort();
      expect((await interrupted).outcome).toBe("interrupted");
      reporting.resolve();
      expect((await commit).outcome).toBe("ok");
    } finally {
      reporting.resolve();
      await service.dispose();
    }
    expect(order).toEqual(["service", "read", "human", "ai_agent", "commit"]);
  });
});
