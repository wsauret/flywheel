import { describe, it, expect, mock } from "bun:test"
import { createRoot } from "solid-js"
import { useCommandPalette } from "../../../../../../src/tui/hooks/overlays/modals/use-command-palette.js"
import { createModalStack } from "../../../../../../src/tui/components/modal-stack.js"
import { commandSpecs } from "../../../../../../src/tui/commands/command-catalog.js"
import { buildCommandDefinitions } from "../../../../../../src/tui/commands/command-definitions.js"
import { foregroundModuleSurfaces } from "../../../../../../src/tui/modules.js"
import { buildCommandCatalog, publishedCommands } from "../../../../../helpers/command-catalog.js"

const TEST_COMMANDS = commandSpecs(buildCommandDefinitions(
  (binding) => binding === "new" ? "ctrl+n" : "ctrl+b",
  publishedCommands().filter(command => command.id !== "help"),
))

function createPalette(onActivate: (slashText: string) => void = () => {}, commands = TEST_COMMANDS) {
  const modals = createModalStack()
  const palette = useCommandPalette({
    modal: modals,
    renderModal: () => "mock-element",
    commands: () => commands,
    onActivate,
  })
  return { palette, modals }
}

describe("useCommandPalette", () => {
  it("activates the published command by title, task, token or alias with an optional slash", () => {
    createRoot((dispose) => {
      const activated: string[] = []
      const { palette, modals } = createPalette(text => activated.push(text), buildCommandCatalog(() => "", publishedCommands()))
      for (const [query, command] of [
        ["Available models", "/available"], ["deselect models", "/available"], ["/Available", "/available"],
        ["API key", "/auth"], ["credentials", "/auth"], ["/LoGiN", "/auth"],
      ] as const) {
        palette.openCommandPalette()
        modals.paste(query)
        modals.input({ name: "return" })
        expect(activated.splice(0), query).toEqual([command])
        expect(modals.stack, query).toHaveLength(0)
      }
      dispose()
    })
  })

  it("offers agent commands and aliases without foreground-chat actions", () => {
    const definitions = buildCommandDefinitions(() => "", publishedCommands(), foregroundModuleSurfaces)
    const { palette, modals } = createPalette(undefined, commandSpecs(definitions, true))
    palette.openCommandPalette()
    const ids = palette.commandPaletteState().result.rows.flatMap(row => row.kind === "option" ? [row.option.id] : [])
    expect(ids).toEqual(expect.arrayContaining(["effort", "settings", "theme", "auth", "attach", "persistent"]))
    for (const id of ["close", "bg", "profile", "resume", "compact", "find", "status", "stats", "report", "usage"]) expect(ids).not.toContain(id)
    modals.paste("/login")
    const first = palette.commandPaletteState().result.rows[0]
    expect(first?.kind === "option" && first.option.id).toBe("auth")
  })

  it("filters edited text and resets the full command list after Escape", () => {
    createRoot((dispose) => {
      const { palette, modals } = createPalette()
      palette.openCommandPalette()

      const full = palette.commandPaletteState().result.rows
      // Every row is a command, so the list carries no category heading.
      expect(full.every(r => r.kind === "option")).toBe(true)
      const fullCount = full.length

      modals.paste("them\n")
      modals.input({ name: "e" })

      const filtered = palette.commandPaletteState()
      expect(filtered.presentation.value).toBe("theme")
      const filteredOptions = filtered.result.rows.filter(r => r.kind === "option")
      expect(filteredOptions.length).toBeLessThan(fullCount)
      expect(filteredOptions.some(r => r.option?.id === "theme")).toBe(true)

      modals.input({ name: "left" })
      modals.input({ name: "backspace" })
      expect(palette.commandPaletteState()).toMatchObject({ presentation: { value: "thee", cursor: 3 } })

      expect(modals.stack).toHaveLength(1)
      modals.input({ name: "escape" })
      expect(modals.stack).toHaveLength(0)
      palette.openCommandPalette()

      const restored = palette.commandPaletteState()
      expect(restored.presentation.value).toBe("")
      expect(restored.result.rows).toEqual(full)
      dispose()
    })
  })

  it("shows published shortcuts and activates the clicked command by bare slash text", () => {
    createRoot((dispose) => {
      const onActivate = mock((_slashText: string) => {})
      const { palette } = createPalette(onActivate)
      palette.openCommandPalette()

      const rows = palette.commandPaletteState().result.rows
      const rowIndex = rows.findIndex(r => r.kind === "option" && r.option.id === "new")
      expect(rowIndex).toBeGreaterThanOrEqual(0)
      const newRow = rows[rowIndex]
      const exitRow = rows.find(r => r.kind === "option" && r.option.id === "exit")
      expect(newRow?.kind === "option" ? newRow.option.description : undefined).toContain("ctrl+n")
      expect(exitRow?.kind).toBe("option")
      expect(exitRow?.kind === "option" ? exitRow.option.description : undefined).not.toContain("ctrl+")
      expect(rows.some(row => row.kind === "option" && row.option.id === "help")).toBe(false)

      palette.handleRowClick(rowIndex)
      expect(onActivate).toHaveBeenCalledTimes(1)
      expect(onActivate).toHaveBeenCalledWith("/new")
      dispose()
    })
  })
})
