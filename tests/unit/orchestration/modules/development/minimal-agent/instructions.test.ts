import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import type { UnknownFields } from "../../../../../../src/infra/providers/llm/conversation/conversation-message.js"
import { bashTool, systemPrompt, TEXT_LEDGER, VENDORED_SHA256, vendoredText } from "../../../../../../src/orchestration/modules/development/minimal-agent/instructions.js"

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")
const occurrences = (text: string, part: string) => text.split(part).length - 1
const VENDORED_FILES: (keyof typeof VENDORED_SHA256)[] = ["prompt.md", "bash-tool.json"]

/** The vendored text of `file` with the ledger's replacements for it, applied here independently of the harness. */
function expectedText(file: keyof typeof VENDORED_SHA256): string {
  let text = vendoredText(file)
  for (const entry of TEXT_LEDGER.filter((candidate) => candidate.file === file)) text = text.split(entry.find).join(entry.replace)
  return text
}

describe("minimal agent instructions drift", () => {
  test("the vendored files still have the hashes pinned at the upstream commit", () => {
    for (const file of VENDORED_FILES) expect(sha256(vendoredText(file))).toBe(VENDORED_SHA256[file])
    expect(Buffer.byteLength(vendoredText("prompt.md"))).toBe(1_152)
  })

  test("each ledgered replacement finds exactly one place in its vendored file", () => {
    for (const entry of TEXT_LEDGER) expect({ find: entry.find, count: occurrences(vendoredText(entry.file), entry.find) }).toEqual({ find: entry.find, count: 1 })
  })

  test("the system prompt sent is the vendored prompt with exactly the ledgered replacements and the transcript path", () => {
    const path = "/sessions/run-1/transcript.json"
    const sent = systemPrompt(path)
    expect(sent).toBe(expectedText("prompt.md").split("{transcript_path}").join(path))
    expect(sent).not.toMatch(/\{(transcript_path|image_part)\}/)
  })

  test("the bash tool sent is the vendored specification with exactly the ledgered replacements, the account, and the directory", () => {
    const vendored: { name: string; parameters: UnknownFields } = JSON.parse(vendoredText("bash-tool.json"))
    const ledgered: { description: string } = JSON.parse(expectedText("bash-tool.json"))
    const tool = bashTool("dev", "/work/project")
    expect(tool).toEqual({
      name: vendored.name,
      description: ledgered.description.replace("{user}", "dev").replace("{workdir}", "/work/project"),
      input_schema: vendored.parameters,
    })
    expect(tool.description).toStartWith("Run a bash command (bash -lc) as dev in /work/project. Returns combined stdout+stderr")
    expect(tool.input_schema).toMatchObject({ required: ["command", "description"], additionalProperties: false })
  })
})
