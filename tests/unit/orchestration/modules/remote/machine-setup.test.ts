import { describe, expect, test } from "bun:test"
import { Redacted } from "effect"
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, posix } from "node:path"

import { runMachines } from "../../../../../src/orchestration/modules/remote/cli/machines.js"
import type { SetupClient } from "../../../../../src/orchestration/modules/remote/cli/machine-pairing.js"
import { runMachineSetup, type MachineSetupDependencies } from "../../../../../src/orchestration/modules/remote/cli/machine-setup.js"
import type { SshCommand } from "../../../../../src/orchestration/modules/remote/terminal/ssh-run.js"
import { lingerNotice } from "../../../../../src/protocol/client/copy/process-initiation-copy.js"
import type { Placement } from "../../../../../src/protocol/modules/remote/relay-protocol.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { box, fakeClient, LINK, MACHINE, placement, RELEASE } from "./_machine-client.js"
import { loopbackHost, machineHome } from "./_machine-loopback.js"

/** `flywheel remote machines setup` on the person's own computer
 *  (PI-REMOTE-037, PI-REMOTE-039, PI-REMOTE-040). The relay client and the SSH run are fakes: the client
 *  pairs from `LINK` and creates projects as the machine answers, and the
 *  run replays what SSH and the machine would write. */

/** The SSH run that pairs: the machine's pairing window shows `LINK`. */
const PAIRING = { output: [LINK], status: 0 }
const temporary = temporaryDirectories()
const TARGET = { output: [JSON.stringify({ home: "/home/me", root: "/home/me/project", repositoryRoot: "/home/me/project", repository: "github.com/octocat/spoon-knife" })], status: 0 }
const SIGNED_IN = { output: ["flywheel-github already octocat"], status: 0 }
/** The machine's reason for a clone that git had no credential for. */
const REFUSED = "The machine could not read me/private. Check the name, and give the machine git access to it: run `gh auth login` and `gh auth setup-git` on the machine, or set up an SSH key or a git credential helper there. Git said: fatal: could not read Username for 'https://github.com': terminal prompts disabled"

interface Script { readonly say?: readonly string[]; readonly questions?: readonly string[]; readonly output?: readonly string[]; readonly status: number }

/** What a command of setup is for, by text that only it holds. */
const KINDS = [["signin", "aws sso login"], ["setup", "cloud-agents setup --ensure-image"], ["pair", "remote pair"], ["github", "gh auth"], ["github", "auth login"], ["inspect", "--inspect-project"], ["tools", "mise"], ["receive", "--receive"], ["identity", "git config"]] as const

/** The machine behind SSH, with its account home at `home`. It answers each
 *  command by what the command is for, and the real receiver takes uploads. */
function fakeSsh(scripts: { readonly signin?: Script; readonly build?: Script; readonly pair?: Script; readonly github?: Script; readonly inspect?: Script | ((placement: string) => Script); readonly tools?: Script; readonly home?: string; readonly cutAfterParts?: number } = {}) {
  const home = scripts.home ?? machineHome(temporary("fw-machine-"))
  const loopback = loopbackHost(home, scripts.cutAfterParts === undefined ? {} : { cutAfterParts: scripts.cutAfterParts })
  const runs: { readonly kind: string; readonly command: readonly string[]; readonly env: SshCommand["env"]; readonly answers: string[]; ended: boolean }[] = []
  const runner: MachineSetupDependencies<SetupClient>["runSsh"] = async ({ words: command, env, stdin }, terminal) => {
    const last = command.at(-1) ?? ""
    const kind = KINDS.find(([, text]) => last.includes(text))?.[0] ?? "other"
    const answers: string[] = []
    const run = { kind, command, env, answers, ended: false }
    runs.push(run)
    const end = async () => { run.ended = true }
    if (kind === "receive") return await loopback.host.start(last, terminal, stdin)
    const inspect = scripts.inspect ?? TARGET
    const answer = new Map<string, Script>([
      ["signin", scripts.signin ?? { status: 0 }], ["setup", scripts.build ?? { status: 0 }],
      ["pair", scripts.pair ?? PAIRING], ["github", scripts.github ?? SIGNED_IN], ["tools", scripts.tools ?? { status: 0 }],
      ["inspect", typeof inspect === "function" ? inspect(last) : inspect],
    ])
    const script = answer.get(kind) ?? { status: 0 }
    for (const line of script.say ?? []) terminal.say(line)
    try {
      for (const question of script.questions ?? []) run.answers.push(await terminal.ask(question, true, new AbortController().signal))
    } catch (cause) {
      // A question nobody answered ends the run, which then rejects with it.
      const exited = Promise.reject(cause)
      exited.catch(() => {})
      return { exited, end }
    }
    for (const line of script.output ?? []) terminal.output(line)
    return { exited: Promise.resolve(script.status), end }
  }
  return { runner, runs, home, kinds: () => runs.map(({ kind }) => kind) }
}

/** What the fake prompt answers to stand for Ctrl+C, and the rejection it makes. */
const CTRL_C = "<ctrl-c>"
class Interrupted extends Error {}

const unused = (): never => { throw new Error("not used here") }

