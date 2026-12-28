import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js";
import { maintainLearning, maintainSkillLifecycleIfAdmitted } from "../../../../../src/orchestration/modules/learning/maintenance/maintenance.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { errorMessage } from "../../../../../src/infra/diagnostics/error-message.js";
import { DebugLog, type DebugLogRecordInput } from "../../../../../src/infra/diagnostics/debug-log.js";
import { createMessagePortProcessEndpoint } from "../../../../../src/infra/process/channels/internal-process-channel.js";
import type { GuardianControl, LauncherScope } from "../../../../../src/infra/process-supervisor.js";
import { createMaintenanceQueue } from "../../../../../src/orchestration/app-service/background/runtime-maintenance-owner.js";
import { serveProjectStateChannel } from "../../../../../src/orchestration/app-service/project-state/project-state-channel.js";
import { servedProjectState } from "../_served-project-state-fixture.js";
import { promptFixed, section, sharedTextOf, storeInline } from "../../../../helpers/shared-prompt-facts.js";
import { planSessionContent } from "../../../../../src/infra/substrate/session-content.js";
import type { ProjectStateControlOperation } from "../../../../../src/orchestration/app-service/project-state/project-state-operation.js";
import type { StoreUsage } from "../../../../../src/orchestration/session/persistence/storage/event-store-maintenance.js";
import { prepareWorkspaceState } from "../../../../../src/orchestration/workspace-state/workspace-state.js";
import { resolveEventStoreDbFile } from "../../../../../src/infra/platform/files/paths.js";
import { projectAt, canonicalTestDirectory, projectFolders } from "../../../../helpers/directories.js";
import { refusingEventWriter } from "../../../../helpers/event-writer-doubles.js";
import { withEventStore } from "../../../../../src/infra/substrate/store/with-event-store.js";
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types.js";
import { Database } from "bun:sqlite";
import { createSessionManager } from "../../../../../src/orchestration/session/manager.js";
import { finalizeTestSessionDeletion } from "../../session/_session-manager-fixtures.js";

const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A guardian that declares a generation and proves it empty on close; the
 *  job under test launches no process. */
const idleGuardian: Pick<GuardianControl, "openGeneration"> = {
  openGeneration: async () => ({
    request: async () => { throw new Error("this generation leases nothing") },
    pid: async () => process.pid,
    close: async () => ({ settled: true as const }),
  }),
};

const WORKER_URL = new URL("../../../../../src/cli/composition/worker-entry.ts", import.meta.url).href;
// The maintenance Worker loads the runtime module graph in a fresh isolate,
// which can take over 5 s on a loaded runner, so each Worker test owns its
// deadline.
const WORKER_BOOT_TEST_TIMEOUT_MS = 60_000;

/** A prepared project whose state is served on this thread to the job's
 *  state channel. `holdCorrection` holds the startup job's history correction
 *  until the case releases it. `requests` lists the maintenance requests that
 *  reach the writer, in order. */
function maintainedProject(holdCorrection: Promise<void>, kind: "startup" | "idle-reclaim" = "startup") {
  const directories = workspace('["skills", "learning"]');
  const correctionEntered = Promise.withResolvers<void>();
  const project = servedProjectState(directories, {
    maintenance: {
      enterHistoryCorrection: () => {
        correctionEntered.resolve();
        return holdCorrection;
      },
    },
  });
  const served = { opened: 0, stopped: 0, finished: 0 };
  const reported: StoreUsage[] = [];
  const searched: { [search: string]: number } = {};
  const job = {
    projectId: projectAt(directories.projectRoot),
    kind,
    directories,
    onUsage: (usage: StoreUsage) => { reported.push(usage) },
    onSearched: (search: string, through: number) => { searched[search] = through },
    onFinished: () => { served.finished++ },
    serveState: (port: MessagePort) => {
      served.opened++;
      const stop = serveProjectStateChannel(project.state, createMessagePortProcessEndpoint({ port, decode: (value) => value }), { kind: "maintenance", projectId: directories.projectRoot });
      return async () => { await stop(); served.stopped++; };
    },
  };
  return {
    job, served, reported, searched, state: project.state, store: project.store, correctionEntered: correctionEntered.promise,
    get requests() { return project.requests.filter((request) => /^(maintenance|history)\./.test(request)); },
    close: project.close,
  };
}

