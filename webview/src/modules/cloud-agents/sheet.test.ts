import assert from "node:assert/strict"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { accountReadyView, allowingView, CLOUD_AGENTS_ACCOUNT, failedAgainView, failedBuildView, machinesView, newProjectView, otherAccountPlan, planAnswer, removalAnswer, runningView, setupView } from "../../../../tests/fixtures/cloud-agents.js"
import { importBuiltModule } from "../../test-support/import-built-module.js"
import { loadSolidFixture } from "../../test-support/solid-transform.js"

const build = await Bun.build({
  entrypoints: [fileURLToPath(new URL("sheet-fixture.ts", import.meta.url))],
  target: "bun", conditions: ["browser"], format: "esm",
  plugins: [{ name: "cloud-agents-memory-host", setup(builder) {
    builder.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }))
    builder.onLoad({ filter: /focus-trap\.ts$/ }, () => ({ contents: "export function trapFocus() {}", loader: "js" }))
    builder.onLoad({ filter: /\.tsx$/ }, loadSolidFixture("memory-host"))
  } }],
})
if (!build.success) throw new Error(build.logs.map(String).join("\n"))
const output = build.outputs.find((item) => item.kind === "entry-point")
if (!output) throw new Error("Missing cloud agents fixture build")
const { mountCloudAgents }: typeof import("./sheet-fixture.js") = await importBuiltModule(output)

