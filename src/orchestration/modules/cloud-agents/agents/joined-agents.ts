/** Brings the agents of a second store of the project, whose work can still have to land (ARCH-DIRECTORIES-041). */

import { type Dirent, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, relative, sep } from "node:path"
import { CLOUD_WORK_DIR } from "../../../../infra/platform/files/paths.js"
import { bringFolder, entriesOf, flush, holdsTracked, isFolder, place, removeEmpty } from "../../../app-service/place/data-files.js"
import type { ModuleStoreJoin } from "../../../module-contract/module-store-join.js"
import { gitDirectoryName, joinedDirectoryName, ownDirectoryName } from "../landing/git-directory-names.js"
import { AGENT_IN_FLIGHT_KIND, agentWorkRoot, captureOf, capturesFolder, isWholeCapture, joinedAgent, privateGitFolder, workTreeName } from "./life/agent-state.js"
import { HOLD_IN_FLIGHT_KIND, joinedHold } from "./life/machine-holds.js"

export const joinedAgents: ModuleStoreJoin = {
  folder: CLOUD_WORK_DIR,
  kinds: [AGENT_IN_FLIGHT_KIND, HOLD_IN_FLIGHT_KIND],
  adopt: ({ kind, was }, addressName) => (kind === AGENT_IN_FLIGHT_KIND ? joinedAgent : joinedHold)(was, addressName),
  bring({ from, into, cells, tracked }) {
    if (!isFolder(agentWorkRoot(from))) return
    const agents = new Map(cells.flatMap(({ sessionId, kind, was, is }) => {
      const before = workTreeName(was)
      return kind === AGENT_IN_FLIGHT_KIND && before !== undefined ? [[sessionId, { before, now: workTreeName(is) }]] : []
    }))
    const renamed = new Map([...agents.values()].flatMap(({ before, now }) => now === undefined ? [] : [[gitDirectoryName(before), gitDirectoryName(now)]]))
    /** The entries of a folder that the repository did not bring. A Git directory from there could name programs to run. */
    const own = (folder: string): readonly Dirent[] => {
      const path = relative(from, folder).split(sep).join("/")
      return entriesOf(folder).filter(({ name }) => !holdsTracked(`${path}/${name}`, tracked))
    }
    const repositories = privateGitFolder(into)
    for (const entry of own(privateGitFolder(from))) {
      const former = entry.isDirectory() ? ownDirectoryName(entry.name) : undefined
      if (former === undefined) continue
      // The owner of the landings takes it in with Git, which can join two of them.
      const now = renamed.get(former) ?? former
      let number = 1
      while (existsSync(join(repositories, joinedDirectoryName(now, number)))) number += 1
      bringFolder(join(privateGitFolder(from), entry.name), join(repositories, joinedDirectoryName(now, number)))
    }
    for (const entry of own(capturesFolder(from))) {
      const agent = agents.get(entry.name)
      if (!entry.isFile() || !isWholeCapture(entry.name) || (agent !== undefined && agent.now === undefined)) continue
      const source = join(capturesFolder(from), entry.name)
      const kept = readFileSync(source)
      if (bringCapture(agent?.now === undefined ? kept : captureOf(agent.now, kept), join(capturesFolder(into), entry.name))) rmSync(source)
    }
    for (const folder of [privateGitFolder(from), capturesFolder(from), agentWorkRoot(from)]) removeEmpty(folder)
  },
}

/** Answers whether `target` holds the capture now. It can hold it since a run that was cut, or hold another one. */
function bringCapture(content: Uint8Array, target: string): boolean {
  if (existsSync(target)) return readFileSync(target).equals(content)
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  writeFileSync(`${target}.tmp`, content, { mode: 0o600 })
  flush(`${target}.tmp`)
  place(`${target}.tmp`, target)
  return true
}
