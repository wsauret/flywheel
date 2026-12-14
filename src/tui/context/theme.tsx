/** @jsxImportSource solid-js */

import { RGBA, type SyntaxStyle } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { createContext, createMemo, onCleanup, type JSX, useContext } from "solid-js"
import { generateSyntax } from "./theme/syntax-rules.js"
import { subduedTheme } from "./theme/readable-theme.js"
import { baseSurfacesUseDefaultBackground } from "./theme/terminal-capabilities.js"
import type { RuntimeConfigView } from "../../protocol/settings/runtime-config-protocol-types.js"
import { DEFAULT_WRITE_SYNTAX_THEME_ID, getWriteSyntaxColors } from "../../protocol/settings/write-syntax-theme.js"
import { chatSyntaxColors, type SyntaxColors } from "./theme/syntax-colors.js"
import { namedTheme, THEMES } from "../../protocol/settings/themes.js"
import { resolveStyles, resolveTheme } from "./theme/resolve.js"
import type { TuiTheme } from "./theme/tui-theme.js"
import { generateSystemTheme } from "./theme/system-theme.js"
import { createTerminalPalette } from "./theme/terminal-palette.js"

type ThemeMode = "dark" | "light"

interface ThemeContextValue {
  theme: TuiTheme
  get subtleTheme(): Readonly<TuiTheme>
  /** Background base surfaces paint: undefined where cells stay on the
   *  terminal default background (compatible rendering), the theme
   *  background elsewhere. One derivation for the shell root, overlay
   *  clears, and the OSC 11 hook. */
  get baseBackground(): RGBA | undefined
  get syntax(): SyntaxStyle
  get subtleSyntax(): SyntaxStyle
  get chatSyntaxColors(): SyntaxColors
  get writeSyntaxColors(): SyntaxColors
  get themeName(): string
  mode: ThemeMode
  /** Named theme OSC 11 writes wait for the original terminal report, not rendering. */
  get terminalColorsReady(): boolean
  /** The terminal's own cursor colour. OpenTUI always writes a cursor colour, so
   *  writing the reported one keeps the terminal default; a terminal that does
   *  not report one gets the theme's primary colour. */
  get cursorColor(): RGBA
}

const ThemeContext = createContext<ThemeContextValue>()

interface ThemeProviderProps {
  mode: ThemeMode
  themeName?: string
  compatibleRendering?: () => "auto" | "on" | "off"
  config?: () => RuntimeConfigView | undefined
  renderer?: Parameters<typeof createTerminalPalette>[0]
  children: JSX.Element
}

export function ThemeProvider(props: ThemeProviderProps): JSX.Element {
  const syntaxOwner = useRenderer().nativeScene
  const themeName = createMemo(() =>
    namedTheme(props.config?.()?.values.theme ?? props.themeName) ?? "flywheel",
  )
  // oxlint-disable-next-line solid/reactivity -- boundary: renderer identity belongs to the OpenTUI root's lifetime, not theme selection
  const terminal = createTerminalPalette(props.renderer, () => themeName() === "system", () => props.mode)
  const themeJson = createMemo(() => {
    const entry = THEMES[themeName()]
    return entry === "system" ? THEMES.flywheel : entry
  })
  const system = createMemo(() => {
    if (themeName() !== "system") return undefined
    const input = terminal.input()
    return { ...generateSystemTheme(input), reportedBackground: input.background !== undefined }
  })
  const mode = createMemo(() => system()?.mode ?? props.mode)
  const values = createMemo(() => system()?.theme ?? resolveTheme(themeJson(), props.mode))
  const subdued = createMemo(() => subduedTheme(values()))

  const styles = createMemo(() => resolveStyles(themeJson()))
  const resolvedChatSyntaxColors = createMemo<SyntaxColors>(() => chatSyntaxColors(values()))
  // A string memo, so a config publication that keeps the theme id derives no new colors.
  const writeSyntaxTheme = createMemo(() => props.config?.()?.values.writeSyntaxTheme ?? DEFAULT_WRITE_SYNTAX_THEME_ID)
  const writeSyntaxColors = createMemo<SyntaxColors>(() => {
    const colors = getWriteSyntaxColors(writeSyntaxTheme(), mode())
    return {
      text: RGBA.fromHex(colors.text),
      comment: RGBA.fromHex(colors.comment),
      keyword: RGBA.fromHex(colors.keyword),
      function: RGBA.fromHex(colors.function),
      variable: RGBA.fromHex(colors.variable),
      string: RGBA.fromHex(colors.string),
      number: RGBA.fromHex(colors.number),
      type: RGBA.fromHex(colors.type),
      operator: RGBA.fromHex(colors.operator),
      punctuation: RGBA.fromHex(colors.punctuation),
    }
  })

  const syntax = createMemo<SyntaxStyle>((prev) => {
    prev?.destroy()
    return generateSyntax(values(), styles(), syntaxOwner)
  })
  const subtleSyntax = createMemo<SyntaxStyle>((prev) => {
    prev?.destroy()
    return generateSyntax(subdued(), styles(), syntaxOwner)
  })
  onCleanup(() => {
    syntax().destroy()
    subtleSyntax().destroy()
  })

  // SAFETY: the Proxy's get-trap forwards every key to the current values()
  // Theme, so it satisfies the Theme contract while staying reactive; the trap
  // indexes that Theme by an arbitrary prop, which requires the record view.
  // eslint-disable-next-line solid/reactivity -- Proxy target is intentional; reads go through the getter which calls values()
  const reactiveTheme: TuiTheme = new Proxy(values(), {
    get(_target, prop) {
      // SAFETY: indexing the resolved Theme by the trap's arbitrary prop key.
      // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: Proxy traps receive arbitrary property keys from the JavaScript runtime
      return (values() as { readonly [key: string | symbol]: unknown })[prop]
    },
  })

  const transparentBase = () => {
    const rendering = props.config?.()?.values.compatibleRendering ?? props.compatibleRendering?.() ?? "auto"
    return rendering === "auto" ? baseSurfacesUseDefaultBackground() : rendering === "on"
  }

  const context: ThemeContextValue = {
    theme: reactiveTheme,
    get subtleTheme() { return subdued() },
    get baseBackground(): RGBA | undefined {
      if (!terminal.ready()) return values().background
      return transparentBase() && system()?.reportedBackground !== false ? undefined : values().background
    },
    get syntax() { return syntax() },
    get subtleSyntax() { return subtleSyntax() },
    get chatSyntaxColors() { return resolvedChatSyntaxColors() },
    get writeSyntaxColors() { return writeSyntaxColors() },
    get themeName() { return themeName() },
    get mode() { return mode() },
    get terminalColorsReady() { return terminal.ready() },
    get cursorColor() { return terminal.cursorColor() ?? values().primary },
  }

  return <ThemeContext.Provider value={context}>{props.children}</ThemeContext.Provider>
}

export function useTheme(): ThemeContextValue {
  const context = useContext(ThemeContext)
  if (!context) throw new Error("Theme context is missing")
  return context
}
