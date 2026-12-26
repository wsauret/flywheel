import { Schema } from "effect"
import { SessionContentReferenceSchema, SessionContentManifestReferenceSchema, SESSION_CONTENT_WINDOW_BYTES } from "./session-content-schema.js"

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Hash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
const SESSION_CONTENT_NODE_BYTES = 64 * 1024
export const SESSION_CONTENT_STAGE_BYTES = 1024 * 1024
const MAX_CHILDREN = 128

export type SessionContentReference = typeof SessionContentReferenceSchema.Type
const LinkSchema = Schema.Struct({ sha256: Hash, bytes: Count, entries: Count })
type Link = typeof LinkSchema.Type
export const SessionContentNodeSchema = Schema.Union([
  Schema.Struct({ version: Schema.Literal(1), kind: Schema.Literal("text"), text: Schema.String }),
  Schema.Struct({ version: Schema.Literal(1), kind: Schema.Literal("records"), records: Schema.Array(Schema.String) }),
  Schema.Struct({ version: Schema.Literal(1), kind: Schema.Literal("index"), tree: Schema.Literals(["text", "records"]), children: Schema.Array(LinkSchema) }),
])
export type SessionContentNode = typeof SessionContentNodeSchema.Type
export const SessionContentNodeRowSchema = Schema.Struct({ sha256: Hash, node: SessionContentNodeSchema })
export type SessionContentNodeRow = typeof SessionContentNodeRowSchema.Type
export type StageSessionContentNodes = (nodes: readonly SessionContentNodeRow[]) => Promise<void>
// oxlint-disable-next-line anti-slop/no-unknown-returns -- boundary: immutable stored nodes must reach the shared hash and length validator, including malformed bytes.
export type ReadSessionContentNode = (sha256: string) => Promise<unknown | null>
export type SessionContentManifestReference = typeof SessionContentManifestReferenceSchema.Type
export interface SessionContentUnavailable { readonly kind: "unavailable"; readonly reason: "missing" | "corrupt" }
export type SessionContentRange = SessionContentUnavailable | {
  readonly kind: "available"
  readonly offset: number
  /** Raw bytes preserve partial UTF-8 characters across range boundaries. */
  readonly base64: string
  readonly nextOffset: number | null
}
export type SessionContentRecords = SessionContentUnavailable | {
  readonly kind: "available"; readonly records: readonly string[]; readonly nextOffset: number | null
}
const decodeNode = Schema.decodeUnknownSync(SessionContentNodeSchema, { onExcessProperty: "error" })
const decodeRow = Schema.decodeUnknownSync(SessionContentNodeRowSchema, { onExcessProperty: "error" })
const decodeReference = Schema.decodeUnknownSync(SessionContentReferenceSchema, { onExcessProperty: "error" })
const decodeManifest = Schema.decodeUnknownSync(SessionContentManifestReferenceSchema, { onExcessProperty: "error" })
const hashOf = (value: string | Uint8Array): string => new Bun.CryptoHasher("sha256").update(value).digest("hex")
const encodedBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value))
const recordsResponseBytes = (records: readonly string[], nextOffset: number): number =>
  encodedBytes({ kind: "available", records, nextOffset })

function measureNode(node: SessionContentNode, encoded = JSON.stringify(node)): Pick<Link, "bytes" | "entries"> {
  if (Buffer.byteLength(encoded) > SESSION_CONTENT_NODE_BYTES) throw new Error("Session content node exceeds its encoded limit")
  if (node.kind === "text") {
    if (!node.text.isWellFormed()) throw new Error("Session content must be strict UTF-8")
    return { bytes: Buffer.byteLength(node.text), entries: 0 }
  }
  if (node.kind === "records") {
    if (node.records.length > MAX_CHILDREN || node.records.some(record => !record.isWellFormed())) throw new Error("Invalid session content records")
    if (recordsResponseBytes(node.records, Number.MAX_SAFE_INTEGER) > SESSION_CONTENT_NODE_BYTES) throw new Error("Session content records exceed their response limit")
    return { bytes: node.records.reduce((sum, record) => sum + Buffer.byteLength(record), 0), entries: node.records.length }
  }
  if (node.children.length === 0 || node.children.length > MAX_CHILDREN) throw new Error("Invalid session content index")
  const bytes = node.children.reduce((sum, child) => sum + child.bytes, 0)
  const entries = node.children.reduce((sum, child) => sum + child.entries, 0)
  if (!Number.isSafeInteger(bytes) || !Number.isSafeInteger(entries)) throw new TypeError("Session content size is not a safe integer")
  if (node.children.some(child => child.bytes === 0 && child.entries === 0)) throw new Error("Empty session content index child")
  if (node.tree === "text" && entries !== 0) throw new Error("Text index contains records")
  return { bytes, entries }
}

