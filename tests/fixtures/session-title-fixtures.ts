import { Redacted } from "effect"
import type { AuthContext } from "../../src/infra/providers/auth/auth-context.js"
import { FIXTURE_EXECUTION_CWD, testDirectories } from "../helpers/directories.js"
import { authProviders } from "../helpers/auth-context.js"
import { discardingSessionFactWriter } from "../helpers/event-writer-doubles.js"
import { inMemoryEventReader } from "../helpers/in-memory-event-reader.js"
import { asAsyncEventReadSurface, type StoredFact } from "../../src/infra/substrate/store/event-store-types.js"
import type { RuntimeConversation } from "../../src/orchestration/agent-runtime/request/runtime-conversation.js"
import type { SessionFact } from "../../src/orchestration/session/persistence/session-fact-writer.js"

export const testAuth: AuthContext = {
  providers: authProviders({ apiKeys: { openai_api: "test-openai-key" } }),
  credentialLineages: {}, droppedCredentials: [],
}

const directories = testDirectories(FIXTURE_EXECUTION_CWD)

/** Directory authorities a title generator receives. The title runner carries
 *  no tools, so the project realm only has to exist; the account roots are the
 *  isolated ones this test process owns. */
export const titleRoots = {
  projectRoot: directories.projectRoot,
  stateDir: directories.stateDir,
  userDataRoot: directories.userDataRoot,
  accountHome: directories.accountHome,
}

/** The session that a title generator records its request in. `facts` receives every fact it records. */
export function titleAccounting(facts: SessionFact[] = []): Pick<NonNullable<RuntimeConversation["requestAccounting"]>, "owner" | "writer" | "reader"> {
  return {
    owner: { kind: "session", sessionId: "titled" },
    writer: discardingSessionFactWriter({
      record: async (fact) => { facts.push(fact); return stored(fact, facts.length) },
      recordBatch: async (batch) => batch.map((fact) => { facts.push(fact); return stored(fact, facts.length) }),
    }),
    reader: asAsyncEventReadSurface(inMemoryEventReader([])),
  }
}

function stored(fact: SessionFact, position: number): StoredFact {
  return { ...fact, position, seq: position - 1, id: `event-${position}`, aggregateId: "session:titled", sessionId: "titled", timestamp: 0 }
}
