import { describe, expect, test } from "bun:test"
import { Redacted } from "effect"
import { chmodSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { installedCliNouns } from "../../../../../src/orchestration/module-contract/module-catalog.js"
import { runMachineSetup, type MachineSetupDependencies, type SetupClient } from "../../../../../src/orchestration/modules/remote/cli/machine-setup.js"
import type { SshCommand, SshTerminal } from "../../../../../src/orchestration/modules/remote/terminal/ssh-run.js"
import { lingerNotice } from "../../../../../src/protocol/client/process-initiation-copy.js"
import type { MachinePickerSnapshot, RemoteRuntimeSummary } from "../../../../../src/protocol/modules/remote/machine-picker.js"
import { machinePlacementId } from "../../../../../src/protocol/modules/remote/project-creation.js"
import type { RemoteSelection } from "../../../../../src/protocol/modules/remote/relay-device.js"
import { DEFAULT_RELAY_URL, pairingCodeUrl, pairingRuntimeId, parsePairingCodeUrl, type Placement } from "../../../../../src/protocol/modules/remote/relay-protocol.js"
import { RUNTIME_PROTOCOL_VERSION } from "../../../../../src/protocol/runtime-liveness.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"

/** `flywheel remote machines setup` on the person's own computer
 *  (PI-REMOTE-037, PI-REMOTE-039, PI-REMOTE-040). The relay client and the SSH run are fakes: the client
 *  pairs from `LINK` and creates projects as the machine answers, and the
 *  run replays what SSH and the machine would write. */

const RELEASE = { version: "1.2.3", protocolVersion: RUNTIME_PROTOCOL_VERSION }
const LINK = pairingCodeUrl("https://remote.example.test", { v: 1, relay: DEFAULT_RELAY_URL, publicKey: "A".repeat(43), windowId: "window", secret: "secret", label: "box", expiresAt: 1 })
/** The runtime id that pairing from `LINK` proves: the digest of its key. */
const MACHINE = await pairingRuntimeId(parsePairingCodeUrl(LINK))
/** The SSH run that pairs: the machine's pairing window shows `LINK`. */
const PAIRING = { output: [LINK], status: 0 }
const temporary = temporaryDirectories()
const TARGET = { output: [JSON.stringify({ home: "/home/me", root: "/home/me/project", repositoryRoot: "/home/me/project", repository: "github.com/octocat/spoon-knife" })], status: 0 }
const TOOLS = { status: 0 }
/** The machine's reason for a clone that git had no credential for. */
const REFUSED = "The machine could not read me/private. Check the name, and give the machine git access to it: run `gh auth login` and `gh auth setup-git` on the machine, or set up an SSH key or a git credential helper there. Git said: fatal: could not read Username for 'https://github.com': terminal prompts disabled"

function placement(id: string, projectLabel: string, version = RELEASE.version): Placement {
  return { id, projectLabel, version, protocolVersion: RUNTIME_PROTOCOL_VERSION, state: "live" }
}

/** The machine `box` as presence shows it once it is awake. */
function box(options: { readonly version?: string; readonly projects?: readonly Placement[]; readonly runtimeId?: string } = {}): RemoteRuntimeSummary {
  const runtimeId = options.runtimeId ?? MACHINE
  return { runtimeId, label: "box", relay: DEFAULT_RELAY_URL, presence: "online", placements: [placement(machinePlacementId(runtimeId), "box", options.version), ...options.projects ?? []] }
}

/** A relay client paired with `paired`, which pairs `box` from `LINK` and
 *  clones each repository, failing with the reasons `clones` maps it to,
 *  one reason for each attempt, before it succeeds. */
function fakeClient(options: { readonly paired?: readonly RemoteRuntimeSummary[]; readonly machine?: RemoteRuntimeSummary; readonly clones?: ReadonlyMap<string, readonly string[]> } = {}) {
  let runtimes = [...options.paired ?? []]
  const failures = new Map([...options.clones ?? []].map(([repository, reasons]) => [repository, [...reasons]]))
  let selected: RemoteSelection | undefined
  const listeners = new Set<(snapshot: MachinePickerSnapshot) => void>()
  const snapshot = (): MachinePickerSnapshot => ({ deviceLabel: "laptop", runtimes, selected, pairing: { status: "idle" } })
  const client: SetupClient & { closed: boolean } = {
    deviceId: "laptop-device",
    closed: false,
    snapshot,
    onChange(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    async pair(code) {
      if (code !== LINK) throw new Error("not a Flywheel pairing code")
      runtimes = [...runtimes.filter(({ runtimeId }) => runtimeId !== MACHINE), options.machine ?? box()]
    },
    async setLabel() {},
    select(selection) { selected = selection },
    async forget() {},
    async createProject(runtimeId, repository) {
      const failure = failures.get(repository)?.shift()
      if (failure !== undefined) throw new Error(failure)
      const created = placement(`placement-${repository.replaceAll("/", "-")}`, repository.split("/").at(-1) ?? repository)
      runtimes = runtimes.map((runtime) => runtime.runtimeId === runtimeId ? { ...runtime, placements: [...runtime.placements, created] } : runtime)
      selected = { runtimeId, placementId: created.id }
      return selected
    },
    close() { client.closed = true },
  }
  return client
}

/** SSH runs, one for each script in order: SSH or the machine says `say`
 *  on the error output, SSH asks `questions`, then the machine writes
 *  `output` and SSH ends with `status`. */
function fakeSsh(...scripts: readonly { readonly say?: readonly string[]; readonly questions?: readonly string[]; readonly output?: readonly string[]; readonly status: number }[]) {
  const runs: { readonly command: readonly string[]; readonly env: SshCommand["env"]; readonly stdin: SshCommand["stdin"]; readonly answers: string[]; ended: boolean }[] = []
  const runner = async ({ words: command, env, stdin }: SshCommand, terminal: SshTerminal) => {
    const script = scripts[runs.length]
    if (script === undefined) throw new Error(`no SSH run ${runs.length + 1}`)
    const answers: string[] = []
    const run = { command, env, stdin, answers, ended: false }
    runs.push(run)
    const end = async () => { run.ended = true }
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
  return { runner, runs }
}

/** What the fake prompt answers to stand for Ctrl+C, and the rejection it makes. */
const CTRL_C = "<ctrl-c>"
class Interrupted extends Error {}

function setup(client: ReturnType<typeof fakeClient>, ssh: ReturnType<typeof fakeSsh>, answers: readonly string[], mode: { readonly interactive?: boolean } = {}) {
  const printed: string[] = []
  const errors: string[] = []
  const asked: { readonly question: string; readonly secret: boolean; readonly trimmed: boolean }[] = []
  const sent: { readonly selection: RemoteSelection; readonly profileId: string }[] = []
  const opened: string[] = []
  const browsed: string[] = []
  const pending = [...answers]
  const accountHome = realpathSync(temporary("fw-setup-"))
  const projectRoot = join(accountHome, "project")
  const deps: MachineSetupDependencies<typeof client> = {
    directories: { accountHome, userDataRoot: join(accountHome, ".flywheel"), projectRoot, executionCwd: projectRoot },
    runCommand: async () => { throw new Error("No local clone") },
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
    profiles: async () => [{ id: "default", displayName: "Default" }, { id: "work", displayName: "Work" }, { id: "team-2", displayName: "Team" }],
    sendProfile: async (sentThrough, selection, profileId) => {
      sentThrough.close()
      sent.push({ selection, profileId })
      return 0
    },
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
  return {
    ...run.deps,
    directories: { ...run.deps.directories, canonicalRepositoryRoot: projectRoot },
    runCommand: async (command) => {
      if (command.includes("check-ignore")) {
        const ignored = [join(projectRoot, "private.key"), join(projectRoot, "nested/.venv/bin/dbt")]
        return { stdout: "", stdoutBytes: new Uint8Array(), stderr: "", exitCode: ignored.includes(command.at(-1) ?? "") ? 0 : 1, timedOut: false }
      }
      const stdout = command.includes("ls-files") ? ".env\0nested/.env.local\0" : `remote.origin.url ${remote}\n`
      return { stdout, stdoutBytes: Buffer.from(stdout), stderr: "", exitCode: 0, timedOut: false }
    },
  }
}

describe("flywheel remote machines setup", () => {
  test("with a profile and no terminal, setup sends MCP settings over SSH stdin", async () => {
    const ssh = fakeSsh(PAIRING, TARGET, TOOLS, { output: ["flywheel-mcp copied"], status: 0 })
    const run = setup(fakeClient(), ssh, [], { interactive: false })
    save(join(run.deps.directories.userDataRoot, "flywheel.toml"), '[mcp.servers.notes]\ncommand = "notes-tool"\n')
    const contributions = installedCliNouns().get("mcp")?.machineSetup
    expect(await runMachineSetup(["--repository", "me/tool", "--profile", "Work", "ssh", "box"], { ...run.deps, machineSetups: contributions ? [contributions] : [] })).toBe(0)
    const sent = ssh.runs.find(({ stdin }) => stdin !== undefined)
    expect(sent?.command.at(-1)).toContain("mcp import")
    expect(sent?.stdin && new TextDecoder().decode(Redacted.value(sent.stdin))).toContain("notes-tool")
    expect(run.asked).toEqual([])
  })

  test.each([
    { repository: "", interactive: false },
    { repository: "Octocat/Spoon-Knife", interactive: false },
    { repository: "git@github.com:Octocat/Spoon-Knife.git", interactive: true },
  ])("a kept repository runs its tools and sends the profile through fresh presence after restart: %o", async ({ repository, interactive }) => {
    const other = placement("other", "repo")
    const kept = placement("kept", "repo")
    const machine = box({ projects: repository ? [other, kept] : [kept] })
    const before = fakeClient({ machine })
    const after = fakeClient({ paired: [machine] })
    const different = { output: [JSON.stringify({ home: "/home/me", root: "/home/me/other", repositoryRoot: "/home/me/other", repository: "github.com/another/spoon-knife" })], status: 0 }
    const ssh = fakeSsh(PAIRING, ...repository ? [different] : [], TARGET, { status: 0, output: ["flywheel-setup restarted"], say: ["node: missing libatomic.so.1", "./nested/.envrc: loaded."] })
    const run = setup(before, ssh, [repository, "", "no"], { interactive })
    let opens = 0
    const flags = repository && !interactive ? ["--repository", repository] : []
    const status = await runMachineSetup([...flags, "--no-open", "--profile", "Work", "ssh", "box"], { ...run.deps, openClient: async () => opens++ === 0 ? before : after })
    expect(status).toBe(0)
    expect(run.sent[0]?.selection.placementId).toBe("kept")
    expect(ssh.runs.at(-2)?.command.at(-1)).toContain("kept")
    const command = ssh.runs.at(-1)?.command.at(-1)
    expect(command).toContain("/home/me/project")
    expect(command).toContain("mise trust")
    expect(command).toContain("direnv allow")
    expect(command).toContain("flywheel-serve.service")
    expect(run.errors).toEqual(["node: missing libatomic.so.1", "./nested/.envrc: loaded."])
    expect(before.closed && after.closed).toBe(true)
    if (!interactive) expect(run.asked).toEqual([])
  })

  test("a kept project without a repository skips repository setup", async () => {
    const ssh = fakeSsh(PAIRING, { output: [JSON.stringify({ home: "/home/me", root: "/note" })], status: 0 })
    const run = setup(fakeClient({ machine: box({ projects: [placement("kept", "note")] }) }), ssh, ["", "", "no"])
    expect(await runMachineSetup(["--no-open", "ssh", "box"], run.deps)).toBe(0)
    expect(ssh.runs).toHaveLength(2)
    expect(run.asked.map(({ question }) => question)).toEqual([expect.stringContaining("keep note"), expect.stringContaining("Auth profile"), expect.stringContaining("skills")])
  })

  test("the matching clone sends private inputs before tools and copies missing packages and memory for the kept subproject", async () => {
    const home = realpathSync(temporary("fw-machine-"))
    const root = join(home, "remote project")
    const pkg = join(root, "nested")
    const ssh = fakeSsh(PAIRING, { output: [JSON.stringify({ home, root: pkg, repositoryRoot: root, repository: "github.com/octocat/spoon-knife" })], status: 0 }, { status: 0 }, TOOLS, { status: 0 })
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
    expect(run.printed.map((line) => line.trim()).filter((line) => line.startsWith(accountHome)).sort()).toEqual([
      join(accountHome, "a key"), join(projectRoot, ".env"), join(projectRoot, "nested/.env.local"), join(projectRoot, "private.key"),
    ].sort())
    expect(ssh.runs[2]?.stdin).toBeDefined()
    expect(ssh.runs[3]?.command.at(-1)).toContain(root)
    const transfers = ssh.runs.flatMap(({ stdin }) => stdin === undefined ? [] : [stdin])
    expect(transfers).toHaveLength(2)
    const { receiveSetupFiles } = await import("../../../../../src/orchestration/modules/remote/cli/machine-files.js")
    for (const transfer of transfers) await receiveSetupFiles(Redacted.value(transfer), deps.print)
    expect(readFileSync(join(root, ".env"), "utf8")).toBe(`KEY='${join(home, "a key")}' # key\nTOKEN=/fixture-value//BcD/\nMISSING=${join(home, "missing")}\nDIR=${root}\n`)
    expect(readFileSync(join(root, "nested/.env.local"), "utf8")).toBe([
      `KEY=${join(home, "a key")}`, `CONFIG=${join(root, ".env")}`, `PRIVATE=${join(root, "private.key")}`,
      `FUTURE=${join(root, "new")}`, `CACHE=${join(home, "cache")}`, `DBT_PATH=${join(pkg, ".venv/bin/dbt")}`,
      `DBT_LOG_PATH=${join(root, "logs")}`, `TRACKED=${join(root, "tracked")}`,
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

  test.each([
    { interactive: true, same: true },
    { interactive: false, same: true },
    { interactive: false, same: false },
  ])("does not send secrets when declined, without a terminal, or from another repository: %o", async ({ interactive, same }) => {
    const ssh = fakeSsh(PAIRING, TARGET, TOOLS)
    const run = setup(fakeClient(), ssh, ["", "no", "", "no"], { interactive })
    const deps = withClone(run, same ? "https://github.com/octocat/Spoon-Knife" : "git@other.test:octocat/Spoon-Knife.git")
    // A value that only looks like a path can make stat fail with the
    // entire value in its message. It is not a file to show or copy.
    save(join(deps.directories.projectRoot, ".env"), `TOKEN=/fixture-value${"x".repeat(5000)}`)
    save(join(deps.directories.projectRoot, "nested/.env.local"), "")
    expect(await runMachineSetup(["--repository", "octocat/Spoon-Knife", "--no-open", ...same ? [] : ["--copy-env"], "ssh", "box"], deps)).toBe(0)
    expect(ssh.runs).toHaveLength(3)
    expect(ssh.runs.every(({ stdin }) => stdin === undefined)).toBe(true)
    expect(run.asked.filter(({ question }) => question.startsWith("Copy these files"))).toHaveLength(interactive ? 1 : 0)
    expect(JSON.stringify([run.asked, run.errors, run.printed])).not.toContain("fixture-value")
  })

  test("Enter answers yes to every yes or no question, so setup also copies the private files", async () => {
    const ssh = fakeSsh(PAIRING, TARGET, { status: 0 }, TOOLS, { status: 0 })
    const run = setup(fakeClient(), ssh, ["", "maybe", "", "", "", ""])
    const deps = withClone(run)
    save(join(deps.directories.projectRoot, ".env"), "TOKEN=fixture-value")
    save(join(deps.directories.projectRoot, "nested/.env.local"), "")
    save(join(deps.directories.userDataRoot, "skills/current/SKILL.md"), "current")
    expect(await runMachineSetup(["--repository", "octocat/Spoon-Knife", "ssh", "box"], deps)).toBe(0)
    expect(ssh.runs.map(({ stdin }) => stdin !== undefined)).toEqual([false, false, true, false, true])
    expect(run.asked.map(({ question }) => question)).toEqual([
      "Install the tools for Spoon-Knife and run its setup with mise and direnv? (Enter: yes, n: no) ",
      "Copy these files to the machine? Existing files stay. (Enter: yes, n: no) ",
      "Copy these files to the machine? Existing files stay. (Enter: yes, n: no) ",
      "Auth profile to send: Default, Work, Team (Enter: skip) ",
      "Send skills and memory (with this project's) to the machine? Existing items stay. (Enter: yes, n: no) ",
      "Open Spoon-Knife in this terminal now? (Enter: yes, n: no) ",
    ])
    expect(run.opened).toEqual([`${MACHINE}.placement-octocat-Spoon-Knife`])
  })

  test("over SSH: passes SSH's question to the person, pairs by key despite duplicate names, clones, sends the profile, and opens the project", async () => {
    const other = box({ runtimeId: "other-machine", projects: [placement("placement-other", "other")] })
    const client = fakeClient({ paired: [other, box()] })
    const linger = "Lingering: turned on for ubuntu. Flywheel will keep running after you log out."
    const ssh = fakeSsh({ say: [lingerNotice("ubuntu"), linger], questions: ["Enter passphrase for key '/home/me/.ssh/id_ed25519': "], output: ["Scan this code with your phone's camera:", "  ▄▄▄ ▄ ▄▄▄", LINK, "The code expires at 10:00."], status: 0 }, TARGET, TOOLS)
    const run = setup(client, ssh, ["the passphrase", "octocat/Spoon-Knife", "", "wOrK", "no", ""])
    const status = await runMachineSetup(["ssh", "-i", "/keys/a b.pem", "ubuntu@203.0.113.7"], run.deps)
    expect({ status, errors: run.errors }).toEqual({ status: 0, errors: [linger] })
    expect(run.printed).not.toContain(lingerNotice("ubuntu"))
    const [only] = ssh.runs
    expect(only?.command.slice(0, 4)).toEqual(["ssh", "-i", "/keys/a b.pem", "ubuntu@203.0.113.7"])
    // The machine gets this computer's release from that release's own installer.
    expect(only?.command.at(-1)).toContain("https://github.com/someone/flywheel/releases/download/v1.2.3/install.sh")
    expect(only?.answers).toEqual(["the passphrase"])
    expect(only?.ended).toBe(true)
    expect(run.asked[0]).toEqual({ question: "Enter passphrase for key '/home/me/.ssh/id_ed25519': ", secret: true, trimmed: false })
    expect(run.printed).toContain("Paired with box.")
    expect(ssh.runs[2]?.command.at(-1)).toContain("mise install")
    const selection = { runtimeId: MACHINE, placementId: "placement-octocat-Spoon-Knife" }
    expect(run.sent).toEqual([{ selection, profileId: "work" }])
    expect(run.opened).toEqual([`${MACHINE}.placement-octocat-Spoon-Knife`])
    expect(client.closed).toBe(true)
  })

  test("when SSH fails, prints its message and pairs from the link the person pastes; Enter keeps the machine's project, and a skipped profile still reaches the open question", async () => {
    const client = fakeClient({ machine: box({ projects: [placement("placement-tool", "tool")] }) })
    const ssh = fakeSsh({ say: ["ssh: connect to host 203.0.113.7 port 22: Connection refused"], status: 255 })
    const run = setup(client, ssh, ["ssh ubuntu@203.0.113.7", LINK, "", "", "no"])
    expect(await runMachineSetup([], run.deps)).toBe(0)
    expect(run.printed).toContain("ssh: connect to host 203.0.113.7 port 22: Connection refused")
    expect(run.printed).toContain("Paired with box.")
    expect(run.asked.at(-1)?.question).toStartWith("Open tool in")
    expect(run.sent).toEqual([])
    expect(run.opened).toEqual([])
  })

  test("Enter uses the machine this computer already set up, and a failed clone prints the machine's reason and asks again", async () => {
    const client = fakeClient({ paired: [box()], clones: new Map([["me/private", [REFUSED]]]) })
    const ssh = fakeSsh()
    const run = setup(client, ssh, ["", "", "me/private", "octocat/Spoon-Knife", "", "yes"])
    expect(await runMachineSetup([], run.deps)).toBe(0)
    // With no SSH command, the machine's reason already says how to sign it in.
    expect(ssh.runs).toEqual([])
    expect(run.printed.some((line) => line.includes("mise install") && line.includes("direnv exec"))).toBe(true)
    expect(run.printed).toContain(REFUSED)
    expect(run.asked.filter(({ question }) => question.startsWith("Repository to clone"))).toHaveLength(2)
    expect(run.asked.some(({ question }) => question.startsWith("The machine cannot read me/private."))).toBe(false)
    expect(run.opened).toEqual([`${MACHINE}.placement-octocat-Spoon-Knife`])
  })

  test("over SSH, a GitHub repository the machine cannot read signs the machine in to GitHub from this computer's browser and clones it again", async () => {
    const client = fakeClient({ clones: new Map([["me/private", [REFUSED]]]) })
    const ssh = fakeSsh(PAIRING, {
      say: ["! Failed to copy one-time code to the clipboard", "! First copy your one-time code: ABCD-1234", "Open this URL to continue in your web browser: https://github.com/login/device"],
      output: ["flywheel-github signed-in"],
      status: 0,
    }, TARGET)
    const run = setup(client, ssh, ["me/private", "", "no", "", "no", ""])
    expect({ status: await runMachineSetup(["ssh", "ubuntu@203.0.113.7"], run.deps), errors: run.errors }).toEqual({ status: 0, errors: [] })
    expect(ssh.runs).toHaveLength(3)
    const signIn = ssh.runs[1]
    expect(signIn?.command.slice(0, 2)).toEqual(["ssh", "ubuntu@203.0.113.7"])
    expect(signIn?.ended).toBe(true)
    expect(run.printed.filter((line) => line.includes("ABCD-1234") && line.includes("https://github.com/login/device"))).toHaveLength(1)
    expect(run.printed.some((line) => line.includes("clipboard"))).toBe(false)
    expect(run.browsed).toEqual(["https://github.com/login/device"])
    expect(run.printed).toContain("box is signed in to GitHub.")
    expect(run.asked.filter(({ question }) => question.startsWith("Repository to clone"))).toHaveLength(1)
    expect(run.opened).toEqual([`${MACHINE}.placement-me-private`])
  })

  test("over SSH, a declined GitHub sign-in asks for the repository again and runs no sign-in on the machine", async () => {
    const client = fakeClient({ clones: new Map([["me/private", [REFUSED]]]) })
    const ssh = fakeSsh(PAIRING, TARGET)
    const run = setup(client, ssh, ["me/private", "no", "octocat/Spoon-Knife", "no", "", "no", ""])
    expect(await runMachineSetup(["ssh", "ubuntu@203.0.113.7"], run.deps)).toBe(0)
    expect(ssh.runs).toHaveLength(2)
    expect(run.asked.filter(({ question }) => question.startsWith("Repository to clone"))).toHaveLength(2)
    expect(run.opened).toEqual([`${MACHINE}.placement-octocat-Spoon-Knife`])
  })

  test("a machine that is already signed in to GitHub is not offered the sign-in again in the same run", async () => {
    const client = fakeClient({ clones: new Map([["me/private", [REFUSED, REFUSED]]]) })
    const ssh = fakeSsh(PAIRING, { output: ["flywheel-github already octocat"], status: 0 }, TARGET)
    // The machine's git now uses the sign-in it had, so setup clones once more.
    const run = setup(client, ssh, ["me/private", "", "octocat/Spoon-Knife", "no", "", "no", ""])
    expect(await runMachineSetup(["ssh", "ubuntu@203.0.113.7"], run.deps)).toBe(0)
    expect(ssh.runs).toHaveLength(3)
    expect(run.printed.some((line) => line.startsWith("box is already signed in to GitHub as octocat"))).toBe(true)
    expect(run.browsed).toEqual([])
    expect(run.asked.filter(({ question }) => question.startsWith("The machine cannot read me/private."))).toHaveLength(1)
    expect(run.opened).toEqual([`${MACHINE}.placement-octocat-Spoon-Knife`])
  })

  test("with a terminal, --repository and a profile id answer their questions", async () => {
    const client = fakeClient()
    const run = setup(client, fakeSsh(PAIRING, TARGET), ["no", "no", ""])
    expect(await runMachineSetup(["--repository", "octocat/Spoon-Knife", "--profile", "team-2", "ssh", "ubuntu@203.0.113.7"], run.deps)).toBe(0)
    expect(run.asked.map(({ question }) => question)).toEqual([expect.stringContaining("mise"), expect.stringContaining("skills"), "Open Spoon-Knife in this terminal now? (Enter: yes, n: no) "])
    expect(run.sent).toEqual([{ selection: { runtimeId: MACHINE, placementId: "placement-octocat-Spoon-Knife" }, profileId: "team-2" }])
    expect(run.opened).toEqual([`${MACHINE}.placement-octocat-Spoon-Knife`])
  })

  test.each([true, false])("no repository and no project finishes pairing without project work (interactive: %s)", async (interactive) => {
    const ssh = fakeSsh(PAIRING)
    const run = setup(fakeClient(), ssh, ["", "no"], { interactive })
    expect(await runMachineSetup(["ssh", "box"], run.deps)).toBe(0)
    expect(ssh.runs).toHaveLength(1)
    expect(run.asked.map(({ question }) => question)).toEqual(interactive ? [expect.stringContaining("skip"), expect.stringContaining("skills")] : [])
    expect(run.opened).toEqual([])
    expect(run.sent).toEqual([])
  })

  test("an explicitly requested profile needs a project even though pairing does not", async () => {
    const client = fakeClient({ paired: [box()] })
    const run = setup(client, fakeSsh(), [], { interactive: false })
    expect(await runMachineSetup(["--profile", "Work"], run.deps)).toBe(1)
    expect(run.asked).toEqual([])
    expect(run.errors).toEqual([expect.stringContaining("send a profile")])
    expect(run.errors[0]).toContain("--repository")
    expect(client.closed).toBe(true)
  })

  test("with no terminal, a question SSH asks ends the SSH run and stops setup", async () => {
    const client = fakeClient()
    const ssh = fakeSsh({ questions: ["Enter passphrase for key '/home/me/.ssh/id_ed25519': "], status: 0 })
    const run = setup(client, ssh, [], { interactive: false })
    expect(await runMachineSetup(["--repository", "octocat/Spoon-Knife", "ssh", "ubuntu@203.0.113.7"], run.deps)).toBe(1)
    expect(run.asked).toEqual([])
    expect(ssh.runs.map(({ ended }) => ended)).toEqual([true])
    expect(run.errors).toHaveLength(1)
    expect(run.errors[0]).toStartWith("SSH asked \"Enter passphrase for key '/home/me/.ssh/id_ed25519':\", and setup has no terminal to ask it on.")
  })

  test("without a terminal, uses the clipboard code and trusted GitHub URL, hides clipboard errors, and finishes without prompts or opening the project", async () => {
    const client = fakeClient({ clones: new Map([["me/private", [REFUSED]]]) })
    const ssh = fakeSsh(PAIRING, {
      say: ["! Failed to copy one-time code to the clipboard", "  exec: \"pbcopy\": executable file not found in $PATH", "! One-time code (WXYZ-9876) copied to clipboard", "Open this URL to continue in your web browser: https://github.com/login/device?evil=1"],
      output: ["flywheel-github signed-in"],
      status: 0,
    }, TARGET, TOOLS)
    const run = setup(client, ssh, [], { interactive: false })
    expect({ status: await runMachineSetup(["--repository", "me/private", "ssh", "ubuntu@203.0.113.7"], run.deps), errors: run.errors }).toEqual({ status: 0, errors: [] })
    expect(run.asked).toEqual([])
    expect(run.printed.at(-1)).toBe("To open it later, run `flywheel --remote`.")
    expect(run.sent).toEqual([])
    expect(run.opened).toEqual([])
    expect(run.printed).toContain("To sign box in to GitHub, enter the code WXYZ-9876 at https://github.com/login/device.")
    expect(run.printed.some((line) => line.includes("pbcopy") || line.includes("clipboard"))).toBe(false)
    // The page this computer opens is GitHub's, never an address the machine wrote.
    expect(run.browsed).toEqual(["https://github.com/login/device"])
  })

  test("over SSH, a clone that failed for another reason than access prints the reason and offers no GitHub sign-in", async () => {
    const failed = "The machine could not clone me/private. Git said: fatal: disk full"
    const client = fakeClient({ clones: new Map([["me/private", [failed]]]) })
    const ssh = fakeSsh(PAIRING, TARGET)
    const run = setup(client, ssh, ["me/private", "octocat/Spoon-Knife", "no", "", "no", ""])
    expect(await runMachineSetup(["ssh", "ubuntu@203.0.113.7"], run.deps)).toBe(0)
    expect(run.printed).toContain(failed)
    expect(ssh.runs).toHaveLength(2)
    expect(run.asked.some(({ question }) => question.startsWith("The machine cannot read me/private."))).toBe(false)
  })

  test("over SSH with no terminal, a clone that failed for another reason than access stops setup without a GitHub sign-in", async () => {
    const client = fakeClient({ clones: new Map([["me/private", ["The machine stopped the clone of me/private after 30 minutes."]]]) })
    const ssh = fakeSsh(PAIRING)
    const run = setup(client, ssh, [], { interactive: false })
    expect(await runMachineSetup(["--repository", "me/private", "ssh", "ubuntu@203.0.113.7"], run.deps)).toBe(1)
    expect(run.errors).toEqual(["The machine stopped the clone of me/private after 30 minutes."])
    expect(ssh.runs).toHaveLength(1)
  })

  test("a typed SSH command passes its leading NAME=value words to SSH's environment, and a line the shell would run differently is refused with an example", async () => {
    const ssh = fakeSsh(PAIRING, TARGET)
    const run = setup(fakeClient(), ssh, ["ssh ubuntu@203.0.113.7 > out.txt", "ssh $HOST", "AWS_PROFILE=sandbox ssh -i ~/keys/a.pem -o 'ProxyCommand=sh -c \"aws ssm start-session --target %h\"' ubuntu@i-0abc", "no", "team-2", "no"])
    expect(await runMachineSetup(["--repository", "octocat/Spoon-Knife", "--no-open"], run.deps)).toBe(0)
    expect(run.sent.map(({ profileId }) => profileId)).toEqual(["team-2"])
    expect(run.printed.slice(0, 2)).toEqual([
      "Type the SSH command alone, without |, ;, &, <, > or other shell operators, for example ssh ubuntu@203.0.113.7.",
      "Write each path in full or start it with ~, without $ variables, for example ssh -i ~/.ssh/key.pem ubuntu@203.0.113.7.",
    ])
    expect(ssh.runs).toHaveLength(2)
    expect(ssh.runs[0]?.env).toEqual({ AWS_PROFILE: "sandbox" })
    expect(ssh.runs[0]?.command.slice(0, -1)).toEqual(["ssh", "-i", `${process.env.HOME}/keys/a.pem`, "-o", "ProxyCommand=sh -c \"aws ssm start-session --target %h\"", "ubuntu@i-0abc"])
  })

  test("an option setup does not take exits 2 with the usage", async () => {
    const run = setup(fakeClient(), fakeSsh(), [])
    expect(await runMachineSetup(["--bogus", "x"], run.deps)).toBe(2)
    expect(run.errors[0]).toStartWith("Setup takes --repository <owner/repo or git address>")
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
    const ssh = fakeSsh(PAIRING, TARGET, TOOLS)
    const run = setup(fakeClient({ paired: [box()] }), ssh, [], { interactive: false })
    expect(await runMachineSetup(["--repository", "octocat/Spoon-Knife", "--profile", "Work", "ssh", "-h", "ubuntu@203.0.113.7"], run.deps)).toBe(0)
    expect(ssh.runs[0]?.command.slice(0, 3)).toEqual(["ssh", "-h", "ubuntu@203.0.113.7"])
    expect(run.sent.map(({ profileId }) => profileId)).toEqual(["work"])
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
    const run = setup(client, fakeSsh({ status: 0 }), ["", ""])
    expect(await runMachineSetup([], run.deps)).toBe(1)
    expect(run.errors).toHaveLength(1)
    expect(run.errors[0]).toContain("flywheel update")
    expect(run.asked.some(({ question }) => question.startsWith("Repository to clone"))).toBe(false)
    expect(client.closed).toBe(true)
  })
})
