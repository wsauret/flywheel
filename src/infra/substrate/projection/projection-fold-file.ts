import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { decodeHolderFields, processHolders } from "../../process/process-holder.js"
import { admitPrivateDatabaseFiles, ensurePrivateFile } from "../../platform/files/private-path.js"
import { applySqliteDurabilityPragmas } from "../../platform/files/sqlite-durability.js"
import type { FoldAnchor } from "../store/event-store-types.js"

/** The layout of the file. A file of another layout is emptied when it opens,
 *  so no entry is ever decoded by code that did not write its layout. */
const FOLD_CACHE_FORMAT = 3
/** The file keeps at most this many state bytes; a write drops the entries
 *  written longest ago past it. */
const MAX_CACHE_BYTES = 256 * 1024 * 1024
/** Blocks freed or roots evicted in one step: a write never frees a whole tree at once. */
const COLLECT_BLOCKS = 64

/** One persisted fold, not yet proven current. */
export interface CachedFold {
  readonly position: number
  readonly readPosition: number
  readonly anchor: FoldAnchor | null
  readonly generation: number
  readonly bytes: Uint8Array
}

/** The entry of one projection in one placement, for one code identity or
 *  format version. */
interface FoldKey { readonly role: string; readonly key: string; readonly code: string }

export interface PageBlock { readonly hash: string; readonly body: Uint8Array; readonly links: readonly string[] }

/** One batch of a save. The blocks of a save name each other children first,
 *  so between two batches only `frontier` has no block or root that links to
 *  it. The last batch publishes the root. */
export interface PageBatch {
  readonly slot: string
  readonly pins: string
  readonly blocks: readonly PageBlock[]
  readonly frontier: readonly string[]
  readonly publish?: { readonly root: string; readonly cursor: number }
}

/** The reads of the cache file, over a connection that never writes, never
 *  waits for a writer, and never runs a checkpoint. */
export interface FoldCacheReader {
  fold(at: FoldKey): CachedFold | undefined
  /** True when the code identity of `at` recorded its state as uncacheable. */
  refused(at: FoldKey): boolean
  /** The published root of `slot` with its block. */
  head(slot: string): { readonly hash: string; readonly body: Uint8Array | null } | undefined
  block(hash: string): Uint8Array | undefined
  close(): void
}

/** The writes of the cache file. Each one is a transaction, can wait for the
 *  disk, and throws when the file refuses it. */
export interface FoldCacheFile {
  /** Opens the file now, instead of at the first other operation. */
  open(): void
  /** False when the stored fold of the same code identity folded further. */
  saveFold(at: FoldKey, fold: CachedFold): boolean
  discardFold(at: FoldKey, readPosition: number): void
  refuseFold(at: FoldKey): void
  /** Pins the root that a reader found, so that its tree outlives the head
   *  of its slot. False when the root was already collected, so that no
   *  later save may link to its blocks. */
  pinPages(pins: string, root: string): boolean
  /** True once this batch published its root, which never replaces a root of a later cursor. */
  savePages(batch: PageBatch): boolean
  discardPages(slot: string, root: string): void
  /** Frees every block that only `pins` kept. */
  releasePages(pins: string): void
  /** Frees every block that only this cache kept. */
  releaseAllPages(): void
  close(): void
}

/** The page tables of the fold cache file. Blocks are immutable and named by
 *  the SHA-256 of their bytes, and `refs` counts the blocks and roots that
 *  link to each one, which triggers keep current. A root row with an empty
 *  owner is the published head of one slot. Any other root row is a pin of
 *  one open cache: the root that a projection adopted, its last published
 *  save, and the frontier of a save in progress. A pinned block is never
 *  collected, so a lazy read finds the block that its root named also after
 *  another process published or evicted that slot's head.
 *
 *  A pin names its process by its `pid` and, when that process could read its
 *  own identity, by the version 1 holder fields of `process-holder.ts` in `v`,
 *  `start`, and `boot` (ARCH-SUBSTRATE-040). */
