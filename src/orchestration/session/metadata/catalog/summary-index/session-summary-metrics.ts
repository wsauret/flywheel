import type { Database } from "bun:sqlite"

// Each key is one displayed group, not one request. Counts of missing values
// (rather than flags) let later measurements and corrections undo a gap.
const COLUMNS = [
  "agents", "damaged", "partial", "attempts", "unmeasuredAttempts", "partialAttempts", "missingCache", "missingPrice",
  "input", "output", "cacheRead", "cacheWrite", "reasoning", "billed", "included",
  "calls", "errors", "blocked", "cancelled", "interrupted", "stopped",
  "outputTokens", "durationMs", "measuredRequests", "unmeasuredRequests", "measuredBlocks", "excludedBlocks", "incomplete",
] as const

type Counters = { [column in typeof COLUMNS[number]]: number }
interface Group {
  readonly family: "membership" | "model" | "purpose" | "turn" | "tool" | "generation" | "damage"
  readonly name?: string
  readonly effort?: string | null
}
export type SummaryMetric = Group & Partial<Counters>
export type SummaryRow = Required<Group> & Counters & { readonly below: number }

const fields = COLUMNS.join(", ")
const increment = `on conflict do update set ${COLUMNS.map((key) => `${key} = ${key} + excluded.${key}`).join(", ")}`
const insert = `insert into session_summary_metric values (?, ?, ?, ?, ?, ${COLUMNS.map(() => "?").join(", ")}) ${increment}`

/** Replaces derived counts and only the call and request evidence needed to revise them. */
export function createSummaryMetrics(db: Database): void {
  db.exec(`
    drop table if exists session_summary_prior;
    drop table if exists session_summary_prior_metric;
    drop table if exists session_summary_metric;
    drop table if exists session_summary_evidence;
    create table session_summary_metric (
      session_id text not null, below integer not null, family text not null, name text not null, effort text not null,
      ${COLUMNS.map((key) => `${key} numeric not null`).join(", ")},
      primary key (session_id, below, family, name, effort)
    ) without rowid;
    create table session_summary_evidence (
      session_id text not null, family text not null, id text not null, evidence text not null,
      primary key (session_id, family, id)
    ) without rowid;
  `)
}

/** Checks the columns that replay and detail reads require. Throws for a damaged schema. */
export function checkSummaryMetrics(db: Database): void {
  db.query(`select session_id, below, family, name, effort, ${fields} from session_summary_metric limit 0`).get()
  db.query("select session_id, family, id, evidence from session_summary_evidence limit 0").get()
}

/** Applies one changed group's contribution to the session and its distinct ancestors. */
export function addSummaryMetric(db: Database, sessionId: string, ancestors: readonly string[], metric: SummaryMetric, sign = 1): void {
  const values = COLUMNS.map((key) => sign * (metric[key] ?? 0))
  const statement = db.query(insert)
  const { family, name = "", effort } = metric
  statement.run(sessionId, 0, family, name, effort ?? "", ...values)
  for (const parent of ancestors) statement.run(parent, 1, family, name, effort ?? "", ...values)
}

/** A newly linked subtree contributes its already folded groups once. */
export function addSubtreeMetrics(db: Database, parent: string, child: string): void {
  db.query(`insert into session_summary_metric
    select ?, 1, family, name, effort, ${fields} from session_summary_metric where session_id = ?
    ${increment}`).run(parent, child)
}

/** A second path can overlap the first. Sum only direct rows of distinct members. */
export function replaceDescendantMetrics(db: Database, parent: string, descendants: readonly string[]): void {
  db.query("delete from session_summary_metric where session_id = ? and below = 1").run(parent)
  db.query(`insert into session_summary_metric
    select ?, 1, family, name, effort, ${COLUMNS.map((key) => `sum(${key})`).join(", ")}
    from session_summary_metric where below = 0 and session_id <> ? and session_id in (select value from json_each(?))
    group by family, name, effort`).run(parent, parent, JSON.stringify(descendants))
}

const changes = ["insert on session_summary_metric", "delete on session_summary_metric", "insert on session_summary_kind"]

/** A catch-up can split one committed batch across pages and workers. Keep
 *  the prior groups of each changed session once, until the final page.
 *  An upsert runs the before-insert trigger even when it updates a row. */
export function holdSummaryMetrics(db: Database): void {
  db.exec(`
    create table session_summary_prior (session_id text primary key, kind text);
    create table session_summary_prior_metric as select * from session_summary_metric where 0;
    create index prior_by_session on session_summary_prior_metric(session_id);
    ${changes.map((operation, i) => {
      const id = operation.startsWith("delete") ? "old.session_id" : "new.session_id"
      return `create trigger hold_summary_${i} before ${operation}
        when not exists(select 1 from session_summary_prior where session_id = ${id})
        begin
          insert into session_summary_prior values (${id}, (select kind from session_summary_kind where session_id = ${id}));
          insert into session_summary_prior_metric select * from session_summary_metric where session_id = ${id};
        end;`
    }).join("\n")}
  `)
}

/** Publish the completed groups in the same transaction as the watermark. */
export function releaseSummaryMetrics(db: Database): void {
  db.exec(`
    ${changes.map((_, i) => `drop trigger hold_summary_${i};`).join("\n")}
    drop table session_summary_prior;
    drop table session_summary_prior_metric;
  `)
}

/** The token split of measured attempts and cumulative turn reconciliations.
 *  The scoped fold needs neither tool nor generation history to state it. */
export function readSummaryTokens(db: Database, sessionId: string, prior = false) {
  const row = db.query<Pick<Counters, "input" | "output" | "cacheRead" | "cacheWrite" | "reasoning">, [string]>(`
    select coalesce(sum(input),0) input, coalesce(sum(output),0) output, coalesce(sum(cacheRead),0) cacheRead,
      coalesce(sum(cacheWrite),0) cacheWrite, coalesce(sum(reasoning),0) reasoning
    from ${prior ? "session_summary_prior_metric" : "session_summary_metric"} where session_id = ? and family in ('model', 'turn')`).get(sessionId)
  if (!row) throw new Error("Session tokens could not be read")
  return { ...row, total: row.input + row.output }
}

/** Reads only the selected session's groups, irrespective of the size of its subtree. */
export function readSummaryMetrics(db: Database, sessionId: string, prior = false): SummaryRow[] {
  return db.query<SummaryRow, [string]>(`select below, family, name, nullif(effort, '') effort, ${fields}
    from ${prior ? "session_summary_prior_metric" : "session_summary_metric"} where session_id = ?`).all(sessionId)
}
