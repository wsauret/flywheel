import { Schema } from "effect"
import { AccountPlanSchema, ProjectFilesSchema, RemovalPlanSchema, ViewSchema } from "../cloud-agents.js"

/** What `flywheel cloud-agents` asks the account service on an account attach that opens no project (`AccountAttach`
 *  intent `module`). A request with `confirmedAccount` changes something in AWS and needs the number that a plan gave. */
const at = { projectRoot: Schema.NonEmptyString }
const choice = { profile: Schema.optionalKey(Schema.NonEmptyString), region: Schema.optionalKey(Schema.NonEmptyString) }
const confirmedAccount = Schema.NonEmptyString
/** Public records exchanged over the managed machine's authenticated SSH connection. */
export const MachineDestinationSchema = Schema.Struct({
  account: Schema.String.check(Schema.isPattern(/^\d{12}$/)),
  region: Schema.NonEmptyString,
  instance: Schema.String.check(Schema.isPattern(/^i-[a-f0-9]+$/)),
})
export const MachineCertificateSchema = Schema.Struct({ ...MachineDestinationSchema.fields, authority: Schema.NonEmptyString })
export const MachineRegistrationSchema = Schema.Struct({
  ...MachineCertificateSchema.fields,
  profile: Schema.NonEmptyString,
  trustAnchorArn: Schema.NonEmptyString,
  profileArn: Schema.NonEmptyString,
})
export type MachineRegistration = typeof MachineRegistrationSchema.Type

const RequestSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal("machine-certificate"), ...at }),
  Schema.Struct({ type: Schema.Literal("register-machine"), ...at, registration: MachineRegistrationSchema }),
  Schema.Struct({ type: Schema.Literal("status"), ...at }),
  Schema.Struct({ type: Schema.Literal("idle"), ...at }),
  Schema.Struct({ type: Schema.Literal("log"), ...at }),
  Schema.Struct({ type: Schema.Literal("files"), ...at }),
  Schema.Struct({ type: Schema.Literal("account-plan"), ...at, ...choice }),
  Schema.Struct({ type: Schema.Literal("removal-plan"), ...at, ...choice }),
  Schema.Struct({ type: Schema.Literal("set-up"), ...at, profile: Schema.NonEmptyString, region: Schema.NonEmptyString, confirmedAccount, ensureImage: Schema.optionalKey(Schema.Literal(true)) }),
  Schema.Struct({ type: Schema.Literal("build"), ...at, confirmedAccount }),
  Schema.Struct({ type: Schema.Literal("remove"), ...at, ...choice, confirmedAccount, everyone: Schema.optionalKey(Schema.Literal(true)) }),
])
export type CloudAgentsAccountRequest = typeof RequestSchema.Type

/** Each request gets one answer of its own kind. `set-up`, `build`, and `remove` get `refused`, or a `view` at each
 *  change until their work ended. The work goes on when the request leaves first. */
const AnswerSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal("machine-certificate"), certificate: MachineCertificateSchema }),
  Schema.Struct({ type: Schema.Literal("idle"), idle: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literal("view"), view: ViewSchema }),
  Schema.Struct({ type: Schema.Literal("log"), log: Schema.NullOr(Schema.String) }),
  Schema.Struct({ type: Schema.Literal("files"), files: ProjectFilesSchema }),
  /** `profile` is the one that the plan is for. */
  Schema.Struct({ type: Schema.Literal("account-plan"), profile: Schema.String, plan: AccountPlanSchema }),
  Schema.Struct({ type: Schema.Literal("removal-plan"), plan: RemovalPlanSchema }),
  Schema.Struct({ type: Schema.Literal("refused"), error: Schema.String }),
])
export type CloudAgentsAccountAnswer = typeof AnswerSchema.Type

/** Strict: the request arrives at the service from a client of the same lane. */
export const decodeCloudAgentsRequest = Schema.decodeUnknownSync(RequestSchema, { onExcessProperty: "error" })
export const decodeCloudAgentsAnswer = Schema.decodeUnknownSync(AnswerSchema)