/** The records the maintenance Worker forwarded to its owner while `run` ran. */
async function forwardedRecords(run: () => Promise<void>): Promise<readonly DebugLogRecordInput[]> {
  const records: DebugLogRecordInput[] = [];
  const record = spyOn(DebugLog, "record").mockImplementation((input) => { records.push(input); });
  try {
    await run();
  } finally {
    record.mockRestore();
  }
  return records;
}

const payloadOf = (record: DebugLogRecordInput): { readonly [field: string]: unknown } =>
  typeof record.payload === "object" && record.payload !== null ? Object.fromEntries(Object.entries(record.payload)) : {};
const messages = (records: readonly DebugLogRecordInput[]): readonly unknown[] => records.map((record) => payloadOf(record).message);
const workFailures = (records: readonly DebugLogRecordInput[]) =>
  records.filter((record) => payloadOf(record).message === "startup maintenance settlement failed" && payloadOf(record).stage === "work");

describe("the idle reclaim job", () => {
  test("deletes superseded rows through the writer in bounded steps, records one run, and reports the store's usage with the planned superseded bytes", async () => {
    const project = maintainedProject(Promise.resolve(), "idle-reclaim");
    for (const output of ["tail", "settled"]) {
      await project.store.append({ aggregateId: "session:s", type: "tool.execution_output.recorded", version: 3, timestamp: 1, actor: "flywheel", sessionId: "s", payload: { toolUseId: "call", output } });
    }
    const db = new Database(resolveEventStoreDbFile(project.job.directories.stateDir), { readonly: true });
    const tailBytes = db.query<{ bytes: number }, []>("select length(payload) as bytes from event order by position limit 1").get()!.bytes;
    db.close();
    const maintenance = createMaintenanceQueue({ workerUrl: WORKER_URL, guardian: idleGuardian });
    try {
      const records = await forwardedRecords(async () => {
        const handle = maintenance.project(project.job);
        handle.admit();
        await handle.settled;
        await maintenance.dispose();
      });
      expect(project.requests).toEqual(["maintenance.prune-superseded", "maintenance.incremental-vacuum"]);
      expect(project.store.read({}).map((fact) => fact.payload)).toEqual([{ toolUseId: "call", output: "settled" }]);
      expect(messages(records).filter((message) => message === "idle store reclaim done")).toHaveLength(1);
      // The plan's bytes as soon as it is read, then none once its family is
      // deleted, and the job's closing read.
      expect(project.reported.map((usage) => usage.supersededBytes)).toEqual([tailBytes, 0, 0]);
      expect(project.reported[0]?.reclaimableBytes).toBeGreaterThanOrEqual(tailBytes);
      expect(project.reported[0]?.storeBytes).toBeGreaterThan(0);
      // The owner keeps where each family was planned through, so the next run plans only what landed since.
      expect(project.searched["tool.execution_output.recorded"]).toBe(Math.max(...project.store.read({}).map((fact) => fact.position)));
    } finally {
      await project.close();
    }
  }, WORKER_BOOT_TEST_TIMEOUT_MS);
});

