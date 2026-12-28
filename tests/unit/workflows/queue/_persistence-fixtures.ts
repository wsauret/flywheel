import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store.js";
import { asAsyncEventWriter } from "../../../../src/infra/substrate/store/event-store-types.js";
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths.js";
import { createSessionFactWriter } from "../../../../src/orchestration/session/persistence/session-fact-writer.js";
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js";

export function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "queue-persist-test-"));
}

export function makeQueueStores(baseDir: string, sessionId: string) {
  const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)));
  const writer = createSessionFactWriter({ sessionId, writer: asAsyncEventWriter(store) });
  return { store, writer };
}

