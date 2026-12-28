import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store";
import { asAsyncEventReadSurface, asAsyncEventWriter, type LocalSqliteEventStore } from "../../../../src/infra/substrate/store/event-store-types";
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths";
import { createSessionMetadataStore } from "../../../../src/orchestration/session/metadata/catalog/session-metadata-store";
import { cleanupTmpRoot, makeTmpDir, minimalSession } from "./_session-persistence-fixtures";
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js";

const ownedStores: LocalSqliteEventStore[] = [];

afterEach(() => {
  for (const store of ownedStores.splice(0)) store.close();
  cleanupTmpRoot();
});

function makeStore(baseDir: string): ReturnType<typeof createSessionMetadataStore> {
  const eventStore = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)));
  ownedStores.push(eventStore);
  return createSessionMetadataStore({ reader: asAsyncEventReadSurface(eventStore), writer: asAsyncEventWriter(eventStore) });
}

describe("SessionMetadataStore.list", () => {
  it("lists each stored id with its own label and lifecycle state, ignoring orphan artifacts", async () => {
    const baseDir = makeTmpDir();
    const store = makeStore(baseDir);

    const id1 = await store.create(minimalSession({ label: "plan-A.md" }));
    const id2 = await store.create(minimalSession({ label: "plan-B.md", lifecycleState: "inactive" }));
    const sessionsDir = path.join(baseDir, ".flywheel", "sessions");
    fs.mkdirSync(path.join(sessionsDir, "orphan", "handoffs"), { recursive: true });
    fs.writeFileSync(path.join(sessionsDir, "orphan", "session.log"), "orphan log");

    const result = await store.list();
    expect(result.errors).toEqual([]);
    expect(result.entries.map(({ id, data }) => [id, data.label, data.lifecycleState]).sort()).toEqual([
      [id1, "plan-A.md", "active"],
      [id2, "plan-B.md", "inactive"],
    ].sort());
    expect(fs.existsSync(path.join(sessionsDir, "orphan"))).toBe(true);
  });
});
