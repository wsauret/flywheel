import { Database } from "bun:sqlite"

/** The marker types that can move a child run into or out of execution.
 * The candidate query returns only names. The canonical run fold still
 * decides whether a named session owes repair and reports unreadable facts.
 * A deleted session owes none, and its facts need not read any more. */
export function openChildRunCandidates(dbFile: string): readonly string[] {
  using db = new Database(dbFile, { readonly: true })
  return db.query<{ session_id: string }, []>(`
    select candidate.session_id
    from event as candidate
    where candidate.type in ('child_run.created', 'subagent.resumed')
      and not exists (
        select 1 from event as later
        where later.aggregate_id = candidate.aggregate_id
          and later.position > candidate.position
          and later.type in (
            'child_run.created', 'subagent.resumed', 'subagent.completed',
            'subagent.interrupted', 'subagent.paused', 'subagent.canceled'
          )
      )
      and not exists (
        select 1 from event as ended
        where ended.aggregate_id = candidate.aggregate_id and ended.type = 'session.deleted'
      )
    order by candidate.position
  `).all().map((row) => row.session_id)
}
