import { afterEach, describe, expect, test } from "bun:test"
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { launchOutbox, takeLaunchState, writeLaunchState, type LaunchProjectPlace, type LaunchState } from "../../../../../src/infra/update/distribution/launch-state.js"

const dirs: string[] = []
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "flywheel-launch-state-"))
  dirs.push(dir)
  return dir
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const FRONT = "project-1a2b3c4d"
const OTHER = "other-5e6f7a8b"
/** The project in front: version 3 names it by the root. */
const OPENS = { id: FRONT, root: "/work/project" }
const write = (dir: string, handed: LaunchState): string => writeLaunchState(dir, handed, OPENS.root)

/** The place of the project in front. */
const place: LaunchProjectPlace = {
  project: FRONT,
  foreground: "session-b",
  scroll: {
    "session-a": { tail: true },
    "session-b": { blockIndex: 7, rowOffsetWithinBlock: 3 },
  },
  disclosure: { "session-b": { "tool:call-1": true, "tool:call-2": false } },
  drafts: {
    "session-b": {
      text: "half a thought [Image #1]",
      pastes: [{ start: 0, end: 4, text: "half" }],
      attachments: [{ marker: "[Image #1]", mediaType: "image/png", data: "iVBORw0KGgo=" }],
      caret: 7,
    },
  },
  questionDrafts: { "session-a": { "call-9": { tab: 1, cursor: 2, answers: [{ picked: [0], freeformPicked: false }], editorText: [["line"]] } } },
}

const { project: _project, ...rest } = place
/** The same place as version 3 holds it. */
const formerPlace = { projectRoot: OPENS.root, ...rest }

/** Two projects, whose chats can have equal ids after a copy of the folder. */
const state: LaunchState = {
  version: 4,
  front: FRONT,
  tabs: [
    { project: FRONT, sessionId: "session-a", title: "Alpha" },
    { project: OTHER, sessionId: "session-a", title: "Copy" },
    { project: FRONT, sessionId: "session-b", title: "Beta" },
  ],
  places: [{ project: OTHER, foreground: null, scroll: {}, disclosure: {}, drafts: { "session-a": { text: "words for the other project", pastes: [], attachments: [], caret: 0 } }, questionDrafts: {} }, place],
  modal: { kind: "child", sessionId: "child-1" },
}
/** The state with another place of the project in front. */
const placing = (next: LaunchProjectPlace): LaunchState => ({ ...state, places: [next] })

