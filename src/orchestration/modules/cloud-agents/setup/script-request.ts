import { Schema } from "effect"
import { AccessAssessmentSchema } from "../../../../protocol/modules/cloud-agents/access.js"

/** What the account service asks the project's executor for: the setup script, written or corrected by a model
 *  (PI-CLOUD-025). The task's id in `projectTasks`. */
export const WRITE_SCRIPT_TASK = "write-setup-script"

/** The build that failed on the script that is there now. Absent unless a build failed. `setupScript` and
 *  `privateFiles` are those of the build's `ImageInputs`. By the first, a version which the person saved since then is not
 *  corrected, and by the second, no model gets a log that can hold values which are not in the project any more. */
const FailedBuildSchema = Schema.Struct({ setupScript: Schema.String, privateFiles: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)), reason: Schema.String, log: Schema.String })
const ScriptRequestSchema = Schema.Struct({
  /** Return only the guidance identity, without model access or any script operation. */
  inspect: Schema.optionalKey(Schema.Literal(true)),
  failedBuild: Schema.optionalKey(FailedBuildSchema),
  /** Assess existing scripts too. A background check can skip a matching assessment. */
  assess: Schema.optionalKey(Schema.Boolean),
  knownDigest: Schema.optionalKey(AccessAssessmentSchema.fields.digest),
})
export type ScriptRequest = typeof ScriptRequestSchema.Type

const ScriptAnswerSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("guidance"), digest: AccessAssessmentSchema.fields.digest }),
  /** The script is in the project as an uncommitted change. */
  Schema.Struct({ kind: Schema.Literal("written"), assessment: Schema.optionalKey(AccessAssessmentSchema) }),
  /** The plan is unchanged, or somebody saved the script meanwhile. A concurrent save carries no assessment. */
  Schema.Struct({ kind: Schema.Literal("kept"), assessment: Schema.optionalKey(AccessAssessmentSchema) }),
  /** A private file that the failed build held is not there any more as it was, so nobody can tell which values its log
   *  holds. No model got the log, and only a new build makes one that a model can get. */
  Schema.Struct({ kind: Schema.Literal("outdated") }),
  /** Only a person can go on. `reason` is a sentence for them. */
  Schema.Struct({ kind: Schema.Literal("blocked"), reason: Schema.String }),
])
export type ScriptAnswer = typeof ScriptAnswerSchema.Type

export const decodeScriptRequest = Schema.decodeUnknownSync(ScriptRequestSchema, { onExcessProperty: "error" })
export const decodeScriptAnswer = Schema.decodeUnknownSync(ScriptAnswerSchema)
