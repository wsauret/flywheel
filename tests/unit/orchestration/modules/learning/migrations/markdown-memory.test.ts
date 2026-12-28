import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Log } from "../../../../../../src/infra/diagnostics/log.js";
import type { ProjectDirectories } from "../../../../../../src/infra/platform/files/directory-authorities.js";
import { convertMarkdownMemory } from "../../../../../../src/orchestration/modules/learning/migrations/markdown-memory.js";
import { applyMemoryOperation, createMemoryStoreConfig, readMemoryStore, type MemoryEntry } from "../../../../../../src/orchestration/modules/learning/memory-store.js";
import { auditedMemoryWrite } from "../../../../../../src/orchestration/modules/learning/memory-write.js";
import { prepareWorkspaceState } from "../../../../../../src/orchestration/workspace-state/workspace-state.js";
import { heldDirectoryPrototype } from "../../../../../helpers/contained-directory-spies.js";
import { temporaryDirectories, projectFolders } from "../../../../../helpers/directories.js";
import { POSIX_FAILURE_STAGING } from "../../../../../helpers/posix-failure-staging.js";

const temporaryDirectory = temporaryDirectories();
let directories: ProjectDirectories;
let project: string;
let account: string;

beforeEach(() => {
  const root = temporaryDirectory("markdown-memory-");
  directories = { ...projectFolders(join(root, "project")), accountHome: join(root, "home"), userDataRoot: join(root, "home", ".flywheel") };
  project = join(directories.projectRoot, ".flywheel", "memory");
  account = join(directories.userDataRoot, "memory");
  for (const directory of [project, account]) mkdirSync(directory, { recursive: true, mode: 0o700 });
});
afterEach(() => { chmodSync(project, 0o700); });

function document(entries: readonly MemoryEntry[]): string {
  return `${JSON.stringify({ version: 1, entries }, null, 2)}\n`;
}

describe("Markdown memory files of v0.0.8", () => {
  test.each([
    ["the header grammar", "§\nEditable.\n§ protected\nProtected.\n§\nEditable.\n§\n\n", [{ content: "Editable.", protected: false }, { content: "Protected.", protected: true }]],
    ["the delimiter grammar, CRLF included", "First.\r\n§\r\nLine one.\r\n§ protected\r\nLine two.\r\n", [{ content: "First.", protected: false }, { content: "Line one.\n§ protected\nLine two.", protected: false }]],
    ["a JSON document under the old name", document([{ content: "By hand.", protected: true }]), [{ content: "By hand.", protected: true }]],
  ])("convert once when the project opens: %s", (_name, markdown, entries) => {
    writeFileSync(join(project, "MEMORY.md"), markdown);
    writeFileSync(join(account, "USER.md"), markdown);

    prepareWorkspaceState(directories).generation.release();

    expect(readdirSync(project)).toEqual(["MEMORY.json"]);
    expect(readdirSync(account)).toEqual(["USER.json"]);
    for (const path of [join(project, "MEMORY.json"), join(account, "USER.json")]) expect(readFileSync(path, "utf8")).toBe(document(entries));

    const converted = statSync(join(project, "MEMORY.json"));
    const directory = statSync(project);
    prepareWorkspaceState(directories).generation.release();
    expect(statSync(join(project, "MEMORY.json"))).toMatchObject({ ino: converted.ino, mtimeMs: converted.mtimeMs });
    expect(statSync(project).mtimeMs).toBe(directory.mtimeMs);
  });

  test("a store that has its document keeps both files unchanged", () => {
    // Formatted by hand: a start must not rewrite a current file.
    const current = '{"version":1,\n"entries":[{"protected":true,"content":"Current."}]}';
    writeFileSync(join(project, "MEMORY.json"), current);
    writeFileSync(join(project, "MEMORY.md"), "Stale.");
    convertMarkdownMemory(directories);
    expect(readFileSync(join(project, "MEMORY.json"), "utf8")).toBe(current);
    expect(readFileSync(join(project, "MEMORY.md"), "utf8")).toBe("Stale.");
  });

  test.skipIf(!POSIX_FAILURE_STAGING)("a file that cannot be converted gives one warning, keeps its bytes, and does not hold back the other store", () => {
    writeFileSync(join(project, "MEMORY.md"), "Kept.");
    writeFileSync(join(account, "USER.md"), "Global.");
    chmodSync(project, 0o500);
    using warning = spyOn(Log.create({ service: "memory-store" }), "warn");

    prepareWorkspaceState(directories).generation.release();

    expect(warning.mock.calls.map(([, fields]) => [fields?.code, fields?.["reach"]])).toEqual([["memory-markdown-unconverted", "project"]]);
    expect(readFileSync(join(project, "MEMORY.md"), "utf8")).toBe("Kept.");
    const config = createMemoryStoreConfig(directories.stateDir, directories.accountHome);
    expect(readMemoryStore(config, "global")).toMatchObject({ ok: true, entries: [{ content: "Global.", protected: false }] });

    chmodSync(project, 0o700);
    prepareWorkspaceState(directories).generation.release();
    expect(readMemoryStore(config, "project")).toMatchObject({ ok: true, entries: [{ content: "Kept.", protected: false }] });
  });

  test("a document that cannot be published keeps the Markdown file and gives one warning", () => {
    writeFileSync(join(project, "MEMORY.md"), "§ protected\nKept.");
    using warning = spyOn(Log.create({ service: "memory-store" }), "warn");
    using _full = spyOn(heldDirectoryPrototype(), "writeFile").mockReturnValue(new Error("ENOSPC: no space left on device"));

    convertMarkdownMemory(directories);

    expect(readdirSync(project)).toEqual(["MEMORY.md"]);
    expect(readFileSync(join(project, "MEMORY.md"), "utf8")).toBe("§ protected\nKept.");
    expect(warning.mock.calls.map(([, fields]) => [fields?.code, fields?.["reach"]])).toEqual([["memory-markdown-unconverted", "project"]]);
  });

  test("a memory write is refused while the Markdown file cannot be converted, and lands beside its entries once it can", async () => {
    const undecodable = Buffer.from([0xff, 0xfe, 0x41]);
    writeFileSync(join(project, "MEMORY.md"), undecodable);
    const config = createMemoryStoreConfig(directories.stateDir, directories.accountHome);
    const write = auditedMemoryWrite({ config, origin: { kind: "agent", sessionId: "s1" }, projectRoot: directories.projectRoot, writer: undefined, reader: undefined });
    const add = () => write("project", "add", (beforePublish) => applyMemoryOperation(config, "project", { action: "add", content: "New." }, beforePublish));

    expect((await add()).result).toMatchObject({ kind: "refused", error: expect.stringContaining("MEMORY.md") });
    expect(readdirSync(project)).toEqual(["MEMORY.md"]);
    expect(readFileSync(join(project, "MEMORY.md"))).toEqual(undecodable);

    writeFileSync(join(project, "MEMORY.md"), "§ protected\nOld.");
    expect((await add()).result).toMatchObject({ kind: "written", entryCount: 2 });
    expect(readMemoryStore(config, "project")).toMatchObject({ ok: true, entries: [{ content: "Old.", protected: true }, { content: "New.", protected: false }] });
  });
});