describe("the idle reclaim job after staged content was left", () => {
  test("removes what a closed executor generation staged before the vacuum, keeps what a served one staged, and records it once", async () => {
    const project = maintainedProject(Promise.resolve(), "idle-reclaim");
    const { state, store } = project;
    const left = [planSessionContent("staged by a writer lane").nodes, planSessionContent("staged by a request").nodes].flat();
    const live = planSessionContent("staged by the served generation").nodes;
    const appended = (nodes: typeof left): ProjectStateControlOperation => ({ kind: "append", item: { sessionId: "s", events: [], sessionContentNodes: nodes } });
    const run = (projectId: string, generation: number, operation: ProjectStateControlOperation) => state.execution({ kind: "execution.operation", projectId, generation, operation });
    await state.execution({ kind: "generation.admit", projectId: "ended", generation: 1 });
    await run("ended", 1, appended(left.slice(0, 1)));
    await run("ended", 1, { kind: "content.stage", sessionId: "s", nodes: left.slice(1) });
    await state.execution({ kind: "generation.close", projectId: "ended", generation: 1 });
    await state.execution({ kind: "generation.admit", projectId: "served", generation: 2 });
    await run("served", 2, appended(live));
    const stored = () => [...left, ...live].filter(({ sha256 }) => store.readSessionContentNode?.("s", sha256) != null).map(({ sha256 }) => sha256);
    expect(stored()).toHaveLength(3);
    const maintenance = createMaintenanceQueue({ workerUrl: WORKER_URL, guardian: idleGuardian });
    try {
      const records = await forwardedRecords(async () => {
        const handle = maintenance.project(project.job);
        handle.admit();
        await handle.settled;
        await maintenance.dispose();
      });
      expect(stored()).toEqual(live.map(({ sha256 }) => sha256));
      expect([...new Set(project.requests)]).toEqual(["maintenance.live-stagers", "maintenance.remove-staged", "maintenance.incremental-vacuum"]);
      expect(records.filter(({ type }) => type === "event_store.staged_content.swept").map(payloadOf)).toEqual([expect.objectContaining({ nodes: 2, sessions: 1, complete: true })]);
      expect(project.served.finished).toBe(1);
    } finally {
      await project.close();
    }
  }, WORKER_BOOT_TEST_TIMEOUT_MS);
});

describe("the idle reclaim job after a chat was deleted", () => {
  test.each([
    ["erases the chat through the writer before it prunes and vacuums", "other", ["maintenance.erase-deleted", "maintenance.prune-superseded", "maintenance.incremental-vacuum"]],
    ["in a checkout of Flywheel's own source keeps the chat, and still prunes and vacuums", "flywheel-tui", ["maintenance.prune-superseded", "maintenance.incremental-vacuum"]],
  ])("%s", async (_case, packageName, steps) => {
    const project = maintainedProject(Promise.resolve(), "idle-reclaim");
    const { projectRoot } = project.job.directories;
    writeFileSync(join(projectRoot, "package.json"), JSON.stringify({ name: packageName }));
    const manager = createSessionManager({ ...projectFolders(projectRoot), executionCwd: projectRoot, store: project.store, writer: asAsyncEventWriter(project.store) });
    await manager.createChat({ id: "gone", conversationId: "gone-conversation", name: "gone" });
    await finalizeTestSessionDeletion(manager, "gone");
    for (const output of ["tail", "settled"]) {
      await project.store.append({ aggregateId: "session:s", type: "tool.execution_output.recorded", version: 3, timestamp: 1, actor: "flywheel", sessionId: "s", payload: { toolUseId: "call", output } });
    }
    const gone = () => project.store.read({}).filter(({ sessionId }) => sessionId === "gone").map(({ type }) => type);
    const before = gone();
    const maintenance = createMaintenanceQueue({ workerUrl: WORKER_URL, guardian: idleGuardian });
    try {
      const records = await forwardedRecords(async () => {
        const handle = maintenance.project(project.job);
        handle.admit();
        await handle.settled;
        await maintenance.dispose();
      });
      const erases = packageName === "other";
      expect([...new Set(project.requests)]).toEqual(steps);
      expect(gone()).toEqual(erases ? ["session.deleted"] : before);
      const done = records.map(payloadOf).filter(({ message }) => message === "idle store reclaim done");
      expect(done).toEqual([expect.objectContaining({ sessionsErased: erases ? 1 : 0, rowsErased: erases ? before.length - 1 : 0, rowsDeleted: 1 })]);
      expect(project.served.finished).toBe(1);
    } finally {
      await project.close();
    }
  }, WORKER_BOOT_TEST_TIMEOUT_MS);
});

