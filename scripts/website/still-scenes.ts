/** The screens that spend nothing: the installed client in an invented account, with a scripted model. */
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { startTuiUat, stopTuiUat } from "../uat/harness.js"
import type { TmuxApp } from "../uat/tmux-driver.js"
import { closeFirstRunTips, press, shows, startClient } from "./client.js"
import type { Publish } from "./publish.js"
import { captureLines, groundOf, plainText, toRecording, type Crop } from "./recording.js"
import { startScriptedProvider } from "./scripted-provider.js"
import { CONFIG, EXPORT_REQUEST, MODELS, PAST_CHATS, PROFILES, RECALL_QUESTION, SCRIPT, SECRET_REQUEST, TESTS_REQUEST, USAGE } from "./shop-story.js"
import { writePastChats, writeProfiles, writeProject } from "./staged-account.js"
import { PAPER, type Size } from "./terminals.js"

interface Screen {
  readonly name: string
  readonly crop: Crop
  /** The desktop size. Every screen has the same phone width. */
  readonly wide: Size
  readonly narrow: Size
  /** What the person does before the first capture. A later screen can need it, so it always runs. */
  prepare?(client: TmuxApp): Promise<void>
  open?(client: TmuxApp): Promise<void>
  close?(client: TmuxApp): Promise<void>
}

const PHONE_COLUMNS = 54

async function ask(client: TmuxApp, message: string, answer: string): Promise<void> {
  await client.sendText(message)
  await shows(client, answer)
}

async function askInNewChat(client: TmuxApp, message: string, answer: string): Promise<void> {
  await press(client, "C-n")
  await ask(client, message, answer)
}

const command = (text: string, heading: string) => async (client: TmuxApp) => {
  await client.sendText(text)
  await shows(client, heading)
  await Bun.sleep(1_500)
}

const escape = (times: number) => async (client: TmuxApp) => {
  for (let time = 0; time < times; time++) await press(client, "Escape")
}

const SCREENS: readonly Screen[] = [
  {
    name: "recall", crop: { from: "• I will look for it", before: "───", sides: { left: 2, right: 1 } },
    wide: { columns: 72, rows: 40 }, narrow: { columns: PHONE_COLUMNS, rows: 46 },
    prepare: async (client) => {
      await ask(client, RECALL_QUESTION, "ignores repeats.")
      client.clickText("Used 1 tool")
      await shows(client, "webhook tolerance")
    },
  },
  {
    name: "usage", crop: { dialog: "Usage", before: "THIS MONTH" },
    wide: { columns: 72, rows: 34 }, narrow: { columns: PHONE_COLUMNS, rows: 34 },
    open: command("/usage", "Secondary window"), close: escape(1),
  },
  {
    name: "model", crop: { dialog: "Models", before: "Background" },
    wide: { columns: 72, rows: 40 }, narrow: { columns: PHONE_COLUMNS, rows: 40 },
    open: command("/model", "Implementer"), close: escape(1),
  },
  {
    name: "profile", crop: { dialog: "Active profile", before: "enter select" },
    wide: { columns: 72, rows: 40 }, narrow: { columns: PHONE_COLUMNS, rows: 40 },
    open: async (client) => {
      await command("/profile", "Work")(client)
      await press(client, "Down")
      await press(client, "Enter")
    },
    close: escape(2),
  },
  {
    name: "sessions", crop: { dialog: "Sessions", before: "ctrl+d delete" },
    wide: { columns: 72, rows: 46 }, narrow: { columns: PHONE_COLUMNS, rows: 52 },
    prepare: async (client) => {
      await askInNewChat(client, SECRET_REQUEST, "Keep the old secret valid for a while?")
      await askInNewChat(client, TESTS_REQUEST, "I will time each test file first.")
      await askInNewChat(client, EXPORT_REQUEST, "the tests pass.")
      // The notice of the new chat covers a corner of the screen until it leaves.
      await client.pollPane("the notice to leave", (pane) => !pane.includes("New chat started"), 15_000)
    },
    open: async (client) => {
      await press(client, "C-s")
      await shows(client, "Session Preview")
      await Bun.sleep(1_500)
    },
    close: escape(1),
  },
]

/** The bundled themes that the page offers, in its order. `system` follows the terminal, which is light here. */
export const THEMES = ["system", "flywheel", "rosepine", "gruvbox", "solarized", "matrix"] as const
/** Low enough that the person's message has scrolled away, as in the published screens. */
const THEME_SIZES = { wide: { columns: 110, rows: 21 }, narrow: { columns: PHONE_COLUMNS, rows: 22 } }

/** The screens that the README shows. */
export const README_SCREENS: readonly string[] = ["usage", "recall"]

