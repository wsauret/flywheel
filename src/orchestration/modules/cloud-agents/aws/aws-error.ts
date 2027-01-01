/** Why a call to AWS did not succeed. A caller decides by `kind`: a person can repair the first four at the
 *  AWS CLI, which only setup and removal use, the next one in the AWS console, and the next two with a new setup. An
 *  administrator can grant the missing permission, and time can repair the last four. */
export type AwsFailure =
  | { readonly kind: "cli-missing" }
  | { readonly kind: "profile-unknown"; readonly profile: string }
  /** `signIn` is the profile whose sign-in repairs `profile`, which can be a source profile of it, and the
   *  command that starts that sign-in. */
  | { readonly kind: "sign-in-expired"; readonly profile: string; readonly signIn: { readonly profile: string; readonly command: readonly string[] } }
  | { readonly kind: "credentials-unavailable"; readonly profile: string }
  /** The account has not turned on the region, which AWS asks for each newer one. */
  | { readonly kind: "region-off"; readonly region: string }
  /** This computer has no cloud identity for the account and region. */
  | { readonly kind: "identity-missing"; readonly account: string; readonly region: string }
  /** AWS refuses the cloud identity, for example because an administrator removed it. A network fault is
   *  `unreachable` instead. */
  | { readonly kind: "identity-refused"; readonly account: string; readonly region: string; readonly detail: string }
  /** `permission` is the IAM action, such as `s3:CreateBucket`. */
  | { readonly kind: "permission-missing"; readonly permission: string }
  /** AWS refused the request itself, such as for an object that does not exist. `code` is AWS's own name for the reason. */
  | { readonly kind: "refused"; readonly permission: string; readonly status: number; readonly code: string; readonly detail: string }
  | { readonly kind: "quota-exceeded"; readonly permission: string; readonly detail: string }
  | { readonly kind: "throttled"; readonly permission: string }
  /** No answer came, so nobody knows what AWS did. The network of this computer can be the cause. */
  | { readonly kind: "unreachable"; readonly permission: string; readonly host: string }
  /** AWS failed, had no capacity, or gave an answer that Flywheel cannot read. */
  | { readonly kind: "service-fault"; readonly permission: string; readonly detail: string }

/** A failed AWS call. The message is for a person. It never holds a credential or the body of an answer,
 *  because S3 repeats the session token in the body of some refusals. */
export class AwsError extends Error {
  constructor(readonly failure: AwsFailure) {
    super(describe(failure))
    this.name = "AwsError"
  }
}

function describe(failure: AwsFailure): string {
  switch (failure.kind) {
    case "cli-missing": return "The AWS CLI is not installed, or it is not on the PATH of your login shell."
    case "profile-unknown": return `The AWS CLI has no usable profile "${failure.profile}".`
    case "sign-in-expired": return `The AWS sign-in of profile "${failure.profile}" expired. Run \`${failure.signIn.command.join(" ")}\`.`
    case "credentials-unavailable": return `The AWS CLI gave no valid credentials for profile "${failure.profile}". Run \`aws sts get-caller-identity --profile ${failure.profile}\` to see why.`
    case "region-off": return `The AWS account has not turned on the region ${failure.region}.`
    case "identity-missing": return `This computer has no identity for cloud machines in AWS account ${failure.account}, ${failure.region}. Set up cloud agents again.`
    case "identity-refused": return `AWS account ${failure.account} refuses this computer's identity for cloud machines in ${failure.region}: ${failure.detail} Set up cloud agents again to repair it.`
    case "permission-missing": return `AWS did not permit ${failure.permission}.`
    case "refused": return `AWS refused ${failure.permission}: ${failure.detail}`
    case "quota-exceeded": return `The AWS account reached a limit at ${failure.permission}: ${failure.detail}`
    case "throttled": return `AWS limited the rate of ${failure.permission}, also after repeated attempts.`
    case "unreachable": return `AWS could not complete ${failure.permission}: ${failure.host} did not answer.`
    case "service-fault": return `AWS could not complete ${failure.permission}: ${failure.detail}`
  }
}

/** Whether no answer came from AWS, which says nothing about the request. */
export const isUnreachable = (error: unknown): boolean => error instanceof AwsError && error.failure.kind === "unreachable"

/** Whether `error` is AWS's refusal under one of `codes`. */
export function isRefusal(error: unknown, ...codes: readonly string[]): boolean {
  return error instanceof AwsError && error.failure.kind === "refused" && codes.includes(error.failure.code)
}

/** Runs `read`, and answers undefined when AWS refuses it because the object does not exist. */
export async function unlessAbsent<T>(read: () => Promise<T>, ...codes: readonly string[]): Promise<T | undefined> {
  try {
    return await read()
  } catch (error) {
    if (isRefusal(error, ...codes)) return undefined
    throw error
  }
}
