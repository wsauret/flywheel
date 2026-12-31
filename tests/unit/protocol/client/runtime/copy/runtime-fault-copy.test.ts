import { describe, expect, test } from "bun:test"
import { runtimeFaultCopy } from "../../../../../../src/protocol/client/runtime/copy/runtime-fault-copy.js"
import { runtimeHealth } from "../../../../../../src/protocol/client/runtime/runtime-health.js"
import { RUNTIME_PROTOCOL_VERSION } from "../../../../../../src/protocol/runtime-liveness.js"

describe("runtime notice copy", () => {
  test("a released project names only the reopen action available in this host", () => {
    const released = { kind: "faulted", since: 1, refusal: { kind: "project-released" } } as const
    const browser = runtimeFaultCopy(released, undefined, "web")
    expect(browser.remedy).toContain("flywheel web")
    expect(browser.remedy).toContain("project list")
    expect(browser.remedy).not.toContain("Reconnect")
    const editor = runtimeFaultCopy(released, undefined, "editor")
    expect(editor.remedy).toContain("Flywheel: Reconnect")
    expect(editor.remedy).not.toContain("project list")
  })

  // The connection keeps reattaching while the fault shows, so the notice
  // says so first and names the reset only for a notice that stays.
  test("a lost runtime says that Flywheel keeps trying, then names the remedy for its lane", () => {
    expect(runtimeFaultCopy({ kind: "faulted", since: 1 })).toMatchObject({
      title: "Flywheel stopped answering.",
      remedy: "Flywheel is reconnecting. If this message stays, run `flywheel kill` in a terminal, then open the project again.",
    })
    expect(runtimeFaultCopy({ kind: "faulted", since: 1, cause: "Module services failed to settle" }, "installed")).toMatchObject({
      tone: "fault",
      title: "Flywheel's background service failed: Module services failed to settle",
      remedy: "Flywheel keeps trying to reach it. If this notice stays, run `flywheel kill`, then start Flywheel again.",
    })
  })

  // The service answers and serves its other projects, whose work a reset
  // would end.
  test("a project that the service could not open states the cause, names no reset, and says that other projects work", () => {
    expect(runtimeFaultCopy({ kind: "faulted", since: 1, cause: "file is not a database", refusal: { kind: "project-open" } }, "dev")).toEqual({
      tone: "fault",
      title: "Flywheel cannot open this project: file is not a database",
      remedy: "Flywheel keeps trying to open it. Your other projects are not affected.",
      detail: "If this keeps happening, the debug log at ~/.flywheel/log has the details. A turn that was running opens interrupted; Resume or your next message continues it.",
    })
  })

  // `flywheel kill` does not clear this, so a notice that asked for it would
  // name a remedy that does not work.
  test("a start that its address refuses names the address and says to fix its permissions or remove it, and asks for no reset", () => {
    const path = "/Users/me/.flywheel/serve/serve.sock"
    const copy = runtimeFaultCopy({ kind: "faulted", since: 1, cause: "the account service address answered EACCES to a connection", refusal: { kind: "address-access", path, code: "EACCES" } }, "dev")
    expect(copy).toMatchObject({
      tone: "fault",
      title: "Flywheel's background service could not start: its address refused this user's connection (EACCES).",
      remedy: `Fix the permissions of \`${path}\` so that you can connect to it, or remove the file. Flywheel can start after that.`,
    })
  })

  // Only the systemd user manager starts an enabled unit, so the lane's
  // reset does not help.
  test("a start that the systemd user manager does not answer names the manager and its restart, and asks for no reset", () => {
    const copy = runtimeFaultCopy({ kind: "faulted", since: 1, cause: "systemctl is-enabled failed (exit 1): Failed to connect to bus: No medium found", refusal: { kind: "user-manager-unanswered" } }, "installed")
    expect(copy).toMatchObject({
      tone: "fault",
      title: "Flywheel's background service could not start: your systemd user manager does not answer.",
      remedy: "Run `sudo systemctl restart user@$(id -u).service`. Flywheel can start after that.",
    })
  })

  // The program on the port can be an earlier Flywheel, which the lane's
  // reset ends, or another program, which the reset does not touch.
  test.each([
    ["installed", "Run `flywheel kill`, then start Flywheel again."],
    ["dev", "Run `flywheel kill dev`, then run `bun run dev` again."],
  ] as const)("a start whose hub port another program holds names the port, the %s lane's reset, and the command that names the program", (lane, reset) => {
    const copy = runtimeFaultCopy({ kind: "faulted", since: 1, cause: "Failed to start server. Is port 41000 in use?", refusal: { kind: "port-in-use", port: 41000 } }, lane)
    expect(copy).toMatchObject({
      tone: "fault",
      title: "Flywheel's background service could not start: another program uses port 41000.",
      remedy: `If that program is an earlier Flywheel: ${reset} Otherwise stop that program; \`lsof -nP -iTCP:41000 -sTCP:LISTEN\` names it (on Windows, \`netstat -ano | findstr :41000\`).`,
    })
  })

  test("a project a newer release saved names both state versions and the update, not the lane reset", () => {
    const copy = runtimeFaultCopy({ kind: "faulted", since: 1, cause: "project state is unavailable", refusal: { kind: "state-from-newer-release", stateEpoch: 99, readableEpoch: 2 } }, "installed")
    expect(copy).toMatchObject({
      tone: "fault",
      title: "Flywheel cannot open this project: a newer Flywheel release saved its state (state version 99; this release reads version 2).",
      remedy: "Update Flywheel with `flywheel update`, then open the project again.",
    })
  })

  test("a project an earlier release saved names its state version and what to move, not the lane reset", () => {
    const copy = runtimeFaultCopy({ kind: "faulted", since: 1, cause: "project state is unavailable", refusal: { kind: "state-from-older-release", stateEpoch: 1 } }, "installed")
    expect(copy).toMatchObject({
      tone: "fault",
      title: "Flywheel cannot open this project: an earlier Flywheel release saved its state (state version 1), and this release no longer reads it.",
      remedy: "Move the `.flywheel` folder of the project aside, then open the project again. The folder that you moved keeps the earlier sessions.",
    })
  })

  test.each([
    { passed: 30_000, words: "less than a minute ago" },
    { passed: 12.5 * 60_000, words: "12 minutes ago" },
    { passed: 90 * 60_000, words: "1 hour ago" },
    { passed: 50 * 60 * 60_000, words: "2 days ago" },
  ])("a project that another system may have open names that system, when it opened it ($words), and the remedy, not the lane reset", ({ passed, words }) => {
    const copy = runtimeFaultCopy({ kind: "faulted", since: 1, cause: "project state is unavailable", refusal: { kind: "open-on-another-system", since: Date.now() - passed, running: false } }, "installed")
    // No log explains it, and no turn of this project was running here.
    expect(copy).toEqual({
      tone: "fault",
      title: "Flywheel cannot open this project: Flywheel on another system, such as a container, may have it open.",
      remedy: `It opened the project ${words}. Close it there, then open the project again.`,
    })
  })

  test("a project whose folder moved names the new path, not the lane reset", () => {
    expect(runtimeFaultCopy({ kind: "faulted", since: 1, cause: "refused", refusal: { kind: "project-moved", projectRoot: "/work/renamed" } }, "installed")).toEqual({
      tone: "fault",
      title: "The folder of this project is at another path now: /work/renamed.",
      remedy: "Start Flywheel in that folder. The sessions of the project continue there.",
    })
  })

  test.each([
    { refusal: { kind: "project-ended" }, title: "The Flywheel data of this project was deleted.", remedy: "Close this tab. A new session in the folder starts a new project." },
    { refusal: { kind: "project-ended", joined: "app" }, title: "The sessions of this project joined the project app, which has this folder now.", remedy: "Close this tab. Its sessions are under app in Sessions." },
    { refusal: { kind: "project-replaced" }, title: "Another project has the folder of this project now.", remedy: "Close this tab. To go on with its sessions, give the project another folder with /projects in a terminal." },
  ] as const)("a project that is not in its folder any more says what became of it: $title", ({ refusal, title, remedy }) => {
    expect(runtimeFaultCopy({ kind: "faulted", since: 1, cause: "refused", refusal }, "installed")).toEqual({ tone: "fault", title, remedy })
  })

  // The protocol versions say which side is older, and only an older
  // client has something for the person to do.
  test("a runtime that refuses this client's protocol names its release, and asks for an update only when this client is the older one", () => {
    const newerRuntime = runtimeFaultCopy({ kind: "faulted", since: 1, cause: "refused", refusal: { kind: "protocol-mismatch", version: "0.3.0", protocolVersion: RUNTIME_PROTOCOL_VERSION + 1 } }, "installed")
    expect(newerRuntime).toMatchObject({
      tone: "fault",
      title: "This client is older than the Flywheel that runs this project (Flywheel 0.3.0).",
      remedy: "Update this client. It connects after that.",
    })
    const olderRuntime = runtimeFaultCopy({ kind: "faulted", since: 1, cause: "refused", refusal: { kind: "protocol-mismatch", version: "0.1.0", protocolVersion: RUNTIME_PROTOCOL_VERSION - 1 } }, "installed")
    expect(olderRuntime).toMatchObject({
      tone: "warning",
      title: "This project runs an earlier Flywheel (Flywheel 0.1.0) than this client.",
      remedy: "This client connects by itself once the project runs its release.",
    })
    // A refused attach ends no work, so the notice names no interrupted turn.
    for (const copy of [newerRuntime, olderRuntime]) {
      expect(copy.detail).not.toContain("interrupted")
    }
  })

  // A terminal attached through the relay installs the machine's release
  // itself (PI-REMOTE-016), so the notice says what it is doing, or why it
  // could not, instead of asking the person to update.
  test("a remote machine on a later release says the terminal installs that release, and why it could not", () => {
    const refused = { kind: "faulted", since: 1, cause: "refused", refusal: { kind: "protocol-mismatch", version: "0.3.0", protocolVersion: RUNTIME_PROTOCOL_VERSION + 1 } } as const
    expect(runtimeFaultCopy(refused, { machine: "box", install: { status: "installing", version: "0.3.0" } })).toMatchObject({
      tone: "warning",
      title: "Flywheel on box runs a later release (Flywheel 0.3.0) than this terminal.",
      remedy: "Installing Flywheel 0.3.0 to match box. This terminal opens the project again after that.",
    })
    const reason = "Automatic updates are off, so Flywheel 0.3.0 was not installed. Turn them on in Flywheel settings, then open the project again."
    expect(runtimeFaultCopy(refused, { machine: "box", install: { status: "failed", version: "0.3.0", message: reason } })).toMatchObject({ tone: "fault", remedy: reason })
  })

  // A device that reaches the machine through the relay cannot run a
  // command on the machine, and a reset of its own machine ends nothing on
  // the remote one.
  test("a remote machine that does not answer names the machine, says that Flywheel keeps trying, and names no command", () => {
    expect(runtimeFaultCopy({ kind: "faulted", since: 1 }, { machine: "box", log: "~/.flywheel/machines/r1/p1/.flywheel/log" })).toEqual({
      tone: "fault",
      title: "Flywheel on box does not answer.",
      remedy: "Flywheel keeps trying to reach it. If this notice stays, make sure that box is awake and online, then open Flywheel on box.",
      detail: "If this keeps happening, the debug log at ~/.flywheel/machines/r1/p1/.flywheel/log has the details. A turn that was running opens interrupted; Resume or your next message continues it.",
    })
    expect(runtimeFaultCopy({ kind: "faulted", since: 1, cause: "the relay refused the attach" }, { machine: "box" })).toMatchObject({
      title: "Flywheel on box failed: the relay refused the attach",
      detail: "If this keeps happening, the debug log at ~/.flywheel/log on box has the details. A turn that was running opens interrupted; Resume or your next message continues it.",
      remedy: "Flywheel keeps trying to reach it. If this notice stays, make sure that box is awake and online, then open Flywheel on box.",
    })
  })

  // The machine list says asleep at the same time, so the notice says the
  // same thing and not that a service stopped answering.
  test("a remote machine the relay reports offline says that it is asleep or offline and that Flywheel connects by itself", () => {
    expect(runtimeFaultCopy({ kind: "faulted", since: 1 }, { machine: "box", offline: true })).toMatchObject({
      tone: "fault",
      title: "box is asleep or offline.",
      remedy: "Wake it, or open Flywheel on it. Flywheel connects by itself after that.",
    })
  })

  test("a machine that unpaired this device says so and never asks the person to wake it", () => {
    expect(runtimeFaultCopy({ kind: "faulted", since: 1 }, { machine: "box", offline: false, unpaired: true })).toEqual({
      tone: "fault",
      title: "box unpaired this device.",
      remedy: "Pair again from the machine.",
    })
  })

  // The machine list says the chosen project is asleep, starting, or could
  // not start, so the notice says the same thing and not that the machine
  // does not answer.
  test("a remote project the awake machine lists as not open says what its row says", () => {
    expect(runtimeFaultCopy({ kind: "faulted", since: 1 }, { machine: "box", offline: false, project: { name: "alpha", status: "asleep" } })).toMatchObject({
      tone: "fault",
      title: "alpha is asleep on box.",
      remedy: "Start it from the machine list. Flywheel connects by itself after that.",
    })
    expect(runtimeFaultCopy({ kind: "faulted", since: 1 }, { machine: "box", project: { name: "alpha", status: "starting" } })).toMatchObject({
      tone: "warning",
      title: "Flywheel is starting alpha on box.",
      remedy: "Flywheel connects by itself once alpha is open.",
    })
    expect(runtimeFaultCopy({ kind: "faulted", since: 1 }, { machine: "box", project: { name: "alpha", status: "failed" } })).toMatchObject({
      tone: "fault",
      title: "Flywheel could not start alpha on box.",
      remedy: "Try again from the machine list.",
    })
  })

  // The machine list shows the machine awake and no row for the chosen
  // project, so the notice says that, not that the machine does not answer
  // and must be woken.
  test("a remote project the awake machine does not list says that the machine does not offer it", () => {
    const copy = runtimeFaultCopy({ kind: "faulted", since: 1 }, { machine: "box", offline: false, project: { status: "unlisted" } })
    expect(copy).toMatchObject({
      tone: "fault",
      title: "box does not offer this project now.",
      remedy: "Open the project on box. Flywheel connects by itself after that.",
    })
  })

  test("a failed recovery on a remote machine names the reset on that machine and no surface of its own", () => {
    expect(runtimeFaultCopy({ kind: "recovery_failed", cause: "its saved history could not be repaired" }, { machine: "box" }).remedy).toBe("Open the project again. If that does not help, run `flywheel kill` on box, then open the project again.")
  })

  test("a process Flywheel is restarting names the recorded cause in user terms and asks nothing", () => {
    const copy = runtimeFaultCopy({ kind: "restarting", since: 1, cause: "stopped by signal SIGKILL" }, "installed")
    expect(copy).toMatchObject({
      tone: "warning",
      title: "Flywheel's process for this project stopped again. Last cause: stopped by signal SIGKILL.",
      remedy: "Flywheel starts it again. Open sessions continue when it starts.",
    })
    expect(copy.detail).toContain("~/.flywheel/log")
  })

  test("a background service that keeps stopping soon after it starts names the recorded cause in user terms and asks nothing", () => {
    const copy = runtimeFaultCopy({ kind: "crash_loop", cause: "the account store cannot be opened\n    at open (store.ts:1:1)" }, "installed")
    expect(copy).toEqual({
      tone: "warning",
      title: "Flywheel's background service keeps stopping soon after it starts. Last cause: the account store cannot be opened.",
      remedy: "Flywheel starts it again. Open sessions continue when it starts.",
      detail: "If this keeps happening, the debug log at ~/.flywheel/log has the details. A turn that was running opens interrupted; Resume or your next message continues it.",
    })
  })

  test("a failed recovery is a fault with the recorded cause and the lane's remedy", () => {
    const copy = runtimeFaultCopy({ kind: "recovery_failed", cause: "some commands it started did not stop" }, "dev")
    expect(copy).toMatchObject({
      tone: "fault",
      title: "Flywheel could not restore this project's sessions after its process stopped. Cause: some commands it started did not stop.",
      remedy: "Run `flywheel kill dev`, then run `bun run dev` again.",
    })
    expect(runtimeFaultCopy({ kind: "recovery_failed" }, "installed").title).toBe("Flywheel could not restore this project's sessions after its process stopped.")
  })
})

