import { describe, expect, it } from "bun:test"
import { join, resolve, sep } from "node:path"
import { createRoot } from "solid-js"

import type { ProjectRefusal } from "../../../../../../../src/protocol/runtime/project-acts.js"
import { createModalStack } from "../../../../../../../src/tui/components/modal-stack.js"
import type { ProjectsQuestion } from "../../../../../../../src/tui/modals/projects/projects-modal-types.js"
import { useProjectsModal } from "../../../../../../../src/tui/hooks/overlays/modals/projects/use-projects-modal.js"
import { fakeAccountProjects, projectRow } from "../../../../../../helpers/account-projects.js"
import { pressCtrl } from "../../../_session-modal-fixtures.js"

function createView(accountHome: string) {
  const account = fakeAccountProjects()
  const modals = createModalStack()
  const toasts: string[] = []
  const started: string[] = []
  const view = useProjectsModal({
    modal: modals, renderModal: () => "projects", now: () => 1_000_000, projects: account.service, accountHome,
    newChat: async (project) => { started.push(project) },
    showToast: ({ message, variant }) => { toasts.push(`${variant}: ${message}`) },
  })
  view.openProjectsModal()
  const press = (name: string): void => { modals.input({ name }) }
  return {
    ...account, view, modals, toasts, started, press,
    ctrl: (letter: string) => pressCtrl(modals, letter),
    type: (text: string) => { for (const letter of text) modals.input({ name: letter, raw: letter, sequence: letter }) },
    labels: () => view.rows().map((row) => row.label),
    selected: () => view.rows()[view.cursor()]?.label,
    folder: () => { const pane = view.pane(); return pane?.kind === "folder" ? { text: view.folderPresentation().value, problem: pane.problem, sending: pane.sending } : undefined },
    question: () => { const pane = view.pane(); return pane?.kind === "question" ? pane : undefined },
  }
}

async function withView(run: (t: ReturnType<typeof createView>) => Promise<void> | void, accountHome = "/home/me"): Promise<void> {
  await createRoot(async (dispose) => {
    try { await run(createView(accountHome)) } finally { dispose() }
  })
}

const GIB = 1024 ** 3
const alpha = projectRow("alpha", { lastUsedAt: 30, measured: { chats: 6, bytes: 11 * GIB } })
const beta = projectRow("beta", { lastUsedAt: 20, measured: { chats: 1, bytes: 1 } })
const gone = projectRow("gone", { lastUsedAt: 10, folderGone: true })

const REFUSALS: readonly (readonly [refusal: ProjectRefusal, words: string])[] = [
  [{ kind: "unknown" }, "alpha is no longer in the list."],
  [{ kind: "open-here" }, "alpha is open in a window. Close its tabs first."],
  [{ kind: "working" }, "An agent or a command works in alpha. Wait until it ends, or stop it first."],
  [{ kind: "held", by: "dev", label: "beta" }, "beta is open in the dev Flywheel. Close it there first."],
  [{ kind: "held", by: "another-system" }, "Flywheel on another system, such as a container, may have alpha open. Close it there first."],
  [{ kind: "account-home" }, "alpha is your home folder. Its data is part of your Flywheel folder, so it stays."],
  [{ kind: "failed", message: "The disk is full" }, "The disk is full"],
]
const FOLDER_REFUSALS: typeof REFUSALS = [
  [{ kind: "no-directory" }, "That is not an existing folder. Type the path of a folder on this computer."],
  [{ kind: "folder-is-home" }, "That is your home folder. Choose the folder of the project."],
  [{ kind: "folder-is-flywheel" }, "That folder belongs to Flywheel. Choose the folder of the project."],
  [{ kind: "data-in-folder" }, "The data of alpha is in its folder, so it cannot get another one. Move or rename the folder itself. Flywheel finds it there."],
]

