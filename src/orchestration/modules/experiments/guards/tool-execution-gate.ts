import { isAbsolute, relative, resolve } from "node:path"
import { refusedShellWrite } from "../../../agent-runtime/tools/bash/policy/bash-command-policy.js"
import type { ToolExecutionGate, ToolExecutionGateInput } from "../../../agent-runtime/tools/dispatch/tool-dispatch.js"
import type { ExperimentGuardSnapshot } from "../../../agent-runtime/tools/types.js"
import { experimentGuard, experimentsRuntime } from "../runtime.js"
import { createExperimentProjection } from "../state/projection.js"
import { EXPERIMENT_CHARTER_PATH } from "../charter.js"
import { charterPathConflict, isCharterPathMatch, physicalCharter } from "./protected-paths.js"
import { hasKind, toolPathOf } from "../../../agent-runtime/tools/files/tool-paths.js"
import { isImageId } from "../../../agent-runtime/llm/image-ids.js"
import { resolveCanonicalMutationPath } from "../../../../infra/process/locks/file-mutation-queue.js"

type Decision = { readonly kind: "allow" } | { readonly kind: "veto"; readonly reason: string }

function displayPath(path: string, workDir: string): string {
  const displayed = isAbsolute(path) ? relative(resolve(workDir), path) : path
  return displayed.replaceAll("\\", "/")
}

function veto(reason: string): Decision {
  return { kind: "veto", reason: `experiment guard: ${reason}` }
}

function vetoPath(path: string, workDir: string): Decision {
  return veto(`${displayPath(path, workDir)} is protected by the charter`)
}

function beforeInitAllowed(input: ToolExecutionGateInput): boolean {
  if (input.tool === "init_experiment") return true
  return input.tool === "read" && input.input.path === EXPERIMENT_CHARTER_PATH
}

/** A chat action reads the held projection directly, even if the chat has no
 *  agent yet. Model calls use their module runtime, absent for workers and children. */
export const experimentToolExecutionGate: ToolExecutionGate = async (input): Promise<Decision> => {
  const guard = input.projectionReader && input.sessionId
    ? experimentGuard(await createExperimentProjection(input.projectionReader, input.sessionId).replay(), input.executionCwd)
    : await input.modules.get(experimentsRuntime)?.guard()
  if (!guard?.active) return { kind: "allow" }
  if (input.tool === "optimize") return { kind: "veto", reason: ACTIVE_LOOP }
  if (!guard.initialized && !beforeInitAllowed(input)) return veto(`the experiment is not initialized. Read ${EXPERIMENT_CHARTER_PATH}, then call init_experiment`)

  if (input.tool === "edit" || input.tool === "write" || input.tool === "generate_image") {
    // Reserved paths are physical, so the charter is compared in the same form. A sealed path is refused too: the
    // refusal of a wrong edit would show its content.
    const charter = physicalCharter([...guard.protectedPaths, ...guard.sealedPaths], guard.workDir)
    const target = input.preparedReservedPaths.find((path) => isCharterPathMatch(path, charter.patterns, charter.workDir))
    if (target) return vetoPath(target, charter.workDir)
  }
  if (input.tool === "generate_image" && Array.isArray(input.input.references)) {
    // A reference leaves for a provider, so a sealed file is judged where its path physically leads.
    const sealed = physicalCharter(guard.sealedPaths, guard.workDir)
    for (const reference of input.input.references) {
      if (typeof reference !== "string" || isImageId(reference.trim())) continue
      const path = await resolveCanonicalMutationPath(await toolPathOf(input, reference.trim()))
      if (isCharterPathMatch(path, sealed.patterns, sealed.workDir)) return vetoPath(path, sealed.workDir)
    }
  }
  if (input.tool === "read" && typeof input.input.path === "string" && isCharterPathMatch(input.input.path, guard.sealedPaths, guard.workDir)) {
    return vetoPath(input.input.path, guard.workDir)
  }
  if (input.tool === "read") {
    for (const path of input.preparedReservedPaths) {
      if (isCharterPathMatch(path, guard.sealedPaths, guard.workDir)) return vetoPath(path, guard.workDir)
      if (typeof input.input.pattern === "string" || await hasKind(path, "directory")) {
        const conflict = charterPathConflict(path, guard.sealedPaths, guard.workDir)
        if (conflict) return vetoPath(conflict, guard.workDir)
      }
    }
  }
  if (input.tool === "search") {
    // The prepared root is physical, so a link or another letter case of a sealed path is refused as that path.
    const sealed = physicalCharter(guard.sealedPaths, guard.workDir)
    for (const root of input.preparedReservedPaths) {
      const conflict = charterPathConflict(root, sealed.patterns, sealed.workDir)
      if (conflict) return vetoPath(conflict, sealed.workDir)
    }
  }
  if (input.shell) {
    // The write analyzer places targets physically, so the charter is compared in the same form.
    const charter = physicalCharter(guard.protectedPaths, guard.workDir)
    const target = await refusedShellWrite(input.shell.command, input.shell.cwd, (path) => charterPathConflict(path, charter.patterns, charter.workDir) === null)
    if (target) return vetoPath(target, charter.workDir)
  }
  if (input.tool === "subagent") return veto(NOT_DELEGATED)
  return { kind: "allow" }
}

const ACTIVE_LOOP = "Use the active experiment loop instead of an in-chat comparison."
const NOT_DELEGATED = "active experiment policy cannot be delegated"

/** Request-planning omissions required to keep charter boundaries honest. */
export function experimentToolOmissions(snapshot: ExperimentGuardSnapshot): ReadonlyMap<string, string> {
  const omissions = new Map<string, string>()
  if (snapshot.sealedPaths.length > 0) omissions.set("bash", "sealed experiment paths cannot be exposed to a shell")
  if (snapshot.active) {
    omissions.set("subagent", NOT_DELEGATED)
    omissions.set("optimize", ACTIVE_LOOP)
  }
  return omissions
}
