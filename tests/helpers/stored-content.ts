import type { Database } from "bun:sqlite"

/** One frame of `text`, as a release that compresses stored content writes it. */
const frameOf = (text: string): Uint8Array => Bun.zstdCompressSync(text, { level: 3 })

/** Stores each plain content of `db` as a frame. No code in `src/` writes one (ARCH-SUBSTRATE-063). */
export function storeFrames(db: Database): void {
  const update = db.query("update tool_content set content = ?2 where rowid = ?1")
  for (const { row, content } of db.query<{ row: number; content: string }, []>("select rowid as row, content from tool_content where typeof(content) = 'text'").all()) update.run(row, frameOf(content))
}

/** Each content row with its form, in the order in which the rows were stored. */
export const contentForms = (db: Database) => db.query<{ sha256: string; form: string }, []>("select sha256, typeof(content) as form from tool_content order by rowid").all()

/** What damage can leave in place of a stored content. No case restores the text of its row. */
export const DAMAGED_CONTENT: readonly (readonly [name: string, content: string | Uint8Array])[] = [
  ["another text", "{broken"],
  ["a frame of another text", frameOf("{broken")],
  ["a frame that does not restore", Uint8Array.of(1, 2, 3)],
]
