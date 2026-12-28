/** What a headless run says of chats that are in another place, before it has
 *  the store open itself (PI-INTERACTION-258, ARCH-RUNTIME-094). */

import { Database } from "bun:sqlite"
import { describe, expect, it } from "bun:test"
import { copyFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import type { ProjectDirectories } from "../../../../src/infra/platform/files/directory-authorities.js"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths.js"
import { earlierChatsUnowned, recordEarlierChats } from "../../../../src/orchestration/workspace-state/moved-store.js"
import { endOwnersOnOtherSystems } from "../../../../src/orchestration/workspace-state/project-state-lease.js"
import { recordOwnerElsewhere } from "../../../helpers/another-system.js"
import { temporaryDirectories, testDirectories } from "../../../helpers/directories.js"

const temporary = temporaryDirectories()
const PLACE = { entry: "/scratch/home/.flywheel/projects/app-1a2b3c4d", computer: "studio" }
const STORE_FILES = ["flywheel.sqlite", "flywheel.sqlite-shm", "flywheel.sqlite-wal"]

/** A workspace whose store names `PLACE`, with the files of a store that is in use. */
function workspaceInUse(): ProjectDirectories {
  const directories = testDirectories(temporary("fw-moved-store-"))
  mkdirSync(directories.stateDir, { recursive: true })
  const live = temporary("fw-moved-store-live-")
  const db = new Database(join(live, "flywheel.sqlite"))
  try {
    db.exec("pragma journal_mode = wal")
    recordEarlierChats(db, PLACE)
    for (const name of STORE_FILES) copyFileSync(join(live, name), join(directories.stateDir, name))
  } finally {
    db.close()
  }
  return directories
}

describe("the earlier chats that a store names, read by a process that does not own it", () => {
  it("stay unsaid while Flywheel on another system may have the store open, and its files stay as they are", async () => {
    const directories = workspaceInUse()
    const { projectRoot, stateDir } = directories
    const files = () => STORE_FILES.map((name) => [name, Bun.hash(readFileSync(join(stateDir, name)))])
    const holder = recordOwnerElsewhere(projectRoot)
    const [before, entries] = [files(), readdirSync(stateDir).sort()]

    expect(await earlierChatsUnowned(stateDir)).toBeUndefined()

    expect(files()).toEqual(before)
    expect(readdirSync(stateDir).sort()).toEqual(entries)
    await endOwnersOnOtherSystems(directories, statSync(holder).mtimeMs)
    expect(await earlierChatsUnowned(stateDir)).toEqual(PLACE)
  })

  it("are none for a file that is no store, which the open that follows judges", async () => {
    const { stateDir } = testDirectories(temporary("fw-moved-store-"))
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(resolveEventStoreDbFile(stateDir), "no store".repeat(2_500))
    expect(await earlierChatsUnowned(stateDir)).toBeUndefined()
  })
})
