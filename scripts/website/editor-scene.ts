/** The picture of the VS Code extension: this checkout's package in an editor of its own, beside the file that the chat edits. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import sharp from "sharp"
import { sandboxEnvironment } from "../uat/harness.js"
import { resolveInstalledBinary } from "../uat/installed-binary.js"
import { DevToolsPage, waitFor } from "./devtools.js"
import { refusePrivate } from "./publish.js"
import { EXPORT_REQUEST } from "./shop-story.js"
import { runToEnd } from "./staged-account.js"
import { withStagedClient, type Stage, type StagedClient } from "./staged-client.js"

const CODE = "/Applications/Visual Studio Code.app/Contents"
/** The least height that shows the whole chat, from the request to the answer. */
const WINDOW = { width: 1440, height: 980 }
/** Where the panel starts. The longest code lines stay readable on both sides of it. */
const PANEL_LEFT = 796
const STAGE_KEY = { name: "F6", code: 117 }
const REREAD_KEY = { name: "F7", code: 118 }

const SETTINGS = {
  "workbench.colorTheme": "Default Dark Modern",
  // A preview tab has an italic title.
  "workbench.editor.enablePreview": false,
  // The chat view that VS Code itself ships would stand beside the Flywheel panel.
  "chat.disableAIFeatures": true,
  "extensions.ignoreRecommendations": true,
  // The sample shop has no installed packages, so every import would be an error.
  "typescript.validate.enable": false,
  "editor.minimap.enabled": false,
  "editor.wordWrap": "on",
}

/** Two keys run the commands of the scene, so that no palette or menu has to be driven. */
const keybindings = (project: string) => [
  { key: STAGE_KEY.name.toLowerCase(), command: "runCommands", args: { commands: [
    "workbench.action.closeAllEditors",
    "workbench.action.closeSidebar",
    { command: "vscode.open", args: `file://${project}/src/export.ts` },
    "flywheel.newSession",
    "flywheel.focusChat",
  ] } },
  // A new window starts to watch its files late, and can miss an edit of its first seconds.
  { key: REREAD_KEY.name.toLowerCase(), command: "runCommands", args: { commands: ["workbench.action.files.revert", "git.refresh"] } },
]

async function packageExtension(repository: string): Promise<string> {
  const root = join(repository, "vscode")
  await runToEnd(["bun", "run", "package"], { cwd: root })
  const { name, version }: { name: string; version: string } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  return join(root, `${name}-${version}.vsix`)
}

/** Starts an editor that shares nothing with the VS Code of the person who records. */
async function startEditor({ app, provider, project }: StagedClient, repository: string, extension: string) {
  const { root, home } = app.sandbox
  // Only a portable editor leaves the Dock's list of recent projects alone, which macOS keeps for the app and not for the profile.
  const portable = join(root, "editor")
  const data = join(portable, "user-data")
  const folders = ["--user-data-dir", data, "--extensions-dir", join(portable, "extensions")]
  const user = join(data, "User")
  mkdirSync(user, { recursive: true })
  writeFileSync(join(user, "settings.json"), JSON.stringify({ ...SETTINGS, "flywheel.executablePath": await resolveInstalledBinary(repository) }))
  writeFileSync(join(user, "keybindings.json"), JSON.stringify(keybindings(project)))

  // `VSCODE_CLI` keeps the editor from reading the login shell for more variables.
  const env = {
    PATH: process.env.PATH, LANG: "en_US.UTF-8", ...sandboxEnvironment(app.sandbox, provider.environment),
    HOME: home, TMPDIR: root, VSCODE_PORTABLE: portable, VSCODE_CLI: "1", FLYWHEEL_DISABLE_AUTOUPDATE: "1",
  }
  const code = join(CODE, "MacOS", "Code")
  const install = Bun.spawn([code, join(CODE, "Resources", "app", "out", "cli.js"), ...folders, "--install-extension", extension], {
    env: { ...env, ELECTRON_RUN_AS_NODE: "1" }, stdout: "ignore", stderr: "inherit", windowsHide: true,
  })
  if (await install.exited !== 0) throw new Error("VS Code did not install the extension")

  const editor = Bun.spawn([
    code, ...folders, "--remote-debugging-port=0", `--proxy-server=${provider.environment.HTTPS_PROXY}`,
    "--use-mock-keychain", "--use-inmemory-secretstorage", "--disable-telemetry", "--disable-crash-reporter", "--disable-updates",
    "--skip-welcome", "--skip-release-notes", "--disable-workspace-trust",
    // The window can stand behind the windows of the person, and must still paint.
    "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
    // VS Code reads a path after a flag of Chromium as the value of that flag, so a flag of its own stands before the path.
    "--new-window", project,
  ], { env, cwd: project, stdout: "ignore", stderr: "ignore", windowsHide: true })
  return { editor, portFile: join(data, "DevToolsActivePort") }
}

