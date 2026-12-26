
/** The `memory` verbs. `memory show` prints both bounded memory stores
 *  (project MEMORY.json and global USER.json) with their usage against the hard
 *  char limits, so any prompt snapshot can be traced to the exact file state
 *  that produced it. A store that does not decode is reported with its reason,
 *  never shown empty. `memory history` and `memory maintain` read the memory
 *  journal and propose a curation. */

import type { ProjectDirectories, StartupDirectories } from "../../../../infra/platform/files/directory-authorities.js"
import type { LauncherScope } from "../../../../infra/process-supervisor.js"
import { asAsyncEventReadSurface } from "../../../../infra/substrate/store/event-store-types.js"
import { withEventStore } from "../../../../infra/substrate/store/with-event-store.js"
import { prepareWorkspaceState } from "../../../workspace-state/workspace-state.js"
import { memoryHistoryRows, memoryJournal, renderMemoryHistory } from "../curation/memory-journal.js"
import { convertMarkdownMemory } from "../migrations/markdown-memory.js"
import { renderMemoryCurationProposal } from "../curation/memory-curation.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import type { LearningScope } from "../../../../infra/definitions/learning/learning-scope.js"
import { LEARNING_REACHES } from "../../../../infra/definitions/learning/learning-scope.js"
import {
  createMemoryStoreConfig,
  MEMORY_CHAR_LIMITS,
  memoryStorePath,
  memoryUsageText,
  readMemoryStore,
} from "../memory-store.js"

interface MemoryShowOptions {
  json: boolean
}

function parseArgs(args: readonly string[]): MemoryShowOptions {
  const options: MemoryShowOptions = { json: false }
  for (const arg of args) {
    if (arg === "--json") options.json = true
    else throw new Error(`Unknown argument ${arg}`)
  }
  return options
}

interface StoreTitles {
  [reach: string]: string
}

const STORE_TITLES: StoreTitles = {
  project: "Project memory (MEMORY.json)",
  global: "Global memory (USER.json)",
}

/** Prints both memory stores of one project. Memory is project-scoped learning,
 *  so it hangs off the directory authorities the caller selected; this command
 *  never resolves a directory of its own. */
export function runMemoryShow(args: readonly string[], directories: ProjectDirectories): void {
  let options: MemoryShowOptions
  try {
    options = parseArgs(args)
  } catch (err) {
    console.error(errorMessage(err))
    console.error("usage: flywheel memory show [--json]")
    process.exitCode = 1
    return
  }
  // This verb opens no project, so it cannot rely on the conversion that an open runs.
  convertMarkdownMemory(directories)
  const config = createMemoryStoreConfig(directories.projectRoot, directories.accountHome)
  const targets: readonly LearningScope[] = LEARNING_REACHES
  if (options.json) {
    const stores = targets.map((target) => {
      const view = readMemoryStore(config, target)
      const entries = view.ok ? view.entries : []
      return {
        target,
        path: memoryStorePath(config, target),
        limit: MEMORY_CHAR_LIMITS[target],
        usage: memoryUsageText(config, target, entries),
        entries,
        ...(view.ok ? {} : { error: view.reason }),
      }
    })
    console.log(JSON.stringify(stores, null, 2))
    return
  }
  for (const target of targets) {
    const view = readMemoryStore(config, target)
    const entries = view.ok ? view.entries : []
    console.log(`${STORE_TITLES[target]} - ${memoryUsageText(config, target, entries)}`)
    console.log(`  ${memoryStorePath(config, target)}`)
    if (!view.ok) console.log(`  (unreadable: ${view.reason})`)
    for (const entry of entries) console.log(`  - [${entry.protected ? "protected" : "editable"}] ${entry.content.replaceAll("\n", "\n    ")}`)
    if (view.ok && entries.length === 0) console.log("  (empty)")
    console.log("")
  }
}

interface HistoryOptions {
  readonly json: boolean
  readonly store?: LearningScope
}

function parseHistoryArgs(args: readonly string[]): HistoryOptions {
  let json = false
  let store: LearningScope | undefined
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === "--json") json = true
    else if (arg === "--store") {
      const value = args[++index]
      if (value !== "project" && value !== "global") throw new Error("--store takes project or global")
      store = value
    } else throw new Error(`Unknown argument ${arg}`)
  }
  return { json, ...(store ? { store } : {}) }
}

/** `memory history`: every recorded memory write and curation proposal of this
 *  project, newest first, with a gap where a store changed between recorded
 *  writes (PI-AGENT-155). */
export async function runMemoryHistory(args: readonly string[], directories: ProjectDirectories): Promise<void> {
  let options: HistoryOptions
  try {
    options = parseHistoryArgs(args)
  } catch (err) {
    console.error(errorMessage(err))
    console.error("usage: flywheel memory history [--store project|global] [--json]")
    process.exitCode = 1
    return
  }
  // The project's state generation is held for the read, and its named fact
  // upgrades run first, so a write an earlier release recorded decodes under
  // the current schema.
  const prepared = prepareWorkspaceState(directories)
  let rows: ReturnType<typeof memoryHistoryRows>
  try {
    rows = await withEventStore(directories.projectRoot, async (store) => memoryHistoryRows(await memoryJournal(asAsyncEventReadSurface(store)).replay(), options.store))
  } finally {
    prepared.generation.release()
  }
  console.log(options.json ? JSON.stringify(rows, null, 2) : renderMemoryHistory(rows))
}

/** `memory maintain`: run one memory curation and print its proposal. It
 *  changes no memory; a chat applies a proposal with `/memory maintain`. */
export async function runMemoryMaintain(args: readonly string[], directories: StartupDirectories, launcher: LauncherScope): Promise<void> {
  if (args.length > 0) {
    console.error(`Unknown argument ${args[0]}`)
    console.error("usage: flywheel memory maintain")
    process.exitCode = 1
    return
  }
  const { runMemoryCurationForProject } = await import("./memory-curation-host.js")
  const outcome = await runMemoryCurationForProject({ directories, launcher })
  if (outcome.kind === "unavailable") {
    console.error(outcome.reason)
    process.exitCode = 1
    return
  }
  console.log(renderMemoryCurationProposal(outcome.proposal))
  console.log("\nNothing was changed. Run /memory maintain in a session to choose which operations to apply.")
}