function preparePageTables(db: Database): void {
  // Keep the bodies in an ordinary table. In a WITHOUT ROWID index, SQLite
  // spills even modest bodies to overflow pages that each lookup must read.
  db.exec(`
    create table if not exists page_block (
      hash text primary key, body blob not null, links text not null, refs integer not null default 0
    );
    create index if not exists page_unlinked on page_block(refs) where refs = 0;
    create table if not exists page_root (
      owner text not null, slot text not null, pid integer not null, hash text not null,
      cursor integer not null, written integer not null,
      v integer, start text, boot text, primary key (owner, slot)
    ) without rowid;
    create index if not exists page_head_age on page_root(written) where owner = '';
    create table if not exists page_bytes (id integer primary key, bytes integer not null);
    insert or ignore into page_bytes values (1, 0);
    create trigger if not exists page_block_added after insert on page_block begin
      update page_bytes set bytes = bytes + length(new.body);
      update page_block set refs = refs + 1 where hash in (select value from json_each(new.links));
    end;
    create trigger if not exists page_block_removed after delete on page_block begin
      update page_bytes set bytes = bytes - length(old.body);
      update page_block set refs = refs - 1 where hash in (select value from json_each(old.links));
    end;
    create trigger if not exists page_root_added after insert on page_root begin
      update page_block set refs = refs + 1 where hash = new.hash;
    end;
    create trigger if not exists page_root_removed after delete on page_root begin
      update page_block set refs = refs - 1 where hash = old.hash;
    end;
  `)
  // A process that exited without closing its cache leaves its pins. Only a
  // holder proven gone frees them: a pid that another process now holds
  // frees them only when the owner recorded an identity.
  const owners = db.query<{ owner: string; pid: number; v: number | null; start: string | null; boot: string | null }, []>(
    "select distinct owner, pid, v, start, boot from page_root where owner <> ''").all()
  for (const { owner, pid, v, start, boot } of owners) {
    const holder = decodeHolderFields(pid, { v: v ?? undefined, start: start ?? undefined, boot: boot ?? undefined })
    if (processHolders.state(holder).kind === "gone") db.query("delete from page_root where owner = ?").run(owner)
  }
}

function openDatabase(path: string, busyTimeoutMs: number): Database {
  // Private before the first open, as every database of the workspace is.
  admitPrivateDatabaseFiles(path)
  ensurePrivateFile(path)
  const db = new Database(path)
  try {
    applySqliteDurabilityPragmas(db, busyTimeoutMs)
    // A write transaction from its start, because no busy timeout covers the
    // upgrade of a read to a write. Of two processes that open a file of
    // another layout at once, the second finds the layout current.
    db.transaction(() => {
      if (db.query<{ user_version: number }, []>("pragma user_version").get()?.user_version !== FOLD_CACHE_FORMAT) {
        db.exec(`drop table if exists fold; drop table if exists uncacheable; pragma user_version = ${FOLD_CACHE_FORMAT}`)
        db.exec("drop table if exists page_block; drop table if exists page_root; drop table if exists page_bytes")
      }
      db.exec(`create table if not exists fold (
        role text not null, key text not null, code text not null,
        position integer not null, read_position integer not null,
        anchor_position integer, anchor_id text, generation integer not null,
        written_at integer not null, state blob not null,
        primary key (role, key)
      ) without rowid`)
      db.exec(`create table if not exists uncacheable (
        role text not null, key text not null, code text not null,
        primary key (role, key)
      ) without rowid`)
      preparePageTables(db)
    }).immediate()
  } catch (error) {
    db.close()
    throw error
  }
  return db
}

/** Opens the cache file at `path` for reads, or returns undefined while no
 *  writer has prepared a file of this layout there. */
export function openFoldCacheReader(path: string): FoldCacheReader | undefined {
  if (!existsSync(path)) return undefined
  admitPrivateDatabaseFiles(path)
  const db = new Database(path, { readonly: true })
  try {
    if (db.query<{ user_version: number }, []>("pragma user_version").get()?.user_version !== FOLD_CACHE_FORMAT) {
      db.close()
      return undefined
    }
  } catch (error) {
    db.close()
    throw error
  }
  return {
    fold({ role, key, code }) {
      const row = db.query<{
        position: number; read_position: number; anchor_position: number | null; anchor_id: string | null; generation: number; state: Uint8Array
      }, [string, string, string]>("select position, read_position, anchor_position, anchor_id, generation, state from fold where role = ? and key = ? and code = ?").get(role, key, code)
      return row ? {
        position: row.position,
        readPosition: row.read_position,
        anchor: row.anchor_position === null || row.anchor_id === null ? null : { position: row.anchor_position, id: row.anchor_id },
        generation: row.generation,
        bytes: row.state,
      } : undefined
    },
    refused: ({ role, key, code }) => db.query("select 1 from uncacheable where role = ? and key = ? and code = ?").get(role, key, code) !== null,
    head: (slot) => db.query<{ hash: string; body: Uint8Array | null }, [string]>(
      "select page_root.hash, body from page_root left join page_block on page_block.hash = page_root.hash where owner = '' and slot = ?").get(slot) ?? undefined,
    block: (hash) => db.query<{ body: Uint8Array }, [string]>("select body from page_block where hash = ?").get(hash)?.body,
    close: () => { db.close() },
  }
}

export interface FoldCacheFileInit {
  readonly path: string
  /** Names the pins of one cache, which outlive the thread that wrote them until that cache or its process ends. */
  readonly owner: string
  /** The longest wait of one operation for another process's lock. */
  readonly busyTimeoutMs: number
}

