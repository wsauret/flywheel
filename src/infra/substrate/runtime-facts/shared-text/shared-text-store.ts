import type { Database } from "bun:sqlite"
import { restoreFactText, type SharedText, type StoredTextFact } from "./shared-text-facts.js"

/* The two tables of text that sessions share (ARCH-SUBSTRATE-055).
 * `shared_content` holds each text once for the project, and
 * `shared_content_use` says which sessions name it. A session names a text once,
 * however many of its facts do, and keeps the name until its erase. */

export function createSharedTextTables(db: Database): void {
  // The names carry the short row id, because a hash would be most of their size.
  db.exec("create table if not exists shared_content (id integer primary key, sha256 text not null unique, content text not null)")
  db.exec("create table if not exists shared_content_use (session_id text not null, content_id integer not null, primary key (session_id, content_id)) without rowid")
  // The erase asks whether another session names a text.
  db.exec("create index if not exists shared_content_use_content_idx on shared_content_use(content_id)")
}

/** Answers a function that stores the texts that one fact of `sessionId` names,
 *  with the session's name on each, in the caller's transaction. Its work
 *  follows those texts. Throws, so that the fact is refused, when the store
 *  holds another text under one of the hashes. */
export function sharedTextWriter(db: Database): (sessionId: string, texts: readonly SharedText[]) => void {
  const insertText = db.query<unknown, [string, string]>("insert into shared_content (sha256, content) values (?1, ?2) on conflict (sha256) do nothing")
  const selectText = db.query<{ id: number; content: string }, [string]>("select id, content from shared_content where sha256 = ?1")
  const insertUse = db.query<unknown, [string, number]>("insert into shared_content_use (session_id, content_id) values (?1, ?2) on conflict do nothing")
  return (sessionId, texts) => {
    for (const { sha256, content } of texts) {
      insertText.run(sha256, content)
      const stored = selectText.get(sha256)
      if (stored?.content !== content) throw new Error(`shared text ${sha256} is not the text that the store holds`)
      insertUse.run(sessionId, stored.id)
    }
  }
}

/** Answers a function that gives each fact, as the store holds it, back in its
 *  inline version (`restoreFactText`). It prepares its statement at the first
 *  text, because a store that no build with these tables opened has neither the
 *  tables nor a fact that names a text. */
export function sharedTextRestorer(db: Database): <Fact extends StoredTextFact>(fact: Fact) => Fact {
  return (fact) => restoreFactText(fact, (sha256) => db.query<{ content: string }, [string]>("select content from shared_content where sha256 = ?1").get(sha256)?.content ?? null)
}

/** Whether `sessionId` names a shared text. */
export function sessionNamesSharedText(db: Database, sessionId: string): boolean {
  return db.query("select 1 from shared_content_use where session_id = ?1 limit 1").get(sessionId) !== null
}

/** Takes one name of `sessionId` away, and the text with its last name. False
 *  when the session names nothing. No fact of the session that names a text may
 *  stay in the store. */
export function releaseOneSharedText(db: Database, sessionId: string): boolean {
  const released = db.query<{ id: number }, [string]>(`
    delete from shared_content_use
    where session_id = ?1 and content_id = (select content_id from shared_content_use where session_id = ?1 limit 1)
    returning content_id as id
  `).get(sessionId)
  if (released === null) return false
  db.query("delete from shared_content where id = ?1 and not exists (select 1 from shared_content_use where content_id = ?1)").run(released.id)
  return true
}
