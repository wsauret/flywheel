import { Schema } from "effect"
import { isEnvironmentFile } from "../landing/project-files.js"

/** What the account service asks the project's executor for: the setup script, written or corrected by a model
 *  (PI-CLOUD-025). The task's id in `projectTasks`. */
export const WRITE_SCRIPT_TASK = "write-setup-script"

/** The build that failed on the script that is there now. Absent for a project without a script. `setupScript` and
 *  `privateFiles` are those of the build's `ImageInputs`. By the first, a version which the person saved since then is not
 *  corrected, and by the second, no model gets a log that can hold values which are not in the project any more. */
const FailedBuildSchema = Schema.Struct({ setupScript: Schema.String, privateFiles: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)), reason: Schema.String, log: Schema.String })
const ScriptRequestSchema = Schema.Struct({ failedBuild: Schema.optionalKey(FailedBuildSchema) })
export type ScriptRequest = typeof ScriptRequestSchema.Type

const ScriptAnswerSchema = Schema.Union([
  /** The script is in the project as an uncommitted change. */
  Schema.Struct({ kind: Schema.Literal("written") }),
  /** Somebody saved the script meanwhile. That version stays, and nothing was written. */
  Schema.Struct({ kind: Schema.Literal("kept") }),
  /** A private file that the failed build held is not there any more as it was, so nobody can tell which values its log
   *  holds. No model got the log, and only a new build makes one that a model can get. */
  Schema.Struct({ kind: Schema.Literal("outdated") }),
  /** Only a person can go on. `reason` is a sentence for them. */
  Schema.Struct({ kind: Schema.Literal("blocked"), reason: Schema.String }),
])
export type ScriptAnswer = typeof ScriptAnswerSchema.Type

/** Files in which tools keep a login, by name. Git can list them, which says nothing about what they hold. */
const CREDENTIAL_NAMES = /^(?:\.envrc|.+\.env|\.npmrc|\.yarnrc|\.yarnrc\.yml|\.netrc|_netrc|\.pypirc|pip\.(?:conf|ini)|\.git-credentials|\.dockercfg|\.dockerconfigjson|auth\.json|(?:.*[-_.])?(?:credentials?|secrets?)(?:\.(?:json|ya?ml|toml|ini|xml|properties|txt|conf|cfg))?|nuget\.config|settings\.xml|gradle\.properties|\.terraformrc|terraform\.rc|.+\.tfvars(?:\.json)?|\.pgpass|\.my\.cnf|\.htpasswd|\.vault-token|kubeconfig|service[-_]?account.*\.json|id_(?:rsa|dsa|ecdsa|ed25519)|.+\.(?:pem|key|p8|p12|pfx|jks|keystore|ppk|kdbx))$/i
const CREDENTIAL_PATHS = /(?:^|\/)(?:\.docker\/config\.json|\.bundle\/config|\.aws\/config|\.kube\/config)$/i

/** Whether no model gets the content of the file. */
export const isPrivateFile = (path: string): boolean => isEnvironmentFile(path) || CREDENTIAL_NAMES.test(path.slice(path.lastIndexOf("/") + 1)) || CREDENTIAL_PATHS.test(path)

export const decodeScriptRequest = Schema.decodeUnknownSync(ScriptRequestSchema, { onExcessProperty: "error" })
export const decodeScriptAnswer = Schema.decodeUnknownSync(ScriptAnswerSchema)
