/** Records the installed client for the home page. website/README.md says when to run it. */
import "../shipped-modules.js"
import { mkdtempSync, rmSync } from "node:fs"
import { resolve } from "node:path"
import { parseArgs } from "node:util"
import { captureEditor } from "./editor-scene.js"
import { publishTake, recordTake } from "./live-scene.js"
import { publisher } from "./publish.js"
import { renderReadmePictures } from "./readme-pictures.js"
import { captureStills, STILL_NAMES } from "./still-scenes.js"

const HELP = `Records the installed Flywheel client for the home page.

bun run record:website [${STILL_NAMES.join("|")}] ...
  Captures the named screens, or all of them, from an invented account with a
  scripted model. It spends nothing.

bun run record:website live --take <folder> [--auth-profile <name>]
  Writes the clips and the browser pictures from the films in the folder. With
  an auth profile, it first records a new run with real models into the folder,
  which spends quota or money of that profile.

bun run record:website vscode
  Takes the picture of the VS Code extension for its Marketplace page. It opens
  a window of the VS Code in /Applications with a profile of its own, and spends
  nothing.

bun run record:website readme
  Renders the pictures of the README again from the recordings in the site. It
  records and spends nothing. Every run that writes recordings ends with this
  step.
`

async function main(): Promise<void> {
  const { values, positionals: names } = parseArgs({
    allowPositionals: true,
    options: { "take": { type: "string" }, "auth-profile": { type: "string" }, "help": { type: "boolean" } },
  })
  if (values.help) {
    console.log(HELP)
    return
  }
  const unknown = names.filter((name) => !["live", "readme", "vscode", ...STILL_NAMES].includes(name))
  if (unknown.length > 0) throw new Error(`unknown scene ${unknown.join(", ")}\n\n${HELP}`)
  const { take, "auth-profile": profile } = values
  if (names.includes("live") !== (take !== undefined) || (profile !== undefined && take === undefined)) throw new Error(`the scene live needs --take, and no other scene takes it\n\n${HELP}`)

  const repository = resolve(import.meta.dir, "../..")
  const publish = publisher(repository)
  // The sandboxes hold a copied sign-in while they run, and the harness removes it. This removes the rest.
  // It is in /tmp, because the extension fails on a socket path over 104 bytes, which the temporary folder of macOS takes up.
  const scratchRoot = mkdtempSync("/tmp/flywheel-website-")
  try {
    const stills = names.length === 0 ? STILL_NAMES : names.filter((name) => STILL_NAMES.includes(name))
    if (stills.length > 0) await captureStills({ names: stills, scratchRoot, repository, publish })
    if (names.includes("vscode")) await captureEditor({ scratchRoot, repository })
    if (take !== undefined) {
      if (profile !== undefined) {
        console.log(`The scene live runs about 20 agents with real models on the auth profile ${profile}. It spends quota or money of that profile.`)
        await recordTake(resolve(take), { scratchRoot, sourceProjectRoot: repository, idleTimeoutMs: 90 * 60_000, nonSecretEnv: { FLYWHEEL_AUTH_PROFILE: profile } })
      }
      await publishTake(resolve(take), repository, publish)
    }
    if (names.length === 0 || names.some((name) => name !== "vscode")) await renderReadmePictures(repository, scratchRoot)
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true })
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
