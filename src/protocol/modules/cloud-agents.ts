import { Schema } from "effect"
import { AccessAssessmentSchema } from "./cloud-agents/access.js"
import { defineProtocolDomain, defineProtocolModule, defineProtocolMutation, defineProtocolQuery } from "../protocol-module.js"
import type { RuntimeCursorIdentity } from "../runtime/runtime-ui-protocol-types.js"

/** The workspace-scoped `cloud_agents` contract: where the project's agents run, the AWS account that pays, the machine
 *  image, the running machines, and the setup and removal of all of it (PI-CLOUD-021). One view carries the whole state,
 *  so every client shows the same. What a person chooses on the way, such as an AWS profile, belongs to the surface
 *  that shows it (`cloud-agents/surface.ts`). */

/** The surface that the command opens on every client. */
export const CLOUD_AGENTS_SURFACE = "cloud-agents"
export const CLOUD_AGENTS_COMMAND = "cloud-agents"
/** The command's one name, which its surface also heads with. */
export const CLOUD_AGENTS_COMMAND_NAME = "Cloud agents"
/** The builds that one confirmation of a setup allows. */
export const CLOUD_AGENTS_SETUP_BUILDS = 4

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
/** Unix milliseconds of the project's computer. */
const Time = Schema.Number
const AccountNumber = Schema.String.check(Schema.isPattern(/^\d{12}$/))
const PlacementSchema = Schema.Literals(["cloud-machines", "this-computer"])
export type CloudAgentsPlacement = typeof PlacementSchema.Type

/** Why something did not work, and what the person can do about it. */
export const ProblemSchema = Schema.Struct({
  message: Schema.String,
  advice: Schema.optionalKey(Schema.String),
  /** A command that the person runs in a terminal of the project's computer. */
  command: Schema.optionalKey(Schema.String),
  /** The profile whose expired sign-in `command` renews, so that the runtime can run it too. */
  signIn: Schema.optionalKey(Schema.String),
  /** The exact policy that an administrator grants, as JSON. */
  policy: Schema.optionalKey(Schema.String),
})
export type CloudAgentsProblem = typeof ProblemSchema.Type

const ImageSchema = Schema.Struct({
  /** `packing` reads and packs the project's files, `uploading` sends them, and `building` runs at AWS. An image that
   *  served before goes on serving in every state. */
  state: Schema.Literals(["none", "packing", "uploading", "building", "ready", "failed"]),
  /** When the build that runs started. */
  startedAt: Schema.optionalKey(Time),
  /** When the image that serves was built. */
  builtAt: Schema.optionalKey(Time),
  /** Why the last build failed, or why Flywheel does not follow the one that `building` shows any more. */
  failure: Schema.optionalKey(Schema.Struct({ at: Time, ...ProblemSchema.fields, hasLog: Schema.Boolean })),
})
export type CloudAgentsImage = typeof ImageSchema.Type

/** Highest use and Linux out-of-memory kills since the machine opened (PI-CLOUD-026). */
export const MachineMemorySchema = Schema.Struct({
  peakBytes: Count,
  totalBytes: Schema.Int.check(Schema.isGreaterThan(0)),
  kills: Count,
}).check(Schema.makeFilter(({ peakBytes, totalBytes }) => peakBytes <= totalBytes))
export type MachineMemory = typeof MachineMemorySchema.Type

/** Memory in GB, to the nearest tenth, without a trailing zero. */
export const memoryGB = (bytes: number): number => Math.round(bytes / 2 ** 30 * 10) / 10

const MachineSchema = Schema.Struct({
  id: Schema.String,
  agent: Schema.String,
  state: Schema.Literals(["starting", "running", "suspended", "ending"]),
  /** What the agent does now or waits for. */
  detail: Schema.optionalKey(Schema.String),
  /** The time that the machine ran before `runsSince`, which is absent while it does not run. */
  ranMs: Schema.Number,
  runsSince: Schema.optionalKey(Time),
  memory: Schema.optionalKey(MachineMemorySchema),
})
export type CloudAgentsMachine = typeof MachineSchema.Type

