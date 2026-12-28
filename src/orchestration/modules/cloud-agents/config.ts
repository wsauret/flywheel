import { Effect, Schema } from "effect"
import { removeSemanticSubtree, upsertSemanticAssignment } from "../../config/config-assignment.js"
import type { RuntimeConfigOwner } from "../../config/runtime-config-owner.js"
import { configSection, type ModuleConfigSection } from "../../config/schema/config-section.js"

const described = <S extends Schema.Top>(schema: S, description: string) => schema.pipe(Schema.annotate({ description }))

const destination = {
  profile: described(Schema.NonEmptyString, "AWS CLI profile that set up the AWS account. Removal uses it again."),
  region: described(Schema.NonEmptyString, "AWS region of the project's cloud machines."),
  account: described(Schema.String.check(Schema.isPattern(/^\d{12}$/)).pipe(Schema.annotate({ exampleValue: "123456789012" })), "Number of the AWS account that you confirmed at setup."),
}
const DestinationSchema = Schema.Struct({
  ...destination,
  account: described(destination.account, "Automatically set up opened projects in this AWS account. Setup can edit the setup script, upload files and history, send project credentials to new machines, and incur AWS charges."),
})
type Destination = typeof DestinationSchema.Type

const ProjectSchema = Schema.Struct({
  ...destination,
  agents: described(Schema.Literals(["cloud-machines", "this-computer", "default"]), "Where agents run. Use default to follow automatic setup for this destination, or run locally when it is off."),
  environment_files: described(Schema.Array(Schema.NonEmptyString).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed([]))), "Untracked environment files that you allowed to go to your AWS account, relative to the project root."),
})
type StoredProject = typeof ProjectSchema.Type
/** The person's choices for one project. They name the account that pays, so only the account configuration holds
 *  them and never the project (ARCH-DIRECTORIES-031). */
export type CloudAgentsProject = Omit<StoredProject, "agents"> & {
  readonly agents: Exclude<StoredProject["agents"], "default">
  readonly inherited?: true
}

const CloudAgentsConfigSchema = Schema.Struct({
  automatic: Schema.optionalKey(DestinationSchema),
  projects: described(Schema.Record(Schema.String, ProjectSchema).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed({})),
    Schema.annotate({ exampleKey: "/workspace/project" }),
  ), "Cloud agent choices keyed by the path at which Flywheel first opened the project. A rename of the folder keeps the key."),
}).pipe(Schema.withDecodingDefaultType(Effect.succeed({ projects: {} })))

export const cloudAgentsConfigSection = {
  key: "cloud_agents", schema: CloudAgentsConfigSchema, owner: "Cloud agents",
  applications: [{ mode: "next-use", path: [] }], protocolExposure: "secret",
  // A profile name and a path mean nothing on another computer.
  machineOnly: true,
} as const satisfies ModuleConfigSection<typeof CloudAgentsConfigSchema>

type ConfigOwner = Pick<RuntimeConfigOwner, "snapshot" | "mutateSection">

// A snapshot is immutable. Decode the full project table once, not on every model request.
const decoded = new WeakMap<ReturnType<ConfigOwner["snapshot"]>, typeof CloudAgentsConfigSchema.Type>()

/** Account choices for this computer. Omission of automatic means no global consent. */
export function cloudAgentsConfig(config: Pick<ConfigOwner, "snapshot">) {
  const snapshot = config.snapshot()
  const known = decoded.get(snapshot)
  if (known) return known
  const section = configSection(snapshot.config, cloudAgentsConfigSection)
  decoded.set(snapshot, section)
  return section
}

/** A sign-in profile is an alias. Only the account and region identify the cloud identity. */
export function sameDestination(left: Pick<Destination, "account" | "region">, right: Pick<Destination, "account" | "region"> | undefined): boolean {
  return left.account === right?.account && left.region === right.region
}

function effective(project: StoredProject, automatic: Destination | undefined): CloudAgentsProject {
  const { agents, ...choice } = project
  return agents === "default"
    ? { ...choice, inherited: true, agents: sameDestination(project, automatic) ? "cloud-machines" : "this-computer" }
    : { ...choice, agents }
}

/** Resolve just the requested project on agent launches and model requests. */
export function cloudAgentsProject(config: Pick<ConfigOwner, "snapshot">, addressName: string): CloudAgentsProject | undefined {
  const { projects, automatic } = cloudAgentsConfig(config)
  const project = projects[addressName]
  return project && effective(project, automatic)
}

/** Every project that is set up, by its `address.name` (ARCH-DIRECTORIES-031). */
export function cloudAgentsProjects(config: Pick<ConfigOwner, "snapshot">): ReadonlyMap<string, CloudAgentsProject> {
  const { projects, automatic } = cloudAgentsConfig(config)
  return new Map(Object.entries(projects).map(([addressName, project]) => [addressName, effective(project, automatic)]))
}

interface Changes {
  readonly project?: StoredProject | null
  readonly automatic?: Destination | null
}

/** Reads and edits both scopes under the same file lock. Omit a field to keep it or pass null to delete it.
 * Returns whether an edit was requested. Rejects without publishing if the edit or write fails. */
export async function editCloudAgents(config: ConfigOwner, addressName: string | undefined, edit: (project: StoredProject | undefined, automatic: Destination | undefined) => Changes): Promise<boolean> {
  // Returning unchanged TOML still republishes it. Compare under the lock so a declined or resumed enrollment writes nothing.
  let patch: Changes
  const written = await config.mutateSection(cloudAgentsConfigSection, true, ({ projects, automatic }) => {
    patch = edit(addressName === undefined ? undefined : projects[addressName], automatic)
    return patch.automatic !== undefined || patch.project !== undefined
  }, (source) => {
    const apply = (text: string, path: string[], value: StoredProject | Destination | null | undefined) => {
      if (value === undefined) return text
      return value === null
        ? removeSemanticSubtree(text, path)
        : upsertSemanticAssignment(text, path, `{ ${Object.entries(value).map(([key, item]) => `${key} = ${JSON.stringify(item)}`).join(", ")} }`)
    }
    const next = apply(source, [cloudAgentsConfigSection.key, "automatic"], patch.automatic)
    return addressName === undefined ? next : apply(next, [cloudAgentsConfigSection.key, "projects", addressName], patch.project)
  })
  if (!written.ok && written.kind !== "stale") throw written.error
  return written.ok
}

/** Changes one project's effective choice atomically. Return undefined to forget it. Rejects on edit or write failure. */
export async function changeCloudAgentsProject(config: ConfigOwner, addressName: string, change: (project: CloudAgentsProject | undefined) => CloudAgentsProject | undefined): Promise<void> {
  await editCloudAgents(config, addressName, (before, automatic) => {
    const project = change(before && effective(before, automatic))
    if (!project) return { project: null }
    const { inherited, agents, ...choice } = project
    return { project: { ...choice, agents: inherited ? "default" : agents } }
  })
}
