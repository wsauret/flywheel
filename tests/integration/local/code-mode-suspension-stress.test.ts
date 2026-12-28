/**
 * Moves many scripts between the real Workers of the pool at random moments. Only real threads interleave a reply, a
 * request to suspend, and the end of a script as they do in the product. `FLYWHEEL_STRESS_SCRIPTS` and
 * `FLYWHEEL_STRESS_ROUNDS` make the run longer, and `FLYWHEEL_STRESS_SEED` repeats the delays of one run.
 */

import { afterEach, expect, it } from "bun:test";
import { asRecord } from "../../../src/infra/guards/record.js";
import type { RuntimeTool } from "../../../src/orchestration/agent-runtime/tools/types.js";
import { createNestedToolDispatchBatch } from "../../../src/orchestration/agent-runtime/tools/dispatch/nested-tool-dispatch.js";
import { createToolConcurrencyGate } from "../../../src/orchestration/agent-runtime/tools/dispatch/tool-concurrency-gate.js";
import type { GuestMessage, HostMessage } from "../../../src/orchestration/modules/code-mode/invocation/invocation-protocol.js";
import { spawnInvocationWorker } from "../../../src/orchestration/modules/code-mode/invocation/worker-pool.js";
import { createCodeModeService } from "../../../src/orchestration/modules/code-mode/service.js";
import { codeToolOver } from "../../helpers/code-mode-worker.js";
import { dispatchedToolContext } from "../../helpers/dispatched-tool-context.js";
import { projectFolders } from "../../helpers/directories.js";

const setting = (name: string, normal: number): number => Number(process.env[name] ?? normal);
const SCRIPTS = setting("FLYWHEEL_STRESS_SCRIPTS", 24);
const ROUNDS = setting("FLYWHEEL_STRESS_ROUNDS", 8);
const SEED = setting("FLYWHEEL_STRESS_SEED", Math.floor(Math.random() * 1_000_000) + 1);
/** The deadlines of the pool, which a busy machine must not reach here: this test is about the moves. */
const NEVER_MS = 600_000;
/** One round makes these calls: two together, one that the script leaves open for a round, and one alone. */
const CALLS_PER_ROUND = 4;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

function randomDelays(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 48271) % 2147483647;
    // Most replies come near the 2 ms after which a waiting script is suspended, and some long after it.
    return state % 10 === 0 ? 20 + state % 30 : state % 6;
  };
}

it(`gives each of ${SCRIPTS} moving scripts its own replies, starts no call twice, and keeps every Worker (seed ${SEED})`, async () => {
  const seen = { suspended: 0, crossed: 0, opened: 0, retired: 0 };
  // Random delays alone do not prove that a script moved. So two replies of the first round of each script come at a
  // chosen moment: that of `a` right after the request to suspend its script, which it then crosses, and that of `c`
  // after the script left the Worker.
  const chosen = new Map<string, PromiseWithResolvers<void>>();
  const replyTo = (id: string): PromiseWithResolvers<void> => {
    const reply = chosen.get(id) ?? Promise.withResolvers<void>();
    chosen.set(id, reply);
    return reply;
  };
  const service = createCodeModeService({
    limits: { suspendAfterMs: 2 },
    pool: { maxUses: Infinity, idleMs: NEVER_MS, resetTimeoutMs: NEVER_MS },
    openWorker: () => {
      const worker = spawnInvocationWorker();
      seen.opened++;
      worker.addEventListener("close", () => { seen.retired++; });
      let asked = false;
      let crossing = false;
      /** The calls that the script made on this Worker. */
      let made: string[] = [];
      const release = (ending: string): void => { for (const id of made) if (id.endsWith(ending)) replyTo(id).resolve(); };
      worker.addEventListener("message", ({ data }: MessageEvent<GuestMessage>) => {
        if (data.type === "call") made.push(String(asRecord(data.input)?.id));
        if (data.type !== "suspended") return;
        release(".0.c");
        seen.suspended++;
        if (crossing) seen.crossed++;
        asked = false;
      });
      const post = worker.postMessage.bind(worker);
      worker.postMessage = (message: HostMessage, options?: Transferable[] | StructuredSerializeOptions) => {
        if (message.type === "suspend") [asked, crossing] = [true, false];
        if (message.type === "call-result" && asked) crossing = true;
        if (message.type === "start") made = [];
        post(message, Array.isArray(options) ? { transfer: options } : options);
        if (message.type === "suspend") release(".0.a");
      };
      return worker;
    },
  });
  cleanups.push(async () => { await service.dispose(); });

  const delay = randomDelays(SEED);
  const starts = new Map<string, number>();
  const echo: RuntimeTool = {
    name: "echo", action: "file_read", description: "echo", isConcurrencySafe: true,
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    execute: async ({ id }) => {
      starts.set(String(id), (starts.get(String(id)) ?? 0) + 1);
      if (/\.0\.[ac]$/.test(String(id))) await replyTo(String(id)).promise;
      else await Bun.sleep(delay());
      return { outcome: "ok", content: `reply ${String(id)}` };
    },
  };
  const code = codeToolOver(new Map([[echo.name, echo]]), service, "stress");
  const run = (source: string, session: string) => {
    const context = dispatchedToolContext({
      executionCwd: process.cwd(), userDataRoot: "/scratch/test-account", ...projectFolders(process.cwd()),
      artifactScopeId: session, sessionId: session, retrievalSessionId: session, toolUseId: `outer-${session}`,
    });
    context.createNestedToolDispatchBatch = (options) => createNestedToolDispatchBatch({
      ...options, context, gate: createToolConcurrencyGate(10), executionAdmission: () => ({ ok: true }),
      publisher: { input: () => {}, validation: () => {}, output: () => {}, result: () => {} },
    });
    return code.execute({ source }, context);
  };

  const script = (name: string): string => `
    const wrong = [], held = new Map(); let took = 0;
    const call = async (id) => { const reply = await tools.echo({ id }); took++; if (reply !== "reply " + id) wrong.push([id, reply]); return id };
    let open = Promise.resolve();
    for (let round = 0; round < ${ROUNDS}; round++) {
      const id = "${name}." + round + ".";
      const last = open;
      open = call(id + "open").then((key) => held.set(key, round));
      await Promise.all([call(id + "a"), call(id + "b")]);
      await last;
      await call(id + "c");
      for (let i = 0; i < 2000; i++);
    }
    await open;
    return [took, held.size, wrong].flat().join()`;
  const moving = Array.from({ length: SCRIPTS }, (_, index) => run(script(`s${index}`), `s${index}`));
  // Short scripts take the Workers that the others just left, so a late answer would reach one of them.
  const short = (async () => {
    const answers: unknown[] = [];
    for (let index = 0; index < SCRIPTS * 4; index++) answers.push((await run(`return "short ${index}"`, `short-${index % 5}`)).content);
    return answers;
  })();

  const calls = ROUNDS * CALLS_PER_ROUND;
  expect(await Promise.all(moving)).toEqual(Array.from({ length: SCRIPTS }, () => ({ outcome: "ok", content: `${calls},${ROUNDS}` })));
  expect(await short).toEqual(Array.from({ length: SCRIPTS * 4 }, (_, index) => `short ${index}`));
  expect(starts.size).toBe(SCRIPTS * calls);
  expect([...starts].filter(([, count]) => count !== 1)).toEqual([]);
  expect(seen.suspended).toBeGreaterThan(SCRIPTS);
  expect(seen.crossed).toBeGreaterThan(0);
  // Every Worker is still in the pool.
  expect(seen.opened).toBeLessThanOrEqual(4);
  expect(seen.retired).toBe(0);
}, 120_000);
