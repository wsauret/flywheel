import { Database } from "bun:sqlite"
import * as fs from "node:fs"
import { dirname, join } from "node:path"

import type { OwnedCommandResult, OwnedCommandRunner } from "../../../../../src/infra/owned-command.js"
import { accountProjectDirectories, canonicalDirectory, type StartupDirectories } from "../../../../../src/infra/platform/files/directory-authorities.js"
import { projectEntryDir } from "../../../../../src/infra/platform/files/project-state-directory.js"
import { openProject } from "../../../../../src/infra/projects/project-records.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { type PlaceStep, settleProjectData } from "../../../../../src/orchestration/app-service/place/project-data-work.js"
import { claimSettledProject, type PlacePorts, settleProjectPlace } from "../../../../../src/orchestration/app-service/place/settle-project-place.js"
import { createSessionManager } from "../../../../../src/orchestration/session/manager.js"
import { prepareWorkspaceState } from "../../../../../src/orchestration/workspace-state/workspace-state.js"
import { accountAt, accountOfEarlierRelease } from "../../../../helpers/directories.js"

const answer = (stdout: string): OwnedCommandResult => ({ exitCode: 0, stdoutBytes: new Uint8Array(), stdout, stderr: "", timedOut: false })

/** How a machine without a Git, and one whose Git refuses the folder of another owner, answer. */
export const NO_ANSWER: readonly OwnedCommandResult[] = [
  { ...answer(""), exitCode: 127, stderr: "flywheel: git: no such file or directory" },
  { ...answer(""), exitCode: 128, stderr: "fatal: unsafe repository ('/app' is owned by someone else)" },
]

/** A cut, as a kill at a step would leave the disk. */
export class Cut extends Error {}

/** Stops the work before the step `name`. */
export const cutAt = (name: string): PlaceStep => (step) => { if (step === name) throw new Cut(name) }

/** One machine: an account home and the project folder `app` beside it. */
export function machine(temporary: string, { earlierRelease = true }: { readonly earlierRelease?: boolean } = {}) {
  const top = canonicalDirectory(temporary, "test directory")
  const userDataRoot = join(top, "home", ".flywheel")
  const root = join(top, "app")
  const former = join(root, ".flywheel")
  const config = join(userDataRoot, "flywheel.toml")
  fs.mkdirSync(userDataRoot, { recursive: true })
  fs.mkdirSync(root)
  const account = (earlierRelease ? accountOfEarlierRelease : accountAt)(userDataRoot)
  let tracked: readonly string[] = []
  const run: OwnedCommandRunner = async (command) => {
    const file = command.at(-1)?.slice("./".length) ?? ""
    return answer(tracked.filter((path) => path.startsWith(file)).map((path) => `${path}\0`).join(""))
  }

  /** Opens the project where the disk says it is, as a start does. */
  async function settle({ step, ...ports }: Partial<PlacePorts> & { readonly step?: PlaceStep } = {}): Promise<StartupDirectories> {
    return await settleProjectPlace(account, openProject(userDataRoot, root), {
      run, buildProven: async () => true, settle: (facts) => settleProjectData(facts, step), ...ports,
    })
  }

  return {
    top, userDataRoot, root, former, config, run, settle,
    entry: () => projectEntryDir(userDataRoot, openProject(userDataRoot, root).id),
    choose: () => { fs.appendFileSync(config, `project_data = "flywheel-folder"\n`) },
    track(...files: string[]) {
      fs.mkdirSync(join(root, ".git"), { recursive: true })
      tracked = files
    },
    /** Claims the project as the installed service does before it opens it. */
    claim: (ports?: Partial<PlacePorts>) => claimSettledProject(account, () => openProject(userDataRoot, root), "installed", { run, buildProven: async () => true, ...ports }),
    /** Opens the project and closes it again. */
    async open(ports?: Parameters<typeof settle>[0]): Promise<StartupDirectories> {
      const directories = await settle(ports)
      prepareWorkspaceState(directories).generation.release()
      return directories
    },
    /** A chat that a Flywheel of an earlier release makes in the project's folder. */
    addFormerChat: (name: string, executionCwd = root) => addChat(accountProjectDirectories(account, root), name, executionCwd),
  }
}

/** Makes a chat in the store of `directories`, with a session file, and answers its id. */
export async function addChat(directories: StartupDirectories, name: string, executionCwd: string): Promise<string> {
  const { dbFile, generation } = prepareWorkspaceState(directories)
  const store = createSqliteEventStore(dbFile)
  try {
    const id = await createSessionManager({ projectRoot: directories.projectRoot, stateDir: directories.stateDir, executionCwd, store }).createChat({ name })
    store.append({ aggregateId: `session:${id}`, type: "test.note", version: 1, timestamp: 1, actor: "system", sessionId: id, payload: { name } })
    write(join(directories.stateDir, "sessions", id, "scratch", "note.txt"), name)
    return id
  } finally {
    store.close()
    generation.release()
  }
}

export function write(file: string, text: string): void {
  fs.mkdirSync(dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

/** Reads a store at rest. */
export function readStore<T>(stateDir: string, read: (db: Database) => T): T {
  const db = new Database(join(stateDir, "flywheel.sqlite"))
  try {
    return read(db)
  } finally {
    db.close()
  }
}

/** Leaves the store as a later release does that raised its version to 5 and was killed before it folded the log. */
export function raiseVersionInLog(stateDir: string): void {
  const file = join(stateDir, "flywheel.sqlite")
  const members = [file, `${file}-wal`]
  const db = new Database(file)
  try {
    db.exec("pragma journal_mode = wal; pragma wal_checkpoint(truncate); pragma wal_autocheckpoint = 0; pragma user_version = 5")
    for (const member of members) fs.copyFileSync(member, `${member}.killed`)
  } finally {
    db.close()
  }
  for (const member of members) fs.renameSync(`${member}.killed`, member)
  fs.rmSync(`${file}-shm`, { force: true })
}

export const epochOf = (stateDir: string): number | undefined => readStore(stateDir, (db) => db.query<{ user_version: number }, []>("pragma user_version").get()?.user_version)

/** The chats of a store by id, with the folder that each works in. */
export const chatsOf = (stateDir: string): { [id: string]: string } => readStore(stateDir, (db) => Object.fromEntries(
  db.query<{ id: string; cwd: string }, []>("select session_id as id, json_extract(payload, '$.executionCwd') as cwd from event where type = 'session.created' order by position").all().map(({ id, cwd }) => [id, cwd])))
