import { X509Certificate } from "node:crypto"
import { Option, Schema } from "effect"
import { redactSecrets } from "../../../../infra/redact-secrets.js"
import { MachineCertificateSchema, type MachineRegistration } from "../../../../protocol/modules/cloud-agents/account-requests.js"
import type { MachineProject, MachineSetupHost } from "../../../module-contract/cli-contribution.js"
import { identityName } from "../account/account-objects.js"
import { registerMachineObjects } from "../account/account-setup.js"
import { machineInstallation } from "../control/managed-installation.js"
import { createAwsCli, type AwsCliPorts } from "../aws/aws-cli.js"
import { createAwsCliCredentials } from "../aws/aws-cli-credentials.js"
import { createAwsClient } from "../aws/aws-client.js"
import { accountChanged, setupProblem } from "../control/problems.js"

const decodeCertificate = Schema.decodeUnknownOption(Schema.fromJsonString(MachineCertificateSchema), { onExcessProperty: "error" })

/** Reject a different subject or a bundle containing anything besides the single public certificate. */
function checkedAuthority(text: string, name: string): string {
  try {
    const certificate = new X509Certificate(text)
    if (certificate.ca && certificate.subject === `CN=${name} authority` && certificate.toString() === text && certificate.verify(certificate.publicKey)) return text
  } catch {
    // Never repeat the received text or a decoder error.
  }
  throw new Error("The machine did not return a valid public certificate for this installation.")
}

/** Runs on the initiating computer. The local profile and verified instance select all AWS objects.
 *  SSH returns only the host's public certificate and takes back only its public registration. */
export async function enrollMachine(host: MachineSetupHost, project: MachineProject, cli: AwsCliPorts, request = fetch): Promise<void> {
  const { root, profile, account, region, instance } = project
  const command = `cd ${host.shellQuoted(root)} && "$HOME/.local/bin/flywheel" cloud-agents setup`
  const run = async (args: string, output: (line: string) => void, failure: string) => {
    const operation = await host.start(`${command} ${args}`, { output, say: line => host.error(redactSecrets(line)) })
    try {
      if (await operation.exited !== 0) throw new Error(failure)
    } finally {
      await operation.end()
    }
  }

  host.print(`Registering the machine for Cloud agents in AWS account ${account}, ${region}.`)
  const lines: string[] = []
  await run("--machine-certificate", line => lines.push(line), "Cannot prepare the machine identity. Check Flywheel on the machine and repeat setup.")
  const result = decodeCertificate(lines.join("\n"))
  if (Option.isNone(result) || result.value.instance !== instance || result.value.account !== account || result.value.region !== region) {
    throw new Error("The machine did not confirm the selected AWS account, region and instance.")
  }
  const installation = machineInstallation(instance)
  const authority = checkedAuthority(result.value.authority, identityName(installation, region))

  // Even a refresh of the profile could switch accounts after STS. Use this one export or fail.
  const source = createAwsCliCredentials(createAwsCli(cli), profile)
  const held = await source.current()
  const credentials = { ...source, current: async () => held }
  const aws = createAwsClient({ credentials, region, signal: new AbortController().signal, fetch: request })
  const actual = await aws.account()
  if (actual !== account) throw new Error(accountChanged(profile, actual).message)
  const setup = await registerMachineObjects(aws, account, installation, authority)
  if (setup.kind !== "ready") throw new Error(setupProblem(setup).message)
  const { trustAnchorArn, profileArn } = setup.identity
  const registration: MachineRegistration = { instance, account, region, profile, authority, trustAnchorArn, profileArn }
  await run(`--machine-registration ${host.shellQuoted(JSON.stringify(registration))}`, line => host.print(redactSecrets(line)),
    "The machine image is not ready. Check model access and /cloud-agents on the machine, then repeat setup.")
}