describe("the Projects view", () => {
  it("lists every project once all are named, newest use first, and keeps the order while the numbers arrive", async () => {
    await withView((t) => {
      const never = projectRow("never", { lastUsedAt: undefined })
      t.send({ kind: "project", project: beta })
      expect([t.view.ready(), t.labels()]).toEqual([false, []])
      t.list(gone, never, beta, alpha)
      expect([t.view.ready(), t.labels()]).toEqual([true, ["alpha", "beta", "gone", "never"]])
      expect(t.selected()).toBe("alpha")
      t.press("down")
      t.send({ kind: "project", project: { ...gone, measured: { chats: 900, bytes: 1 } } })
      expect(t.labels()).toEqual(["alpha", "beta", "gone", "never"])
      expect(t.selected()).toBe("beta")
      t.send({ kind: "project.removed", project: "beta" })
      expect([t.labels(), t.selected()]).toEqual([["alpha", "gone", "never"], "gone"])
    })
  })

  it("asks and starts nothing on the first key after the selected project left, and opens again on the first project", async () => {
    await withView((t) => {
      t.list(alpha, beta, gone)
      t.press("down")
      t.send({ kind: "project.removed", project: "beta" })
      expect(t.selected()).toBe("gone")
      t.ctrl("d")
      expect([t.view.pane(), t.view.isOpen()]).toEqual([undefined, true])
      t.ctrl("d")
      expect(t.question()?.title).toContain("gone")
      t.press("escape")
      t.press("escape")
      t.view.openProjectsModal()
      t.list(alpha, gone)
      expect(t.selected()).toBe("alpha")
      t.press("return")
      expect(t.started).toEqual(["alpha"])
    })
  })

  it("reads only while it is open, whatever closes it, and keeps nothing afterwards", async () => {
    await withView((t) => {
      for (const close of [() => t.press("escape"), () => t.modals.clear(), t.view.closeProjectsModal]) {
        t.view.openProjectsModal()
        expect([t.open(), t.labels(), t.view.filterPresentation().value]).toEqual([1, [], ""])
        t.list(alpha)
        t.type("al")
        close()
        expect([t.view.isOpen(), t.open(), t.labels()]).toEqual([false, 0, []])
      }
    })
    const left = fakeAccountProjects()
    createRoot((dispose) => {
      useProjectsModal({ modal: createModalStack(), renderModal: () => "projects", now: () => 0, projects: left.service, accountHome: "/home/me", newChat: async () => {}, showToast: () => {} }).openProjectsModal()
      expect(left.open()).toBe(1)
      dispose()
    })
    expect(left.open()).toBe(0)
  })

  it("searches the name and the path, as the view writes it, and names the path of two projects with one name", async () => {
    await withView((t) => {
      const copy = projectRow("copy", { label: "alpha", root: "/mnt/disk/alpha", lastUsedAt: 5 })
      t.list(alpha, beta, copy)
      expect(t.view.rows().map((row) => t.view.pathOf(row.id))).toEqual(["…/work/alpha", undefined, "…/disk/alpha"])
      for (const [query, found] of [["ALPHA disk", ["copy"]], ["~/work", ["alpha", "beta"]], ["/home/me/work/b", ["beta"]], ["nothing", []]] as const) {
        t.type(query)
        expect(t.view.rows().map((row) => row.id)).toEqual([...found])
        expect(t.view.cursor()).toBe(0)
        t.ctrl("u")
      }
      // Only one match is left, and it still names its path.
      t.type("disk")
      expect(t.view.pathOf("copy")).toBe("…/disk/alpha")
    })
  })

  it.each([
    { state: { kind: "asleep" }, starts: true },
    { state: { kind: "open" }, starts: true },
    { state: { kind: "held", by: "another-system" }, starts: true },
    { state: { kind: "held", by: "dev" }, starts: false },
  ] as const)("Enter on a project that is $state.kind $state.by starts a chat: $starts", async ({ state, starts }) => {
    await withView((t) => {
      t.list({ ...alpha, state })
      t.press("return")
      // A holder on another system can have ended, which only the project's own view lets the person say.
      expect(t.started).toEqual(starts ? ["alpha"] : [])
      expect(t.view.isOpen()).toBe(!starts)
      expect(t.toasts).toEqual(starts ? [] : ["warning: alpha is open in the dev Flywheel. Close it there first."])
    })
  })

  it("offers only what the selected project can do", async () => {
    await withView((t) => {
      const keys = () => t.view.actions().map(({ key, label }) => `${key} ${label}`)
      t.list(alpha, gone, projectRow("home", { root: "/home/me", accountHome: true, lastUsedAt: 1 }))
      expect(keys()).toEqual(["enter start a session", "ctrl+r give it another folder", "ctrl+d delete its data"])
      t.press("down")
      expect(keys()).toEqual(["enter give it another folder", "ctrl+r give it another folder", "ctrl+d delete its data"])
      t.press("down")
      expect(keys()).toEqual(["enter start a session"])
      t.send({ kind: "project", project: projectRow("stays", { lastUsedAt: 0, data: { directory: "/home/me/work/stays/.flywheel", moved: false, keepsFolder: true } }) })
      t.press("down")
      // The service refuses another folder for a project whose own folder holds its data.
      expect(keys()).toEqual(["enter start a session", "ctrl+d delete its data"])
      t.ctrl("r")
      expect(t.view.pane()).toBeUndefined()
      t.press("up")
      t.ctrl("d")
      t.ctrl("r")
      expect(t.view.pane()).toBeUndefined()
      t.type("no such project")
      expect(keys()).toEqual([])
    })
  })

  describe("Delete", () => {
    it("asks with Cancel in front, takes no yes before it names the numbers, and Esc leaves the question before the view", async () => {
      await withView((t) => {
        const { measured, ...counting } = alpha
        t.list(counting, beta)
        t.ctrl("d")
        expect(t.question()).toEqual({ kind: "question", title: "Delete all Flywheel data of alpha?", detail: "Reading how many sessions it has and how large it is… The files of the project stay. This cannot be undone.", action: "Delete data", waits: true, choice: "cancel" })
        t.press("right")
        t.view.answer(true)
        expect([t.question()?.choice, t.requests]).toEqual(["cancel", []])
        t.press("return")
        expect(t.question()).toBeUndefined()
        t.ctrl("d")
        t.send({ kind: "project", project: { ...counting, measured } })
        expect(t.question()).toEqual({ kind: "question", title: "Delete all Flywheel data of alpha?", detail: "6 sessions, 11.0 GiB, its memory, and its settings. The files of the project stay. This cannot be undone.", action: "Delete data", choice: "cancel" })
        t.press("return")
        expect(t.question()).toBeUndefined()
        t.ctrl("d")
        t.press("down")
        expect(t.selected()).toBe("alpha")
        t.press("escape")
        expect([t.question(), t.view.isOpen()]).toEqual([undefined, true])
        t.press("escape")
        expect(t.view.isOpen()).toBe(false)
        expect(t.requests).toEqual([])
      })
    })

    it.each([
      { measured: {}, detail: "Its sessions, its memory, and its settings. The number of sessions and the size cannot be read." },
      { measured: { chats: 1 }, detail: "1 session, its memory, and its settings. The size cannot be read." },
      { measured: { bytes: GIB }, detail: "Its sessions, 1.0 GiB, its memory, and its settings. The number of sessions cannot be read." },
    ])("names the numbers that cannot be read, and then takes the yes: $detail", async ({ measured, detail }) => {
      await withView((t) => {
        t.list({ ...alpha, measured })
        t.ctrl("d")
        expect(t.question()?.detail).toBe(`${detail} The files of the project stay. This cannot be undone.`)
        t.press("right")
        t.press("return")
        expect(t.requests).toEqual([{ kind: "delete", project: "alpha" }])
      })
    })

    it("marks the row while it runs, leaves the other rows usable, and says when it is done", async () => {
      await withView(async (t) => {
        t.list(alpha, beta)
        t.ctrl("d")
        t.press("right")
        t.press("return")
        expect(t.requests).toEqual([{ kind: "delete", project: "alpha" }])
        expect([...t.view.deleting()]).toEqual(["alpha"])
        for (const act of [() => t.ctrl("d"), () => t.ctrl("r"), () => t.press("return")]) act()
        expect([t.view.pane(), t.view.isOpen(), t.requests.length]).toEqual([undefined, true, 1])
        t.press("down")
        t.ctrl("d")
        expect(t.question()?.title).toBe("Delete all Flywheel data of beta?")
        t.press("escape")
        await t.answer({ kind: "done" })
        // The row stays marked until the service takes it from the list.
        expect([...t.view.deleting()]).toEqual(["alpha"])
        t.send({ kind: "project.removed", project: "alpha" })
        expect([t.labels(), t.toasts]).toEqual([["beta"], ["info: Deleted all Flywheel data of alpha."]])
      })
    })

    it.each(REFUSALS)("says why it was refused: %o", async (refusal, words) => {
      await withView(async (t) => {
        t.list(alpha)
        t.ctrl("d")
        t.view.answer(true)
        await t.answer({ kind: "refused", refusal })
        expect([...t.view.deleting()]).toEqual([])
        expect(t.toasts).toEqual([`warning: Could not delete the data of alpha. ${words}`])
      })
    })

    it("still marks a deletion that runs when the view opens again, and says what the service left unanswered", async () => {
      await withView(async (t) => {
        t.list(alpha)
        t.ctrl("d")
        t.view.answer(true)
        t.press("escape")
        t.view.openProjectsModal()
        t.list(alpha)
        expect([...t.view.deleting()]).toEqual(["alpha"])
        await t.fail("The service closed")
        expect([...t.view.deleting()]).toEqual([])
        expect(t.toasts).toEqual(["warning: Could not delete the data of alpha. The service closed"])
      })
    })

    it("drops the question when its project leaves the list, and when the person selects another row", async () => {
      await withView((t) => {
        t.list(alpha, beta)
        t.ctrl("d")
        t.view.selectRow(1)
        expect([t.question(), t.selected()]).toEqual([undefined, "beta"])
        t.ctrl("d")
        t.send({ kind: "project.removed", project: "beta" })
        expect(t.question()).toBeUndefined()
        t.press("escape")
        expect(t.view.isOpen()).toBe(false)
      })
    })
  })

  describe("Give it another folder", () => {
    // The view sends whole paths of the platform, which have a drive on Windows.
    const home = resolve("/home/me")
    const fresh = resolve("/new")

    it.each([
      { typed: "/new/place/", folder: resolve("/new/place"), shown: resolve("/new/place") },
      { typed: "~/new place", folder: join(home, "new place"), shown: `~${sep}new place` },
      { typed: "~", folder: home, shown: "~" },
    ])("sends $typed as $folder", async ({ typed, folder, shown }) => {
      await withView(async (t) => {
        t.list(alpha)
        t.ctrl("r")
        t.type(typed)
        t.press("return")
        expect(t.requests).toEqual([{ kind: "place", project: "alpha", folder }])
        expect(t.folder()).toEqual({ text: typed, problem: undefined, sending: true })
        // What is typed while it runs changes nothing.
        t.type("x")
        t.press("return")
        expect([t.folder()?.text, t.requests.length]).toEqual([typed, 1])
        await t.answer({ kind: "done", project: "alpha" })
        expect(t.view.pane()).toBeUndefined()
        expect(t.toasts).toEqual([`success: alpha now has the folder ${shown}.`])
      }, home)
    })

    it("opens with Enter for a project whose folder is gone, and takes a folder that the terminal drops", async () => {
      await withView((t) => {
        t.list(gone)
        t.press("return")
        expect(t.folder()).toEqual({ text: "", problem: undefined, sending: false })
        // A POSIX terminal escapes the space. On Windows a backslash separates names.
        t.modals.paste(sep === "/" ? "/home/me/my\\ project " : "C:\\home\\me\\my project")
        expect(t.folder()?.text).toBe(sep === "/" ? "/home/me/my project" : "C:\\home\\me\\my project")
        expect(t.started).toEqual([])
      })
    })

    it("refuses a path that starts at no root, keeps what was typed, and Esc leaves the field before the view", async () => {
      await withView((t) => {
        t.list(alpha)
        t.ctrl("r")
        for (const typed of ["", "work"]) {
          t.type(typed)
          t.press("return")
          expect(t.folder()).toEqual({ text: typed, problem: "Type the whole path of the folder, such as ~/code/app.", sending: false })
        }
        t.type("s")
        expect(t.folder()).toEqual({ text: "works", problem: undefined, sending: false })
        expect(t.requests).toEqual([])
        t.press("escape")
        expect([t.view.pane(), t.view.isOpen(), t.view.filterPresentation().value]).toEqual([undefined, true, ""])
        // The field starts empty the next time.
        t.ctrl("r")
        expect(t.folder()?.text).toBe("")
      })
    })

    it.each([...FOLDER_REFUSALS, ...REFUSALS])("shows a refusal beside the field: %o", async (refusal, words) => {
      await withView(async (t) => {
        t.list(alpha)
        t.ctrl("r")
        t.type("/new")
        t.press("return")
        await t.answer({ kind: "refused", refusal })
        expect(t.folder()).toEqual({ text: "/new", problem: words, sending: false })
        expect(t.toasts).toEqual([])
      })
    })

    it("asks before two projects become one, goes back to the field on Cancel, and joins on yes", async () => {
      await withView(async (t) => {
        t.list(alpha)
        t.ctrl("r")
        t.type("/new")
        t.press("return")
        await t.answer({ kind: "holds-chats", chats: 3, label: "fresh" })
        const question: ProjectsQuestion = { kind: "question", title: "Make alpha and fresh one project?", detail: "That folder already has 3 sessions. They join the sessions of alpha, which keeps its own memory and settings. This cannot be undone.", action: "Make one project", choice: "cancel" }
        expect(t.question()).toEqual(question)
        t.press("return")
        expect(t.folder()).toEqual({ text: "/new", problem: undefined, sending: false })
        t.press("return")
        await t.answer({ kind: "holds-chats", chats: 3, label: "fresh" })
        t.press("tab")
        expect(t.question()?.choice).toBe("confirm")
        t.press("return")
        expect(t.requests.at(-1)).toEqual({ kind: "place", project: "alpha", folder: fresh, joins: true })
        expect(t.requests).toHaveLength(3)
        expect(t.folder()?.sending).toBe(true)
        await t.answer({ kind: "refused", refusal: { kind: "open-here", label: "fresh" } })
        expect(t.folder()).toEqual({ text: "/new", problem: "fresh is open in a window. Close its tabs first.", sending: false })
      })
    })

    it("says the outcome in a notice when the person left the field, and asks nothing then", async () => {
      await withView(async (t) => {
        t.list(alpha, beta)
        const leave = (): void => { t.ctrl("r"); t.type("/new"); t.press("return"); t.press("escape") }
        leave()
        expect(t.view.pane()).toBeUndefined()
        await t.answer({ kind: "refused", refusal: { kind: "working" } })
        leave()
        await t.answer({ kind: "holds-chats", chats: 1, label: "fresh" })
        leave()
        // Another field that is open meanwhile is not the one that was answered.
        t.ctrl("r")
        await t.answer({ kind: "done" })
        expect(t.folder()).toEqual({ text: "", problem: undefined, sending: false })
        expect(t.toasts).toEqual([
          "warning: Could not give alpha another folder. An agent or a command works in alpha. Wait until it ends, or stop it first.",
          `warning: alpha keeps its folder, because ${fresh} already has sessions of fresh.`,
          `success: alpha now has the folder ${fresh}.`,
        ])
      })
    })
  })
})