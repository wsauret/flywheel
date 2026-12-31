import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { resolve } from "node:path"

interface Substitution {
  readonly from: string
  readonly to: string
  readonly reason?: string
  readonly all?: boolean
}

interface LedgerCopy {
  readonly id: string
  readonly kind: "js-string" | "embedded-asset"
  readonly document: string
  readonly embeddedAsset?: string
  readonly source: string
  readonly startMarker: string
  readonly endMarker: string
  readonly sha256: string
  readonly substitutions: readonly Substitution[]
}

type LayoutItem = { readonly text: string } | { readonly copy: string }

interface Ledger {
  readonly upstream: {
    readonly version: string
    readonly commit: string
    readonly binarySha256: string
    readonly checkout: string
  }
  readonly fixture: string
  readonly targets: readonly { readonly path: string; readonly layout: readonly LayoutItem[] }[]
  readonly copies: readonly LedgerCopy[]
  readonly notes: readonly string[]
}

interface FixtureDocument {
  readonly source: string
  readonly asset?: string
  readonly sha256: string
  readonly text: string
}

interface UpstreamFixture {
  readonly version: string
  readonly documents: { readonly [key: string]: FixtureDocument | undefined }
  readonly slices: { readonly [key: string]: string | undefined }
}

const repositoryRoot = resolve(import.meta.dir, "../../../../..")
const ledgerPath = resolve(
  repositoryRoot,
  "src/orchestration/modules/provider-claude-agent-sdk/upstream-ledger.json",
)
const upstreamCheckout = resolve(repositoryRoot, "inspiration/claude-code/claude-code-v2.1.322")

// The ledger and fixture are repository-owned JSON, so their shape is trusted here.
const readLedger = (): Promise<Ledger> => Bun.file(ledgerPath).json()
const readFixture = async (ledger: Ledger): Promise<UpstreamFixture> =>
  Bun.file(resolve(repositoryRoot, ledger.fixture)).json()

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex")

const sliceOf = (source: string, copy: { readonly startMarker: string; readonly endMarker: string }): string | null => {
  const start = source.indexOf(copy.startMarker)
  if (start < 0) return null
  const end = source.indexOf(copy.endMarker, start + copy.startMarker.length)
  if (end < start) return null
  return source.slice(start, end + copy.endMarker.length)
}

/** Decodes the inner escapes of a JavaScript string or template literal body from pretty/. */
function decodeJsBody(raw: string): string {
  let out = ""
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index] ?? ""
    if (char !== "\\") {
      out += char
      continue
    }
    const next = raw[index + 1]
    index++
    if (next === undefined) throw new Error("trailing backslash in upstream JS string slice")
    switch (next) {
      case "\\": out += "\\"; break
      case "\"": out += "\""; break
      case "'": out += "'"; break
      case "`": out += "`"; break
      case "n": out += "\n"; break
      case "r": out += "\r"; break
      case "t": out += "\t"; break
      case "b": out += "\b"; break
      case "f": out += "\f"; break
      case "v": out += "\v"; break
      case "0": out += "\0"; break
      case "\n": break
      case "\r":
        if (raw[index + 1] === "\n") index++
        break
      case "x": {
        const hex = raw.slice(index + 1, index + 3)
        if (!/^[0-9a-fA-F]{2}$/u.test(hex)) throw new Error(`invalid \\x escape in ${raw.slice(index - 1, index + 6)}`)
        out += String.fromCharCode(Number.parseInt(hex, 16))
        index += 2
        break
      }
      case "u": {
        if (raw[index + 1] === "{") {
          const close = raw.indexOf("}", index + 2)
          if (close < 0) throw new Error("unterminated \\u{} escape in upstream JS string slice")
          out += String.fromCodePoint(Number.parseInt(raw.slice(index + 2, close), 16))
          index = close
        } else {
          const hex = raw.slice(index + 1, index + 5)
          if (!/^[0-9a-fA-F]{4}$/u.test(hex)) throw new Error(`invalid \\u escape in ${raw.slice(index - 1, index + 8)}`)
          out += String.fromCharCode(Number.parseInt(hex, 16))
          index += 4
        }
        break
      }
      default:
        throw new Error(`unsupported escape \\${next} in upstream JS string slice near ${raw.slice(Math.max(0, index - 20), index + 20)}`)
    }
  }
  return out
}

