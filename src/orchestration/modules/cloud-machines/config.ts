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
})
/** The person's choices for one project. They name the account that pays, so only the account configuration holds
 *  them and never the project (ARCH-DIRECTORIES-031). */
export type CloudMachinesProject = typeof ProjectSchema.Type

const CloudMachinesConfigSchema = Schema.Struct({
  projects: described(Schema.Record(Schema.String, ProjectSchema).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed({})),
    Schema.annotate({ exampleKey: "/workspace/project" }),
  ), "Cloud machine choices keyed by canonical project root."),
}).pipe(Schema.withDecodingDefaultType(Effect.succeed({ projects: {} })))

export const cloudMachinesConfigSection = {
  key: "cloud_machines", schema: CloudMachinesConfigSchema, owner: "Cloud machines",
  applications: [{ mode: "next-use", path: [] }], protocolExposure: "secret",
  // A profile name and a project root mean nothing on another computer.
  machineOnly: true,
} as const satisfies ModuleConfigSection<typeof CloudMachinesConfigSchema>

type ConfigOwner = Pick<RuntimeConfigOwner, "snapshot" | "mutateSection">

/** Every project that is set up, by canonical root. */
export const cloudMachinesProjects = (config: Pick<ConfigOwner, "snapshot">): ReadonlyMap<string, CloudMachinesProject> =>
  new Map(Object.entries(configSection(config.snapshot().config, cloudMachinesConfigSection).projects))

/** Records the choices of one project, or forgets them. Throws when the configuration file could not be written. */
export async function writeCloudMachinesProject(config: ConfigOwner, projectRoot: string, project: CloudMachinesProject | undefined): Promise<void> {
  const path = [cloudMachinesConfigSection.key, "projects", projectRoot]
  const written = await config.mutateSection(cloudMachinesConfigSection, null, () => null, (source) => project === undefined
    ? removeSemanticSubtree(source, path)
    : upsertSemanticAssignment(source, path, `{ ${Object.entries(project).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join(", ")} }`))
  if (!written.ok) throw written.error
}
