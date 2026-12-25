import { isRecord } from "../../guards/record.js"

/* Which stored content nodes something names. A name is the node's hash in any
 * text: a fact payload, an in-flight cell, or another node. A reader that knows
 * no payload shape can only find more names this way, never fewer. */

/** Content nodes by hash, each with whether something names it. */
export type NamedContentNodes = Map<string, boolean>

const HASH_LENGTH = 64
const HASH_RUN = /[0-9a-f]{64,}/g

/** Marks each node whose hash `text` holds, and answers those that nothing
 *  named before. A longer run of hexadecimal digits can hold a hash at any
 *  offset. */
export function markNamedIn(text: string, nodes: NamedContentNodes): string[] {
  const found: string[] = []
  for (const [run] of text.matchAll(HASH_RUN)) {
    for (let offset = 0; offset + HASH_LENGTH <= run.length; offset += 1) {
      const sha256 = run.slice(offset, offset + HASH_LENGTH)
      if (nodes.get(sha256) !== false) continue
      nodes.set(sha256, true)
      found.push(sha256)
    }
  }
  return found
}

/** Reads the stored text of a node, or null when the session has none. */
type ReadNodeText = (sha256: string) => string | null

/** Marks every node that a marked node names, directly or through other
 *  nodes, and answers whether each of them still has the text of its hash. A
 *  damaged text can have lost the names that it held, so after `false` no
 *  unmarked node is proven unnamed. It reads marked nodes only, so its cost
 *  follows the content that stays, and damage to any other node changes
 *  nothing. */
export function markReachable(nodes: NamedContentNodes, read: ReadNodeText): boolean {
  const waiting = [...nodes].flatMap(([sha256, named]) => named ? [sha256] : [])
  for (let sha256 = waiting.pop(); sha256 !== undefined; sha256 = waiting.pop()) {
    const text = read(sha256)
    if (text === null) continue
    if (new Bun.CryptoHasher("sha256").update(text).digest("hex") !== sha256) return false
    waiting.push(...markNamedIn(text, nodes))
    for (const boundary of textBoundaries(text, read)) waiting.push(...markNamedIn(boundary, nodes))
  }
  return true
}

/** The text on both sides of each boundary between two pieces of an index
 *  node, which can hold a hash that neither piece holds whole. */
function textBoundaries(text: string, read: ReadNodeText): string[] {
  const { children } = partsOf(text)
  return children.slice(1).map((next, index) => pieceEdge(children[index], "end", read) + pieceEdge(next, "start", read))
}

/** The first or last characters of the text at `sha256` that a hash across its
 *  boundary can hold, or an empty text for a node that holds no text. */
function pieceEdge(sha256: string | undefined, side: "start" | "end", read: ReadNodeText): string {
  for (let next = sha256; next !== undefined;) {
    const { text, children } = partsOf(read(next) ?? "")
    if (text !== undefined) return side === "start" ? text.slice(0, HASH_LENGTH - 1) : text.slice(1 - HASH_LENGTH)
    next = side === "start" ? children[0] : children.at(-1)
  }
  return ""
}

/** The text of a text node, or the child hashes of an index node. */
interface NodeParts {
  readonly text?: string
  readonly children: readonly string[]
}

const NO_PARTS: NodeParts = { children: [] }

/** The parts of a stored node. A node that does not read has none, and its
 *  stored text still names what it holds. */
function partsOf(stored: string): NodeParts {
  let node: unknown
  try { node = JSON.parse(stored) } catch { return NO_PARTS }
  if (!isRecord(node)) return NO_PARTS
  const children: readonly unknown[] = node.kind === "index" && Array.isArray(node.children) ? node.children : []
  return {
    ...(node.kind === "text" && typeof node.text === "string" ? { text: node.text } : {}),
    children: children.flatMap((child) => isRecord(child) && typeof child.sha256 === "string" ? [child.sha256] : []),
  }
}
