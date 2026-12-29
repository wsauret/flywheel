import { describe, expect, it } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import { createSlashSuggestions, type SlashSuggestionsHook } from "../../../../src/tui/components/composer/suggestions/create-slash-suggestions.js"
import type { ModalSelectOption } from "../../../../src/tui/components/modal/select/modal-select-types.js"
import { commandsToOptions, searchCommandOptions } from "../../../../src/tui/commands/command-catalog.js"
import { buildCommandCatalog, publishedCommands } from "../../../helpers/command-catalog.js"

const CATALOG: ModalSelectOption[] = [
  { id: "help", title: "Help", value: "/help", description: "Show help", footer: "/help" },
  { id: "sessions", title: "Sessions", value: "/sessions", description: "Open sessions", footer: "/sessions" },
  { id: "debug-log", title: "Show the log", value: "/debug-log", description: "Open the runtime's own output", footer: "/debug-log" },
  { id: "diff", title: "Review changes", value: "/diff", description: "The files this chat changed", footer: "/diff" },
  { id: "papercuts", title: "Papercuts", value: "/papercuts", description: "Log a papercut", footer: "/papercuts /paper" },
]

function withHook(
  initial: string,
  run: (hook: SlashSuggestionsHook, setText: (text: string) => void) => void,
  dispatchable: ReadonlySet<string> = new Set(),
): void {
  createRoot((dispose) => {
    const [text, setText] = createSignal(initial)
    const hook = createSlashSuggestions({
      textBeforeCursor: text,
      inputText: text,
      catalog: () => CATALOG,
      frequency: () => new Map(),
      dispatchableTokens: () => dispatchable,
    })
    try {
      run(hook, setText)
    } finally {
      dispose()
    }
  })
}

describe("createSlashSuggestions trigger", () => {
  it("only shows suggestions while typing a matching leading token", () => {
    withHook("", (hook, setText) => {
      expect(hook.visible()).toBe(false)
      setText("hello")
      expect(hook.visible()).toBe(false)
      setText("/")
      expect(hook.visible()).toBe(true)
      expect(hook.matches().length).toBe(CATALOG.length)
      setText("/help ")
      expect(hook.visible()).toBe(false)
      setText("/zzzzqq")
      expect(hook.visible()).toBe(false)
    })
  })

  it("hides for an exact dispatchable token the catalog omits (hidden command, alias)", () => {
    const dispatchable = new Set(["debug", "sessions"])
    withHook("/debug", (hook, setText) => {
      expect(hook.matches()[0]?.id).toBe("debug-log")
      expect(hook.visible()).toBe(false)
      // A catalog-backed exact token keeps the popup (completion dispatches identically).
      setText("/sessions")
      expect(hook.visible()).toBe(true)
    }, dispatchable)
  })
})

