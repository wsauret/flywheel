/** The evidence of an edit on a cloud machine, with the paths of this computer (ARCH-DIRECTORIES-029). */

import { Schema } from "effect"
import type { MutationEvidence } from "../../../../infra/substrate/file-mutations/mutation-evidence.js"
import { MutationEvidenceSchema } from "../../../../infra/substrate/file-mutations/mutation-evidence-schema.js"
import type { Json } from "../messages/envelope.js"
import { sessionContentNodeRow, type SessionContentNodeRow } from "../../../../infra/substrate/session-content.js"

export interface EvidencePaths {
  /** The content of one step, in its order, children before their index. */
  nodes(rows: readonly SessionContentNodeRow[]): readonly SessionContentNodeRow[]
  /** A value that names files and content, such as a fact or the details of a result. */
  value(value: Json): Json
  evidence(value: MutationEvidence): MutationEvidence
}

type Link = ReturnType<typeof sessionContentNodeRow>["link"]

/** `toHome` gives the path of this computer. A list of changed files is content, and its own bytes name it. So a list with
 *  other paths has another name, and whatever names the list follows. */
export function createEvidencePaths(toHome: (path: string) => string): EvidencePaths {
  const renamed = new Map<string, Link>()

  const value = (item: Json): Json => {
    if (Array.isArray(item)) return item.map(value)
    if (typeof item !== "object" || item === null) return item
    const list = "root" in item && typeof item.root === "string" ? renamed.get(item.root) : undefined
    if (list) return { ...item, root: list.sha256, bytes: list.bytes }
    return Object.fromEntries(Object.entries(item).map(([key, field]) => [key, typeof field === "string" && (key === "path" || key === "displayPath") ? toHome(field) : value(field)]))
  }

  const rename = (row: SessionContentNodeRow): SessionContentNodeRow => {
    const { node } = row
    if (node.kind === "text") return row
    const here = sessionContentNodeRow(node.kind === "records"
      ? { ...node, records: node.records.map((record) => JSON.stringify(value(JSON.parse(record)))) }
      : { ...node, children: node.children.map((child) => renamed.get(child.sha256) ?? child) })
    if (here.row.sha256 !== row.sha256) renamed.set(row.sha256, here.link)
    return here.row
  }

  return { nodes: (rows) => rows.map(rename), value, evidence: (item) => Schema.decodeUnknownSync(MutationEvidenceSchema)(value(item)) }
}

/** The evidence of a machine whose paths are the paths of this computer. */
export const SAME_PATHS: EvidencePaths = { nodes: (rows) => rows, value: (value) => value, evidence: (value) => value }