const applySubstitutions = (slice: string, substitutions: readonly Substitution[], label: string): string => {
  let current = slice
  for (const substitution of substitutions) {
    expect(substitution.from.length, `${label}: substitution from is non-empty`).toBeGreaterThan(0)
    const count = current.split(substitution.from).length - 1
    if (substitution.all === true) {
      expect(count, `${label}: all-replacement from present: ${substitution.from.slice(0, 80)}`).toBeGreaterThanOrEqual(1)
    } else {
      expect(count, `${label}: replacement from occurs once: ${substitution.from.slice(0, 80)}`).toBe(1)
    }
    current = current.split(substitution.from).join(substitution.to)
  }
  return current
}

const assemble = (layout: readonly LayoutItem[], adapted: ReadonlyMap<string, string>): string => {
  let out = ""
  for (const item of layout) {
    if ("text" in item) {
      out += item.text
    } else {
      const text = adapted.get(item.copy)
      expect(text, `layout names ledgered copy ${item.copy}`).toBeDefined()
      out += text ?? ""
    }
  }
  return out
}

const expectTargets = async (ledger: Ledger, adapted: ReadonlyMap<string, string>): Promise<void> => {
  for (const { path, layout } of ledger.targets) {
    expect(await Bun.file(resolve(repositoryRoot, path)).text(), `${path} equals the ledger-assembled upstream adaptation`).toBe(assemble(layout, adapted))
  }
}

const approvedOmissions = [
  "read_db and write_db",
  "live rooms and room_send",
  "window.claude.* runtime capabilities",
  "ArtifactCheck preview, Artifact action preview, and action verify diagnostics",
  "Artifact types, quickstart, type_url",
  "module_1594 qJr publish-safety refusal block",
  "dataviz scripts/validate_palette.js and scripts/validate_palette.py",
  "references/components.md",
]

/** Each target is a verbatim copy of pinned upstream slices with only the ledger's
 *  substitutions, never a clean-room rewrite. Fixture slices keep hash and adaptation
 *  checks green on CI where inspiration/ is gitignored; when the local checkout is
 *  present, the second test re-derives JS slices from pretty/ bytes themselves. */
