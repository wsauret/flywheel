import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as filePromises from "node:fs/promises";
import * as path from "node:path";

import { projectEntryDir, projectStateDir, stateInEntry } from "../../../../../../src/infra/platform/files/project-state-directory.js";
import { createBashDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/bash/bash.js";
import { createWorkflowTool } from "../../../../../../src/orchestration/agent-runtime/tools/definitions/workflow.js";
import { createAskUserTool } from "../../../../../../src/orchestration/agent-runtime/tools/sessions/ask-user.js";
import { createChangeDirectoryTool } from "../../../../../../src/orchestration/agent-runtime/tools/sessions/change-directory.js";
import { keepFirstRoot, stateFirstRoot } from "../../../../../../src/orchestration/workspace-state/former-data-folder.js";
import { applyPatchDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/edit/apply-patch.js";
import { editDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/edit/edit.js";
import { healMissingPathInput, prepareReadOnlyPathInput, prepareSessionPathInput } from "../../../../../../src/orchestration/agent-runtime/tools/files/tool-paths.js";
import { listDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/search/list.js";
import { searchDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/search/search.js";
import type { RuntimeTool, RuntimeToolInput, ToolAdmissionContext } from "../../../../../../src/orchestration/agent-runtime/tools/types.js";
import { temporaryDirectories } from "../../../../../helpers/directories.js";
import { fullAuthority } from "../../../../../helpers/launch-authority.js";
import { makeContext } from "../_fixtures.js";
import { bashExecution, dispatchTool, makeMockOps, ownedSpawnProbe } from "../bash/_bash-fixtures.js";

describe("paths in the former data folder of a moved project", () => {
  const directories = temporaryDirectories();
  /** A project whose data is in its entry, and what a move leaves in its folder. */
  function movedProject() {
    const home = fs.realpathSync(directories("tool-paths-moved-"));
    const projectRoot = path.join(home, "work", "my app");
    const stateDir = stateInEntry(projectEntryDir(path.join(home, ".flywheel"), "my-app-1a2b3c4d"));
    const former = path.join(projectRoot, ".flywheel");
    const scratch = path.join("sessions", "s1", "scratch");
    fs.mkdirSync(path.join(stateDir, scratch), { recursive: true });
    fs.writeFileSync(path.join(stateDir, scratch, "notes.md"), "one\ntwo\n");
    fs.mkdirSync(path.join(former, "compute"), { recursive: true });
    fs.writeFileSync(path.join(former, "flywheel.sqlite"), "stub");
    const scope: ToolAdmissionContext = { executionCwd: projectRoot, projectRoot, stateDir };
    const notice = (...paths: string[]) => `[The project's .flywheel folder is now '${stateDir}'; using ${paths.map((file) => `'${file}'`).join(", ")}.]`;
    return { home, projectRoot, stateDir, former, scope, notice, oldScratch: path.join(former, scratch), newScratch: path.join(stateDir, scratch) };
  }
  const input = (repair: { readonly input: RuntimeToolInput; readonly notice: string } | undefined): RuntimeToolInput | undefined => repair && { ...repair.input, notice: repair.notice };

  it("maps an absolute path, a relative path, and one with line numbers, and tells the agent once", async () => {
    const { scope, notice, oldScratch, newScratch } = movedProject();
    const file = path.join(newScratch, "notes.md");
    for (const written of [path.join(oldScratch, "notes.md"), path.join(".flywheel", "sessions", "s1", "scratch", "notes.md")]) {
      expect(input((await healMissingPathInput({ path: written }, scope, "file")).repair)).toEqual({ path: file, notice: notice(file) });
    }
    const lines = (rawPath: string) => ({ path: rawPath.replace(/:\d.*$/, ""), suffix: /:\d.*$/.exec(rawPath)?.[0] ?? "" });
    expect(input((await prepareReadOnlyPathInput({ path: `${path.join(oldScratch, "notes.md")}:1-2` }, scope, "file", "read", lines)).repair)).toEqual({ path: `${file}:1-2`, notice: notice(file) });
    const batch = await prepareReadOnlyPathInput({ path: [path.join(oldScratch, "notes.md"), oldScratch] }, scope, "any", "read");
    expect(input(batch.repair)).toEqual({ path: [file, newScratch], notice: notice(file, newScratch) });
  });

  it("maps a new file, and a file that a script names", async () => {
    const { scope, oldScratch, newScratch } = movedProject();
    const written = path.join(oldScratch, "new", "a.txt");
    expect((await prepareSessionPathInput({ path: written }, scope, "new-file")).repair?.input.path).toBe(path.join(newScratch, "new", "a.txt"));
    expect((await prepareSessionPathInput({ path: written }, scope, "new-file", { literal: true })).repair?.input.path).toBe(path.join(newScratch, "new", "a.txt"));
  });

  it("maps the folder whatever is in it, and leaves a path that exists and every path of a project whose data is in its folder", async () => {
    const { projectRoot, stateDir, former, scope } = movedProject();
    expect((await prepareSessionPathInput({ path: path.join(former, "notes", "a.md") }, scope, "new-file")).repair?.input.path).toBe(path.join(stateDir, "notes", "a.md"));
    for (const written of [path.join(former, "flywheel.sqlite"), former, path.join(former, "compute")]) {
      expect(await prepareSessionPathInput({ path: written }, scope, "new-file")).toEqual({});
    }
    const own = { ...scope, stateDir: projectStateDir(projectRoot) };
    expect(await prepareSessionPathInput({ path: path.join(former, "sessions", "s2", "a.txt") }, own, "new-file")).toEqual({});
  });

  it("maps a file with a name that the entry has for itself to the copy that the move kept, never to the entry's own", async () => {
    const { projectRoot, stateDir, former, scope, notice } = movedProject();
    const names = ["settings.toml", "Settings.TOML", "project.json", "leave.json", "move.json", "kept-files"];
    for (const name of ["settings.toml", "project.json"]) fs.writeFileSync(path.join(stateDir, name), "live");
    for (const name of names) {
      const kept = path.join(stateDir, "kept-files", name);
      expect(input((await prepareSessionPathInput({ path: path.join(".flywheel", name) }, scope, "new-file")).repair)).toEqual({ path: kept, notice: notice(kept) });
    }
    const patch = `*** Begin Patch\n*** Add File: .flywheel/settings.toml\n+old = true\n*** End Patch`;
    const kept = path.join(stateDir, "kept-files", "settings.toml");
    expect(await answer(applyPatchDefinition, { input: patch }, scope)).toStartWith(notice(kept));
    expect(fs.readFileSync(kept, "utf8")).toBe("old = true\n");
    expect(fs.readFileSync(path.join(stateDir, "settings.toml"), "utf8")).toBe("live");
    // Only the first name counts.
    const nested = path.join("skills", "a", "settings.toml");
    expect((await prepareSessionPathInput({ path: path.join(former, nested) }, scope, "new-file")).repair?.input.path).toBe(path.join(stateDir, nested));
    // A file that Git tracks stayed, and data that is in the project's own folder kept its names through a rename.
    fs.writeFileSync(path.join(former, "settings.toml"), "tracked");
    expect(await prepareSessionPathInput({ path: path.join(former, "settings.toml") }, scope, "new-file")).toEqual({});
    const own = projectStateDir(projectRoot);
    keepFirstRoot(own, path.join(projectRoot, "..", "before"));
    expect((await prepareSessionPathInput({ path: path.join(projectRoot, "..", "before", ".flywheel", "leave.json") }, { ...scope, stateDir: own }, "new-file")).repair?.input.path).toBe(path.join(own, "leave.json"));
  });
  it("leaves the folder of the account home, which holds the data of every project", async () => {
    const { home, scope } = movedProject();
    const account = { ...scope, projectRoot: home, executionCwd: home, userDataRoot: path.join(home, ".flywheel") };
    const skill = { path: path.join(home, ".flywheel", "skills", "a", "SKILL.md") };
    expect(await prepareSessionPathInput(skill, account, "new-file")).toEqual({});
    // A headless run can name a data folder outside the account.
    expect(await prepareSessionPathInput(skill, { ...account, stateDir: projectStateDir(path.join(home, "named")) }, "new-file")).toEqual({});
  });

  it("maps a path at the project's first root after a rename, until something else has that folder", async () => {
    const { home, projectRoot, stateDir, scope, notice, oldScratch, newScratch } = movedProject();
    const firstRoot = path.join(home, "work", "first");
    // The composition of a project whose record it was not told reads the record beside the data.
    fs.writeFileSync(path.join(stateDir, "project.json"), JSON.stringify({ version: 1, root: projectRoot, folder: { number: "1", birth: "1" }, label: "my app", address: { name: firstRoot, port: 50_000 } }));
    stateFirstRoot({ stateDir, userDataRoot: path.join(home, ".flywheel") });
    const written = path.join(firstRoot, path.relative(projectRoot, oldScratch), "notes.md");
    const file = path.join(newScratch, "notes.md");
    expect(input((await healMissingPathInput({ path: written }, scope, "file")).repair)).toEqual({ path: file, notice: notice(file) });
    expect((await healMissingPathInput({ path: path.join(oldScratch, "notes.md") }, scope, "file")).repair?.input.path).toBe(file);
    const bash = createBashDefinition({ ...bashExecution(), operations: makeMockOps() });
    expect((await bash.prepareAdmission?.({ command: `cat ${written}` }, scope))?.repair?.notice).toContain(stateDir);

    fs.mkdirSync(path.join(firstRoot, ".flywheel"), { recursive: true });
    expect(await prepareSessionPathInput({ path: written }, scope, "new-file")).toEqual({});
    expect((await bash.prepareAdmission?.({ command: `cat ${written}` }, scope))?.repair).toBeUndefined();
  });

  it("takes a list of old paths apart for read, list, and search, with one notice", async () => {
    const { projectRoot, scope, notice, oldScratch, newScratch } = movedProject();
    for (const folder of ["a", "b"]) {
      fs.mkdirSync(path.join(newScratch, folder));
      fs.writeFileSync(path.join(newScratch, folder, "sample.txt"), `needle in ${folder}\n`);
    }
    const relative = ".flywheel/sessions/s1/scratch";
    const files = ["a", "b"].map((folder) => path.join(newScratch, folder, "sample.txt"));
    const written = `${path.join(oldScratch, "a", "sample.txt")}, ${relative}/b/sample.txt`;
    const read = await prepareReadOnlyPathInput({ path: written }, scope, "file", "read");
    expect(read.repair).toEqual({ input: { path: files }, notice: `[Path '${written}' names several paths; read each in order.]\n${notice(...files)}` });
    expect(read.reservedPaths).toEqual(files);
    const listed = await answer(listDefinition, { path: `${relative}/a ${relative}/b` }, scope);
    expect(listed.match(/sample\.txt/g)).toHaveLength(2);

    const found = await answer(searchDefinition, { path: written, pattern: "needle", output_mode: "content" }, scope);
    expect(found).toStartWith(`[Path '${written}' names several paths; searched ${files.map((file) => `'${file}'`).join(", ")}.]\n${notice(...files)}`);
    expect(found).toContain("needle in a");
    expect(found).toContain("needle in b");

    // A file whose own name holds the separator is one path, before and after a move.
    const literal = path.join(newScratch, "a, b.txt");
    fs.writeFileSync(literal, "needle");
    expect((await prepareReadOnlyPathInput({ path: path.join(oldScratch, "a, b.txt") }, scope, "file", "read")).repair?.input.path).toBe(literal);
    // A search has no useful common root with a path of the project, so it does not run in part.
    fs.writeFileSync(path.join(projectRoot, "own.txt"), "needle");
    expect(await answer(searchDefinition, { path: `own.txt, ${relative}/a`, pattern: "needle" }, scope)).toContain("does not exist");
  });

  it("asks the file system only for a path in the former folder", async () => {
    const { home, oldScratch, scope } = movedProject();
    using asked = spyOn(filePromises, "exists");
    await prepareSessionPathInput({ path: path.join(home, "work", "a.ts") }, scope, "new-file");
    expect(asked).not.toHaveBeenCalled();
    await prepareSessionPathInput({ path: path.join(oldScratch, "a.ts") }, scope, "new-file");
    expect(asked).toHaveBeenCalled();
  });

  /** What a call answers through dispatch, with its notice. */
  const answer = async (tool: RuntimeTool, call: RuntimeToolInput, scope: ToolAdmissionContext, spawn = ownedSpawnProbe()) =>
    String((await dispatchTool(tool, call, makeContext({ ...scope, spawnOwned: spawn.spawnOwned }))).content);

  it("edits, patches, lists, and searches in the place of the data now, with one notice for each call", async () => {
    const { former, scope, notice, oldScratch, newScratch } = movedProject();
    const file = path.join(newScratch, "notes.md");
    const relative = ".flywheel/sessions/s1/scratch";

    expect(await answer(editDefinition, { path: path.join(oldScratch, "notes.md"), edits: [{ old_string: "one", new_string: "1" }] }, scope)).toStartWith(notice(file));
    const added = path.join(newScratch, "added.md");
    const patched = await answer(applyPatchDefinition, { input: `*** Begin Patch\n*** Update File: ${relative}/notes.md\n@@\n-1\n+uno\n*** Add File: ${path.join(oldScratch, "added.md")}\n+new\n*** End Patch` }, scope);
    expect(patched.split("The project's .flywheel folder is now").length).toBe(2);
    expect(fs.readFileSync(file, "utf8")).toBe("uno\ntwo\n");
    expect(fs.readFileSync(added, "utf8")).toBe("new\n");
    const moved = path.join(newScratch, "moved.md");
    await answer(applyPatchDefinition, { input: `*** Begin Patch\n*** Update File: ${relative}/added.md\n*** Move to: ${relative}/moved.md\n@@\n-new\n+renamed\n*** End Patch` }, scope);
    expect(fs.existsSync(added)).toBe(false);
    expect(fs.readFileSync(moved, "utf8")).toBe("renamed\n");

    const listed = await answer(listDefinition, { path: relative }, scope);
    expect(listed).toStartWith(notice(newScratch));
    expect(listed).toContain("notes.md");
    const found = await answer(searchDefinition, { path: oldScratch, pattern: "two" }, scope);
    expect(found).toStartWith(notice(newScratch));
    expect(found).toContain("notes.md");
    const globbed = await answer(searchDefinition, { path: `${relative}/*.md`, pattern: "two", output_mode: "content" }, scope);
    expect(globbed).toStartWith(notice(path.join(newScratch, "*.md")));
    expect(globbed).toContain("two");
    expect(fs.readdirSync(former).sort()).toEqual(["compute", "flywheel.sqlite"]);
  });

  it("launches a workflow file from the place of the data now", async () => {
    const { scope, notice, oldScratch, newScratch } = movedProject();
    const notLaunched = () => Promise.reject(new Error("only admission runs here"));
    const tool = createWorkflowTool({
      startWorkflow: notLaunched, resolveLaunchTarget: notLaunched, onRenderEvent: () => {}, mode: "on", askUserAvailable: false,
      authority: fullAuthority(["reviewer"]), sessionDir: newScratch, executionCwd: scope.executionCwd, capabilities: () => true, unattendedChat: false,
    });
    const file = path.join(newScratch, "review.workflow.yaml");
    const approval = createAskUserTool({ ask: () => Promise.reject(new Error("only admission runs here")), answerQuestion: () => {}, cancelQuestion: () => {}, suspendAll: () => false }, { workflowLaunch: notLaunched });
    const question = (source: string) => ({ context: "Why", options: ["Yes"], decision: { workflow_launch: { source: { kind: "path", path: source } } } });
    expect((await approval.prepareAdmission?.(question(path.join(oldScratch, "review.workflow.yaml")), scope))?.repair).toEqual({
      input: { ...question(file), options: [{ label: "Yes" }] }, notice: `Note: string options were read as option labels.\n${notice(file)}`,
    });
    expect(await approval.prepareAdmission?.({ ...question("scratch/workflows/a.workflow.yaml"), options: [] }, scope)).toEqual({});
    const call = { source: { kind: "path", path: path.join(oldScratch, "review.workflow.yaml") }, summary: "Review" };
    expect(input((await tool.prepareAdmission?.(call, scope))?.repair)).toEqual({ ...call, source: { kind: "path", path: file }, notice: notice(file) });
    expect(await tool.prepareAdmission?.({ source: { kind: "path", path: "scratch/workflows/a.workflow.yaml" } }, scope)).toEqual({});
  });

  it("moves a session to the place of an old directory now, and leaves one that exists", async () => {
    const { former, scope, notice, oldScratch, newScratch } = movedProject();
    const tool = createChangeDirectoryTool(() => true);
    const moved = await dispatchTool(tool, { path: oldScratch }, makeContext(scope));
    expect(moved.executionDirectory).toBe(newScratch);
    expect(String(moved.content)).toStartWith(notice(newScratch));
    expect((await dispatchTool(tool, { path: path.join(former, "compute") }, makeContext(scope))).executionDirectory).toBe(path.join(former, "compute"));
  });

  it("runs a shell command as written in the mapped directory, and says once where the data is when it names the old folder", async () => {
    const { projectRoot, stateDir, scope, notice, oldScratch, newScratch } = movedProject();
    const spawn = ownedSpawnProbe();
    const bash = createBashDefinition({ ...bashExecution(), operations: makeMockOps() });
    const run = (call: RuntimeToolInput) => answer(bash, call, scope, spawn);
    expect(await run({ command: `cat '${path.join(oldScratch, "notes.md")}'`, cwd: oldScratch })).toStartWith(notice(newScratch));
    expect(spawn.launches.at(-1)?.cwd).toBe(newScratch);

    const named = `[The project's .flywheel folder is now '${stateDir}', and this command names the old one.]\n`;
    // The shell on Windows is PowerShell, whose escape is a backtick.
    const escapedSpace = path.sep === "\\" ? "` " : "\\ ";
    for (const command of [`cat '${path.join(oldScratch, "notes.md")}'`, "cat .flywheel/sessions/s1/scratch/notes.md", "ls ./.flywheel", "cat .flywheel/compute/Dockerfile", "A=.flywheel/log; ls $A", `cat "${path.join(projectRoot, ".flywheel")}"/log/a.jsonl`,
      "cat '../my app/.flywheel/file'", `cat ${projectRoot.replaceAll(" ", escapedSpace)}/.flywheel/file`, `python3 -c "print(open('${projectRoot}/.flywheel/a').read())"`, `tool --file="${projectRoot}/.flywheel/a"`, `echo ${"x".repeat(200_000)} .flywheel/a`, `echo "${"it's ".repeat(50_000)}" .flywheel/a`]) {
      const result = await run({ command });
      expect(result).toStartWith(named);
      expect(result.split(stateDir).length).toBe(2);
    }
    for (const command of ["cat src/a.ts", "cat ../other/.flywheel/sessions/a", "echo x.flywheel/sessions", "cat .flywheel-notes", "ls ~/.flywheel/skills", `cat '/other${projectRoot}/.flywheel/file'`]) {
      expect(await run({ command })).not.toContain("The project's .flywheel folder is now");
    }
  });

  it("asks nothing of the file system before a shell command that names no old path", async () => {
    const { projectRoot, scope } = movedProject();
    fs.mkdirSync(path.join(projectRoot, "with spaces"));
    const bash = createBashDefinition({ ...bashExecution(), operations: makeMockOps() });
    using asked = spyOn(fs, "existsSync");
    for (const command of ["pwd", "cat /other/.flywheel/a"]) expect(await bash.prepareAdmission?.({ command, cwd: "with spaces" }, scope)).toEqual({ repair: undefined });
    expect(asked).not.toHaveBeenCalled();
  });
});