describe("createSlashSuggestions ranking", () => {
  it("completes published titles, tasks and partial aliases without displacing exact tokens", () => {
    createRoot((dispose) => {
      const commands = buildCommandCatalog(() => "", publishedCommands())
      const catalog = commandsToOptions(commands)
      const tokens = new Set(commands.flatMap(command => [command.id, ...(command.aliases ?? [])]))
      const [text, setText] = createSignal("/")
      const hook = createSlashSuggestions({
        textBeforeCursor: text, inputText: text, catalog: () => catalog,
        frequency: () => new Map(), dispatchableTokens: () => tokens,
      })
      for (const [query, command] of [
        ["/Deselect", "/available"], ["/Credentials", "/auth"], ["/LoGi", "/auth"],
        ["/Authentication", "/auth"], ["/Available", "/available"], ["/Auth", "/auth"], ["/Model", "/model"],
      ] as const) {
        setText(query)
        expect(hook.visible(), query).toBe(true)
        expect(hook.completedText(), query).toBe(`${command} `)
      }
      setText("/LoGiN")
      expect(hook.visible()).toBe(true)
      expect(hook.matches()[0]?.id).toBe("auth")
      expect(hook.completedText()).toBe("/LoGiN ")
      dispose()
    })
  })

  it("puts names and aliases ahead of titles and descriptions", () => {
    const commands = buildCommandCatalog(() => "", publishedCommands())
    const options = commandsToOptions(commands)
    const first = (query: string) => searchCommandOptions(options, query)[0]!
    expect(first("/Tasks").description).toStartWith("also /tasks")
    expect(first("tsks").description).toStartWith("also /tasks")
    expect(first("auth").description).not.toContain("also")
    expect(searchCommandOptions(options, "status").find(option => option.id === "header")?.description).not.toContain("also")
    expect(["mo", "eff", "q", "conf"].map(query => first(query).value)).toEqual(["/model", "/effort", "/exit", "/settings"])
    for (const name of commands.flatMap(command => [command.id, ...(command.aliases ?? [])])) {
      for (let length = 1; length <= name.length; length++) {
        const typed = name.slice(0, length)
        const { id, aliases = [] } = first(typed)
        expect([id, ...aliases].some(candidate => candidate.startsWith(typed)), `/${typed} selects /${id}`).toBe(true)
      }
    }
    // A match inside a name also leads a title that starts with the typed text.
    const [sessions, resume] = [
      { id: "sessions", title: "Summaries", value: "/sessions", footer: "/sessions" },
      { id: "resume", title: "Continue", value: "/resume", footer: "/resume" },
    ]
    expect(searchCommandOptions([sessions!, resume!], "sum")).toEqual([resume!, sessions!])
  })

  it("completes a partial token and finds a fuzzy title", () => {
    withHook("/debug", (hook, setText) => {
      expect(hook.completedText()).toBe("/debug-log ")
      setText("/rvc")
      expect(hook.matches().map((m) => m.value)).toEqual(["/diff"])
    })
  })
})

describe("createSlashSuggestions selection", () => {
  it("wraps in both directions and resets when the query changes", () => {
    withHook("/", (hook, setText) => {
      expect(hook.selectedIndex()).toBe(0)
      hook.moveSelection(-1)
      expect(hook.selectedIndex()).toBe(CATALOG.length - 1)
      hook.moveSelection(1)
      expect(hook.selectedIndex()).toBe(0)
      hook.moveSelection(1)
      expect(hook.selectedIndex()).toBe(1)
      setText("/s")
      expect(hook.selectedIndex()).toBe(0)
      setText("/")
      expect(hook.selectedIndex()).toBe(0)
    })
  })
})

describe("createSlashSuggestions completedText", () => {
  it("preserves an argument tail after the token", () => {
    createRoot((dispose) => {
      const [text] = createSignal("/help")
      const hook = createSlashSuggestions({
        textBeforeCursor: text,
        inputText: () => "/help some args",
        catalog: () => CATALOG,
        frequency: () => new Map(),
        dispatchableTokens: () => new Set(),
      })
      expect(hook.completedText()).toBe("/help some args")
      dispose()
    })
  })
})

describe("createSlashSuggestions dismiss", () => {
  it("stays hidden for the dismissed token and reopens when the token changes", () => {
    withHook("/help", (hook, setText) => {
      expect(hook.visible()).toBe(true)
      hook.dismiss()
      expect(hook.visible()).toBe(false)
      setText("/hel")
      expect(hook.visible()).toBe(true)
      setText("/help")
      expect(hook.visible()).toBe(false)
      setText("")
      setText("/help")
      expect(hook.visible()).toBe(true)
    })
  })
})

describe("createSlashSuggestions frequency reactivity", () => {
  it("reorders the empty-query listing under the highlighted command when the frequency map updates", () => {
    createRoot((dispose) => {
      const [text] = createSignal("/")
      const [frequency, setFrequency] = createSignal<ReadonlyMap<string, number>>(new Map())
      const hook = createSlashSuggestions({
        textBeforeCursor: text,
        inputText: text,
        catalog: () => CATALOG,
        frequency,
        dispatchableTokens: () => new Set(),
      })
      expect(hook.matches()[0]?.id).toBe("help")
      hook.moveSelection(1)
      expect(hook.completedText()).toBe("/sessions ")
      setFrequency(new Map([["papercuts", 3], ["debug-log", 1]]))
      expect(hook.matches().slice(0, 2).map((m) => m.id)).toEqual(["papercuts", "debug-log"])
      expect(hook.matches()[hook.selectedIndex()]?.id).toBe("sessions")
      expect(hook.completedText()).toBe("/sessions ")
      dispose()
    })
  })
})
