import { describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"

import { temporaryDirectories } from "../../tests/helpers/directories.js"
import { publishRelease, servedVersions, type PublicationBoundaries } from "../scripts/marketplace.js"

const ARCHIVE = "flywheel-vscode.vsix"
/** The SHA-256 of "package". */
const DIGEST = "bc4a71180870f7945155fbb02f4b0a2e3faa2a62d6d31b7039013055ed19869a"

describe("the Marketplace upload of one public release", () => {
  const directory = temporaryDirectories()

  function fixture(options: { readonly packaged?: string; readonly fails?: string; readonly served?: readonly (readonly string[] | Error)[] } = {}) {
    const calls: string[] = []
    const answers = [...(options.served ?? [["1.2.3"]])]
    const downloads = directory("marketplace-")
    const boundaries: PublicationBoundaries = {
      download: async (tag, asset, destination) => {
        calls.push(`download ${tag} ${asset}`)
        writeFileSync(destination, asset === ARCHIVE ? options.packaged ?? "package" : `${"0".repeat(64)}  flywheel-linux-x64.tar.gz\n${DIGEST}  ${ARCHIVE}\n`)
      },
      run: (command) => {
        const line = command.join(" ").replace(downloads, "<downloads>").replaceAll("\\", "/")
        calls.push(line)
        if (options.fails !== undefined && line.includes(options.fails)) throw new Error(`${options.fails} failed`)
      },
      servedVersions: async () => {
        calls.push("query")
        const answer = answers.length > 1 ? answers.shift()! : answers[0]!
        if (answer instanceof Error) throw answer
        return answer
      },
      wait: async () => {},
    }
    return { calls, publish: (tag = "v1.2.3") => publishRelease(tag, downloads, boundaries) }
  }

  const downloaded = ["download v1.2.3 SHASUMS256.txt", `download v1.2.3 ${ARCHIVE}`]
  const bootstrap = "bun run scripts/e2e-bootstrap.ts --expect 1.2.3"
  const upload = `bunx @vscode/vsce publish --oidc --skip-duplicate --packagePath <downloads>/${ARCHIVE}`

  test("uploads the released bytes after the public release installs and attaches, and ends when the version is served", async () => {
    const { calls, publish } = fixture({ served: [["1.2.2"], new Error("HTTP 503"), ["1.2.3", "1.2.2"]] })
    await publish()
    expect(calls).toEqual([...downloaded, bootstrap, upload, "query", "query", "query"])
  })

  test("refuses a package whose digest the release does not state, before anything runs", async () => {
    const { calls, publish } = fixture({ packaged: "another package" })
    await expect(publish()).rejects.toThrow("does not state")
    expect(calls).toEqual(downloaded)
  })

  test("uploads nothing when the public release does not install and attach", async () => {
    const { calls, publish } = fixture({ fails: "e2e-bootstrap" })
    await expect(publish()).rejects.toThrow("e2e-bootstrap failed")
    expect(calls).toEqual([...downloaded, bootstrap])
  })

  test("does not wait for a version whose upload failed", async () => {
    const { calls, publish } = fixture({ fails: "vsce publish" })
    await expect(publish()).rejects.toThrow("vsce publish failed")
    expect(calls.at(-1)).toBe(upload)
  })

  test("fails when the Marketplace never serves the version within the bound", async () => {
    const { publish } = fixture({ served: [["1.2.2"]] })
    await expect(publish()).rejects.toThrow("did not serve it within 30 minutes: it serves 1.2.2")
  })

  test.each(["1.2.3", "v1.2", "v1.2.3+build", "main"])("refuses %s, which is no release tag", async (tag) => {
    const { calls, publish } = fixture()
    await expect(publish(tag)).rejects.toThrow("not a strict vMAJOR.MINOR.PATCH release tag")
    expect(calls).toEqual([])
  })
})

describe("the versions that the Marketplace serves", () => {
  const answering = (answer: () => Response) => Object.assign(async () => answer(), { preconnect: () => {} })

  test("reads every version of the gallery answer", async () => {
    const answer = { results: [{ extensions: [{ extensionName: "flywheel", versions: [{ version: "0.0.4", flags: "validated" }, { version: "0.0.3", flags: "validated" }] }] }] }
    expect(await servedVersions(answering(() => Response.json(answer)))).toEqual(["0.0.4", "0.0.3"])
  })

  test("a failed query is never an answer", async () => {
    await expect(servedVersions(answering(() => new Response("", { status: 503 })))).rejects.toThrow("HTTP 503")
  })
})