test("the setup asks once, with the account that the plan shows, and the work can be left", async () => {
  const sheet = mountCloudAgents(newProjectView)
  try {
    assert.match(sheet.text(), /so many can work at once without slowing this computer/)
    await sheet.click("Set up")
    assert.match(sheet.text(), /AWS account111122223333/)
    assert.equal(sheet.named("Each project you open")?.properties["aria-checked"], true)
    assert.match(sheet.text(), /files and Git history go to this AWS account.*credentials that the project's tools need.*Machines need this computer/)
    assert.equal(sheet.named("Upload .env")?.properties["aria-checked"], false)
    await sheet.click("Upload .env")
    assert.equal(sheet.named("Upload .env")?.properties["aria-checked"], true)
    assert.deepEqual(sheet.sent(), [])
    await sheet.click("Set up cloud agents")
    assert.deepEqual(sheet.sent(), [{ type: "cloud_agents.start_setup", confirmedAccount: CLOUD_AGENTS_ACCOUNT, profile: "default", region: "us-west-2", environmentFiles: [".env"], automatic: true }])
    sheet.publish({ ...newProjectView, work: { kind: "setup", startedAt: Date.now() } })
    await sheet.settle()
    assert.match(sheet.text(), /Setting up the AWS account.*You can close this window\./)
  } finally { sheet.dispose() }
})

test("the setup argument of the command opens the confirmation and starts nothing", async () => {
  const sheet = mountCloudAgents(newProjectView, { argument: "setup" })
  try {
    await sheet.settle()
    assert.ok(sheet.named("Set up cloud agents"))
    assert.deepEqual(sheet.sent(), [])
  } finally { sheet.dispose() }
})

test("Project scope survives a new snapshot and sends no global grant", async () => {
  const sheet = mountCloudAgents(newProjectView)
  try {
    await sheet.click("Set up")
    const project = sheet.named("This project")
    await sheet.click("This project")
    sheet.publish({ ...newProjectView })
    await sheet.settle()
    assert.equal(sheet.named("This project"), project)
    assert.equal(project?.properties["aria-checked"], true)
    await sheet.click("Set up cloud agents")
    assert.deepEqual(sheet.sent(), [{ type: "cloud_agents.start_setup", confirmedAccount: CLOUD_AGENTS_ACCOUNT, profile: "default", region: "us-west-2", environmentFiles: [] }])
  } finally { sheet.dispose() }
})

test("automatic setup shows progress and a failure before the project has a saved choice", async () => {
  const automatic = { profile: "sandbox", account: CLOUD_AGENTS_ACCOUNT, region: "us-west-2" }
  const view = { ...newProjectView, automatic }
  const setup = { startedAt: 1, builds: 0 }
  const sheet = mountCloudAgents({ ...view, setup: { ...setup, state: "preparing" } })
  try {
    await sheet.settle()
    assert.match(sheet.text(), /Setting up this projectAgents run on this computer until it is ready/)
    assert.equal(sheet.paragraph("Run agents on machines in your own AWS account"), undefined)
    sheet.publish({ ...view, setup: { ...setup, state: "failed", problem: { message: "Cannot read this repository." } } })
    await sheet.settle()
    assert.match(sheet.text(), /Cannot read this repository/)
    await sheet.click("Try again")
    assert.ok(sheet.named("AWS profile"))
    assert.deepEqual(sheet.sent(), [])
  } finally { sheet.dispose() }
})

test("a project that is turned on again follows automatic setup only at the same destination", async () => {
  const { project } = failedBuildView
  assert.ok(project)
  const automatic = { account: project.account, region: project.region, profile: project.profile }
  const view = { ...failedBuildView, automatic }
  const sheet = mountCloudAgents({ ...view, project: { ...project, inherited: true } })
  try {
    await sheet.settle()
    const placement = sheet.named("Run this project's new agents")
    await sheet.click("Run this project's new agents")
    const local = { ...view, project: { ...project, agents: "this-computer" as const } }
    sheet.publish(local)
    await sheet.settle()
    assert.equal(sheet.named("Run this project's new agents"), placement)
    await sheet.click("Run this project's new agents")
    sheet.publish({ ...local, automatic: { ...automatic, region: "us-east-1" } })
    await sheet.settle()
    assert.match(sheet.text(), /Set up each project you openIn AWS account 111122223333, us-east-1/)
    await sheet.click("Run this project's new agents")
    await sheet.click("Set up each project you open")
    assert.deepEqual(sheet.sent(), [
      { type: "cloud_agents.place", agents: "this-computer" },
      { type: "cloud_agents.place", agents: "default" },
      { type: "cloud_agents.place", agents: "cloud-machines" },
      { type: "cloud_agents.automatic", enabled: false, confirmedAccount: project.account, region: "us-east-1" },
    ])
  } finally { sheet.dispose() }
})

test("only a page beside the runtime offers to run the sign-in, and every page copies its command", async () => {
  const plan = { kind: "problem" as const, problem: { message: "The AWS sign-in expired.", command: "aws sso login --profile default", signIn: "default" } }
  for (const relay of [undefined, true] as const) {
    const sheet = mountCloudAgents(newProjectView, { plan, ...(relay ? { relay } : {}) })
    try {
      await sheet.click("Set up")
      assert.equal(sheet.paragraph("The AWS sign-in expired.")?.properties.role, "alert")
      assert.equal(sheet.named("Sign in") !== undefined, relay === undefined)
      assert.ok(sheet.named("Copy the command"))
    } finally { sheet.dispose() }
  }
})

test("a failed build starts the setup again and patches its progress in place, without a chat turn", async () => {
  const sheet = mountCloudAgents({ ...failedBuildView, access: { digest: "setup", proposals: [], gaps: ["Browser login required"] } })
  try {
    await sheet.settle()
    assert.match(sheet.text(), /could not find libfoo/)
    assert.doesNotMatch(sheet.text(), /Browser login required/)
    assert.ok(sheet.named("Machine access"))
    await sheet.click("Show log")
    assert.match(sheet.text(), /E: Unable to locate package libfoo/)
    await sheet.click("Try again")
    assert.deepEqual(sheet.sent(), [])
    await sheet.click("Build image")
    assert.deepEqual(sheet.sent(), [{ type: "cloud_agents.start_setup", confirmedAccount: CLOUD_AGENTS_ACCOUNT, region: "us-west-2", environmentFiles: [] }])
    assert.deepEqual([sheet.invoked, sheet.closed()], [[], 0])
    sheet.publish(setupView({ state: "repairing", builds: 1 }, failedBuildView.image))
    await sheet.settle()
    assert.match(sheet.text(), /correcting the setup script/)
    assert.doesNotMatch(sheet.text(), /could not find libfoo|Try again/)
    assert.ok(sheet.row("Machine image"))
  } finally { sheet.dispose() }
})

test("a live update patches the machines, the switch, and the actions in place", async () => {
  const sheet = mountCloudAgents(runningView)
  try {
    await sheet.settle()
    const kept = [sheet.row("Write the parser"), sheet.row("Machine image"), sheet.row("Cost today"), sheet.named("Run this project's new agents"), sheet.named("Rebuild image")]
    assert.ok(kept.every((node) => node !== undefined))
    const { machines, project } = runningView
    assert.ok(machines && project)
    // A second watcher keeps the rows in the snapshot across this sheet's reconnect.
    sheet.lanes.end()
    sheet.lanes.open()
    sheet.publish({ ...runningView })
    await sheet.settle()
    assert.deepEqual(sheet.mutations, [{ type: "cloud_agents.watch", open: true }, { type: "cloud_agents.watch", open: true }])
    assert.equal(sheet.row("Write the parser"), kept[0])
    sheet.publish({
      ...runningView,
      project: { ...project, agents: "this-computer" },
      image: { state: "ready", builtAt: Date.UTC(2026, 11, 24) },
      machines: { ...machines, rows: [{ id: "m0", agent: "New agent", state: "starting", ranMs: 0 }, ...machines.rows.map((row) => ({ ...row, detail: "bun run lint" }))] },
    })
    await sheet.settle()
    assert.match(sheet.text(), /3 machines/)
    assert.match(sheet.text(), /bun run lint\. Ran out of memory \(7\.8 of 8 GB\)/)
    assert.equal(sheet.named("Run this project's new agents")?.properties["aria-checked"], false)
    assert.deepEqual([sheet.row("Write the parser"), sheet.row("Machine image"), sheet.row("Cost today"), sheet.named("Run this project's new agents"), sheet.named("Rebuild image")], kept)
  } finally { sheet.dispose() }
})

test("a build that starts keeps the other actions, and machines that arrive, start, and end stay below them", async () => {
  const sheet = mountCloudAgents({ ...runningView, machines: null })
  try {
    await sheet.settle()
    const above = () => sheet.text().split("Remove from AWS")[0]
    const first = above()
    for (const rows of [runningView.machines?.rows ?? [], [], runningView.machines?.rows.slice(1) ?? []]) {
      sheet.publish(machinesView(rows))
      await sheet.settle()
      assert.equal(above(), first)
    }
    const kept = [sheet.named("Change account"), sheet.named("Remove from AWS")]
    assert.ok(kept.every((node) => node !== undefined))
    for (const image of [{ state: "building", startedAt: Date.now(), builtAt: 1 }, { state: "ready", builtAt: 1 }] as const) {
      sheet.publish({ ...runningView, image })
      await sheet.settle()
      assert.deepEqual([sheet.named("Change account"), sheet.named("Remove from AWS")], kept)
    }
  } finally { sheet.dispose() }
})

test("Machine access stays read-only and current as notes and credential sources change", async () => {
  const source = { kind: "file", path: ".config/service/token" } as const
  const access = { digest: "context", proposals: [{ source, purpose: "Read reports" }], gaps: ["Browser login required"] }
  const sheet = mountCloudAgents({ ...runningView, access })
  try {
    await sheet.settle()
    assert.doesNotMatch(sheet.text(), /Browser login required|Read reports|of 1 allowed|Review credentials/)
    await sheet.click("Machine access")
    const note = sheet.paragraph("Browser login required")
    assert.ok(note)
    const row = sheet.row("~/.config/service/token")
    assert.ok(row)
    assert.equal(sheet.named("~/.config/service/token"), undefined)
    assert.match(sheet.text(), /Read reports/)
    sheet.publish({ ...runningView, access: { ...access, proposals: [{ source, purpose: "List reports" }] } })
    await sheet.settle()
    assert.equal(sheet.row("~/.config/service/token"), row)
    assert.match(sheet.text(), /List reports/)
    sheet.publish({ ...runningView, access: { ...access, proposals: [] } })
    await sheet.settle()
    assert.doesNotMatch(sheet.text(), /List reports|Revoke all|Save selection/)
    assert.equal(sheet.paragraph("Browser login required"), note)
    assert.match(sheet.text(), /New machines get no credentials/)
    await sheet.click("Back")
    await sheet.click("Machine access")
    assert.match(sheet.text(), /Browser login required/)
    await sheet.click("Back")
    sheet.publish({ ...runningView, access: { ...access, gaps: [] } })
    await sheet.settle()
    await sheet.click("Machine access")
    assert.match(sheet.text(), /Read reports/)
    assert.doesNotMatch(sheet.text(), /Browser login required|Not available on machines/)
    sheet.publish({ ...runningView, access: { ...access, gaps: [], proposals: [] } })
    await sheet.settle()
    assert.match(sheet.text(), /New machines get no credentials/)
    await sheet.click("Back")
    assert.equal(sheet.named("Machine access"), undefined)
    assert.deepEqual(sheet.sent(), [])
  } finally { sheet.dispose() }
})

test("a switched environment file keeps its control, and the build names the account", async () => {
  const sheet = mountCloudAgents(accountReadyView)
  try {
    await sheet.settle()
    await sheet.click("Build image")
    const file = sheet.named("Upload .env")
    assert.equal(file?.properties["aria-checked"], false)
    await sheet.click("Upload .env")
    sheet.publish(allowingView(accountReadyView, ".env"))
    await sheet.settle()
    assert.equal(sheet.named("Upload .env"), file)
    assert.equal(file?.properties["aria-checked"], true)
    await sheet.click("Build image")
    assert.deepEqual(sheet.sent(), [{ type: "cloud_agents.allow_file", path: ".env", allowed: true }, { type: "cloud_agents.start_setup", confirmedAccount: CLOUD_AGENTS_ACCOUNT, region: "us-west-2", environmentFiles: [".env"] }])
  } finally { sheet.dispose() }
})

const PLAN = "cloud_agents.account_plan"
const FILES = "cloud_agents.project_files"
const REMOVAL = "cloud_agents.removal_plan"
/** Whether these are the same nodes, which a deep comparison would not tell. */
const same = <Node,>(now: readonly Node[], before: readonly Node[]): boolean => now.every((node, index) => node !== undefined && node === before[index])
type Mounted = ReturnType<typeof mountCloudAgents>
const pick = async (sheet: Mounted, choice: string, value: string) => { await sheet.click(choice); await sheet.click(value) }

test("another profile or region keeps every row, and nothing is sent until its own plan arrives", async () => {
  for (const [choice, value, target] of [["AWS profile", "sandbox", "sandbox"], ["Region", "us-east-1", "default"]] as const) {
    const sheet = mountCloudAgents(newProjectView)
    try {
      await sheet.click("Set up")
      await sheet.click("Upload .env")
      const nodes = () => [sheet.row("AWS account"), sheet.row("Machine price"), sheet.row("Project files"), sheet.named("Upload .env"), sheet.named("Set up cloud agents")]
      const kept = nodes()
      assert.ok(kept.every((node) => node !== undefined))
      sheet.late.held.add(PLAN)
      await pick(sheet, choice, value)
      assert.ok(same(nodes(), kept))
      assert.match(sheet.text(), /Updating….*AWS account111122223333/)
      assert.doesNotMatch(sheet.text(), /Reading/)
      assert.equal(sheet.named("Set up cloud agents")?.properties["aria-disabled"], true)
      await sheet.click("Set up cloud agents")
      await sheet.click("Upload .env")
      assert.deepEqual(sheet.sent(), [])
      assert.equal(sheet.named("Upload .env")?.properties["aria-checked"], true)
      sheet.late.take(PLAN).answer(otherAccountPlan)
      await sheet.settle()
      assert.ok(same(nodes(), kept))
      assert.match(sheet.text(), /AWS account999900001111/)
      // The file was allowed for the first account only.
      await sheet.click("Set up cloud agents")
      assert.deepEqual(sheet.sent(), [{ type: "cloud_agents.start_setup", confirmedAccount: "999900001111", profile: target, region: "us-east-1", environmentFiles: [], automatic: true }])
    } finally { sheet.dispose() }
  }
})

test("two quick picks show only the last plan, and a profile that cannot be read takes the other account away", async () => {
  const sheet = mountCloudAgents(newProjectView)
  try {
    await sheet.click("Set up")
    sheet.late.held.add(PLAN)
    await pick(sheet, "AWS profile", "sandbox")
    await pick(sheet, "Region", "us-east-1")
    const [first, second] = [sheet.late.take(PLAN), sheet.late.take(PLAN)]
    first.answer({ ...planAnswer, account: "555566667777" })
    await sheet.settle()
    assert.match(sheet.text(), /AWS account111122223333/)
    second.answer({ kind: "problem", problem: { message: "The AWS sign-in expired.", signIn: "sandbox" } })
    await sheet.settle()
    assert.doesNotMatch(sheet.text(), /111122223333|555566667777|Set up cloud agents/)
    assert.equal(sheet.paragraph("The AWS sign-in expired.")?.properties.role, "alert")
    await pick(sheet, "AWS profile", "default")
    await sheet.click("Sign in")
    assert.deepEqual(sheet.sent(), [])
  } finally { sheet.dispose() }
})

test("a build that fails keeps the image page and its refusal, and the removal, whose writes wait for the reread", async () => {
  const sheet = mountCloudAgents(runningView, { refusal: "The file left." })
  try {
    await sheet.click("Rebuild image")
    await sheet.click("Upload .env")
    const image = [sheet.row("AWS account"), sheet.named("Upload .env"), sheet.named("Rebuild image"), sheet.paragraph("The file left.")]
    assert.ok(image.every((node) => node !== undefined))
    sheet.late.held.add(FILES)
    sheet.publish(failedAgainView(2))
    await sheet.settle()
    assert.ok(same([sheet.row("AWS account"), sheet.named("Upload .env"), sheet.named("Rebuild image"), sheet.paragraph("The file left.")], image))
    await sheet.click("Rebuild image")
    await sheet.click("Upload .env")
    assert.equal(sheet.sent().length, 1)
    sheet.late.take(FILES).answer({ kind: "problem", problem: { message: "Cannot list the project files." } })
    await sheet.settle()
    assert.match(sheet.text(), /Not updated: Cannot list the project files\./)
    assert.ok(same([sheet.row("AWS account"), sheet.named("Upload .env"), sheet.named("Rebuild image")], image))
    await sheet.click("Rebuild image")
    await sheet.click("Upload .env")
    assert.equal(sheet.sent().length, 1)
    await sheet.click("Retry")
    sheet.late.take(FILES).answer()
    await sheet.settle()
    assert.doesNotMatch(sheet.text(), /Not updated/)
    assert.ok(sheet.named("Rebuild image") === image[2])
    await sheet.click("Rebuild image")
    assert.equal(sheet.sent().length, 2)
    await sheet.click("Back")
    await sheet.click("Remove from AWS")
    await sheet.click("Also remove")
    const removal = () => [sheet.row("Machine images"), sheet.named("Also remove"), sheet.named("Remove from AWS")]
    const kept = removal()
    sheet.late.held.add(REMOVAL)
    sheet.publish(failedAgainView(3))
    await sheet.settle()
    assert.ok(same(removal(), kept))
    await sheet.click("Remove from AWS")
    await sheet.click("Also remove")
    assert.equal(sheet.sent().length, 2)
    sheet.late.take(REMOVAL).answer({ ...removalAnswer, everyone: { images: 6, machines: 3 } })
    await sheet.settle()
    assert.ok(same(removal(), kept))
    assert.match(sheet.text(), /Machine images6/)
    sheet.publish(failedAgainView(4))
    await sheet.settle()
    sheet.late.take(REMOVAL).answer({ kind: "problem", problem: { message: "AWS did not answer." } })
    await sheet.settle()
    assert.match(sheet.text(), /Not updated: AWS did not answer\./)
    assert.match(sheet.text(), /Machine images6/)
    assert.ok(same(removal(), kept))
    await sheet.click("Remove from AWS")
    await sheet.click("Also remove")
    assert.equal(sheet.sent().length, 2)
    assert.match(sheet.text(), /Machine images6/)
    await sheet.click("Retry")
    sheet.late.take(REMOVAL).answer()
    await sheet.settle()
    assert.doesNotMatch(sheet.text(), /Not updated/)
    assert.ok(same(removal(), kept))
    await sheet.click("Remove from AWS")
    assert.equal(sheet.sent().length, 3)
    assert.deepEqual(sheet.sent().at(-1), { type: "cloud_agents.remove", confirmedAccount: CLOUD_AGENTS_ACCOUNT, everyone: true })
  } finally { sheet.dispose() }
})

test("a build that fails keeps the open confirmation, also when its reread fails, and Retry makes it work again", async () => {
  const sheet = mountCloudAgents(runningView, { plan: otherAccountPlan })
  try {
    await sheet.click("Change account")
    await sheet.click("Upload .env")
    const rows = () => [sheet.row("Machine price"), sheet.row("Project files"), sheet.named("Upload .env"), sheet.named("Set up cloud agents")]
    const kept = rows()
    assert.ok(kept.every((node) => node !== undefined))
    for (const type of [PLAN, FILES]) sheet.late.held.add(type)
    sheet.publish(failedAgainView(2))
    await sheet.settle()
    assert.ok(same(rows(), kept))
    await sheet.click("Set up cloud agents")
    sheet.late.take(PLAN).answer()
    await sheet.settle()
    assert.ok(same(rows(), kept))
    await sheet.click("Set up cloud agents")
    sheet.late.take(FILES).answer({ kind: "problem", problem: { message: "Cannot list the project files." } })
    await sheet.settle()
    assert.ok(same(rows(), kept))
    assert.match(sheet.text(), /Not updated: Cannot list the project files\./)
    await sheet.click("Set up cloud agents")
    assert.deepEqual(sheet.sent(), [])
    await sheet.click("Retry")
    sheet.late.take(FILES).answer()
    await sheet.settle()
    assert.doesNotMatch(sheet.text(), /Not updated/)
    assert.ok(same(rows(), kept))
    await sheet.click("Set up cloud agents")
    assert.deepEqual(sheet.sent(), [{ type: "cloud_agents.start_setup", confirmedAccount: "999900001111", profile: "sandbox", region: "us-east-1", environmentFiles: [".env"] }])
  } finally { sheet.dispose() }
})

test("the ways on of a failed reread stand under the scrolling page, and keep their place through a retry", async () => {
  const sheet = mountCloudAgents(runningView, { plan: otherAccountPlan })
  const problem = { kind: "problem", problem: { message: "The AWS sign-in expired.", command: "aws sso login --profile sandbox", signIn: "sandbox" } }
  try {
    await sheet.click("Change account")
    sheet.late.held.add(PLAN)
    sheet.publish(failedAgainView(2))
    await sheet.settle()
    sheet.late.take(PLAN).answer(problem)
    await sheet.settle()
    assert.doesNotMatch(sheet.part("sheet-body"), /Sign in|aws sso login/)
    assert.equal(sheet.part("sheet-footer"), "aws sso login --profile sandboxSign inCopy the command")
    // The strip above them states the reason once.
    assert.equal(sheet.text().split("The AWS sign-in expired.").length, 2)
    const kept = [sheet.named("Sign in"), sheet.named("Copy the command")]
    await sheet.click("Retry")
    await sheet.click("Sign in")
    assert.deepEqual(sheet.sent(), [])
    sheet.late.take(PLAN).answer(problem)
    await sheet.settle()
    assert.ok(same([sheet.named("Sign in"), sheet.named("Copy the command")], kept))
    await sheet.click("Sign in")
    assert.deepEqual(sheet.sent(), [{ type: "cloud_agents.sign_in", profile: "sandbox" }])
    await sheet.click("Retry")
    sheet.late.take(PLAN).answer()
    await sheet.settle()
    assert.equal(sheet.part("sheet-footer"), "")
  } finally { sheet.dispose() }
})

test("two rereads that fail each keep their own ways on, and another profile takes only those of the plan away", async () => {
  const sheet = mountCloudAgents(runningView, { plan: otherAccountPlan })
  try {
    await sheet.click("Change account")
    for (const type of [PLAN, FILES]) sheet.late.held.add(type)
    sheet.publish(failedAgainView(2))
    await sheet.settle()
    sheet.late.take(PLAN).answer({ kind: "problem", problem: { message: "The AWS sign-in expired.", signIn: "sandbox" } })
    await sheet.settle()
    const signIn = sheet.named("Sign in")
    assert.ok(signIn)
    sheet.late.take(FILES).answer({ kind: "problem", problem: { message: "Cannot list the project files.", command: "git status" } })
    await sheet.settle()
    assert.match(sheet.text(), /Not updated: The AWS sign-in expired\./)
    assert.equal(sheet.part("sheet-footer"), "Sign in")
    assert.ok(sheet.named("Sign in") === signIn)
    await pick(sheet, "AWS profile", "default")
    assert.match(sheet.text(), /Not updated: Cannot list the project files\./)
    assert.equal(sheet.part("sheet-footer"), "git statusCopy the command")
    assert.deepEqual(sheet.sent(), [])
  } finally { sheet.dispose() }
})

test("Check again keeps the problem of the files and its button, and a second press joins the read", async () => {
  const sheet = mountCloudAgents(newProjectView, { files: { kind: "problem", problem: { message: "Cannot list the project files." } } })
  try {
    await sheet.click("Set up")
    const nodes = () => [sheet.paragraph("Cannot list the project files."), sheet.named("Check again")]
    const kept = nodes()
    assert.ok(kept.every((node) => node !== undefined))
    sheet.late.held.add(FILES)
    await sheet.click("Check again")
    await sheet.click("Check again")
    assert.equal(sheet.late.waiting(FILES), 1)
    assert.ok(same(nodes(), kept))
    assert.equal(kept[1]?.properties["aria-busy"], true)
    sheet.late.take(FILES).answer()
    await sheet.settle()
    assert.ok(same(nodes(), kept))
    assert.equal(kept[1]?.properties["aria-busy"], undefined)
  } finally { sheet.dispose() }
})

test("the reason of a refused act stands in a place below the page that is always there, under the ways on of a failed reread", async () => {
  let refuses = true
  const sheet = mountCloudAgents(runningView, { get refusal() { return refuses ? "The file left." : undefined } })
  try {
    await sheet.click("Rebuild image")
    const place = sheet.element("cloud-agents-refusal")
    assert.ok(place)
    assert.equal(sheet.part("sheet-footer"), "")
    await sheet.click("Upload .env")
    assert.equal(sheet.part("cloud-agents-refusal"), "The file left.")
    const reason = sheet.paragraph("The file left.")
    sheet.late.held.add(FILES)
    sheet.publish(failedAgainView(2))
    await sheet.settle()
    sheet.late.take(FILES).answer({ kind: "problem", problem: { message: "The sign-in expired.", command: "git status" } })
    await sheet.settle()
    assert.equal(sheet.part("sheet-footer"), "git statusCopy the commandThe file left.")
    assert.ok(sheet.paragraph("The file left.") === reason)
    refuses = false
    sheet.late.held.delete(FILES)
    await sheet.click("Retry")
    await sheet.click("Upload .env")
    assert.equal(sheet.part("sheet-footer"), "")
    assert.ok(sheet.element("cloud-agents-refusal") === place)
  } finally { sheet.dispose() }
})