const MachinesSchema = Schema.Struct({
  rows: Schema.Array(MachineSchema),
  /** The estimated cost of this computer's machines today, in every project: `usd` at the time `at`, and `usdPerHour`
   *  from then on. Null while the price of a region where a machine ran is not known. */
  today: Schema.NullOr(Schema.Struct({ usd: Schema.Number, usdPerHour: Schema.Number, at: Time })),
})
export type CloudAgentsMachines = typeof MachinesSchema.Type

const RemainingSchema = Schema.Array(Schema.Struct({ object: Schema.String, reason: Schema.String }))

const Destination = { profile: Schema.String, region: Schema.String, account: Schema.String }

export const ViewSchema = Schema.Struct({
  access: Schema.optionalKey(AccessAssessmentSchema),
  /** The default for projects opened on this computer. Absent when automatic setup is off. */
  automatic: Schema.optionalKey(Schema.Struct(Destination)),
  /** Null until the project is set up. */
  project: Schema.NullOr(Schema.Struct({
    ...Destination, agents: PlacementSchema,
    /** The effective placement follows the global default rather than a project choice. */
    inherited: Schema.optionalKey(Schema.Literal(true)),
    /** The untracked environment files that the person allowed to go to AWS, relative to the project root. */
    environmentFiles: Schema.Array(Schema.String),
  })),
  /** AWS's list price of one machine in the project's region, or in a common one before the setup. Null until AWS
   *  answered. */
  usdPerMachineHour: Schema.NullOr(Schema.Number),
  /** Null until the project is set up. */
  image: Schema.NullOr(ImageSchema),
  /** The unattended setup of the project's image, from its confirmation until the image is ready (PI-CLOUD-024). Absent
   *  when none runs and the last one did not fail. It goes on when every client leaves. */
  setup: Schema.optionalKey(Schema.Struct({
    /** `preparing` checks the project and identifies credentials, `building` follows `image`, and
     *  `repairing` corrects the script after a build failed. */
    state: Schema.Literals(["preparing", "building", "repairing", "failed"]),
    startedAt: Time,
    /** How many builds it started. */
    builds: Count,
    /** Why it stopped, when it failed. */
    problem: Schema.optionalKey(ProblemSchema),
    /** Whether the log of the build that stopped it is there. */
    hasLog: Schema.optionalKey(Schema.Boolean),
  })),
  /** The work in the AWS account that runs now. It goes on when every client leaves. */
  work: Schema.NullOr(Schema.Struct({ kind: Schema.Literals(["sign-in", "setup", "removal"]), startedAt: Time })),
  /** How the last such work ended, until the next one starts. */
  ended: Schema.NullOr(Schema.Struct({
    kind: Schema.Literals(["sign-in", "setup", "removal"]),
    at: Time,
    problem: Schema.optionalKey(ProblemSchema),
    /** What a removal left in the account, and why. */
    remaining: Schema.optionalKey(RemainingSchema),
  })),
  /** AWS refuses the identity with which this computer runs machines. */
  identityProblem: Schema.NullOr(ProblemSchema),
  /** Null while no client watches them. */
  machines: Schema.NullOr(MachinesSchema),
})
export type CloudAgentsView = typeof ViewSchema.Type

const SnapshotSchema = Schema.Struct({ snapshotPosition: Schema.Number, cloudAgents: ViewSchema })
const PatchSchema = Schema.Struct({ kind: Schema.Literal("cloud_agents.changed"), cloudAgents: ViewSchema })

export const cloudAgentsDomain = defineProtocolDomain({
  domain: "cloud_agents",
  scope: "workspace",
  // One patch carries the whole view, so the newest supersedes any it overtook.
  delivery: "latest-collapsible",
  content: "whole-value",
  snapshot: { query: "cloudAgentsSnapshot", result: SnapshotSchema, deadline: "control" },
  patch: PatchSchema,
  view: { snapshot: (result) => result.cloudAgents, patch: (payload) => payload.cloudAgents },
})
export const cloudAgentsCursor = (): RuntimeCursorIdentity => ({ scope: "workspace", domain: cloudAgentsDomain.domain })

