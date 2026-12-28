import { spyOn } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import * as systemIdentity from "../../src/infra/process/kernel/system-identity.js"
import { processHolders } from "../../src/infra/process/process-holder.js"

const GENERATION_GATE = "project-generation.lock"

/** Records an owner of the project's store on another system, such as a
 *  container that shares the folder, and answers the file of the record. */
export function recordOwnerElsewhere(projectRoot: string, name = `${GENERATION_GATE}.shared.${crypto.randomUUID()}`): string {
  const file = join(projectRoot, ".flywheel", name)
  writeFileSync(file, JSON.stringify({ pid: 1, owner: "other", system: "another-system", v: 1, start: "5" }))
  return file
}

/** Runs `act` as a Flywheel on another system, whose kernel answers for its own records alone. */
export function onAnotherSystem<T>(act: () => T): T {
  const identity = { v: 1 as const, start: "5", boot: "0".repeat(32) }
  using _system = spyOn(systemIdentity, "systemIdentity").mockReturnValue("another-system")
  using _own = spyOn(processHolders, "own").mockReturnValue(identity)
  using _boot = spyOn(processHolders, "recordedBoot").mockImplementation((holder) => holder.kind === "identified" && holder.identity.boot === identity.boot ? "this" : "another")
  return act()
}