describe("the idle reclaim job over prompt text of an older release", () => {
  test("moves it to the shared store after the staged content, whose sweep leaves the texts there, and before the vacuum, and counts it in the run's record", async () => {
    const project = maintainedProject(Promise.resolve(), "idle-reclaim");
    const { store } = project;
    for (const sessionId of ["one", "two"]) await store.append(promptFixed(sessionId, [section("core")]));
    const db = new Database(resolveEventStoreDbFile(project.job.directories.stateDir));
    storeInline(db, store.read({}));
    // The sweep runs beside this text and its name, which belong to the session that it sweeps. The conversion
    // does not store them again.
    await store.append(promptFixed("swept", [section("new")]));
    const before = JSON.stringify(store.read({}));
    const inFlight = planSessionContent("staged by a closed generation").nodes;
    await project.state.execution({ kind: "generation.admit", projectId: "p", generation: 1 });
    await project.state.execution({ kind: "execution.operation", projectId: "p", generation: 1, operation: { kind: "content.stage", sessionId: "swept", nodes: inFlight } });
    await project.state.execution({ kind: "generation.close", projectId: "p", generation: 1 });
    const maintenance = createMaintenanceQueue({ workerUrl: WORKER_URL, guardian: idleGuardian });
    try {
      const records = await forwardedRecords(async () => {
        const handle = maintenance.project(project.job);
        handle.admit();
        await handle.settled;
        await maintenance.dispose();
      });
      expect([...new Set(project.requests)]).toEqual(["maintenance.live-stagers", "maintenance.remove-staged", "maintenance.share-text", "maintenance.incremental-vacuum"]);
      expect(inFlight.filter(({ sha256 }) => store.readSessionContentNode?.("swept", sha256) != null)).toEqual([]);
      expect(sharedTextOf(db)).toEqual({ texts: ["new", "core"].map(section), names: [["one", section("core")], ["swept", section("new")], ["two", section("core")]], unnamed: 0 });
      expect(JSON.stringify(store.read({ types: ["conversation.prompt.fixed"] }))).toBe(before);
      expect(records.filter(({ type }) => type === "log.info").map(payloadOf).filter(({ message }) => message === "idle store reclaim done"))
        .toEqual([expect.objectContaining({ promptRowsShared: 2, promptBytesShared: expect.any(Number) })]);
      expect(project.searched["shared-prompt-text"]).toBe(3);
    } finally {
      db.close();
      await project.close();
    }
  }, WORKER_BOOT_TEST_TIMEOUT_MS);
});

describe("the reclaim job", () => {
  test("a rebuild whose copy fails its check answers what failed and that the old store stays, and is recorded once", async () => {
    const directories = workspace("[]");
    prepareWorkspaceState(directories).generation.release();
    const dbPath = resolveEventStoreDbFile(directories.stateDir);
    {
      using db = new Database(dbPath);
      db.exec("create table damaged (x integer); insert into damaged values (1), (2); create index damaged_idx on damaged(x) where x > 1");
    }
    // Damages the store: without its condition, the index lacks one row.
    const bytes = readFileSync(dbPath);
    bytes.fill(" ", bytes.indexOf(" where x > 1"), bytes.indexOf(" where x > 1") + " where x > 1".length);
    writeFileSync(dbPath, bytes);

    const maintenance = createMaintenanceQueue({ workerUrl: WORKER_URL, guardian: idleGuardian });
    const records = await forwardedRecords(async () => {
      expect(await maintenance.reclaim(directories)).toEqual({ outcome: { kind: "failed", message: "The check of the copy failed: wrong # of entries in index damaged_idx. The old store stays." } });
      await maintenance.dispose();
    });
    expect(workFailures(records)).toHaveLength(1);
  }, WORKER_BOOT_TEST_TIMEOUT_MS);
});