/** The cache file at `path`, opened by its first operation. */
export function createFoldCacheFile({ path, owner, busyTimeoutMs }: FoldCacheFileInit): FoldCacheFile {
  let opened: Database | undefined
  let closed = false
  const database = (): Database => {
    if (closed) throw new Error("the projection fold cache is closed")
    opened ??= openDatabase(path, busyTimeoutMs)
    return opened
  }

  function pin(name: string, hash: string): void {
    const holder = processHolders.own()
    database().query("insert or ignore into page_root values (?, ?, ?, ?, 0, 0, ?, ?, ?)")
      .run(owner, name, process.pid, hash, holder?.v ?? null, holder?.start ?? null, holder?.boot ?? null)
  }
  function collect(): void {
    if (database().query("delete from page_block where hash in (select hash from page_block where refs = 0 limit ?)").run(COLLECT_BLOCKS).changes > 0) return
    if (database().query("select 1 from page_bytes where bytes > ?").get(MAX_CACHE_BYTES)) {
      database().exec("delete from page_root where owner = '' and slot = (select slot from page_root where owner = '' order by written limit 1)")
    }
  }
  function publish(slot: string, pins: string, root: string, cursor: number): boolean {
    if (database().query("select 1 from page_root where owner = '' and slot = ? and cursor > ?").get(slot, cursor)) return false
    database().query("delete from page_root where (owner = '' and slot = ?) or (owner = ? and slot = ?)").run(slot, owner, `${pins}:saved`)
    database().query("insert into page_root values ('', ?, 0, ?, ?, ?, null, null, null)").run(slot, root, cursor, Date.now())
    // The next save links the blocks of this one, which must outlive the
    // head that another process may replace or evict.
    pin(`${pins}:saved`, root)
    return true
  }

  return {
    open: () => { database() },
    saveFold: ({ role, key, code }, fold) => database().transaction(() => {
      const { changes } = database().query(`insert into fold (role, key, code, position, read_position, anchor_position, anchor_id, generation, written_at, state)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        on conflict (role, key) do update set code = excluded.code, position = excluded.position, read_position = excluded.read_position,
          anchor_position = excluded.anchor_position, anchor_id = excluded.anchor_id, generation = excluded.generation,
          written_at = excluded.written_at, state = excluded.state
        where fold.code <> excluded.code or fold.read_position < excluded.read_position`)
        .run(role, key, code, fold.position, fold.readPosition, fold.anchor?.position ?? null, fold.anchor?.id ?? null, fold.generation, Date.now(), fold.bytes)
      if (changes > 0) evictFoldsPastCap(database())
      return changes > 0
    }).immediate(),
    discardFold({ role, key }, readPosition) {
      database().query("delete from fold where role = ? and key = ? and read_position = ?").run(role, key, readPosition)
    },
    refuseFold({ role, key, code }) {
      database().query("insert into uncacheable (role, key, code) values (?, ?, ?) on conflict (role, key) do update set code = excluded.code").run(role, key, code)
    },
    pinPages: (pins, root) => database().transaction(() => {
      if (database().query("select 1 from page_block where hash = ?").get(root) === null) return false
      pin(pins, root)
      return true
    }).immediate(),
    savePages: ({ slot, pins, blocks, frontier, publish: publication }) => database().transaction(() => {
      // A damaged block of the same hash is repaired in place.
      const insert = database().query(`insert into page_block (hash, body, links) values (?, ?, ?)
        on conflict (hash) do update set body = excluded.body where body <> excluded.body`)
      for (const { hash, body, links } of blocks) insert.run(hash, body, JSON.stringify(links))
      const published = publication !== undefined && publish(slot, pins, publication.root, publication.cursor)
      // Another process may collect between two batches, so the blocks that
      // nothing links yet are pinned; inside a batch nothing else writes.
      const prefix = `${pins}:frontier:`
      for (const hash of frontier) pin(prefix + hash, hash)
      database().query("delete from page_root where owner = ? and slot >= ? and slot < ? and hash not in (select value from json_each(?))")
        .run(owner, prefix, `${pins}:frontier;`, JSON.stringify(frontier))
      collect()
      return published
    }).immediate(),
    discardPages(slot, root) {
      database().query("delete from page_root where owner = '' and slot = ? and hash = ?").run(slot, root)
    },
    releasePages(pins) {
      database().query("delete from page_root where owner = ? and slot >= ? and slot < ?").run(owner, pins, `${pins};`)
    },
    releaseAllPages() {
      database().query("delete from page_root where owner = ?").run(owner)
    },
    close() {
      closed = true
      opened?.close()
      opened = undefined
    },
  }
}

function evictFoldsPastCap(db: Database): void {
  let total = 0
  for (const row of db.query<{ role: string; key: string; bytes: number }, []>("select role, key, length(state) as bytes from fold order by written_at desc").all()) {
    total += row.bytes
    if (total > MAX_CACHE_BYTES) db.query("delete from fold where role = ? and key = ?").run(row.role, row.key)
  }
}