/** Admit a node at the state writer. Validate strict shape, encoded size, local
 * lengths and canonical JSON hash. Referenced children require closure proof. */
export function parseSessionContentNodeRow(value: unknown): SessionContentNodeRow {
  const row = decodeRow(value)
  measureNode(row.node)
  if (hashOf(JSON.stringify(row.node)) !== row.sha256) throw new Error("Session content node hash mismatch")
  return row
}

// oxlint-disable-next-line anti-slop/no-unknown-returns -- boundary: writer closure proof validates raw stored nodes before admitting references.
export type ReadSessionContentNodeSync = (sha256: string) => unknown | null

function* completeLeaves(link: Link, tree: "text" | "records", read: ReadSessionContentNodeSync): Generator<SessionContentNode> {
  const raw = read(link.sha256)
  if (raw === null) throw new Unavailable("missing")
  const { node } = parseSessionContentNodeRow({ sha256: link.sha256, node: raw })
  const size = measureNode(node)
  if (size.bytes !== link.bytes || size.entries !== link.entries || (node.kind === "index" ? node.tree : node.kind) !== tree) {
    throw new Unavailable("corrupt")
  }
  if (node.kind === "index") {
    for (const child of node.children) yield* completeLeaves(child, tree, read)
  } else yield node
}

/** Copies the content tree at `root` that `read` serves into the content
 *  that `stage` admits, children before their index, as the writer requires.
 *  A copy of a fact that references content into another session needs it
 *  there, because each session proves only its own content (a fork). `record`
 *  sees each record of a records tree. A fork can share `staged` across
 *  text trees in one destination. A record visitor always walks every node.
 *  @throws {Error} When a node is missing or corrupt. */
export async function copySessionContentTree(root: string, read: ReadSessionContentNode, stage: StageSessionContentNodes, record?: (value: string) => void, staged?: Set<string>): Promise<void> {
  if (!record && staged?.has(root)) return
  const raw = await read(root)
  if (raw === null) throw new Unavailable("missing")
  const row = parseSessionContentNodeRow({ sha256: root, node: raw })
  if (row.node.kind === "index") {
    for (const child of row.node.children) await copySessionContentTree(child.sha256, read, stage, record, staged)
  } else if (row.node.kind === "records" && record) {
    for (const value of row.node.records) record(value)
  }
  await stage([row])
  staged?.add(root)
}

/** Admit an index only after its measured children have been staged. */
export function assertSessionContentNodeChildren(row: SessionContentNodeRow, read: ReadSessionContentNodeSync): void {
  if (row.node.kind !== "index") return
  for (const child of row.node.children) {
    const raw = read(child.sha256)
    if (raw === null) throw new Unavailable("missing")
    const { node } = parseSessionContentNodeRow({ sha256: child.sha256, node: raw })
    const size = measureNode(node)
    if (size.bytes !== child.bytes || size.entries !== child.entries || (node.kind === "index" ? node.tree : node.kind) !== row.node.tree) {
      throw new Unavailable("corrupt")
    }
  }
}

/** The exact text of `reference`, read through `read` and proven against
 *  its byte count and sha256. This is the one verifier of a content text:
 *  the writer's closure proof and every reader that hydrates a reference use
 *  it. Null when a node of the tree is missing.
 *  @throws {Error} When a node is malformed or the text differs from the reference. */
