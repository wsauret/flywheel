import { expect, test } from "bun:test";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { runAgentLoop } from "../../../../../src/orchestration/agent-runtime/loop/agent-loop.js";
import { worktreeReminder } from "../../../../../src/orchestration/agent-runtime/loop/nudges/worktree-reminder.js";
import { createCreatedWorktrees } from "../../../../../src/orchestration/agent-runtime/tools/bash/git/created-worktrees.js";
import type { OwnedCommandRunner } from "../../../../../src/infra/owned-command.js";
import { createBackgroundExecutionOwner } from "../../../../../src/orchestration/agent-runtime/background-execution/background-execution-owner.js";
import { createBackgroundWorkRegistry } from "../../../../../src/orchestration/session/control/background-work/background-work.js";
import type { RuntimeTool } from "../../../../../src/orchestration/agent-runtime/tools/types.js";
import { stableSystemPrompt } from "../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import { RequestToolMap } from "../../../../helpers/request-tool-surface.js";
import { temporaryDirectories, projectFolders } from "../../../../helpers/directories.js";
import { makeCaptureClient } from "./_loop-fixtures.js";
import { ownedSpawnProbe } from "../tools/bash/_bash-fixtures.js";

const temporary = temporaryDirectories();
const loopIdentity = { userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"), providerSessionKey: "worktree-reminder", promptCacheKey: "worktree-reminder", artifactScopeId: "worktree-reminder", retrievalSessionId: "worktree-reminder" };

/** A repository in which `add` registers one linked worktree as Git writes its metadata, so no Git process runs. */
function repositoryWithWorktree(name = "wt", base = realpathSync(temporary("worktree-reminder-"))) {
  const project = join(base, "project");
  const metadata = join(project, ".git", "worktrees", name);
  const worktree = join(base, name);
  mkdirSync(join(project, ".git"), { recursive: true });
  const add = () => {
    mkdirSync(metadata, { recursive: true });
    mkdirSync(worktree);
    writeFileSync(join(metadata, "gitdir"), join(worktree, ".git"));
    writeFileSync(join(metadata, "commondir"), "../..");
    writeFileSync(join(worktree, ".git"), `gitdir: ${metadata}\n`);
  };
  return { base, project, worktree, add, remove: () => { rmSync(worktree, { recursive: true, force: true }); rmSync(metadata, { recursive: true, force: true }); } };
}

const end = { events: [{ kind: "text_delta" as const, text: "Done.", blockKey: "text" }, { kind: "done" as const, stopReason: "end_turn" as const }] };

async function run(options: { readonly record: boolean; readonly removeBeforeEnd: boolean; readonly moveInto?: boolean }) {
  const { project, worktree, add: addWorktree, remove } = repositoryWithWorktree();
  const { client, capturedMessages } = makeCaptureClient([
    { events: [{ kind: "tool_use", toolCall: { id: "tc_1", name: "add", input: {} } }, { kind: "done", stopReason: "tool_use" }] },
    end, end, end,
  ]);
  let turnEnds = 0;
  const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} });
  const background = createBackgroundExecutionOwner(registry);
  let executionCwd = "/scratch";
  const git = ownedSpawnProbe();
  // Stands in for a bash call of `git worktree add`, which the shell watches the same way; without the record, another session adds it.
  const add: RuntimeTool = { name: "add", action: "shell_exec", description: "adds a worktree", inputSchema: { type: "object" }, isConcurrencySafe: true, execute: async () => {
    const exited = options.record ? background.shell.worktrees.track("git worktree add ../wt", project) : undefined;
    addWorktree();
    exited?.();
    if (options.removeBeforeEnd) remove();
    // Stands in for a later change_directory into the new worktree.
    if (options.moveInto) executionCwd = join(worktree, "src");
    return { content: "Preparing worktree", outcome: "ok" };
  } };
  const result = await runAgentLoop({
    client, tools: new RequestToolMap([[add.name, add]]), systemPrompt: stableSystemPrompt("test"), instruction: "check in a worktree",
    executionCwd: "/scratch", currentExecutionCwd: () => executionCwd, ...loopIdentity, completeOnIdle: {}, persistence: { history: { append: () => {} } }, seed: { kind: "fresh" },
    background, launcher: { ...git, adoptOwned: async () => ({ kind: "refused" as const }), open: () => { throw new Error("the loop opens no scope"); }, close: async () => ({ settled: true }) }, inputSource: { drainPending: () => null }, onEvent: () => {}, lifecycle: { onTurnEnded: () => { turnEnds++; } },
  });
  await background.close();
  const reminders = capturedMessages.flat().filter((message) => message.kind === "user" && typeof message.content === "string" && message.content.startsWith("[worktree reminder]"));
  return { result, requests: capturedMessages.length, turnEnds, worktree, project, worktrees: background.shell.worktrees, gitChecks: git.launches, reminders: [...new Set(reminders.map((message) => message.content))] };
}