const ProblemAnswerSchema = Schema.Struct({ kind: Schema.Literal("problem"), problem: ProblemSchema })

/** The profiles of the AWS CLI and the regions of AWS, each with the one that the setup chooses first. */
const ProfilesSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("profiles"), profiles: Schema.Array(Schema.String), chosen: Schema.String, regions: Schema.Array(Schema.String) }),
  ProblemAnswerSchema,
])
export type CloudAgentsProfiles = typeof ProfilesSchema.Type

/** What a person reads before the one question of the account setup (PI-CLOUD-001). */
export const AccountPlanSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("plan"), region: Schema.String, account: Schema.String, usdPerMachineHour: Schema.Number,
    objects: Schema.Array(Schema.Struct({
      /** What the object is for, in plain words. */
      purpose: Schema.String,
      /** Its kind and name in AWS. */
      name: Schema.String,
      state: Schema.Literals(["new", "repaired", "kept"]),
    })),
  }),
  Schema.Struct({ ...ProblemAnswerSchema.fields, region: Schema.optionalKey(Schema.String) }),
])
export type CloudAgentsAccountPlan = typeof AccountPlanSchema.Type

/** What goes to AWS for the project's machine image. */
export const ProjectFilesSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("files"), files: Count, bytes: Schema.Number,
    /** Whether the project has the script that installs what it needs. */
    setupScript: Schema.Boolean,
    /** Each untracked environment file. The view's project tells which ones the person allowed. */
    environmentFiles: Schema.Array(Schema.String),
    /** The model that writes or corrects the setup script, when it is known. */
    model: Schema.optionalKey(Schema.String),
  }),
  ProblemAnswerSchema,
])
export type CloudAgentsProjectFiles = typeof ProjectFilesSchema.Type

const RemovedSchema = Schema.Struct({ images: Count, machines: Count })

/** What a person reads before the one question of a removal. */
export const RemovalPlanSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("removal"), account: Schema.String,
    /** What this installation has in the account, and what every installation has there together. */
    own: RemovedSchema, everyone: RemovedSchema,
    /** The projects of this computer that are set up in the account. */
    projects: Schema.Array(Schema.String),
    /** How many other installations of Flywheel use the account. */
    others: Count,
  }),
  ProblemAnswerSchema,
])
export type CloudAgentsRemovalPlan = typeof RemovalPlanSchema.Type

const DoneSchema = Schema.Union([Schema.Struct({ ok: Schema.Literal(true) }), Schema.Struct({ ok: Schema.Literal(false), error: Schema.String })])
export type CloudAgentsDone = typeof DoneSchema.Type
const refuse = (error: string): CloudAgentsDone => ({ ok: false, error })
const refuseRead = (message: string): typeof ProblemAnswerSchema.Type => ({ kind: "problem", problem: { message } })

/** Each mutation that spends money, or that makes or deletes something in AWS, carries `confirmedAccount`: the account
 *  number that only the shown plan or view gave. The service refuses another number. Such a mutation answers when its
 *  work started, and the view tells the rest.
 *
 *  The reads of AWS are mutations too, because a query has a deadline that a slow AWS CLI would miss. They change nothing. */