export function readSessionContentTextSync(reference: SessionContentReference, read: ReadSessionContentNodeSync): string | null {
  const ref = decodeReference(reference)
  const parts: string[] = []
  try {
    for (const node of completeLeaves({ sha256: ref.root, bytes: ref.bytes, entries: 0 }, "text", read)) {
      if (node.kind !== "text") throw new Unavailable("corrupt")
      parts.push(node.text)
    }
  } catch (error) {
    if (error instanceof Unavailable && error.reason === "missing") return null
    throw error
  }
  const text = parts.join("")
  if (Buffer.byteLength(text) !== ref.bytes || hashOf(text) !== ref.sha256) throw new Unavailable("corrupt")
  return text
}

/** Synchronous closure proof for the writer's SQLite transaction. */
export function assertSessionContentReferenceSync(reference: SessionContentReference, read: ReadSessionContentNodeSync): void {
  if (readSessionContentTextSync(reference, read) === null) throw new Unavailable("missing")
}

/** Prove every manifest page and inspect records without materializing the manifest. */
export function assertSessionContentManifestSync(
  reference: SessionContentManifestReference, read: ReadSessionContentNodeSync, record?: (value: string) => void,
): void {
  const ref = decodeManifest(reference)
  for (const node of completeLeaves({ sha256: ref.root, bytes: ref.bytes, entries: ref.entries }, "records", read)) {
    if (node.kind !== "records") throw new Unavailable("corrupt")
    if (record) for (const value of node.records) record(value)
  }
}

/** The row of one node, and the link by which an index or a reference names it. */
interface PlannedNode {
  readonly row: SessionContentNodeRow
  readonly link: Link
}

export function sessionContentNodeRow(node: SessionContentNode): PlannedNode {
  const canonical = decodeNode(node)
  const encoded = JSON.stringify(canonical)
  const size = measureNode(canonical, encoded)
  const sha256 = hashOf(encoded)
  return { row: { sha256, node: canonical }, link: { sha256, ...size } }
}

function planNode(node: SessionContentNode, rows: SessionContentNodeRow[]): Link {
  const { row, link } = sessionContentNodeRow(node)
  rows.push(row)
  return link
}

function planIndexTree(leaves: Link[], tree: "text" | "records", rows: SessionContentNodeRow[]): Link {
  let links = leaves
  while (links.length > 1) {
    const parents: Link[] = []
    for (let offset = 0; offset < links.length; offset += MAX_CHILDREN) {
      parents.push(planNode({ version: 1, kind: "index", tree, children: links.slice(offset, offset + MAX_CHILDREN) }, rows))
    }
    links = parents
  }
  const root = links[0]
  if (!root) throw new Error("Session content tree has no root")
  return root
}

/** One row of each node, in the order the writer admits them. */
function uniqueRows(rows: readonly SessionContentNodeRow[]): SessionContentNodeRow[] {
  return [...new Map(rows.map(row => [row.sha256, row])).values()]
}

/** Plan the immutable UTF-8 leaves and indexes of `text`, leaves before
 *  their indexes, without staging them. Pure and synchronous, so a writer
 *  that commits inside one SQLite transaction can carry the nodes beside
 *  the fact that references them. Rejects malformed Unicode. */
export function planSessionContent(text: string) {
  if (!text.isWellFormed()) throw new Error("Session content must be strict UTF-8")
  const bytes = Buffer.from(text, "utf8")
  const rows: SessionContentNodeRow[] = []
  const leaves: Link[] = []
  let previous: { bytes: Buffer; link: Link } | undefined
  const textBudget = SESSION_CONTENT_NODE_BYTES - encodedBytes({ version: 1, kind: "text", text: "" })
  for (let offset = 0; offset < bytes.length;) {
    if (previous && bytes.subarray(offset, offset + previous.bytes.length).equals(previous.bytes)) {
      leaves.push(previous.link)
      offset += previous.bytes.length
      continue
    }
    let end = offset
    let encoded = 0
    const limit = Math.min(bytes.length, offset + SESSION_CONTENT_WINDOW_BYTES)
    while (end < limit) {
      const byte = bytes.readUInt8(end)
      const size = byte === 34 || byte === 92 ? 2
        : byte >= 32 ? 1
        : byte === 8 || byte === 9 || byte === 10 || byte === 12 || byte === 13 ? 2 : 6
      if (encoded + size > textBudget) break
      encoded += size
      end += 1
    }
    while (end < bytes.length && (bytes.readUInt8(end) & 0xc0) === 0x80) end -= 1
    const chunk = bytes.subarray(offset, end)
    const link = planNode({ version: 1, kind: "text", text: chunk.toString("utf8") }, rows)
    previous = { bytes: chunk, link }
    leaves.push(link)
    offset = end
  }
  if (leaves.length === 0) leaves.push(planNode({ version: 1, kind: "text", text: "" }, rows))
  const root = planIndexTree(leaves, "text", rows)
  const reference: SessionContentReference = { version: 1, root: root.sha256, bytes: bytes.length, sha256: hashOf(bytes) }
  return { reference, nodes: uniqueRows(rows) }
}