describe("launch state", () => {
  test("round-trips a workflow agent's route", () => {
    const agent: LaunchState = { ...state, modal: { kind: "module", moduleId: "workflows", route: { workflowId: "workflow-1", agentNodeId: "lanes:1:probe", follow: false } } }
    expect(takeLaunchState(write(scratch(), agent), OPENS)).toEqual({ kind: "restore", state: agent })
  })

  test("restores waiting messages from a private single-use file, and none from a file without an outbox", () => {
    const waiting = placing({ ...place, outbox: [
      { sessionId: "session-b", id: "submission-1", input: { text: "first [Image #1]", attachments: [{ marker: "[Image #1]", mediaType: "image/png", data: "iVBORw0KGgo=" }], submissionIds: ["submission-1"] }, timestamp: 10 },
      { sessionId: "session-b", id: "submission-2", input: { text: "second", invocation: { label: "Review", args: "second" }, submissionIds: ["submission-2"] }, timestamp: 11 },
      { sessionId: "child-1", id: "submission-3", newAssignment: true, input: { text: "another task", submissionIds: ["submission-3"] }, timestamp: 12 },
    ] })
    const dir = scratch()
    const path = write(dir, waiting)
    expect(JSON.parse(readFileSync(path, "utf8")).outbox).toEqual([
      ...launchOutbox(waiting.places[0]!).slice(0, 2),
      { sessionId: "child-1", id: "submission-3", input: { text: "another task", submissionIds: ["submission-3"] }, timestamp: 12 },
    ])
    expect(path.startsWith(dir)).toBe(true)
    if (process.platform !== "win32") for (const file of readdirSync(dir)) expect(statSync(join(dir, file)).mode & 0o777).toBe(0o600)
    expect(takeLaunchState(path, OPENS)).toEqual({ kind: "restore", state: waiting })
    expect(readdirSync(dir)).toEqual([])
    const taken = takeLaunchState(write(dir, state), OPENS)
    expect(taken.kind === "restore" ? taken.state.places.map(launchOutbox) : undefined).toEqual([[], []])
  })

  test("the named file holds version 3 with the project in front alone, for a build up to v0.1.7", () => {
    const dir = scratch()
    const path = write(dir, state)
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ version: 3, ...formerPlace, tabs: ["session-a", "session-b"], modal: state.modal })

    // Without the file beside it, the reader takes the strict decoder of version 3.
    const alone = join(scratch(), "alone.json")
    copyFileSync(path, alone)
    expect(takeLaunchState(alone, OPENS)).toEqual({ kind: "restore", state: {
      ...state,
      tabs: [{ project: FRONT, sessionId: "session-a" }, { project: FRONT, sessionId: "session-b" }],
      places: [place],
    } })
  })

  test("a project in front that has no place yet is an empty place in version 3", () => {
    const path = write(scratch(), { ...state, places: [], modal: { kind: "none" } })
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ version: 3, projectRoot: OPENS.root, foreground: null, scroll: {}, disclosure: {}, drafts: {}, questionDrafts: {}, tabs: ["session-a", "session-b"], modal: { kind: "none" } })
  })

  describe("the file of every project that an older successor left behind", () => {
    /** Leaves in `dir` what a successor of an older build leaves of a predecessor with the process id `pid`. */
    function leaveBehind(dir: string, pid: number): string {
      const written = scratch()
      rmSync(write(written, state))
      const [left] = readdirSync(written)
      if (left === undefined) throw new Error("no file of every project")
      const renamed = left.replace(String(process.pid), String(pid))
      renameSync(join(written, left), join(dir, renamed))
      return renamed
    }
    /** Above every process id that a system gives. */
    const GONE = 2_147_483_646

    test("goes with the next launch state, and the one of a terminal that runs stays", () => {
      const dir = scratch()
      const running = leaveBehind(dir, process.ppid)
      leaveBehind(dir, GONE)
      const path = write(dir, state)
      expect(readdirSync(dir).filter((file) => file.includes(String(GONE)))).toEqual([])
      leaveBehind(dir, GONE)

      expect(takeLaunchState(path, OPENS)).toEqual({ kind: "restore", state })
      expect(readdirSync(dir)).toEqual([running])
    })

    test("goes when the older build hands this process on, because the process id stays the same", () => {
      const dir = scratch()
      leaveBehind(dir, process.pid)
      const older = join(dir, `launch-state-${process.pid}-older.json`)
      writeFileSync(older, JSON.stringify({ version: 3, ...formerPlace, tabs: [], modal: { kind: "none" } }))
      expect(takeLaunchState(older, OPENS).kind).toBe("restore")
      expect(readdirSync(dir)).toEqual([])
    })
  })

  test("hands over a folded question form, which version 3 leaves open because v0.1.7 refuses the fold, and reads a form without the fold as open", () => {
    const folded = placing({ ...place, questionDrafts: { "session-a": { "call-9": { ...place.questionDrafts["session-a"]!["call-9"]!, collapsed: true } } } })
    const dir = scratch()
    const path = write(dir, folded)
    expect(JSON.parse(readFileSync(path, "utf8")).questionDrafts).toEqual(place.questionDrafts)
    expect(takeLaunchState(path, OPENS)).toEqual({ kind: "restore", state: folded })
    expect(takeLaunchState(write(dir, state), OPENS)).toEqual({ kind: "restore", state })
  })

  test("converts the state of a terminal that showed one project, as v0.1.7 writes it", () => {
    const path = join(scratch(), "previous.json")
    const waiting = { sessionId: "session-b", id: "submission-1", input: { text: "first", submissionIds: ["submission-1"] }, timestamp: 10 }
    writeFileSync(path, JSON.stringify({ version: 3, ...formerPlace, tabs: ["session-a", "session-b"], outbox: [waiting], modal: { kind: "theme" } }))

    expect(takeLaunchState(path, OPENS)).toEqual({ kind: "restore", state: {
      version: 4,
      front: FRONT,
      tabs: [{ project: FRONT, sessionId: "session-a" }, { project: FRONT, sessionId: "session-b" }],
      places: [{ ...place, outbox: [waiting] }],
      modal: { kind: "theme" },
    } })
    expect(existsSync(path)).toBe(false)
  })

  test("refuses a field the current version does not declare", () => {
    const dir = scratch()
    const path = join(dir, "excess.json")
    writeFileSync(path, JSON.stringify({ ...state, unexpected: 1 }))

    expect(takeLaunchState(path, OPENS).kind).toBe("plain")
  })

  test("starts plain for another version, and names it", () => {
    const path = join(scratch(), "earlier.json")
    writeFileSync(path, JSON.stringify({ ...state, version: 1 }))
    expect(takeLaunchState(path, OPENS)).toEqual({ kind: "plain", reason: "the launch state has version 1, and this build reads version 4" })
    expect(existsSync(path)).toBe(false)
  })

  test("starts plain for a file it cannot read or parse", () => {
    const dir = scratch()
    expect(takeLaunchState(join(dir, "missing.json"), OPENS).kind).toBe("plain")
    const garbled = join(dir, "garbled.json")
    writeFileSync(garbled, "{ not json")
    expect(takeLaunchState(garbled, OPENS).kind).toBe("plain")
    expect(existsSync(garbled)).toBe(false)
  })

  test("starts plain when another project is in front of the state, in either version", () => {
    const dir = scratch()
    const former = join(dir, "former.json")
    writeFileSync(former, JSON.stringify({ version: 3, ...formerPlace, projectRoot: "/work/other", tabs: [], modal: { kind: "none" } }))
    expect(takeLaunchState(former, OPENS)).toEqual({ kind: "plain", reason: "the launch state names project /work/other, not /work/project" })
    const path = write(dir, state)
    const taken = takeLaunchState(path, { id: OTHER, root: "/work/other" })
    expect(taken.kind).toBe("plain")
    expect(readdirSync(dir)).toEqual([])
  })
})
