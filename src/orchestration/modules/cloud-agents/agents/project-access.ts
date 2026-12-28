import { homedir } from "node:os"
import { parseEnv } from "node:util"
import { Redacted, Schema } from "effect"
import type { ContainedDirectory } from "../../../../infra/platform/files/descriptor-directory/descriptor-directory-contract.js"
import { openExistingContainedDirectory } from "../../../../infra/platform/files/descriptor-directory.js"
import { modelKeyVariables } from "../../../../infra/providers/auth/store/auth-store.js"
import { AccessAssessmentSchema, type AccessAssessment, type AccessSource } from "../../../../protocol/modules/cloud-agents/access.js"
import type { AwsCli } from "../aws/aws-cli.js"
import { exportProfile } from "../aws/aws-cli-credentials.js"
import type { CloudPlace } from "../aws/identity/identity-store.js"
import { sameDestination } from "../config.js"
import { commandFile } from "../connection/command-file.js"
import { isolatedCredential } from "../messages/access.js"
import { servedFolderIdentity } from "./directory-names.js"
import type { MachineProject } from "./life/machine-launch.js"

interface Sources {
  readonly projectRoot: string
  readonly userDataRoot: string
  readonly destination: () => CloudPlace | undefined
  readonly read: (projectRoot: string, place: CloudPlace) => AccessAssessment | undefined
  readonly cli: Pick<AwsCli, "run">
  readonly home?: string
  readonly environment?: { readonly [name: string]: string | undefined }
}

const FALLBACK = "For access available only on the project's computer, use needs_this_computer: true on an explicit bash call. Never repeat a command with an uncertain outcome."

const sameAssessment = Schema.toEquivalence(AccessAssessmentSchema)
const MAX_SOURCE_BYTES = 64 * 1024
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

/** Reads only a regular, unlinked file. Parse dotenv literally, without evaluating commands or expanding other keys. */
function localCredential(source: Exclude<AccessSource, { kind: "aws" }>, projectRoot: ContainedDirectory, { home = homedir(), environment = process.env }: Sources) {
  try {
    const value = source.kind === "file" ? utf8.decode(commandFile(home, source.path, MAX_SOURCE_BYTES))
      : source.file ? parseEnv(utf8.decode(commandFile(projectRoot, source.file, MAX_SOURCE_BYTES)))[source.name]
      : environment[source.name]
    if (value && !value.includes("\0") && Buffer.byteLength(value) <= MAX_SOURCE_BYTES && (source.kind !== "file" || isolatedCredential(value))) return Redacted.make(value)
  } catch { /* A decoder error can contain the credential. */ }
  return undefined
}

/** One named section of the worker's shared credentials file. A permanent key or a line break is not a session. */
function toProfileSection(profile: string, result: Awaited<ReturnType<typeof exportProfile>> | undefined) {
  if (!result || typeof result === "string" || result.expiresAt === undefined || result.expiresAt <= Date.now()) return undefined
  const { accessKeyId, secretAccessKey, sessionToken } = Redacted.value(result.keys)
  if (!sessionToken || ![accessKeyId, secretAccessKey, sessionToken].every(key => /^[A-Za-z0-9+/=_.-]+$/.test(key))) return undefined
  return Redacted.make(`[${profile}]\naws_access_key_id = ${accessKeyId}\naws_secret_access_key = ${secretAccessKey}\naws_session_token = ${sessionToken}\n`)
}

function guidance(gaps: readonly string[]): string | undefined {
  return gaps.length ? `[Cloud setup gaps: ${gaps.join(" ")} ${FALLBACK}]` : undefined
}

/** Resolves a new machine's identified sources after setup. A missing source never authorizes a substitute.
 *  Only guidance for the agent returns. An abort or a machine loss rejects as for other launch steps. */
export function createProjectAccess(sources: Sources, rootIdentity = servedFolderIdentity(sources.projectRoot)): MachineProject["access"] {
  const { projectRoot, read, cli } = sources
  return async (place, install, signal) => {
    if (!sameDestination(place, sources.destination())) return guidance(["The project destination changed. No credentials were sent."])
    const current = () => {
      try { return read(projectRoot, place) } catch { return null }
    }
    const assessment = current()
    if (assessment === null) return guidance(["Flywheel could not read the project access assessment. No credentials were sent."])
    if (!assessment) return undefined
    const gaps = [...assessment.gaps]
    const inputs = assessment.proposals.map(({ source }) => source)
    if (!inputs.length) return guidance(gaps)
    if (!install) return guidance([...gaps, "This machine cannot receive new credentials."])

    const profiles = inputs.flatMap(source => source.kind === "aws" ? [source.profile] : [])
    const exported = profiles.length === 0 ? [] : await Promise.all(profiles.map(async profile => ({
      profile, result: await exportProfile(cli, profile, signal).catch(() => undefined),
    })))
    signal.throwIfAborted()
    // Profile export can outlast a destination or source change even when the guidance digest is unchanged.
    if (profiles.length) {
      const latest = current()
      if (!latest || !sameDestination(place, sources.destination()) || !sameAssessment(assessment, latest)) {
        return guidance(["Project access changed during launch. No credentials were sent."])
      }
    }
    const environment: { [name: string]: Redacted.Redacted<string> } = {}
    const files: { [name: string]: Redacted.Redacted<string> } = {}
    const sections: Redacted.Redacted<string>[] = []
    for (const { profile, result } of exported) {
      const section = toProfileSection(profile, result)
      if (section) sections.push(section)
      else gaps.push(`AWS profile ${profile} has no usable temporary credentials.`)
    }
    const reserved = inputs.some(source => source.kind === "env") ? modelKeyVariables(sources.userDataRoot) : undefined
    // Resolve even nested environment files through the verified folder, not a second lookup of its path.
    const changed = "The project folder changed or is unavailable. No credentials were sent."
    let root: ContainedDirectory | undefined
    try {
      root = openExistingContainedDirectory(projectRoot, [], { noFollowBase: true })
      if (!root || !rootIdentity || servedFolderIdentity(projectRoot) !== rootIdentity) return guidance([changed])
      root.requireSamePathAs(projectRoot)
      for (const source of inputs) {
        if (source.kind === "aws") continue
        if (source.kind === "env" && (!reserved || reserved.has(source.name))) {
          gaps.push(`${source.name} could not be cleared for use outside model logins.`)
          continue
        }
        const value = localCredential(source, root, sources)
        if (!value) gaps.push(source.kind === "file" ? `${source.path} is unavailable or not an isolated credential.` : `${source.name} is unavailable.`)
        else if (source.kind === "file") files[source.path] = value
        else environment[source.name] = value
      }
    } catch { return guidance([changed]) }
    finally { root?.close() }
    if (Object.keys(environment).length || Object.keys(files).length || sections.length) {
      if (servedFolderIdentity(projectRoot) !== rootIdentity) return guidance([changed])
      const installed = await install({ environment, files, sections }, signal)
      if (!installed) gaps.push("The machine could not install all project credentials.")
    }
    return guidance(gaps)
  }
}