/** Room that a staging request keeps for its envelope, so that the whole
 *  encoded request of one batch fits SESSION_CONTENT_STAGE_BYTES. */
const STAGE_ENVELOPE_BYTES = 4 * 1024

/** Stage `nodes` in order, in batches whose encoded size fits one staging
 *  request. Order is admission order, so every index lands in the batch of
 *  its last child or a later one. */
export async function stageSessionContentBatches(nodes: readonly SessionContentNodeRow[], stage: StageSessionContentNodes): Promise<void> {
  const budget = SESSION_CONTENT_STAGE_BYTES - STAGE_ENVELOPE_BYTES
  let batch: SessionContentNodeRow[] = []
  let batchBytes = 2
  for (const row of nodes) {
    const rowBytes = encodedBytes(row) + 1
    if (batch.length > 0 && batchBytes + rowBytes > budget) {
      await stage(batch)
      batch = []
      batchBytes = 2
    }
    batch.push(row)
    batchBytes += rowBytes
  }
  if (batch.length > 0) await stage(batch)
}

/** Stage immutable UTF-8 leaves before their indexes. Reject malformed Unicode.
 * The returned root is not a durable settlement; the writer must prove its closure. */
export async function buildSessionContent(text: string, stage: StageSessionContentNodes): Promise<SessionContentReference> {
  const { reference, nodes } = planSessionContent(text)
  await stageSessionContentBatches(nodes, stage)
  return reference
}

/** Build measured record pages. Records are opaque strings, not text-content patches.
 * A record that cannot fit one bounded leaf is refused, never truncated. */
export async function buildSessionContentManifest(records: Iterable<string>, stage: StageSessionContentNodes): Promise<SessionContentManifestReference> {
  const rows: SessionContentNodeRow[] = []
  const leaves: Link[] = []
  let page: string[] = []
  // A JSON array of k encoded records costs its empty encoding plus every record
  // plus k - 1 commas. A running sum keeps admission exact and O(1) per record;
  // planNode still measures each closed page in full.
  const emptyNodeBytes = encodedBytes({ version: 1, kind: "records", records: [] })
  const emptyResponseBytes = recordsResponseBytes([], Number.MAX_SAFE_INTEGER)
  const emptyPageBytes = Math.max(emptyNodeBytes, emptyResponseBytes)
  let pageRecordBytes = 0
  for (const record of records) {
    const recordBytes = encodedBytes(record)
    if (page.length > 0 && (page.length === MAX_CHILDREN || emptyPageBytes + pageRecordBytes + recordBytes + page.length > SESSION_CONTENT_NODE_BYTES)) {
      leaves.push(planNode({ version: 1, kind: "records", records: page }, rows))
      page = []
      pageRecordBytes = 0
    }
    if (!record.isWellFormed()) throw new Error("Invalid session content records")
    if (page.length === 0) {
      if (emptyNodeBytes + recordBytes > SESSION_CONTENT_NODE_BYTES) throw new Error("Session content node exceeds its encoded limit")
      if (emptyResponseBytes + recordBytes > SESSION_CONTENT_NODE_BYTES) throw new Error("Session content records exceed their response limit")
    }
    page.push(record)
    pageRecordBytes += recordBytes
  }
  if (page.length > 0 || leaves.length === 0) leaves.push(planNode({ version: 1, kind: "records", records: page }, rows))
  const root = planIndexTree(leaves, "records", rows)
  await stageSessionContentBatches(uniqueRows(rows), stage)
  return { version: 1, root: root.sha256, bytes: root.bytes, entries: root.entries }
}