test("a turn that ends over a worktree its commands created gets one reminder naming it, inside that turn", async () => {
  const kept = await run({ record: true, removeBeforeEnd: false });
  expect(kept.result.kind).toBe("completed");
  expect(kept.requests).toBe(3);
  // The reminded request settles the same input inside its logical turn.
  expect(kept.turnEnds).toBe(1);
  expect(kept.reminders).toHaveLength(1);
  expect(kept.reminders[0]).toContain(`- ${kept.worktree}`);
  // Nobody waits for the Git checks behind the reminder, so they run below the service (ARCH-RUNTIME-021).
  expect(kept.gitChecks.length).toBeGreaterThan(0);
  expect(kept.gitChecks.every(({ priority }) => priority === "background")).toBe(true);
});

test("no reminder names a created worktree that was removed, or a worktree that the session did not create", async () => {
  for (const options of [{ record: true, removeBeforeEnd: true }, { record: false, removeBeforeEnd: false }]) {
    const { result, requests, reminders } = await run(options);
    expect(result.kind).toBe("completed");
    expect(requests).toBe(2);
    expect(reminders).toEqual([]);
  }
});

test("no reminder names the worktree that the chat runs in, and one names it once the chat moves out", async () => {
  const inside = await run({ record: true, removeBeforeEnd: false, moveInto: true });
  expect(inside.result.kind).toBe("completed");
  expect(inside.requests).toBe(2);
  expect(inside.reminders).toEqual([]);
  expect(worktreeReminder(inside.worktrees, inside.project, "worktree-reminder")).toContain(`- ${inside.worktree}`);
});

/** Git that answers the published check by `published`, and records each command it runs. */
function fakeGit(published: () => boolean) {
  const commands: string[] = [];
  const runGit: OwnedCommandRunner = async (command) => {
    commands.push(command.join(" "));
    const stdout = command.includes("rev-list") ? (published() ? "0\n" : "1\n") : (published() ? "" : "?? new.txt\n");
    return { exitCode: 0, stdoutBytes: new Uint8Array(), stdout, stderr: "", timedOut: false };
  };
  return { runGit, commands };
}

/** A record of one created worktree, with Git that finds it published while `state.published` holds. */
function recordedWorktree() {
  const { project, worktree, add } = repositoryWithWorktree();
  const worktrees = createCreatedWorktrees();
  const exited = worktrees.track("git worktree add ../wt", project);
  add();
  exited?.();
  const state = { published: false };
  const git = fakeGit(() => state.published);
  const remind = async (executionCwd: string) => {
    await worktrees.refresh(git.runGit);
    return worktreeReminder(worktrees, executionCwd, "worktree-reminder");
  };
  return { project, worktree, state, git, remind };
}

test("a worktree named while unpublished is named once more when it becomes published, and Git stops running after that", async () => {
  const { project, worktree, state, git, remind } = recordedWorktree();
  const first = await remind(project);
  expect(first).toContain(`- ${worktree}`);
  expect(first).toContain("a commit on no remote branch");
  expect(await remind(project)).toBeUndefined();

  state.published = true;
  const second = await remind(project);
  expect(second).toContain(`- ${worktree}`);
  expect(second).toContain("git worktree add <path> <branch>");
  const checks = git.commands.length;
  expect(await remind(project)).toBeUndefined();
  expect(git.commands.length).toBe(checks);
});

test("the worktree that the chat works in is named only once it is published", async () => {
  const { worktree, state, remind } = recordedWorktree();
  const inside = join(worktree, "src");
  expect(await remind(inside)).toBeUndefined();

  state.published = true;
  const reminder = await remind(inside);
  expect(reminder).toContain(`- ${worktree}`);
  expect(reminder).toContain("move back to the project root first");
  expect(await remind(inside)).toBeUndefined();
});

test("a worktree that another chat adds while a command runs is not recorded when the command names its own", () => {
  const own = repositoryWithWorktree("own");
  // Its name is the start of a word in the command, which does not name it.
  const other = repositoryWithWorktree("ow", own.base);
  for (const [command, expected] of [
    ["git worktree add ../own&& cd \"../own\" && bun install", [own.worktree]],
    // Nothing tells which root a computed path is, so both count.
    ['git worktree add "$DIR"', [other.worktree, own.worktree]],
  ] as const) {
    const worktrees = createCreatedWorktrees();
    const exited = worktrees.track(command, own.project);
    own.add();
    other.add();
    exited?.();
    expect(worktrees.entries().map(({ path }) => path).toSorted()).toEqual([...expected]);
    own.remove();
    other.remove();
  }
});

test("a worktree that is published at its first reminder is named once", async () => {
  const { project, worktree, state, remind } = recordedWorktree();
  state.published = true;
  const reminder = await remind(project);
  expect(reminder).toContain(`- ${worktree}`);
  expect(reminder).not.toContain("still exist");
  state.published = false;
  expect(await remind(project)).toBeUndefined();
  state.published = true;
  expect(await remind(project)).toBeUndefined();
});
