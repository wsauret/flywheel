import { describe, expect, it } from "bun:test"
import { findStateDirectoryJoins, reviewStateDirectoryJoins } from "../../../scripts/state-directory-joins.js"

const joins = async (source: string) => (await findStateDirectoryJoins("src/example.ts", source)).map(({ snippet }) => snippet)

describe("joins of the data folder to a project path", () => {
  it.each([
    ["a path join", `const dir = path.join(projectRoot, ".flywheel", "skills")`, `path.join(projectRoot, ".flywheel", "skills")`],
    ["a join of a longer name", `const dir = resolve(root, ".flywheel/skills")`, `resolve(root, ".flywheel/skills")`],
    ["the constant", `const dir = join(root, FLYWHEEL_DIR_NAME)`, `join(root, FLYWHEEL_DIR_NAME)`],
    ["a contained open", `const held = openExistingContainedDirectory(projectRoot, [FLYWHEEL_DIR_NAME])`, `openExistingContainedDirectory(projectRoot, [FLYWHEEL_DIR_NAME])`],
    ["a contained read", `const bytes = readFileUnder(projectRoot, ".flywheel/skills/catalog.json", { maxBytes })`, `readFileUnder(projectRoot, ".flywheel/skills/catalog.json", { maxBytes })`],
    ["a contained call that takes the bare name", `ensureDirectoryUnder(projectRoot, FLYWHEEL_DIR_NAME)`, `ensureDirectoryUnder(projectRoot, FLYWHEEL_DIR_NAME)`],
    ["the components of a relative name", `const held = openContainedDirectory(projectRoot, directoryComponents(".flywheel/skills"))`, `".flywheel/skills"`],
    ["a join that starts with the name", `const dir = join(".flywheel", "skills")`, `join(".flywheel", "skills")`],
    ["a template", `const dir = \`\${config.projectRoot}/.flywheel/skills\``, `\`\${config.projectRoot}/.flywheel/skills\``],
    ["an appended string", `const dir = root + "/.flywheel/skills"`, `root + "/.flywheel/skills"`],
    ["a relative name", `const store = { baseDir: root, relativePath: ".flywheel/skills" }`, `".flywheel/skills"`],
    ["a cast", `const dir = projectRoot as ProjectStateDir`, `projectRoot as ProjectStateDir`],
  ])("finds %s", async (_name, source, snippet) => {
    expect(await joins(source)).toEqual([snippet])
  })

  it.each([
    ["the account's folder", `const dir = [join(accountHome, FLYWHEEL_DIR_NAME), resolve(homedir(), ".flywheel"), \`\${process.env.HOME}/.flywheel\`]`],
    ["a contained call under the account home", `const bytes = readFileUnder(accountHome, ".flywheel/memory/USER.json", { maxBytes }); ensureDirectoryUnder(accountHome, FLYWHEEL_DIR_NAME)`],
    ["a rule about the name", `const PRUNED = [".flywheel", ".git"]; const pruned = name === ".flywheel" || names.includes(".flywheel") || /\\.flywheel\\/sessions/.test(path)`],
    ["a text", `const help = "Precedence: <project>/.flywheel/agents/, this directory."; const store = ".flywheel/log/*.jsonl (tagged log)"`],
  ])("passes %s", async (_name, source) => {
    expect(await joins(source)).toEqual([])
  })

  it("covers one place of one file with each allowance, and names an allowance that covers nothing", () => {
    const join = { file: "src/a.ts", line: 1, snippet: "join(root, FLYWHEEL_DIR_NAME)" }
    const allowance = { file: "src/a.ts", snippet: join.snippet, reason: "The search." }
    expect(reviewStateDirectoryJoins([join, { ...join, file: "src/b.ts" }], [allowance])).toEqual({ violations: [{ ...join, file: "src/b.ts" }], unused: [] })
    expect(reviewStateDirectoryJoins([], [allowance])).toEqual({ violations: [], unused: [allowance] })
  })
})