class Unavailable extends Error {
  constructor(readonly reason: "missing" | "corrupt") { super("Change evidence is unavailable") }
}

async function loadNode(link: Link, tree: "text" | "records", read: ReadSessionContentNode): Promise<SessionContentNode> {
  const raw = await read(link.sha256)
  if (raw === null) throw new Unavailable("missing")
  try {
    const { node } = parseSessionContentNodeRow({ sha256: link.sha256, node: raw })
    const size = measureNode(node)
    if (size.bytes !== link.bytes || size.entries !== link.entries) throw new Error("Node identity mismatch")
    if ((node.kind === "index" ? node.tree : node.kind) !== tree) throw new Error("Wrong tree kind")
    return node
  } catch {
    throw new Unavailable("corrupt")
  }
}

async function* selectedLeaves(link: Link, tree: "text" | "records", start: number, end: number, read: ReadSessionContentNode): AsyncGenerator<{ node: SessionContentNode; start: number; end: number }> {
  const node = await loadNode(link, tree, read)
  if (node.kind !== "index") {
    yield { node, start, end }
    return
  }
  let offset = 0
  for (const child of node.children) {
    const size = tree === "text" ? child.bytes : child.entries
    if (offset < end && offset + size > start) {
      yield* selectedLeaves(child, tree, Math.max(0, start - offset), Math.min(size, end - offset), read)
    }
    offset += size
  }
}

function validateRange(offset: number, length: number, total: number, maximum: number): number {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || offset > total || length < 0 || length > maximum) throw new Error("Invalid session content range")
  return Math.min(total, offset + length)
}

/** Read at most 64 KiB of exact logical bytes. Partial characters stay raw base64.
 * Missing or invalid selected nodes return unavailable. Read-service failures propagate. */
export async function readSessionContentRange(reference: SessionContentReference, offset: number, length: number, read: ReadSessionContentNode): Promise<SessionContentRange> {
  const ref = decodeReference(reference)
  const end = validateRange(offset, length, ref.bytes, SESSION_CONTENT_WINDOW_BYTES)
  try {
    const parts: Buffer[] = []
    for await (const leaf of selectedLeaves({ sha256: ref.root, bytes: ref.bytes, entries: 0 }, "text", offset, end, read)) {
      if (leaf.node.kind !== "text") throw new Unavailable("corrupt")
      parts.push(Buffer.from(leaf.node.text).subarray(leaf.start, leaf.end))
    }
    const bytes = Buffer.concat(parts)
    if (bytes.length !== end - offset || (offset === 0 && end === ref.bytes && hashOf(bytes) !== ref.sha256)) throw new Unavailable("corrupt")
    return { kind: "available", offset, base64: bytes.toString("base64"), nextOffset: end < ref.bytes ? end : null }
  } catch (error) {
    if (error instanceof Unavailable) return { kind: "unavailable", reason: error.reason }
    throw error
  }
}

/** Seek by record ordinal without fetching unrelated leaves. Encoded response data
 * stays within 64 KiB; nextOffset identifies the first record not returned. */
export async function readSessionContentRecords(reference: SessionContentManifestReference, offset: number, limit: number, read: ReadSessionContentNode): Promise<SessionContentRecords> {
  const ref = decodeManifest(reference)
  const end = validateRange(offset, limit, ref.entries, MAX_CHILDREN)
  try {
    const records: string[] = []
    for await (const leaf of selectedLeaves({ sha256: ref.root, bytes: ref.bytes, entries: ref.entries }, "records", offset, end, read)) {
      if (leaf.node.kind !== "records") throw new Unavailable("corrupt")
      for (const record of leaf.node.records.slice(leaf.start, leaf.end)) {
        if (recordsResponseBytes([...records, record], offset + records.length + 1) > SESSION_CONTENT_NODE_BYTES) {
          if (records.length === 0) throw new Unavailable("corrupt")
          return { kind: "available", records, nextOffset: offset + records.length }
        }
        records.push(record)
      }
    }
    if (records.length !== end - offset) throw new Unavailable("corrupt")
    return { kind: "available", records, nextOffset: end < ref.entries ? end : null }
  } catch (error) {
    if (error instanceof Unavailable) return { kind: "unavailable", reason: error.reason }
    throw error
  }
}

