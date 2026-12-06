import { createHash } from "node:crypto"
import { copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { ConversationMessage } from "../../../../infra/providers/llm/conversation/conversation-message.js"

const MESSAGE_KINDS: readonly unknown[] = ["user", "system", "compactionSummary", "assistant", "toolResult"]

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function encode(items: readonly ConversationMessage[]): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify({ items }, null, 1)}\n`)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The one rule Flywheel adds to upstream's "a list of objects": an item names a message kind, because no request
 *  can be built from an item without one. The rest of an item's shape is the provider's to accept or refuse. */
function isMessageList(items: unknown): items is ConversationMessage[] {
  return Array.isArray(items) && items.every((item: unknown) => typeof item === "object" && item !== null && !Array.isArray(item) && "kind" in item && MESSAGE_KINDS.includes(item.kind))
}

/** The items of an edited transcript.json: `{"items": [...]}` or a bare list. Throws with the reason otherwise. */
function parseItems(raw: Uint8Array): ConversationMessage[] {
  const data: unknown = JSON.parse(new TextDecoder().decode(raw))
  const items: unknown = typeof data === "object" && data !== null && !Array.isArray(data) && "items" in data ? data.items : data
  if (!isMessageList(items)) throw new Error(`expected {"items": [ {"kind": ...}, ... ]} with kind one of ${MESSAGE_KINDS.join(", ")}`)
  return items
}

/**
 * The file side of the editable context of one minimal agent session, as upstream keeps it. The loop owns the items
 * that the next request sends and writes them to `transcript.json` in the session directory after every turn. When
 * the agent changes that file, its version replaces the items written last, and the items appended since then (this
 * turn's output and tool results) follow it. `.state/transcript.last_good.json` is the last version that a provider
 * accepted, which a revert restores.
 */
export class EditableTranscript {
  readonly path: string
  private readonly lastGoodPath: string
  /** An adopted edit that no provider has accepted yet. */
  private editPending = false
  private edits = 0
  private savedLength = 0
  private savedSha = ""

  constructor(sessionDirectory: string) {
    this.path = join(sessionDirectory, "transcript.json")
    const stateDirectory = join(sessionDirectory, ".state")
    mkdirSync(stateDirectory, { recursive: true })
    this.lastGoodPath = join(stateDirectory, "transcript.last_good.json")
  }

  /** How many edits were adopted. */
  editCount(): number {
    return this.edits
  }

  /** Writes `items`. Unless an edit waits for a provider's acceptance, the written file is also the last good one. */
  save(items: readonly ConversationMessage[]): void {
    const raw = encode(items)
    const temporary = `${this.path}.tmp`
    writeFileSync(temporary, raw)
    renameSync(temporary, this.path)
    this.savedLength = items.length
    this.savedSha = sha256(raw)
    if (!this.editPending) copyFileSync(this.path, this.lastGoodPath)
  }

  /** When transcript.json changed since it was written: the items to send from now on, and the note for the agent.
   *  A file that cannot be loaded gives `items` back unchanged. Undefined when the file did not change or is gone. */
  adoptEdit(items: readonly ConversationMessage[]): { readonly items: ConversationMessage[]; readonly note: string } | undefined {
    let raw: Uint8Array
    try {
      raw = readFileSync(this.path)
    } catch {
      return undefined
    }
    const digest = sha256(raw)
    if (digest === this.savedSha) return undefined
    this.savedSha = digest
    let edited: ConversationMessage[]
    try {
      edited = parseItems(raw)
    } catch (error) {
      return { items: [...items], note: `[harness] transcript.json was edited but could not be loaded (${errorText(error)}); the previous transcript is used.` }
    }
    const before = this.savedLength
    const tail = items.slice(before)
    // The edited items are what transcript.json holds now, so a later edit keeps what follows them.
    this.savedLength = edited.length
    this.editPending = true
    this.edits += 1
    const kept = tail.length > 0 ? `; the ${tail.length} items of the current turn were appended after them` : ""
    return { items: [...edited, ...tail], note: `[harness] loaded your edited transcript.json (${before} -> ${edited.length} items${kept}).` }
  }

  /** A provider accepted the request that sent `items`. When they hold an adopted edit, they become the last good
   *  version, so a later revert keeps the edit. */
  accepted(items: readonly ConversationMessage[]): void {
    if (!this.editPending) return
    this.editPending = false
    writeFileSync(this.lastGoodPath, encode(items))
  }

  /** After a provider refused the request: the last version that a provider accepted, when an adopted edit was
   *  waiting for acceptance, else undefined. */
  revertEdit(): ConversationMessage[] | undefined {
    if (!this.editPending) return undefined
    this.editPending = false
    return parseItems(readFileSync(this.lastGoodPath))
  }
}