/** Runs in the document of the client, which VS Code puts in a frame of the webview. */
const inClient = (view: DevToolsPage, expression: string) =>
  view.evaluate(`((document) => document?.querySelector("textarea") ? (${expression}) : undefined)(globalThis.document.querySelector("#active-frame")?.contentDocument)`)

async function photograph(port: number): Promise<Buffer> {
  const window = await DevToolsPage.open(port, "the window of the editor", ({ type }) => type === "page")
  const view = await DevToolsPage.open(port, "the Flywheel panel", ({ type, url }) => type === "iframe" && url.includes("extensionId=flywheel-core-team.flywheel"))
  try {
    await window.send("Emulation.setDeviceMetricsOverride", { ...WINDOW, deviceScaleFactor: 2, mobile: false })
    const tabs = () => window.evaluate(`[...document.querySelectorAll(".part.editor .tab")].map((tab) => tab.ariaLabel).join()`)
    const chatShows = (text: string) => async () => String(await inClient(view, "document.body.innerText")).includes(text)
    await waitFor("the client in the panel", async () => await inClient(view, "true") === true, 60_000)

    // The panel takes the focus on the first start, and the keys of the scene belong to the editor.
    await window.mouse("mousePressed", WINDOW.width / 2, WINDOW.height / 4, true)
    await window.mouse("mouseReleased", WINDOW.width / 2, WINDOW.height / 4)
    await window.press(STAGE_KEY.name, STAGE_KEY.code)
    await waitFor("only the export in the editor", async () => await tabs() === "export.ts")
    await waitFor("a new chat", async () => await inClient(view, `document.querySelector(".intro") !== null && document.activeElement === document.querySelector("textarea")`) === true)

    const edge = Number(await window.evaluate(`document.querySelector(".part.auxiliarybar").getBoundingClientRect().left`)) - 2
    const middle = WINDOW.height / 2
    await window.mouse("mouseMoved", edge, middle)
    await window.mouse("mousePressed", edge, middle, true)
    await window.mouse("mouseMoved", (edge + PANEL_LEFT) / 2, middle, true)
    await window.mouse("mouseMoved", PANEL_LEFT, middle, true)
    await window.mouse("mouseReleased", PANEL_LEFT, middle)
    // An empty part of the status bar: anywhere else, the mouse shows a scroll bar or a highlight.
    await window.mouse("mouseMoved", WINDOW.width / 2, WINDOW.height - 8)

    await view.send("Input.insertText", { text: EXPORT_REQUEST })
    await waitFor("the request in the composer", async () => await inClient(view, `document.querySelector("textarea").value`) === EXPORT_REQUEST)
    await view.press("Enter", 13, "\r")
    await waitFor("the answer", chatShows("the tests pass."))
    await waitFor("the title of the chat", chatShows("Export of paid orders"))
    await inClient(view, `[...document.querySelectorAll("button")].find(({ innerText }) => /Edit\\s+export\\.ts/.test(innerText)).click()`)
    await waitFor("the diff", async () => await inClient(view, `document.querySelector(".diff-file-path") !== null`) === true)
    await window.press(REREAD_KEY.name, REREAD_KEY.code)
    await waitFor("the edit in the editor", async () => String(await window.evaluate(`document.querySelector(".part.editor").innerText`)).includes("status?"))
    await inClient(view, "document.activeElement.blur()")
    await waitFor("the whole chat in view", async () => await inClient(view, `(({ scrollHeight, clientHeight }) => scrollHeight <= clientHeight)(document.querySelector(".transcript"))`) === true)
    // The marks of the changed lines follow the edit. The count of changed files comes last, because an icon stands in its
    // place for a moment each time that VS Code reads the state of the repository.
    await Bun.sleep(1_500)
    await waitFor("the change in source control", async () => await window.evaluate(`[...document.querySelectorAll("[role=tab]")].some(({ ariaLabel }) => ariaLabel?.includes("1 pending changes"))`) === true)

    const picture = await window.screenshot()
    refusePrivate("the picture of the editor", [String(await window.evaluate("document.body.innerText")), String(await inClient(view, "document.body.innerText"))])
    return picture
  } finally {
    window.close()
    view.close()
  }
}

/** Writes `website/public/media/vscode.webp`. */
export async function captureEditor(stage: Stage): Promise<void> {
  if (!existsSync(CODE)) throw new Error("the scene vscode needs VS Code in /Applications")
  const extension = await packageExtension(stage.repository)
  await withStagedClient(stage, async (staged) => {
    const { editor, portFile } = await startEditor(staged, stage.repository, extension)
    try {
      // The first line of the file is the port.
      const port = await waitFor("the DevTools port of the editor", async () => existsSync(portFile) && (Number(readFileSync(portFile, "utf8").split("\n")[0]) || undefined))
      const { width, height, size } = await sharp(await photograph(port)).webp({ lossless: true }).toFile(join(stage.repository, "website", "public", "media", "vscode.webp"))
      console.log(`vscode.webp: ${width} x ${height}, ${Math.ceil(size / 1_024)} KB`)
    } finally {
      editor.kill()
      await editor.exited
    }
  })
}