export const cloudAgentsProtocol = defineProtocolModule({
  id: "cloud-agents",
  projectOpen: { type: "cloud_agents.open_project" },
  domains: [cloudAgentsDomain],
  queries: [
    /** The end of the log of the last build that failed. */
    defineProtocolQuery({ query: "cloud_agents.build_log", result: Schema.Struct({ log: Schema.NullOr(Schema.String) }), deadline: "output" }),
  ],
  mutations: [
    /** An interactive client opened the project. Start automatic setup if eligible. */
    defineProtocolMutation({ type: "cloud_agents.open_project", repeats: "connection", fields: {}, result: DoneSchema, refuse }),
    /** States whether this connection shows the machines. Its end closes the watch. */
    defineProtocolMutation({ type: "cloud_agents.watch", repeats: "connection", fields: { open: Schema.Boolean }, result: DoneSchema }),
    defineProtocolMutation({ type: "cloud_agents.profiles", fields: {}, result: ProfilesSchema, refuse: refuseRead }),
    /** Without a region it takes that of the profile. */
    defineProtocolMutation({ type: "cloud_agents.account_plan", fields: { profile: Schema.NonEmptyString, region: Schema.optionalKey(Schema.NonEmptyString) }, result: AccountPlanSchema, refuse: refuseRead }),
    defineProtocolMutation({ type: "cloud_agents.project_files", fields: {}, result: ProjectFilesSchema, refuse: refuseRead }),
    defineProtocolMutation({ type: "cloud_agents.removal_plan", fields: {}, result: RemovalPlanSchema, refuse: refuseRead }),
    /** Runs the AWS CLI's own sign-in for a profile, which opens the browser of the project's computer. */
    defineProtocolMutation({ type: "cloud_agents.sign_in", fields: { profile: Schema.NonEmptyString }, result: DoneSchema, refuse }),
    defineProtocolMutation({ type: "cloud_agents.set_up", fields: { profile: Schema.NonEmptyString, region: Schema.NonEmptyString, confirmedAccount: AccountNumber }, result: DoneSchema, refuse }),
    /** The one confirmation of an unattended setup (PI-CLOUD-024). It carries where the image goes and the untracked
     *  environment files that go with it, as the person saw them. With `profile` it first sets up the AWS account. Without
     *  it, it goes on in the account that the project uses, also after a failure, and the service refuses a region or a file
     *  that the project no longer has. It lets a model write or correct the setup script. While one runs, a repeat joins it. */
    defineProtocolMutation({ type: "cloud_agents.start_setup", fields: {
      confirmedAccount: AccountNumber, region: Schema.NonEmptyString, environmentFiles: Schema.Array(Schema.NonEmptyString), profile: Schema.optionalKey(Schema.NonEmptyString),
      /** Only with a profile on first setup. The same confirmation enables setup for other projects. */
      automatic: Schema.optionalKey(Schema.Literal(true)),
    }, result: DoneSchema, refuse }),
    /** Enable for the shown project destination or disable for the shown global destination. */
    defineProtocolMutation({ type: "cloud_agents.automatic", fields: { enabled: Schema.Boolean, confirmedAccount: AccountNumber, region: Schema.NonEmptyString }, result: DoneSchema, refuse }),
    defineProtocolMutation({ type: "cloud_agents.place", fields: { agents: Schema.Union([PlacementSchema, Schema.Literal("default")]) }, result: DoneSchema, refuse }),
    /** Changes whether one untracked environment file can go to AWS, and leaves the choice of every other file. */
    defineProtocolMutation({ type: "cloud_agents.allow_file", fields: { path: Schema.NonEmptyString, allowed: Schema.Boolean }, result: DoneSchema, refuse }),
    defineProtocolMutation({ type: "cloud_agents.build", fields: { confirmedAccount: AccountNumber }, result: DoneSchema, refuse }),
    /** With `everyone` it also removes what other installations of Flywheel made. */
    defineProtocolMutation({ type: "cloud_agents.remove", fields: { confirmedAccount: AccountNumber, everyone: Schema.optionalKey(Schema.Literal(true)) }, result: DoneSchema, refuse }),
  ],
})

/** The view of a project while the module is off or its account service could not start. */
export const EMPTY_CLOUD_AGENTS_VIEW: CloudAgentsView = {
  project: null, usdPerMachineHour: null, image: null, work: null, ended: null, identityProblem: null, machines: null,
}
