import { Database } from "bun:sqlite"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

const MIGRATIONS = join(import.meta.dir, "..", "migrations")

export function openDatabase(path = ":memory:"): Database {
  const db = new Database(path)
  db.run("PRAGMA foreign_keys = ON")
  for (const file of readdirSync(MIGRATIONS).sort()) db.run(readFileSync(join(MIGRATIONS, file), "utf8"))
  return db
}
