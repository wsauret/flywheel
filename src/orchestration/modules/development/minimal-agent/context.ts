import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { basename, dirname, join, relative, resolve } from "node:path"

const PROJECT_FILES = ["AGENTS.md", "CLAUDE.md"] as const
const MAX_FILE_CHARS = 40_000

/** The machine facts of the environment block, as upstream states them. */
export interface EnvironmentFacts {
  /** Such as `macOS 27.2` or `Linux 6.8.0`. */
  readonly os: string
  /** Such as `arm64`. */
  readonly machine: string
  /** The name of the person's login shell, such as `zsh`. */
  readonly shell: string
  /** `YYYY-MM-DD`. */
  readonly date: string
  /** The repository that holds the working directory, when it is in one. */
  readonly gitRoot: string | undefined
}

const isFile = (path: string): boolean => existsSync(path) && statSync(path).isFile()

/** AGENTS.md (or CLAUDE.md) of each directory from the repository root down to `cwd`, outermost first. */
function projectFiles(cwd: string, gitRoot: string | undefined): string[] {
  const root = gitRoot ?? cwd
  const directories: string[] = []
  for (let directory = cwd; ; directory = dirname(directory)) {
    directories.push(directory)
    if (directory === root || relative(root, directory).startsWith("..") || dirname(directory) === directory) break
  }
  return directories.toReversed().flatMap((directory) => {
    const found = PROJECT_FILES.map((name) => join(directory, name)).find(isFile)
    return found === undefined ? [] : [found]
  })
}

/** The `key: value` lines between the two `---` lines that open a SKILL.md, as upstream reads them. */
function frontMatter(text: string): Map<string, string> {
  const lines = text.split(/\r?\n/)
  const fields = new Map<string, string>()
  if (lines[0]?.trim() !== "---") return fields
  let key: string | undefined
  for (const line of lines.slice(1)) {
    if (line.trim() === "---") break
    if (key !== undefined && (line.startsWith(" ") || line.startsWith("\t"))) {
      fields.set(key, `${fields.get(key) ?? ""} ${line.trim()}`.trim())
      continue
    }
    const colon = line.indexOf(":")
    const name = colon < 0 ? "" : line.slice(0, colon)
    if (colon < 0 || name.trim() === "" || name.trimStart().startsWith("#")) continue
    key = name.trim()
    const value = line.slice(colon + 1).trim()
    fields.set(key, [">", "|", ">-", "|-"].includes(value) ? "" : value.replace(/^["']+|["']+$/g, ""))
  }
  return fields
}

/** The project's skills under `.agents/skills` of the repository root and of `cwd`, one per name, the later one
 *  winning, as upstream lists them. */
function projectSkills(cwd: string, gitRoot: string | undefined): { name: string; description: string; path: string }[] {
  const found = new Map<string, { name: string; description: string; path: string }>()
  for (const base of new Set([gitRoot ?? cwd, cwd])) {
    const root = join(base, ".agents", "skills")
    if (!existsSync(root) || !statSync(root).isDirectory()) continue
    for (const entry of readdirSync(root).toSorted()) {
      const path = join(root, entry, "SKILL.md")
      if (!isFile(path)) continue
      const meta = frontMatter(readFileSync(path, "utf8").slice(0, 8_000))
      const name = meta.get("name") || entry
      found.set(name, { name, description: (meta.get("description") ?? "").split(/\s+/).filter(Boolean).join(" ").slice(0, 500), path })
    }
  }
  return [...found.values()]
}

/**
 * The context that upstream sends once, before the task, in the first message: the environment and, in a folder
 * whose instructions are loaded (`project`), the project's AGENTS.md files and skills.
 */
export function contextBlock(cwd: string, facts: EnvironmentFacts, project: boolean): string {
  const directory = resolve(cwd)
  const environment = [
    `cwd: ${directory}`,
    `os: ${facts.os} (${facts.machine})`,
    `shell: ${facts.shell} (commands run in bash -lc)`,
    `date: ${facts.date}`,
    ...(facts.gitRoot === undefined ? [] : [`git repository: ${facts.gitRoot}`]),
  ]
  const parts = [`<environment>\n${environment.join("\n")}\n</environment>`]
  if (project) {
    for (const file of projectFiles(directory, facts.gitRoot)) {
      const text = readFileSync(file, "utf8")
      const shown = text.length > MAX_FILE_CHARS ? `${text.slice(0, MAX_FILE_CHARS)}\n…[truncated; full file: ${file}]` : text
      parts.push(`<project_instructions path="${file}">\n${shown.trim()}\n</project_instructions>`)
    }
    const skills = projectSkills(directory, facts.gitRoot)
    if (skills.length > 0) {
      const rows = skills.map((skill) => `- ${skill.name}: ${skill.description} (${skill.path})`).join("\n")
      parts.push(`<skills>\nInstructions the person keeps for particular kinds of task, one file each. Read a file when your task matches its description.\n${rows}\n</skills>`)
    }
  }
  return `<context>\n${parts.join("\n")}\n</context>\n\n`
}

/** The shell name of `$SHELL`, as upstream names it. */
export function shellName(shell: string | undefined): string {
  return basename(shell || "sh")
}