function setup(client: ReturnType<typeof fakeClient>, ssh: ReturnType<typeof fakeSsh>, answers: readonly string[], mode: { readonly interactive?: boolean } = {}) {
  const printed: string[] = []
  const errors: string[] = []
  const asked: { readonly question: string; readonly secret: boolean; readonly trimmed: boolean }[] = []
  /** What reached the machine's account, and the relay, in order. */
  const sent: string[] = []
  const opened: string[] = []
  const browsed: string[] = []
  const pending = [...answers]
  const accountHome = realpathSync(temporary("fw-setup-"))
  const projectRoot = join(accountHome, "project")
  const deps: MachineSetupDependencies<typeof client> = {
    directories: { accountHome, userDataRoot: join(accountHome, ".flywheel"), projectRoot, executionCwd: projectRoot },
    runCommand: async (command) => ({ stdout: command.at(-1) === "user.name" ? "Ann O'Hara\n" : "", stdoutBytes: new Uint8Array(), stderr: "", exitCode: 0, timedOut: false }),
    print: (line) => { printed.push(line) },
    error: (line) => { errors.push(line) },
    interactive: mode.interactive ?? true,
    prompt: async (question, options) => {
      asked.push({ question, secret: options?.secret === true && options.keyHint === false, trimmed: options?.trim !== false })
      // A wait that another source can settle, such as the GitHub sign-in's,
      // waits as a person who types nothing does, until that source settles
      // it. SSH's questions, answered as typed, take the next answer.
      const signal = options?.signal
      if (signal !== undefined && options?.trim !== false) return await new Promise<string>((_resolve, reject) => { signal.addEventListener("abort", () => { reject(new Error("settled elsewhere")) }, { once: true }) })
      const answer = pending.shift()
      if (answer === undefined) throw new Error(`no answer for: ${question}`)
      if (answer === CTRL_C) throw new Interrupted()
      return answer
    },
    cancelledPromptStatus: (cause) => cause instanceof Interrupted ? 130 : undefined,
    release: RELEASE,
    repository: "someone/flywheel",
    openClient: async () => client,
    runSsh: ssh.runner,
    profiles: () => ({ id: "work", availableProfiles: [{ id: "default", displayName: "Default" }, { id: "work", displayName: "Work" }, { id: "team-2", displayName: "Team" }], retirements: {} }),
    projects: () => [],
    settings: () => Redacted.make("theme = \"dark\"\n"),
    openAccount: async () => ({
      home: ssh.home,
      // The fake `sendProfile` never calls it.
      runtime: { query: unused, dispatch: unused, subscribe: unused },
      adoptProfile: async ({ id }) => `${id}-there`,
      adoptSettings: async (_text, profile) => { sent.push(`settings ${profile?.from ?? "alone"}`); return 1 },
      exists: async (paths) => paths.map((path) => existsSync(path)),
      close: async () => {},
    }),
    sendProfile: async (_runtime, { from, to }) => { sent.push(`profile ${from} as ${to}`); return true },
    sendProfileThrough: async (sentThrough, selection, profileId) => {
      sentThrough.close()
      sent.push(`profile ${profileId} through ${selection.placementId}`)
      return 0
    },
    cleaningUp: async (_cleanUp, work) => await work(),
    open: async (handoff) => {
      opened.push(handoff)
      return 0
    },
    openUrl: async (url) => {
      browsed.push(url)
      return true
    },
  }
  return { deps, printed, errors, asked, sent, opened, browsed }
}