describe("page design upstream ledger", () => {
  test("pins the reviewed upstream build and names every approved non-port", async () => {
    const ledger = await readLedger()
    const fixture = await readFixture(ledger)
    expect(ledger.upstream.version).toBe("2.1.322")
    expect(ledger.upstream.commit).toBe("660928a5946898d0c8d3488f20dd9b0b2da4ec09")
    expect(ledger.upstream.binarySha256).toBe("a9d237949db816a0b7afd88a9a8e1df36b3a597a30f5a41d1c0539eb180a3450")
    expect(ledger.upstream.checkout).toBe("inspiration/claude-code/claude-code-v2.1.322")
    expect(fixture.version).toBe(ledger.upstream.version)
    expect(ledger.copies.length).toBeGreaterThanOrEqual(20)
    for (const omission of approvedOmissions) {
      expect(ledger.notes.some((note) => note.includes(omission)), `notes name omission: ${omission}`).toBe(true)
    }
  })

  test("every pinned slice hashes to its sha256 and each target is exactly their ledgered adaptation", async () => {
    const ledger = await readLedger()
    const fixture = await readFixture(ledger)
    const adapted = new Map<string, string>()
    for (const copy of ledger.copies) {
      const row = `${copy.id} (${copy.source})`
      const doc = fixture.documents[copy.document]
      expect(doc, `${row}: fixture document exists`).toBeDefined()
      if (doc === undefined) throw new Error(`${row}: missing fixture document ${copy.document}`)
      expect(doc.source, `${row}: document source matches copy source`).toBe(copy.source)
      expect(sha256(doc.text), `${row}: full document sha256`).toBe(doc.sha256)
      const slice = sliceOf(doc.text, copy)
      expect(slice, `${row}: start and end markers`).not.toBeNull()
      if (slice === null) throw new Error(`${row}: markers missing in fixture document`)
      expect(sha256(slice), `${row}: source slice sha256`).toBe(copy.sha256)
      expect(fixture.slices[copy.sha256], `${row}: slice index entry`).toBe(slice)
      const result = applySubstitutions(slice, copy.substitutions, row)
      expect(result.includes("—"), `${row}: adapted text has no em-dash`).toBe(false)
      expect(adapted.has(copy.id), `${row}: unique copy id`).toBe(false)
      adapted.set(copy.id, result)
    }
    // Each copy goes to one target, so the page method lives once.
    expect(ledger.targets.flatMap(({ layout }) => layout.flatMap((item) => "copy" in item ? [item.copy] : [])).toSorted()).toEqual([...adapted.keys()].toSorted())
    await expectTargets(ledger, adapted)
  })

  test.skipIf(!existsSync(upstreamCheckout))("re-derives slices from the local inspiration 2.1.322 checkout and proves sha256 and ledger edits", async () => {
    const ledger = await readLedger()
    const fixture = await readFixture(ledger)
    const adapted = new Map<string, string>()
    const sources = new Map<string, string>()
    for (const copy of ledger.copies) {
      const row = `${copy.id} (${copy.source})`
      let sourceText = sources.get(copy.source)
      if (sourceText === undefined) {
        const sourcePath = resolve(repositoryRoot, copy.source)
        expect(existsSync(sourcePath), `${row}: local pretty source exists`).toBe(true)
        sourceText = await Bun.file(sourcePath).text()
        sources.set(copy.source, sourceText)
      }
      expect(sourceText.includes(`// Version: ${ledger.upstream.version}`), `${row}: local module version`).toBe(true)

      let slice: string
      if (copy.kind === "js-string") {
        const rawSlice = sliceOf(sourceText, copy)
        expect(rawSlice, `${row}: raw JS inner slice in pretty module`).not.toBeNull()
        if (rawSlice === null) throw new Error(`${row}: markers missing in ${copy.source}`)
        slice = decodeJsBody(rawSlice)
      } else {
        expect(copy.embeddedAsset, `${row}: records embedded asset path`).toBeDefined()
        expect(sourceText.includes(copy.embeddedAsset ?? ""), `${row}: pretty module embeds the pinned asset`).toBe(true)
        const doc = fixture.documents[copy.document]
        if (doc === undefined) throw new Error(`${row}: missing fixture document`)
        expect(doc.asset, `${row}: fixture document asset matches copy`).toBe(copy.embeddedAsset)
        const pinned = sliceOf(doc.text, copy)
        if (pinned === null) throw new Error(`${row}: markers missing in fixture document`)
        slice = pinned
      }

      expect(sha256(slice), `${row}: upstream slice sha256`).toBe(copy.sha256)
      const result = applySubstitutions(slice, copy.substitutions, row)
      expect(result.includes("—"), `${row}: adapted text has no em-dash`).toBe(false)
      adapted.set(copy.id, result)
    }
    await expectTargets(ledger, adapted)
  })

  test("the method and the claude.ai frame follow Flywheel's artifact surface and prompt rules", async () => {
    const claudeArtifact = "src/orchestration/modules/provider-claude-agent-sdk/definitions/skills/claude-artifact"
    const text = (path: string): Promise<string> => Bun.file(resolve(repositoryRoot, path)).text()
    const method = await text("src/agent-skills/page-design/references/method.md")
    const frame = await text(`${claudeArtifact}/references/claude-frame.md`)
    const skill = await text(`${claudeArtifact}/SKILL.md`)

    for (const heading of [
      "## Page contract",
      "## Read the request first",
      "## Fundamentals for every artifact",
      "## Process",
      "## When the request is editorial",
      "## Diagrams",
      "## Data Visualization",
    ]) {
      expect(method, `keeps upstream section ${heading}`).toContain(heading)
    }
    // The method also serves a page that no claude.ai frame shows, where these are false.
    for (const claudeOnly of ["claude.ai", "window.claude", "claude:viewport", "cdnjs", "Google Fonts", "gallery", "the skeleton", "localStorage", "data-theme"]) {
      expect(method.includes(claudeOnly), `method omits ${claudeOnly}`).toBe(false)
    }
    for (const page of [method, frame]) {
      for (const forbidden of [
        "ArtifactCheck", "ArtifactData", "read_db", "write_db", "type_url", "quickstart", "room_send",
        "claude-code", "Claude Code", "CLAUDE.md",
      ]) {
        expect(page.includes(forbidden), `page omits ${forbidden}`).toBe(false)
      }
      expect(page).not.toMatch(/action:\s*"(?:verify|preview)"/u)
      expect(page).not.toMatch(/\bartifact tools?\b/iu)
      expect(page).not.toContain("`artifact`")
      expect(page).not.toMatch(/references\/[A-Za-z0-9._-]+\.md/u)
      expect(page).not.toContain("—")
    }
    expect(skill).toContain("references/claude-frame.md")
    expect(skill).toContain("`method.md` in the `references/` folder of the `page-design` skill")
    expect(skill).not.toContain("—")
  })
})
