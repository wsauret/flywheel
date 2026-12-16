import type { Database } from "bun:sqlite"
import { deserialize, serialize } from "bun:jsc"
import { decodeHolderFields, processHolders } from "../../process/process-holder.js"
import { runInTaskTurn, yieldToNextTask } from "../../process/task-scheduling.js"

/** Drops the page tables, for a cache file of another format. */
export function resetPageStore(db: Database): void {
  db.exec("drop table if exists page_block; drop table if exists page_root; drop table if exists page_bytes; drop table if exists page_holder")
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
 *  A pin names its process by the `pid` of its row and, when that process
 *  could read its own identity, by the `page_holder` row of its owner, in the
 *  version 1 holder fields of `process-holder.ts` (ARCH-SUBSTRATE-040). The
 *  identity has a table of its own because earlier builds insert root rows by
 *  position, so a new column of `page_root` would fail every write of theirs.
 *  An earlier build reads no `page_holder` and reaps a pin by its pid alone. */
export function preparePageStore(db: Database): void {
  // Keep the bodies in an ordinary table. In a WITHOUT ROWID index, SQLite
  // spills even modest bodies to overflow pages that each lookup must read.
  db.exec(`
    create table if not exists page_block (
      hash text primary key, body blob not null, links text not null, refs integer not null default 0
    );
    create index if not exists page_unlinked on page_block(refs) where refs = 0;
    create table if not exists page_root (
      owner text not null, slot text not null, pid integer not null, hash text not null,
      cursor integer not null, written integer not null, primary key (owner, slot)
    ) without rowid;
    create index if not exists page_head_age on page_root(written) where owner = '';
    create table if not exists page_holder (
      owner text primary key, v integer not null, start text not null, boot text
    ) without rowid;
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
  // An earlier build reaps the pins of a gone process and leaves its holder.
  db.exec("delete from page_holder where owner not in (select owner from page_root where owner <> '')")
  // A process that exited without closing its cache leaves its pins. Only a
  // holder proven gone frees them: a pid that another process now holds
  // frees them only when the owner recorded an identity.
  const owners = db.query<{ owner: string; pid: number; v: number | null; start: string | null; boot: string | null }, []>(`
    select pins.owner, pins.pid, holder.v, holder.start, holder.boot
    from (select distinct owner, pid from page_root where owner <> '') pins left join page_holder holder using (owner)`).all()
  for (const { owner, pid, v, start, boot } of owners) {
    const holder = decodeHolderFields(pid, { v: v ?? undefined, start: start ?? undefined, boot: boot ?? undefined })
    if (processHolders.state(holder).kind !== "gone") continue
    db.query("delete from page_root where owner = ?").run(owner)
    db.query("delete from page_holder where owner = ?").run(owner)
  }
}

/** Writes the blocks of one save. */
export interface PageWriter {
  /** True once the root of this save is published. Until then, another save
   *  must write the blocks of this one again. */
  readonly committed: boolean
  /** Stores `block` with links to the blocks it names and returns its hash. */
  put<B extends object>(block: B, links: readonly string[]): string
}

/** The blocks of a root, written slice by slice. It returns the root's hash. */
export type PageBuild = (writer: PageWriter) => Generator<void, string>

/** One versioned page tree in one placement. */
export interface PageSlot {
  /** The role, key, version, and scope that name the slot. */
  readonly identity: string
  /** The published root, pinned until this slot is collected or the cache
   *  closes, or undefined on a miss or a failure of the file. */
  load<T>(): T | undefined
  /** One block of the pinned tree. A missing or damaged block, or a closed
   *  cache, throws after it unpublishes the root and stops every later save
   *  of this slot. */
  read<T>(hash: string): T
  /** Unpublishes the root that this slot loaded, for `reason`. */
  discard(reason: string): void
  /** Publishes the root that `prepare` builds after the quiet period, unless
   *  a later save asks first. `prepare` runs once the save starts and
   *  returns the reason when the fold may not be saved. A root never
   *  replaces a published root of a later `cursor`. */
  save(cursor: number, prepare: () => Promise<PageBuild | string>): void
}

/** Blocks freed or roots evicted in one step: a write never frees a whole tree at once. */
const COLLECT_BLOCKS = 64
/** Blocks written in one transaction. */
const BATCH_BLOCKS = 16

interface PageStoreOptions {
  readonly database: () => Database | undefined
  /** A fresh coalescing request of the cache's quiet policy. */
  readonly quietRequest: () => (save: () => void) => void
  readonly maxBytes: number
  readonly onPageSave?: (key: string) => void
  readonly onPageIO?: (operation: "read" | "write", bytes: number) => void
  readonly failure: (operation: string, error: unknown) => void
  readonly decide: (decision: "stale" | "not saved", role: string, key: string, reason: string) => void
}

function collect(db: Database, maxBytes: number): void {
  const freed = db.query("delete from page_block where hash in (select hash from page_block where refs = 0 limit ?)").run(COLLECT_BLOCKS)
  if (freed.changes > 0) return
  if (db.query("select 1 from page_bytes where bytes > ?").get(maxBytes)) {
    db.exec("delete from page_root where owner = '' and slot = (select slot from page_root where owner = '' order by written limit 1)")
  }
}

/** The page slots of one open cache file. */
export function createPageStore(options: PageStoreOptions) {
  const { database, failure } = options
  const owner = crypto.randomUUID()
  // A slot's pins live as long as any page or collection that can still read
  // through it, which the registry's eviction of a projection does not end.
  const unpin = (pins: string): void => {
    try {
      database()?.query("delete from page_root where owner = ? and slot >= ? and slot < ?").run(owner, pins, `${pins};`)
    } catch (error) { failure("release pages", error) }
  }
  const collected = new FinalizationRegistry<string>(unpin)

  function slot(role: string, key: string, version: number, scope: string): PageSlot {
    const identity = JSON.stringify([role, key, version, scope])
    const pins = crypto.randomUUID()
    const request = options.quietRequest()
    let published: string | undefined
    let failed = false
    let pending: (() => Promise<void>) | undefined
    let running = false

    // The holder row comes with each pin in one transaction, so a reap of
    // holders without pins never leaves a pin of this cache unnamed.
    const pin = (db: Database, name: string, hash: string): void => {
      const holder = processHolders.own()
      if (holder) db.query("insert or ignore into page_holder values (?, ?, ?, ?)").run(owner, holder.v, holder.start, holder.boot ?? null)
      db.query("insert or ignore into page_root values (?, ?, ?, ?, 0, 0)").run(owner, name, process.pid, hash)
    }

    function block<T>(hash: string): T {
      const row = database()?.query<{ body: Uint8Array }, [string]>("select body from page_block where hash = ?").get(hash)
      if (!row) throw new Error("a projection page is missing")
      if (Bun.SHA256.hash(row.body, "hex") !== hash) throw new Error("a projection page is damaged")
      options.onPageIO?.("read", row.body.byteLength)
      // SAFETY: the bytes match the hash that a root of this slot named, and
      // the slot identity names the version of the code that wrote them.
      // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: authenticated bytes of a block that this slot's version wrote
      return deserialize(row.body) as T
    }

    function discard(reason: string): void {
      if (!published) return
      options.decide("stale", role, key, reason)
      try {
        database()?.query("delete from page_root where owner = '' and slot = ? and hash = ?").run(identity, published)
      } catch (error) { failure("discard pages", error) }
    }

    function load<T>(): T | undefined {
      const db = database()
      if (!db) return undefined
      try {
        published = db.transaction(() => {
          const head = db.query<{ hash: string }, [string]>("select hash from page_root where owner = '' and slot = ?").get(identity)
          if (head) pin(db, pins, head.hash)
          return head?.hash
        })()
        return published ? block<T>(published) : undefined
      } catch (error) {
        failure("load pages", error)
        discard("unreadable")
        return undefined
      }
    }

    async function write(cursor: number, prepare: () => Promise<PageBuild | string>): Promise<void> {
      if (failed) return
      const build = await prepare()
      if (typeof build === "string") {
        options.decide("not saved", role, key, build)
        return
      }
      const db = database()
      if (!db || failed) return
      const frontier = `${pins}:frontier:`
      // Blocks of this save that no written block links yet. Between two
      // batches another process may collect, so they are pinned at the end
      // of each batch; inside one batch nothing else writes.
      const unlinked = new Set<string>()
      const pinned = new Set<string>()
      let committed = false
      const writer: PageWriter = {
        get committed() { return committed },
        put(value, links) {
          const body = serialize(value, { binaryType: "nodebuffer" })
          const hash = Bun.SHA256.hash(body, "hex")
          options.onPageIO?.("write", body.byteLength)
          // A damaged block of the same hash is repaired in place.
          db.query(`insert into page_block (hash, body, links) values (?, ?, ?)
            on conflict (hash) do update set body = excluded.body where body <> excluded.body`).run(hash, body, JSON.stringify(links))
          unlinked.add(hash)
          for (const link of links) {
            unlinked.delete(link)
            if (pinned.delete(link)) db.query("delete from page_root where owner = ? and slot = ?").run(owner, frontier + link)
          }
          return hash
        },
      }
      const work = build(writer)
      const step = db.transaction((): { readonly root: string } | undefined => {
        let root: string | undefined
        for (let written = 0; written < BATCH_BLOCKS && root === undefined; written += 1) {
          const result = work.next()
          if (result.done === true) root = result.value
        }
        // The root stays unlinked until the publishing transaction.
        for (const hash of unlinked) {
          if (pinned.has(hash)) continue
          pin(db, frontier + hash, hash)
          pinned.add(hash)
        }
        if (root !== undefined) return { root }
        collect(db, options.maxBytes)
        return undefined
      })
      const writable = (): boolean => database() !== undefined && !failed
      // A save is background work beside reads that a person waits for, so
      // it takes one batch for each host turn, never a whole shared slice.
      async function batches(): Promise<string | undefined> {
        while (writable()) {
          const written = await runInTaskTurn("projection-pages", step)
          if (written) return written.root
          await yieldToNextTask()
        }
        return undefined
      }
      try {
        const root = await batches()
        if (!root || !database() || failed) return
        committed = db.transaction(() => {
          if (db.query("select 1 from page_root where owner = '' and slot = ? and cursor > ?").get(identity, cursor)) return false
          db.query("delete from page_root where (owner = '' and slot = ?) or (owner = ? and slot = ?)").run(identity, owner, `${pins}:saved`)
          db.query("insert into page_root values ('', ?, 0, ?, ?, ?)").run(identity, root, cursor, Date.now())
          // The next save links the blocks of this one, which must outlive
          // the head that another process may replace or evict.
          pin(db, `${pins}:saved`, root)
          return true
        })()
        if (committed) {
          published = root
          options.onPageSave?.(key)
        } else {
          options.decide("not saved", role, key, "behind")
        }
      } finally {
        if (database()) {
          db.transaction(() => {
            db.query("delete from page_root where owner = ? and slot >= ? and slot < ?").run(owner, frontier, `${pins}:frontier;`)
            collect(db, options.maxBytes)
          })()
        }
      }
    }

    async function drain(): Promise<void> {
      if (running) return
      running = true
      try {
        while (pending) {
          const save = pending
          pending = undefined
          try {
            await save()
          } catch (error) { failure("save pages", error) }
        }
      } finally { running = false }
    }

    const pageSlot: PageSlot = {
      identity,
      load,
      discard,
      read<T>(hash: string): T {
        try {
          return block<T>(hash)
        } catch (error) {
          failed = true
          discard("unreadable")
          throw error
        }
      },
      save(cursor, prepare) {
        request(() => {
          pending = () => write(cursor, prepare)
          void drain()
        })
      },
    }
    collected.register(pageSlot, pins)
    return pageSlot
  }

  return {
    slot,
    /** Drops every pin of this cache. */
    close(db: Database): void {
      try {
        db.query("delete from page_root where owner = ?").run(owner)
        db.query("delete from page_holder where owner = ?").run(owner)
      } catch (error) { failure("close pages", error) }
    },
  }
}
