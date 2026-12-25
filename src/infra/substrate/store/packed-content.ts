import type { Database } from "bun:sqlite"

/* How the store holds the text of one session content (ARCH-SUBSTRATE-063):
 * as SQLite TEXT, the exact text, or as BLOB, one self-contained zstd frame of
 * its UTF-8. The storage class alone tells the two apart. This release writes
 * the text only. A later release can write frames, and only in a store of
 * state generation 3, which a build without this reader refuses. Every stored
 * content is read here, and no statement looks inside one. Outside this file a
 * content is its text: every hash, size, preview, and budget states text
 * bytes. */

/** The value of a `content` column. */
type StoredContent = string | Uint8Array

/** The text of a stored content. A frame that does not restore reads as the
 *  empty text. No reference names that text, so each reader finds the damage
 *  where it finds a damaged plain row: at its check of the hash. */
function unpackContent(stored: StoredContent): string {
  if (typeof stored === "string") return stored
  try {
    return Bun.zstdDecompressSync(stored).toString()
  } catch {
    return ""
  }
}

/** One content row as its readers receive it. */
interface ContentRow {
  readonly text: string
  /** The UTF-8 size of the text, as its writer stored it. */
  readonly bytes: number
  /** Whether the row is a content node, not ordinary tool text. */
  readonly node: boolean
}

/** Reads content rows of `db` by session and hash. It proves no hash: that is
 *  the work of the seam that uses the text. */
export function contentReader(db: Database): (sessionId: string, sha256: string) => ContentRow | null {
  return (sessionId, sha256) => {
    const row = db.query<{ content: StoredContent; bytes: number; node: number }, [string, string]>(
      "select content, bytes, session_content_node as node from tool_content where session_id = ? and sha256 = ?",
    ).get(sessionId, sha256)
    return row && { text: unpackContent(row.content), bytes: row.bytes, node: row.node === 1 }
  }
}
