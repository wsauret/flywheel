import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import type { CloudAgentsProblem } from "../../../../protocol/modules/cloud-agents.js"
import type { SetupRefusal } from "../account/account-setup.js"
import { AwsError } from "../aws/aws-error.js"

const AGAIN = "Try it again in some minutes."

/** What a failed call tells the person, and what repairs it. */
export function problemOf(error: unknown): CloudAgentsProblem {
  if (!(error instanceof AwsError)) return { message: errorMessage(error) }
  const { failure, message } = error
  switch (failure.kind) {
    case "cli-missing": return { message, advice: "Install it from https://aws.amazon.com/cli/, then check again." }
    case "profile-unknown": return { message, advice: "Choose another profile, or make this one with the command.", command: `aws configure sso --profile ${failure.profile}` }
    case "sign-in-expired": return { message: `The AWS sign-in of the profile "${failure.profile}" expired.`, command: failure.signIn.command.join(" "), signIn: failure.profile }
    case "credentials-unavailable": return { message: `The AWS CLI gave no valid credentials for the profile "${failure.profile}".`, advice: "Run the command to see why, or choose another profile.", command: `aws sts get-caller-identity --profile ${failure.profile}` }
    case "region-off": return { message, advice: "Choose another region, or turn this one on in the account settings of the AWS console, which takes some minutes." }
    case "permission-missing": return { message, advice: "Choose a profile that has this right, or ask the administrator of the AWS account for it." }
    case "quota-exceeded": return { message, advice: "Ask AWS for a higher limit in the Service Quotas console, or choose another region." }
    case "throttled": case "unreachable": case "service-fault": return { message, advice: AGAIN }
    // The message of these says what to do, or AWS's own words are all there is.
    case "identity-missing": case "identity-refused": case "refused": return { message }
  }
}

/** Why Flywheel did not set up the account, with each object that it could not take back. */
export function setupProblem(refusal: SetupRefusal): CloudAgentsProblem {
  const left = refusal.leftBehind.length === 0 ? "" : ` These objects of the attempt are still in the account: ${refusal.leftBehind.join(", ")}. Set up again or remove them.`
  return refusal.kind === "rights-missing"
    ? {
      message: `The profile does not have the right ${refusal.permission}, so Flywheel set up nothing.${left}`,
      advice: "Ask an administrator of the AWS account to grant this policy, or choose a profile that has these rights.",
      policy: JSON.stringify(refusal.policy, null, 2),
    }
    : { message: `${refusal.reason} Flywheel does not change it, so it set up nothing.${left}`, advice: "Rename or delete it in AWS, or choose another account or region." }
}

export const unsupportedRegion = (region: string): CloudAgentsProblem =>
  ({ message: `AWS has no cloud machines in ${region}.`, advice: "Choose another region, such as us-west-2, us-east-1, or eu-west-1." })

export const accountChanged = (profile: string, account: string): CloudAgentsProblem =>
  ({ message: `The profile "${profile}" now reaches AWS account ${account}, not the one that you confirmed. Flywheel changed nothing.`, advice: "Check the account number, then confirm again." })