function save(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

function withClone(run: ReturnType<typeof setup>, remote = "git@github.com:Octocat/Spoon-Knife.git"): typeof run.deps {
  const { projectRoot } = run.deps.directories
  mkdirSync(join(projectRoot, ".git"), { recursive: true })
  return {
    ...run.deps,
    runCommand: async (command) => {
      if (command.includes("--error-unmatch")) return { stdout: "", stdoutBytes: new Uint8Array(), stderr: "", exitCode: command.at(-1) === join(projectRoot, "tracked") ? 0 : 1, timedOut: false }
      const stdout = command.includes("ls-files") ? ".env\0nested/.env.local\0" : `remote.origin.url ${remote}\n`
      return { stdout, stdoutBytes: Buffer.from(stdout), stderr: "", exitCode: 0, timedOut: false }
    },
  }
}

/** Two local projects, the current folder inside the second one. */
function withProjects(run: ReturnType<typeof setup>): typeof run.deps {
  const { accountHome } = run.deps.directories
  const [first, second] = [join(accountHome, "first"), join(accountHome, "second")]
  save(join(first, "a.txt"), "first")
  save(join(second, "b.txt"), "second")
  save(join(second, ".env"), "TOKEN=fixture-value\n")
  return { ...run.deps, directories: { ...run.deps.directories, projectRoot: second, executionCwd: second }, projects: () => [{ root: first, label: "first" }, { root: second, label: "second" }] }
}

const AWS = ["--aws", "--aws-profile", "sandbox", "--region", "us-east-2"]
const ACCOUNT = "123456789012"

function managed(ssh: ReturnType<typeof fakeSsh>) {
  const events: string[] = []
  const aws = ({ profile, region }: { profile: string; region: string }) => ({
    async plan() {
      events.push(`plan ${profile} ${region}`)
      return { account: ACCOUNT, home: ssh.home, summary: `AWS account ${ACCOUNT}, ${region}: EC2 $0.10/hour, disk $8/month` }
    },
    async ensure() {
      events.push("ensure")
      return { instance: "i-1234", guard: (command: string) => command, ssh: { words: ["ssh", "managed"], env: {} }, async cleanup() { events.push("cleanup") } }
    },
    async status() { events.push("status"); return "stopped" },
    async start() { events.push("start"); return "started" },
    async stop() { events.push("stop"); return "stopped" },
    async removalPlan() { events.push("status"); return { account: ACCOUNT, summary: "stopped", target: "target" } },
    async remove(disk: boolean) { events.push(disk ? "delete disk" : "retain disk"); return "removed" },
  })
  return { aws, events }
}

describe("managed AWS machine", () => {
  test("before any spend, one decision covers the price and the exact clone, including private files", async () => {
    const ssh = fakeSsh()
    const { aws, events } = managed(ssh)
    const run = setup(fakeClient(), ssh, ["n"])
    const deps = withProjects(run)
    expect(await runMachineSetup([...AWS, "--clone", "second"], { ...deps, aws, machineEstimates: [async region => `Workers in ${region}: $0.05/hour`] })).toBe(0)
    expect(run.printed).toContain("Workers in us-east-2: $0.05/hour")
    const preview = run.printed.join("\n")
    expect(preview).toContain("$0.10/hour")
    expect(preview).toContain("profile sandbox")
    expect(preview.match(/AWS account \d+/g)).toEqual([`AWS account ${ACCOUNT}`])
    expect(run.printed).toContain(`    ${join(deps.directories.projectRoot, ".env")}`)
    expect(run.asked).toHaveLength(1)
    expect(events).toEqual(["plan sandbox us-east-2"])
    expect(ssh.runs).toEqual([])
  })

  test("a confirmed clone uses the managed connection, signs in and enrolls the target project before opening", async () => {
    const ssh = fakeSsh()
    const { aws, events } = managed(ssh)
    const run = setup(fakeClient(), ssh, [ACCOUNT])
    const deps = withProjects(run)
    save(join(deps.directories.accountHome, ".aws/config"), "[profile sandbox]\nsso_session = team\naws_secret_access_key = fixture-key\n")
    expect(await runMachineSetup([...AWS, "--clone", "second", "--profile", "Team"], { ...deps, aws })).toBe(0)
    expect(events).toEqual(["plan sandbox us-east-2", "ensure", "cleanup"])
    expect(run.asked).toHaveLength(1)
    expect(run.sent).toContain("profile team-2 as team-2-there")
    expect(readFileSync(join(ssh.home, ".aws/config"), "utf8")).toBe("[profile sandbox]\nsso_session = team\n")
    expect(ssh.kinds()).toEqual(["pair", "identity", "github", "receive", "tools", "signin", "setup"])
    for (const { command } of ssh.runs) expect(command[1]).toBe("managed")
    const command = ssh.runs.at(-1)?.command.at(-1)
    expect(command).toContain(`cd '${ssh.home}/second'`)
    expect(command).toContain("--profile 'sandbox' --region 'us-east-2'")
    expect(command).toContain(ACCOUNT)
    expect(run.opened).toHaveLength(1)
  })

  test("fresh setup requires the planned account, reports the target sign-in failure and leaves the project reachable", async () => {
    const ssh = fakeSsh({ signin: { status: 1, say: ["No SSO profile"] } })
    const { aws, events } = managed(ssh)
    const run = setup(fakeClient(), ssh, [], { interactive: false })
    const config = "[profile sandbox]\nsso_session = team\nsso_account_id = 123456789012\nsso_role_name = Builder\n[sso-session team]\nsso_region = us-east-2\nsso_start_url = https://example.test/start\n"
    save(join(run.deps.directories.accountHome, ".aws/config"), config + "[profile other]\naws_secret_access_key = fixture-key\n")
    const args = [...AWS, "--repository", "octocat/Spoon-Knife"]
    expect(await runMachineSetup(args, { ...run.deps, aws })).toBe(0)
    expect(run.printed.join("\n")).toContain(`--account ${ACCOUNT}`)
    expect(await runMachineSetup([...args, "--account", "000000000000"], { ...run.deps, aws })).toBe(1)
    expect(events).not.toContain("ensure")
    expect(await runMachineSetup([...args, "--account", ACCOUNT], { ...run.deps, aws })).toBe(1)
    expect(ssh.kinds()).toEqual(["pair", "github", "inspect", "receive", "tools", "signin"])
    expect(readFileSync(join(ssh.home, ".aws/config"), "utf8")).toBe(config)
    expect(run.errors.join("\n")).toContain("No SSO profile")
    expect(run.errors.join("\n")).toContain("aws configure sso")
    expect(run.errors.join("\n")).toContain("aws ssm start-session --target i-1234 --profile 'sandbox' --region 'us-east-2'")
    expect(run.errors.join("\n")).toContain("sudo -iu ec2-user")
    expect(run.printed.join("\n")).toContain("flywheel --remote")
    expect(events.at(-1)).toBe("cleanup")
    expect(run.sent).toEqual([])
  })

  test.each(["registration", "image build"])("retry after interruption at %s prepares the same clone and keeps its edits", async stage => {
    const ssh = fakeSsh({ build: { status: 1, output: ["No model access"] } })
    const { aws } = managed(ssh)
    const run = setup(fakeClient(), ssh, [ACCOUNT])
    const deps = withProjects(run)
    const args = [...AWS, "--clone", "second"]
    const runSsh: typeof deps.runSsh = (command, terminal) => {
      if (stage === "registration" && command.words.at(-1)?.includes("mise")) throw new Error("Connection lost before preparation")
      return deps.runSsh(command, terminal)
    }
    expect(await runMachineSetup(args, { ...deps, aws, runSsh })).toBe(1)
    if (stage === "registration") expect(run.errors).toContain("Connection lost before preparation")
    else expect(run.printed).toContain("No model access")
    expect(run.opened).toEqual([])
    const root = join(ssh.home, "second")
    save(join(root, "b.txt"), "target edit")
    const again = fakeSsh({ home: ssh.home, inspect: { output: [JSON.stringify({ home: ssh.home, root })], status: 0 } })
    const next = setup(fakeClient({ machine: box({ projects: [placement("kept", "second")] }) }), again, [ACCOUNT])
    expect(await runMachineSetup(args, { ...next.deps, directories: deps.directories, projects: deps.projects, aws })).toBe(0)
    expect(next.opened).toEqual([`${MACHINE}.kept`])
    expect(again.kinds().slice(-3)).toEqual(["tools", "signin", "setup"])
    expect(readFileSync(join(root, "b.txt"), "utf8")).toBe("target edit")
  })

  test.each(["source", "repository"])("a different %s cannot send settings or enroll the occupied clone", async mismatch => {
    const ssh = fakeSsh()
    const { aws } = managed(ssh)
    const run = setup(fakeClient(), ssh, [ACCOUNT])
    const deps = withProjects(run)
    const args = [...AWS, "--clone", "second"]
    expect(await runMachineSetup(args, { ...deps, aws })).toBe(0)
    const root = join(ssh.home, "second")
    const repository = mismatch === "repository" ? "github.com/example/other" : undefined
    const again = fakeSsh({ home: ssh.home, inspect: { output: [JSON.stringify({ home: ssh.home, root, repository })], status: 0 } })
    const next = setup(fakeClient({ machine: box({ projects: [placement("kept", "second")] }) }), again, [ACCOUNT])
    const source = mismatch === "source" ? withProjects(next) : { ...next.deps, directories: deps.directories, projects: deps.projects }
    expect(await runMachineSetup(args, { ...source, aws })).toBe(1)
    expect(next.sent).toEqual([])
    expect(again.kinds()).not.toContain("setup")
  })

  test("lifecycle previews a start and keeps the disk unless deletion is separately requested", async () => {
    const { aws, events } = managed(fakeSsh())
    const run = setup(fakeClient(), fakeSsh(), [])
    const io = { log: run.deps.print, error: run.deps.error, aws }
    for (const args of [["status"], ["start"], ["start", "--account", ACCOUNT], ["stop"], ["remove", "--account", ACCOUNT, "--target", "target"], ["remove", "--delete-disk", "--account", ACCOUNT, "--target", "target"]]) {
      await runMachines([...args, ...AWS], run.deps.directories, io)
    }
    expect(events.filter((event) => !event.startsWith("plan"))).toEqual(["status", "start", "stop", "status", "retain disk", "status", "delete disk"])
  })
})

describe("flywheel remote machines setup", () => {
  test("Enter clones the project of the current folder after one Start question, and signs in before the upload", async () => {
    const ssh = fakeSsh()
    const run = setup(fakeClient(), ssh, ["", "", ""])
    const deps = withProjects(run)
    const after = fakeClient({ paired: [box()] })
    let opens = 0
    const first = await deps.openClient()
    expect(await runMachineSetup(["ssh", "box"], { ...deps, machineSetups: [async () => { run.sent.push("tool servers") }], openClient: async () => opens++ === 0 ? first : after })).toBe(0)
    expect(run.asked.map(({ question }) => question)).toEqual([
      "Clone your local environment to the machine, or start fresh? (Enter: clone, f: fresh) ",
      "Project to clone (Enter: second) ",
      "Start? (Enter: yes, n: no) ",
    ])
    expect(run.printed).toContain("  1. second (you are here)")
    expect(run.printed).toContain("  2. first")
    expect(run.printed).toContain(`    ${join(deps.directories.accountHome, "second", ".env")}`)
    expect(ssh.kinds()).toEqual(["pair", "identity", "github", "receive", "tools"])
    expect(ssh.runs[1]?.command.at(-1)).toContain("user.name 'Ann O'\\''Hara'")
    expect(ssh.runs[2]?.command.at(-1)).toContain("url.https://github.com/.insteadOf")
    expect(run.sent).toEqual(["settings work", "profile work as work-there", "tool servers"])
    expect(readFileSync(join(ssh.home, "second", "b.txt"), "utf8")).toBe("second")
    expect(readFileSync(join(ssh.home, "second", ".env"), "utf8")).toBe("TOKEN=fixture-value\n")
    expect(run.opened).toHaveLength(1)
    expect(after.closed).toBe(true)
    expect(JSON.stringify([ssh.runs, run.printed, run.errors])).not.toContain("fixture-value")
  })

  test("no at Start sends nothing", async () => {
    const ssh = fakeSsh()
    const run = setup(fakeClient(), ssh, ["", "2", "n"])
    expect(await runMachineSetup(["ssh", "box"], withProjects(run))).toBe(0)
    expect(ssh.kinds()).toEqual(["pair"])
    expect(run.sent).toEqual([])
    expect(run.printed.at(-1)).toBe("Nothing was sent.")
  })

  test("outside every project, Enter takes the last used one", async () => {
    const run = setup(fakeClient(), fakeSsh(), ["", "", "n"])
    const deps = withProjects(run)
    await runMachineSetup(["ssh", "box"], { ...deps, directories: { ...deps.directories, executionCwd: deps.directories.accountHome } })
    expect(run.asked[1]?.question).toBe("Project to clone (Enter: first) ")
    expect(run.printed.some((line) => line.includes("you are here"))).toBe(false)
  })

  test("with no terminal, --clone names the project, private files stay without --copy-env, and nothing opens", async () => {
    const ssh = fakeSsh()
    const run = setup(fakeClient(), ssh, [], { interactive: false })
    expect(await runMachineSetup(["--clone", "Second", "ssh", "box"], withProjects(run))).toBe(0)
    expect(existsSync(join(ssh.home, "second", "b.txt"))).toBe(true)
    expect(existsSync(join(ssh.home, "second", ".env"))).toBe(false)
    expect(run.asked).toEqual([])
    expect(run.opened).toEqual([])
    const unknown = setup(fakeClient(), fakeSsh(), [], { interactive: false })
    expect(await runMachineSetup(["--clone", "third", "ssh", "box"], withProjects(unknown))).toBe(1)
    expect(unknown.errors[0]).toContain("no Flywheel project third")
    const linked = setup(fakeClient({ paired: [box()] }), fakeSsh(), [], { interactive: false })
    expect(await runMachineSetup(["--clone", "second"], withProjects(linked))).toBe(1)
    expect(linked.errors[0]).toContain("needs the SSH command")
  })

  test("a stopped upload that held private files is not continued by a run that does not allow them", async () => {
    const stopped = fakeSsh({ cutAfterParts: 0 })
    const run = setup(fakeClient(), stopped, [], { interactive: false })
    const deps = withProjects(run)
    expect(await runMachineSetup(["--clone", "second", "--copy-env", "ssh", "box"], deps)).toBe(1)
    const ssh = fakeSsh({ home: stopped.home })
    const next = setup(fakeClient(), ssh, [], { interactive: false })
    expect(await runMachineSetup(["--clone", "second", "ssh", "box"], { ...next.deps, directories: deps.directories, projects: deps.projects })).toBe(0)
    expect(next.printed.join("\n")).toContain("stay here")
    expect(existsSync(join(ssh.home, "second", "b.txt"))).toBe(true)
    expect(existsSync(join(ssh.home, "second", ".env"))).toBe(false)
  })

  test("a continued upload shows the private files that its copy holds, not the ones here now", async () => {
    const stopped = fakeSsh({ cutAfterParts: 0 })
    const deps = withProjects(setup(fakeClient(), stopped, [], { interactive: false }))
    const args = ["--clone", "second", "--copy-env", "ssh", "box"]
    expect(await runMachineSetup(args, deps)).toBe(1)
    const root = join(deps.directories.accountHome, "second")
    save(join(root, ".env.later"), "TOKEN=later\n")
    const next = setup(fakeClient(), fakeSsh({ home: stopped.home }), [], { interactive: false })
    expect(await runMachineSetup(args, { ...next.deps, directories: deps.directories, projects: deps.projects })).toBe(0)
    expect(next.printed).toContain(`    ${join(root, ".env")}`)
    expect(next.printed).not.toContain(`    ${join(root, ".env.later")}`)
    expect(existsSync(join(stopped.home, "second", ".env.later"))).toBe(false)
  })

  test("a private file that appears after Start stays here by name, and one that had no place on the machine arrives with the next setup", async () => {
    const ssh = fakeSsh()
    const run = setup(fakeClient(), ssh, [], { interactive: false })
    const deps = withProjects(run)
    const { accountHome } = deps.directories
    const late = join(accountHome, "second", ".env.late")
    save(join(accountHome, "keys", "app.p8"), "fixture-key")
    save(join(accountHome, "second", ".env"), "KEY=~/keys/app.p8\n")
    // A file where the folder must go blocks it, also for an administrator.
    save(join(ssh.home, "keys"), "in the way")
    const args = ["--clone", "second", "--copy-env", "ssh", "box"]
    expect(await runMachineSetup(args, { ...deps, sendProfile: async () => { save(late, "TOKEN=late\n"); return true } })).toBe(1)
    expect(run.errors.filter((line) => line.startsWith(late))).toHaveLength(1)
    expect(run.errors.at(-1)).toContain(posix.join(ssh.home, "keys", "app.p8"))
    expect(run.errors.at(-1)).toContain("run setup again")

    rmSync(join(ssh.home, "keys"))
    const again = fakeSsh({ home: ssh.home })
    const next = setup(fakeClient(), again, [], { interactive: false })
    expect(await runMachineSetup(args, { ...next.deps, directories: deps.directories, projects: deps.projects })).toBe(0)
    expect(readFileSync(join(ssh.home, "keys", "app.p8"), "utf8")).toBe("fixture-key")
    expect(existsSync(join(ssh.home, "second", ".env.late"))).toBe(false)
    expect(again.kinds()).toContain("tools")
  })

  test("a fresh start signs in to GitHub, clones the named repository, installs its tools, opens it, and sends nothing local", async () => {
    const client = fakeClient({ clones: new Map([["me/private", [REFUSED]]]) })
    const ssh = fakeSsh({ github: {
      say: ["! Failed to copy one-time code to the clipboard", "! First copy your one-time code: ABCD-1234", "Open this URL to continue in your web browser: https://github.com/login/device"],
      output: ["flywheel-github signed-in"], status: 0,
    } })
    const run = setup(client, ssh, ["f", "me/private", "octocat/Spoon-Knife"])
    expect({ status: await runMachineSetup(["ssh", "box"], withProjects(run)), errors: run.errors }).toEqual({ status: 0, errors: [] })
    expect(ssh.kinds()).toEqual(["pair", "github", "inspect", "tools"])
    expect(run.printed.filter((line) => line.includes("ABCD-1234"))).toHaveLength(1)
    expect(run.browsed).toEqual(["https://github.com/login/device"])
    expect(run.printed).toContain(REFUSED)
    expect(run.sent).toEqual([])
    expect(run.opened).toEqual([`${MACHINE}.placement-octocat-Spoon-Knife`])
  })

  test("Enter skips the repository of a fresh start, which leaves git signed in", async () => {
    const ssh = fakeSsh()
    const run = setup(fakeClient(), ssh, ["f", ""])
    expect(await runMachineSetup(["ssh", "box"], withProjects(run))).toBe(0)
    expect(ssh.kinds()).toEqual(["pair", "github"])
    expect(run.opened).toEqual([])
  })

  test("without a terminal, uses the clipboard code and trusted GitHub URL, reuses the machine's project, and says how to open it", async () => {
    const other = { output: [JSON.stringify({ home: "/home/me", root: "/home/me/other", repositoryRoot: "/home/me/other", repository: "github.com/another/spoon-knife" })], status: 0 }
    const machine = box({ projects: [placement("other", "repo"), placement("kept", "repo")] })
    const ssh = fakeSsh({ inspect: (command) => command.includes("other") ? other : TARGET, tools: { status: 0, output: ["flywheel-setup restarted"], say: ["./nested/.envrc: loaded."] }, github: {
      say: ["! Failed to copy one-time code to the clipboard", "  exec: \"pbcopy\": executable file not found in $PATH", "! One-time code (WXYZ-9876) copied to clipboard", "Open this URL to continue in your web browser: https://github.com/login/device?evil=1"],
      output: ["flywheel-github signed-in"], status: 0,
    } })
    const run = setup(fakeClient({ machine }), ssh, [], { interactive: false })
    expect(await runMachineSetup(["--repository", "Octocat/Spoon-Knife", "ssh", "box"], run.deps)).toBe(0)
    expect(run.asked).toEqual([])
    expect(run.printed.at(-1)).toBe("To open it later, run `flywheel --remote`.")
    expect(run.printed).toContain("To sign box in to GitHub, enter the code WXYZ-9876 at https://github.com/login/device.")
    expect(run.printed.some((line) => line.includes("pbcopy") || line.includes("clipboard"))).toBe(false)
    expect(run.browsed).toEqual(["https://github.com/login/device"])
    const tools = ssh.runs.find(({ kind }) => kind === "tools")?.command.at(-1)
    for (const text of ["/home/me/project", "mise trust", "direnv allow", "flywheel-serve.service"]) expect(tools).toContain(text)
    expect(run.errors).toEqual(["./nested/.envrc: loaded."])
  })

  test("with no terminal, a clone that failed stops setup with the machine's reason", async () => {
    const run = setup(fakeClient({ clones: new Map([["me/private", ["The machine stopped the clone of me/private after 30 minutes."]]]) }), fakeSsh(), [], { interactive: false })
    expect(await runMachineSetup(["--repository", "me/private", "ssh", "box"], run.deps)).toBe(1)
    expect(run.errors).toEqual(["The machine stopped the clone of me/private after 30 minutes."])
  })

  test("a flag that no fresh start asked for sends nothing: another repository's clone gives no private files", async () => {
    const ssh = fakeSsh()
    const run = setup(fakeClient(), ssh, [], { interactive: false })
    const deps = withClone(run, "git@other.test:octocat/Spoon-Knife.git")
    // A value that only looks like a path can make stat fail with the
    // entire value in its message. It is not a file to show or copy.
    save(join(deps.directories.projectRoot, ".env"), `TOKEN=/fixture-value${"x".repeat(5000)}`)
    expect(await runMachineSetup(["--repository", "octocat/Spoon-Knife", "--copy-env", "ssh", "box"], deps)).toBe(0)
    expect(ssh.kinds()).not.toContain("receive")
    expect(run.errors).toEqual([expect.stringContaining("No matching local clone")])
    expect(JSON.stringify([run.asked, run.errors, run.printed])).not.toContain("fixture-value")
  })

  test("with no terminal, --profile and --copy-env send that profile, the account files and the matching clone's private files before the tools run", async () => {
    const home = machineHome(temporary("fw-machine-"))
    const root = posix.join(home, "remote project")
    const pkg = posix.join(root, "nested")
    const inspect = { output: [JSON.stringify({ home, root: pkg, repositoryRoot: root, repository: "github.com/octocat/spoon-knife" })], status: 0 }
    const ssh = fakeSsh({ home, inspect })
    const run = setup(fakeClient({ machine: box({ projects: [placement("kept", "nested")] }) }), ssh, [], { interactive: false })
    const deps = withClone(run)
    const { accountHome, userDataRoot, projectRoot } = deps.directories
    save(join(projectRoot, ".env"), `KEY='${accountHome}/a key' # key\nTOKEN=/fixture-value//BcD/\nMISSING=${accountHome}/missing\nDIR=${projectRoot}\n`)
    save(join(projectRoot, "nested/.env.local"), [
      "KEY=~/a key", "CONFIG=~/project/.env", "PRIVATE=~/project/private.key", "FUTURE=~/project/new", "CACHE=~/cache",
      `DBT_PATH=${projectRoot}/nested/.venv/bin/dbt`, `DBT_LOG_PATH=${projectRoot}/logs`, `TRACKED=${projectRoot}/tracked`,
    ].join("\n"))
    save(join(projectRoot, "nested/.venv/bin/dbt"), "local executable")
    save(join(projectRoot, "tracked"), "tracked")
    save(join(projectRoot, "private.key"), "fixture-private")
    mkdirSync(join(projectRoot, "logs"))
    mkdirSync(join(accountHome, "cache"))
    save(join(accountHome, "a key"), "fixture-key")
    save(join(userDataRoot, "skills/.archive/old/SKILL.md"), "archived")
    save(join(userDataRoot, "skills/current/SKILL.md"), "current")
    save(join(accountHome, ".agents/skills/tool/SKILL.md"), "shared")
    const script = ".agents/skills/tool/scripts/run"
    save(join(accountHome, script), "#!/bin/sh\nexit 0\n")
    chmodSync(join(accountHome, script), 0o755)
    save(join(projectRoot, "nested/.flywheel/skills/local/SKILL.md"), "local")
    save(join(projectRoot, "nested/.flywheel/memory/MEMORY.json"), "project memory")
    save(join(userDataRoot, "memory/USER.json"), "local memory")
    save(join(home, ".flywheel/memory/USER.json"), "machine memory")
    save(join(home, ".flywheel/skills/current/SKILL.md"), "machine skill")
    expect(await runMachineSetup(["--profile", "Work", "--copy-env", "ssh", "box"], deps)).toBe(0)
    expect(run.sent).toEqual(["settings work", "profile work as work-there"])
    expect(ssh.kinds().slice(-2)).toEqual(["receive", "tools"])
    expect(readFileSync(join(root, ".env"), "utf8")).toBe(`KEY='${home}/a key' # key\nTOKEN=/fixture-value//BcD/\nMISSING=${home}/missing\nDIR=${root}\n`)
    expect(readFileSync(join(root, "nested/.env.local"), "utf8")).toBe([
      `KEY=${home}/a key`, `CONFIG=${root}/.env`, `PRIVATE=${root}/private.key`, `FUTURE=${root}/new`, `CACHE=${home}/cache`,
      `DBT_PATH=${pkg}/.venv/bin/dbt`, `DBT_LOG_PATH=${root}/logs`, `TRACKED=${root}/tracked`,
    ].join("\n"))
    expect(readFileSync(join(root, "private.key"), "utf8")).toBe("fixture-private")
    expect(readFileSync(join(home, "a key"), "utf8")).toBe("fixture-key")
    if (process.platform !== "win32") {
      expect(statSync(join(home, "a key")).mode & 0o777).toBe(0o600)
      expect(statSync(join(root, ".env")).mode & 0o777).toBe(0o600)
      expect(statSync(join(home, script)).mode & 0o777).toBe(0o700)
      expect(statSync(join(home, ".agents/skills/tool/SKILL.md")).mode & 0o777).toBe(0o600)
    }
    expect(readFileSync(join(home, ".flywheel/skills/current/SKILL.md"), "utf8")).toBe("machine skill")
    expect(readFileSync(join(home, ".flywheel/skills/.archive/old/SKILL.md"), "utf8")).toBe("archived")
    expect(readFileSync(join(home, ".agents/skills/tool/SKILL.md"), "utf8")).toBe("shared")
    expect(readFileSync(join(pkg, ".flywheel/skills/local/SKILL.md"), "utf8")).toBe("local")
    expect(readFileSync(join(pkg, ".flywheel/memory/MEMORY.json"), "utf8")).toBe("project memory")
    expect(readFileSync(join(home, ".flywheel/memory/USER.json"), "utf8")).toBe("machine memory")
    expect(JSON.stringify([ssh.runs, run.asked, run.errors, run.printed])).not.toContain("fixture-")
  })

  test("over SSH: passes SSH's question to the person and pairs by key despite duplicate names and a relay that missed the first attempt", async () => {
    const other = box({ runtimeId: "other-machine", projects: [placement("placement-other", "other")] })
    const linger = "Lingering: turned on for ubuntu. Flywheel will keep running after you log out."
    const ssh = fakeSsh({ pair: { say: [lingerNotice("ubuntu"), linger], questions: ["Enter passphrase for key '/home/me/.ssh/id_ed25519': "], output: ["Scan this code with your phone's camera:", LINK], status: 0 } })
    const run = setup(fakeClient({ paired: [other, box()], pairingFailures: ["relay did not accept the connection in time"] }), ssh, ["the passphrase", "octocat/Spoon-Knife"])
    expect({ status: await runMachineSetup(["--fresh", "ssh", "-i", "/keys/a b.pem", "ubuntu@203.0.113.7"], run.deps), errors: run.errors }).toEqual({ status: 0, errors: [linger] })
    expect(run.printed).not.toContain(lingerNotice("ubuntu"))
    const [only] = ssh.runs
    expect(only?.command.slice(0, 4)).toEqual(["ssh", "-i", "/keys/a b.pem", "ubuntu@203.0.113.7"])
    // The machine gets this computer's release from that release's own installer.
    expect(only?.command.at(-1)).toContain("https://github.com/someone/flywheel/releases/download/v1.2.3/install.sh")
    expect(only?.answers).toEqual(["the passphrase"])
    expect(only?.ended).toBe(true)
    expect(run.asked[0]).toEqual({ question: "Enter passphrase for key '/home/me/.ssh/id_ed25519': ", secret: true, trimmed: false })
    expect(run.opened).toEqual([`${MACHINE}.placement-octocat-Spoon-Knife`])
  })

  test("without SSH, setup pairs from the link, starts fresh, shows the tools command, and sends a named profile through the project", async () => {
    const ssh = fakeSsh({ pair: { say: ["ssh: connect to host 203.0.113.7 port 22: Connection refused"], status: 255 } })
    const run = setup(fakeClient(), ssh, ["ssh ubuntu@203.0.113.7", LINK, "octocat/Spoon-Knife"])
    expect(await runMachineSetup(["--profile", "wOrK"], withProjects(run))).toBe(0)
    expect(run.printed).toContain("ssh: connect to host 203.0.113.7 port 22: Connection refused")
    expect(run.printed).toContain("Paired with box.")
    expect(run.printed.some((line) => line.includes("mise install") && line.includes("direnv exec"))).toBe(true)
    expect(ssh.kinds()).toEqual(["pair"])
    expect(run.sent).toEqual(["profile work through placement-octocat-Spoon-Knife"])
    const none = setup(fakeClient({ paired: [box()] }), fakeSsh(), [], { interactive: false })
    expect(await runMachineSetup(["--profile", "Work"], none.deps)).toBe(1)
    expect(none.errors[0]).toContain("--repository")
  })

  test.each([
    ["the one opened last", "asleep", "asleep"],
    ["else one that runs", undefined, "live"],
  ])("without SSH and a repository, a named profile goes through a project that the machine has: %s", async (_name, selected, through) => {
    const projects = [placement("first", "first"), placement("asleep", "asleep")].map((one): Placement => ({ ...one, state: "dormant" }))
    const client = fakeClient({ paired: [box({ projects: [...projects, placement("live", "live")] })] })
    if (selected) client.select({ runtimeId: MACHINE, placementId: selected })
    const run = setup(client, fakeSsh(), [], { interactive: false })
    expect(await runMachineSetup(["--profile", "Work", "--no-open"], run.deps)).toBe(0)
    expect(run.sent).toEqual([`profile work through ${through}`])
    expect(run.opened).toEqual([])
  })

  test("when the tools restart the machine's service, setup asks a new connection whether the machine is back", async () => {
    const ssh = fakeSsh({ tools: { status: 0, output: ["flywheel-setup restarted"] } })
    const before = fakeClient()
    const run = setup(before, ssh, [], { interactive: false })
    let opens = 0
    const status = await runMachineSetup(["--repository", "octocat/Spoon-Knife", "ssh", "box"], { ...run.deps, openClient: async () => opens++ === 0 ? before : fakeClient() })
    expect({ status, opens, closed: before.closed }).toEqual({ status: 1, opens: 2, closed: true })
    expect(run.errors[0]).toContain("does not answer now")
  })

  test("with no terminal, a question SSH asks ends the SSH run and stops setup", async () => {
    const client = fakeClient()
    const ssh = fakeSsh({ pair: { questions: ["Enter passphrase for key '/home/me/.ssh/id_ed25519': "], status: 0 } })
    const run = setup(client, ssh, [], { interactive: false })
    expect(await runMachineSetup(["--repository", "octocat/Spoon-Knife", "ssh", "ubuntu@203.0.113.7"], run.deps)).toBe(1)
    expect(run.asked).toEqual([])
    expect(ssh.runs.map(({ ended }) => ended)).toEqual([true])
    expect(run.errors).toHaveLength(1)
    expect(run.errors[0]).toStartWith("SSH asked \"Enter passphrase for key '/home/me/.ssh/id_ed25519':\", and setup has no terminal to ask it on.")
  })

  test("a typed SSH command passes its leading NAME=value words to SSH's environment, and a line the shell would run differently is refused with an example", async () => {
    const ssh = fakeSsh()
    const run = setup(fakeClient(), ssh, ["ssh ubuntu@203.0.113.7 > out.txt", "ssh $HOST", "AWS_PROFILE=sandbox ssh -i ~/keys/a.pem -o 'ProxyCommand=sh -c \"aws ssm start-session --target %h\"' ubuntu@i-0abc"])
    expect(await runMachineSetup(["--repository", "octocat/Spoon-Knife", "--no-open"], run.deps)).toBe(0)
    expect(run.printed.slice(0, 2)).toEqual([
      "Type the SSH command alone, without |, ;, &, <, > or other shell operators, for example ssh ubuntu@203.0.113.7.",
      "Write each path in full or start it with ~, without $ variables, for example ssh -i ~/.ssh/key.pem ubuntu@203.0.113.7.",
    ])
    expect(ssh.runs[0]?.env).toEqual({ AWS_PROFILE: "sandbox" })
    expect(ssh.runs[0]?.command.slice(0, -1)).toEqual(["ssh", "-i", `${process.env.HOME}/keys/a.pem`, "-o", "ProxyCommand=sh -c \"aws ssm start-session --target %h\"", "ubuntu@i-0abc"])
  })

  test("an option setup does not take exits 2 with the usage", async () => {
    const run = setup(fakeClient(), fakeSsh(), [])
    expect(await runMachineSetup(["--bogus", "x"], run.deps)).toBe(2)
    expect(run.errors[0]).toStartWith("Setup takes --clone <project> or --fresh")
    expect(run.asked).toEqual([])
  })

  test("--help and -h print the setup help and exit 0 without asking or connecting", async () => {
    for (const flag of ["--help", "-h"]) {
      const ssh = fakeSsh()
      const run = setup(fakeClient(), ssh, [])
      expect(await runMachineSetup(["--repository", "me/private", flag], run.deps)).toBe(0)
      expect(run.printed).toHaveLength(1)
      expect(run.printed[0]).toStartWith("Usage: flywheel remote machines setup ")
      expect(run.errors).toEqual([])
      expect(run.asked).toEqual([])
      expect(ssh.runs).toEqual([])
    }
  })

  test("a help flag after the ssh word goes to SSH, so setup connects instead of printing its help", async () => {
    const ssh = fakeSsh()
    const run = setup(fakeClient({ paired: [box()] }), ssh, [], { interactive: false })
    expect(await runMachineSetup(["--repository", "octocat/Spoon-Knife", "--profile", "Work", "ssh", "-h", "ubuntu@203.0.113.7"], run.deps)).toBe(0)
    expect(ssh.runs[0]?.command.slice(0, 3)).toEqual(["ssh", "-h", "ubuntu@203.0.113.7"])
    expect(run.sent).toContain("profile work as work-there")
  })

  test("Ctrl+C at a question stops setup with exit status 130", async () => {
    const client = fakeClient()
    const run = setup(client, fakeSsh(), [CTRL_C])
    expect(await runMachineSetup([], run.deps)).toBe(130)
    expect(run.errors).toEqual(["Setup stopped. Run `flywheel remote machines setup` again to go on from here."])
    expect(client.closed).toBe(true)
  })

  test("a machine on a later release stops setup and says to update this computer first", async () => {
    const client = fakeClient({ paired: [box({ version: "1.3.0" })] })
    const run = setup(client, fakeSsh(), ["", ""])
    expect(await runMachineSetup([], run.deps)).toBe(1)
    expect(run.errors).toHaveLength(1)
    expect(run.errors[0]).toContain("flywheel update")
    expect(run.asked.some(({ question }) => question.startsWith("GitHub repository to clone"))).toBe(false)
    expect(client.closed).toBe(true)
  })
})