/** A question makes its conversation a candidate of the history correction. */
async function seedCorrectionCandidate(project: ReturnType<typeof maintainedProject>): Promise<void> {
  await project.store.append({ aggregateId: "session:s", type: "agent_input.requested", version: 3, timestamp: 1, actor: "agent", sessionId: "s", payload: { interactionId: "ask", conversationId: "c", toolUseId: "ask", request: [] } });
}

describe("the startup maintenance job", () => {
  test("Maintenance steps run one at a time in order", async () => {
    const hold = Promise.withResolvers<void>();
    const project = maintainedProject(hold.promise);
    await seedCorrectionCandidate(project);
    const maintenance = createMaintenanceQueue({ workerUrl: WORKER_URL, guardian: idleGuardian });
    try {
      const records = await forwardedRecords(async () => {
        maintenance.project(project.job).admit();
        await project.correctionEntered;
        // A step that has not settled holds every later step and the job.
        let settled = false;
        const disposal = maintenance.dispose().then(() => { settled = true; });
        await Bun.sleep(20);
        expect(project.requests).toEqual(["history.correct"]);
        expect(settled).toBe(false);
        hold.resolve();
        await disposal;
      });
      const done = messages(records);
      expect(done.indexOf("conversation history correction pass finished")).toBeGreaterThanOrEqual(0);
      expect(done.indexOf("conversation history correction pass finished")).toBeLessThan(done.indexOf("idle scratch sweep done"));
      expect(done).not.toContain("startup maintenance settlement failed");
      expect(project.served).toEqual({ opened: 1, stopped: 1, finished: 1 });
    } finally {
      hold.resolve();
      await project.close();
    }
  }, WORKER_BOOT_TEST_TIMEOUT_MS);

  test("a job withdrawn during a step runs no later step and reports neither a finish nor a failure", async () => {
    const hold = Promise.withResolvers<void>();
    const project = maintainedProject(hold.promise);
    await seedCorrectionCandidate(project);
    const maintenance = createMaintenanceQueue({ workerUrl: WORKER_URL, guardian: idleGuardian });
    try {
      const records = await forwardedRecords(async () => {
        const handle = maintenance.project(project.job);
        handle.admit();
        await project.correctionEntered;
        const withdrawn = handle.withdraw();
        hold.resolve();
        await withdrawn;
        await maintenance.dispose();
      });
      // The step that was running finishes its own writes.
      expect(messages(records)).toContain("conversation history correction pass finished");
      expect(messages(records)).not.toContain("idle scratch sweep done");
      expect(workFailures(records)).toEqual([]);
      expect(project.served).toEqual({ opened: 1, stopped: 1, finished: 0 });
    } finally {
      hold.resolve();
      await project.close();
    }
  }, WORKER_BOOT_TEST_TIMEOUT_MS);
});

/** One project with its own account data root, so the capability selection this
 *  case states is the only one the maintenance thread can read. */
function workspace(disabled: string) {
  const home = canonicalTestDirectory(mkdtempSync(join(tmpdir(), "flywheel-maintenance-")));
  created.push(home);
  const projectRoot = join(home, "project");
  const userDataRoot = join(home, ".flywheel");
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(userDataRoot, { recursive: true });
  writeFileSync(join(userDataRoot, "flywheel.toml"), `disabled_modules = ${disabled}\n`);
  return { ...projectFolders(projectRoot), executionCwd: projectRoot, userDataRoot, accountHome: home };
}

/** The lifecycle pass over the project's own store, as the maintenance
 *  Worker hands it a reader and the writer its facts reach. */
function maintainLifecycle(directories: ReturnType<typeof workspace>, signal = new AbortController().signal) {
  return withEventStore(directories.stateDir, (store) => maintainSkillLifecycleIfAdmitted({ directories, reader: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store), signal }));
}