export const STILL_NAMES: readonly string[] = [...SCREENS.map(({ name }) => name), "themes"]

const shownGround = (client: TmuxApp) => groundOf(captureLines(client.captureStyled()))

/** Every two neighbors in `THEMES` have different grounds, so a new ground shows that the client took the new theme. */
const leaveGround = (client: TmuxApp, ground: string | undefined) => client.pollPane("the next theme", () => shownGround(client) !== ground, 30_000)

/** The running client applies the setting, as it does for a person who edits the file. */
const setTheme = (configFile: string, theme: string) => writeFileSync(configFile, readFileSync(configFile, "utf8").replace(/^theme = .*$/m, `theme = "${theme}"`))

/** Captures the open screen again at desktop size in the colors of the live run, whose clip stands next to it in the README. */
async function captureDark(client: TmuxApp, configFile: string, screen: Screen, publish: Publish): Promise<void> {
  const light = shownGround(client)
  setTheme(configFile, "flywheel")
  await leaveGround(client, light)
  const dark = shownGround(client)
  client.resize(screen.wide.columns, screen.wide.rows)
  await Bun.sleep(1_500)
  await screen.open?.(client)
  publish(`${screen.name}-dark`, toRecording([{ t: 0, pane: client.captureStyled() }], { crop: screen.crop }))
  await screen.close?.(client)
  setTheme(configFile, "system")
  await leaveGround(client, dark)
}

async function captureThemes(client: TmuxApp, configFile: string, publish: Publish): Promise<void> {
  client.resize(THEME_SIZES.wide.columns, THEME_SIZES.wide.rows)
  await Bun.sleep(1_000)
  // An opened edit holds the view where it is, so go back to the end of the chat, which then stays in view at each size.
  // A click on "Latest" before the edit has its full height leaves the view at the top of the chat.
  client.clickText("Edit export.ts", true)
  await shows(client, "Latest ↓")
  await Bun.sleep(1_500)
  client.clickText("Latest ↓")
  // A row under the mouse has a highlight.
  client.hover(1, 1)
  let shown: string | undefined
  for (const theme of THEMES) {
    setTheme(configFile, theme)
    for (const [width, { columns, rows }] of Object.entries(THEME_SIZES)) {
      client.resize(columns, rows)
      if (width === "wide") await leaveGround(client, shown)
      await Bun.sleep(1_500)
      await client.pollPane("the end of the chat", (pane) => !pane.includes("Latest ↓"), 15_000)
      publish(width === "wide" ? `theme-${theme}` : `theme-${theme}-narrow`, toRecording([{ t: 0, pane: client.captureStyled() }]))
    }
    shown = shownGround(client)
  }
}

/** Stages one account and captures the named screens from it, each at desktop and at phone width. */
export async function captureStills(options: { names: readonly string[]; scratchRoot: string; repository: string; publish: Publish }): Promise<void> {
  const { names, scratchRoot, repository, publish } = options
  const provider = await startScriptedProvider({ directory: scratchRoot, models: MODELS, accounts: USAGE, script: SCRIPT })
  try {
    const app = await startTuiUat({
      scratchRoot, sourceProjectRoot: repository, cloneAuth: false, config: CONFIG,
      nonSecretEnv: { ...provider.environment, COLORTERM: "truecolor" },
      async prepareAccount({ home }) {
        const project = join(home, "code", "shop")
        await writeProfiles(home, PROFILES)
        await writeProject(project, "main")
        await writePastChats(home, project, PAST_CHATS)
      },
    })
    try {
      const { home } = app.sandbox
      const configFile = join(home, ".flywheel", "flywheel.toml")
      const client = app.openShell({ window: "stills", columns: 110, rows: 40, colors: PAPER, workDir: join(home, "code", "shop") })
      await startClient(client)
      await closeFirstRunTips(client)
      for (const screen of SCREENS) {
        await screen.prepare?.(client)
        if (!names.includes(screen.name)) continue
        for (const [width, { columns, rows }] of Object.entries({ wide: screen.wide, narrow: screen.narrow })) {
          client.resize(columns, rows)
          await Bun.sleep(1_000)
          await screen.open?.(client)
          publish(width === "wide" ? screen.name : `${screen.name}-narrow`, toRecording([{ t: 0, pane: client.captureStyled() }], { crop: screen.crop }))
          await screen.close?.(client)
        }
        if (README_SCREENS.includes(screen.name)) await captureDark(client, configFile, screen, publish)
        client.resize(110, 40)
      }
      if (names.includes("themes")) await captureThemes(client, configFile, publish)
    } catch (error) {
      console.error(plainText(app.capture()))
      throw error
    } finally {
      await stopTuiUat(app.sandbox.root)
    }
  } finally {
    provider.stop()
  }
}