describe("runtime health", () => {
  const SERVING = { kind: "serving" } as const
  const CRASH_LOOP = { kind: "crash_loop", cause: "the hub stopped" } as const

  test("a transport fault outranks what the runtime last said about its service and its process", () => {
    expect(runtimeHealth({ kind: "faulted", since: 4 }, CRASH_LOOP, { kind: "restarting", since: 1, cause: "stopped by signal SIGKILL" })).toEqual({ kind: "faulted", since: 4 })
  })

  test("a runtime that answers shows its process state, and nothing while it serves", () => {
    expect(runtimeHealth({ kind: "healthy" }, SERVING, { kind: "restarting", since: 1, cause: "exited with code 1" })).toEqual({ kind: "restarting", since: 1, cause: "exited with code 1" })
    expect(runtimeHealth({ kind: "healthy" }, SERVING, { kind: "recovery_failed", cause: "its saved history could not be repaired" })).toEqual({ kind: "recovery_failed", cause: "its saved history could not be repaired" })
    expect(runtimeHealth({ kind: "healthy" }, SERVING, SERVING)).toEqual({ kind: "healthy" })
  })

  test("a background service that keeps stopping outranks a project process that Flywheel starts again", () => {
    expect(runtimeHealth({ kind: "healthy" }, CRASH_LOOP, { kind: "restarting", since: 1, cause: "exited with code 1" })).toEqual(CRASH_LOOP)
    expect(runtimeHealth({ kind: "healthy" }, CRASH_LOOP, SERVING)).toEqual(CRASH_LOOP)
  })

  test("sessions that could not be restored outrank a background service that keeps stopping, because only they ask the person to act", () => {
    expect(runtimeHealth({ kind: "healthy" }, CRASH_LOOP, { kind: "recovery_failed", cause: "its saved history could not be repaired" })).toEqual({ kind: "recovery_failed", cause: "its saved history could not be repaired" })
  })
})
