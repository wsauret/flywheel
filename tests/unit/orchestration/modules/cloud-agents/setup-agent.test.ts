import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { globalConfigFile } from "../../../../../src/infra/platform/files/paths.js"
import type { CommandMethod, CommandSession } from "../../../../../src/orchestration/app-service/definitions/commands/command-host.js"
import { startSetupAgent } from "../../../../../src/orchestration/modules/cloud-agents/control/setup-agent.js"
import { temporaryDirectories, testDirectories } from "../../../../helpers/directories.js"

const temporary = temporaryDirectories()
const ACCOUNT = "123456789012"

/** The turn text that the setup agent of a set-up project starts with. */
async function contextOn(platform: NodeJS.Platform, projectRoot: string): Promise<string | undefined> {
  const directories = { ...testDirectories(projectRoot), userDataRoot: temporary("cloud-agents-setup-") }
  writeFileSync(globalConfigFile(directories.userDataRoot), `[cloud_agents.projects.${JSON.stringify(projectRoot)}]\nprofile = "work"\nregion = "us-east-2"\naccount = "${ACCOUNT}"\nagents = "cloud-machines"\n`)
  const methods: CommandMethod[] = []
  const session: Pick<CommandSession, "startMethod"> = { startMethod: async (method) => { methods.push(method); return { kind: "none" } } }
  expect(await startSetupAgent({ session, directories }, platform)).toEqual({ kind: "none" })
  return methods[0]?.context
}

test("the setup agent gets a command that PowerShell runs on Windows", async () => {
  const context = await contextOn("win32", String.raw`C:\Work\Ann's app`)
  expect(context).toStartWith("FLYWHEEL is `& '")
  expect(context).toEndWith(String.raw`' '--project-root' 'C:\Work\Ann''s app'` + `\`.\nACCOUNT is \`${ACCOUNT}\`.`)
})

test("the setup agent gets a command that Bash runs on macOS and Linux", async () => {
  const context = await contextOn("linux", "/work/Ann's app")
  expect(context).toStartWith("FLYWHEEL is `'")
  expect(context).toEndWith(String.raw`' '--project-root' '/work/Ann'\''s app'` + `\`.\nACCOUNT is \`${ACCOUNT}\`.`)
})