describe("startup maintenance under capability policy", () => {
  test("a cancelled pass leaves the skill untouched, then an enabled pass archives it with one durable audit", async () => {
    const directories = workspace("[]");
    const prepared = prepareWorkspaceState(directories);
    const skillDirectory = join(directories.projectRoot, ".flywheel", "skills", "ancient");
    mkdirSync(skillDirectory, { recursive: true });
    const skillFile = join(skillDirectory, "SKILL.md");
    writeFileSync(skillFile, '---\ndescription: "Use for ancient work."\nmanaged: flywheel\n---\n# Ancient\nBody.\n');
    const old = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000);
    utimesSync(skillFile, old, old);
    try {
      await expect(maintainLifecycle(directories, AbortSignal.abort(new Error("maintenance cancelled")))).rejects.toThrow("maintenance cancelled");
      expect(existsSync(skillFile)).toBe(true);
      expect(await maintainLifecycle(directories)).toEqual({ ran: true });
      expect(existsSync(skillDirectory)).toBe(false);
      expect(existsSync(join(directories.projectRoot, ".flywheel", "skills", ".archive", "ancient"))).toBe(true);
      const store = createSqliteEventStore(resolveEventStoreDbFile(directories.stateDir));
      try {
        const audits = store.read({ aggregateId: "session:skill-pruner", types: ["skill.written"] });
        expect(audits).toHaveLength(1);
        expect(audits[0]?.payload).toMatchObject({ action: "archived", name: "ancient" });
      } finally {
        store.close();
      }
    } finally {
      prepared.generation.release();
    }
  });

  test("a failed lifecycle pass does not stop the corpus pass, unless the job was withdrawn", async () => {
    const directories = workspace("[]");
    const prepared = prepareWorkspaceState(directories);
    const launcher: LauncherScope = {
      async spawnOwned() { throw new Error("unexpected process"); },
      async adoptOwned() { throw new Error("unexpected adoption"); },
      open() { return this; },
      async close() { return { settled: true }; },
    };
    /** Learning's passes over a store that refuses the first write of each. */
    const failures = (withdrawn: boolean) => withEventStore(directories.stateDir, async (store) => {
      const job = new AbortController();
      const failed: string[] = [];
      const refuse = (pass: string) => async (): Promise<never> => {
        failed.push(pass);
        if (withdrawn) job.abort();
        throw new Error(`${pass} write refused`);
      };
      const writer = refusingEventWriter({ append: refuse("lifecycle"), swapInFlight: refuse("corpus") });
      const error: unknown = await maintainLearning({ directories, launcher, reader: asAsyncEventReadSurface(store), writer, signal: job.signal }).then(() => undefined, (cause: unknown) => cause);
      return { failed, message: errorMessage(error) };
    });
    try {
      const contained = await failures(false);
      expect(contained.failed).toEqual(["lifecycle", "corpus"]);
      expect(contained.message).toContain("lifecycle write refused");
      expect(contained.message).toContain("corpus write refused");
      expect((await failures(true)).failed).toEqual(["lifecycle"]);
    } finally {
      prepared.generation.release();
    }
  });

  test("suppresses skill lifecycle maintenance while Skills is off", async () => {
    const directories = workspace('["skills"]');
    const prepared = prepareWorkspaceState(directories);
    try {
      const lifecycle = await maintainLifecycle(directories);

      expect(lifecycle.ran).toBe(false);
      expect(lifecycle.reason).toContain("skills");
    } finally {
      prepared.generation.release();
    }
  });

  test("suppresses skill lifecycle maintenance while Learning is off", async () => {
    const directories = workspace('["learning"]');
    const prepared = prepareWorkspaceState(directories);
    try {
      const lifecycle = await maintainLifecycle(directories);

      expect(lifecycle.ran).toBe(false);
      expect(lifecycle.reason).toContain("learning");
    } finally {
      prepared.generation.release();
    }
  });

  test("suppresses skill lifecycle maintenance for the Minimal selection", async () => {
    const directories = workspace('["skills", "learning"]');
    const prepared = prepareWorkspaceState(directories);
    try {
      expect((await maintainLifecycle(directories)).ran).toBe(false);
    } finally {
      prepared.generation.release();
    }
  });
});
