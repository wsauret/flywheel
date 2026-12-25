import type { Database, SQLQueryBindings } from "bun:sqlite"

/** Counts the work of each statement that `db.query` returns from now on, also one that is first prepared later:
 *  every execution, and every row that `all` or `iterate` returns, because one execution can read every hold.
 *  The counters sit on the objects of this database. A spy on the prototype counts nothing when an earlier test
 *  file already ran a statement in the same process. */
export function countStatementWork(db: Database) {
  const work = { total: 0 }
  const watched = new Set<unknown>()
  const query = db.query.bind(db)
  db.query = <Row, Params extends SQLQueryBindings | SQLQueryBindings[]>(sql: string) => {
    const statement = query<Row, Params>(sql)
    // The database returns the same object each time for the same text.
    if (watched.has(statement)) return statement
    watched.add(statement)
    const { get, run, all, iterate } = statement
    statement.get = (...params) => {
      work.total += 1
      return get.apply(statement, params)
    }
    statement.run = (...params) => {
      work.total += 1
      return run.apply(statement, params)
    }
    statement.all = (...params) => {
      const rows = all.apply(statement, params)
      work.total += 1 + rows.length
      return rows
    }
    statement.iterate = function* (...params) {
      work.total += 1
      for (const row of iterate.apply(statement, params)) {
        work.total += 1
        yield row
      }
    }
    return statement
  }
  return work
}
