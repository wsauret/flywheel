import { Effect, Schema } from "effect"
import { removeSemanticSubtree, upsertSemanticAssignment } from "../../config/config-assignment.js"
import type { RuntimeConfigOwner } from "../../config/runtime-config-owner.js"
import { configSection, type ModuleConfigSection } from "../../config/schema/config-section.js"

const described = <S extends Schema.Top>(schema: S, description: string) => schema.pipe(Schema.annotate({ description }))

const ProjectSchema = Schema.Struct({
  profile: described(Schema.NonEmptyString, "AWS CLI profile that set up the AWS account. Removal uses it again."),
  region: described(Schema.NonEmptyString, "AWS region of the project's cloud machines."),
  account: described(Schema.String.check(Schema.isPattern(/^\d{12}$/)).pipe(Schema.annotate({ exampleValue: "123456789012" })), "Number of the AWS account that you confirmed at setup."),
  agents: described(Schema.Literals(["cloud-machines", "this-computer"]), "Where the project's subagents and workflow agents run."),
  environment_files: described(Schema.Array(Schema.NonEmptyString).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed([]))), "Untracked environment files that you allowed to go to your AWS account, relative to the project root."),
})
/** The person's choices for one project. They name the account that pays, so only the account configuration holds
 *  them and never the project (ARCH-DIRECTORIES-031). */
export type CloudAgentsProject = typeof ProjectSchema.Type

const CloudAgentsConfigSchema = Schema.Struct({
  projects: described(Schema.Record(Schema.String, ProjectSchema).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed({})),
    Schema.annotate({ exampleKey: "/workspace/project" }),
  ), "Cloud agent choices keyed by canonical project root."),
}).pipe(Schema.withDecodingDefaultType(Effect.succeed({ projects: {} })))

export const cloudAgentsConfigSection = {
  key: "cloud_agents", schema: CloudAgentsConfigSchema, owner: "Cloud agents",
  applications: [{ mode: "next-use", path: [] }], protocolExposure: "secret",
  // A profile name and a project root mean nothing on another computer.
  machineOnly: true,
} as const satisfies ModuleConfigSection<typeof CloudAgentsConfigSchema>

type ConfigOwner = Pick<RuntimeConfigOwner, "snapshot" | "mutateSection">

/** Every project that is set up, by canonical root. */
export const cloudAgentsProjects = (config: Pick<ConfigOwner, "snapshot">): ReadonlyMap<string, CloudAgentsProject> =>
  new Map(Object.entries(configSection(config.snapshot().config, cloudAgentsConfigSection).projects))

/** Changes the choices of one project from what the file holds as it is written, so two changes at the same time keep each
 *  other. `change` answers undefined to forget the project. Throws, and writes nothing, when `change` throws or the
 *  configuration file could not be written. */
export async function changeCloudAgentsProject(config: ConfigOwner, projectRoot: string, change: (project: CloudAgentsProject | undefined) => CloudAgentsProject | undefined): Promise<void> {
  const path = [cloudAgentsConfigSection.key, "projects", projectRoot]
  const written = await config.mutateSection(cloudAgentsConfigSection, null, () => null, (source, { projects }) => {
    const project = change(projects[projectRoot])
    return project === undefined
      ? removeSemanticSubtree(source, path)
      : upsertSemanticAssignment(source, path, `{ ${Object.entries(project).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join(", ")} }`)
  })
  if (!written.ok) throw written.error
}
