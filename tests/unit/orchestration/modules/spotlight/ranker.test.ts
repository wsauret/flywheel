import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { Redacted } from "effect";
import { DebugLog, type DebugLogRecordInput } from "../../../../../src/infra/diagnostics/debug-log.js";
import { captureProviderConnection } from "../../../../../src/infra/providers/auth/auth-context.js";
import type { JsonValue } from "../../../../../src/infra/providers/auth/bounded-json.js";
import { authProviders } from "../../../../helpers/auth-context.js";
import { createSpotlightRankers } from "../../../../../src/orchestration/modules/spotlight/ranker.js";

type Answer = (init: RequestInit) => Response | Promise<Response>;

const START = new Date("2026-12-21T12:00:00Z");
const INPUT = { command: "make", summary: "Find the cause", lines: ["a", "", "b"], sessionKey: "conversation" };
const ranked = (scores: JsonValue = [0.1, 0, 0.9]) => Response.json({ answers: { line: { scores } }, model: "whiskers-1", usage: { input_tokens: 12 } });

/** Captures a connection that holds these omp pass keys, in account order. */
const holding = (...keys: string[]) => async () => captureProviderConnection({
  authDir: "/scratch/auth",
  auth: { providers: authProviders(), credentialLineages: {}, droppedCredentials: [] },
  subscriptionCredentials: new Map([["omp_pass", keys.map((key, index) => ({ instanceId: `${index}`, credential: { type: "api_key", key: Redacted.make(key) } }))]]),
});

/** Rankers over a service that gives `answers` in order and repeats the last one. */
function service(answers: readonly Answer[], options: { readonly deadlineMs?: number } = {}) {
  const requests: { url: string; headers: Headers; body: unknown }[] = [];
  const fetchImpl = Object.assign(async (input: string | URL | Request, init: RequestInit = {}) => {
    const answer = answers[Math.min(requests.length, answers.length - 1)]!;
    requests.push({ url: String(input), headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
    return answer(init);
  }, { preconnect: fetch.preconnect });
  return { requests, rankers: createSpotlightRankers({ fetchImpl, ...options }) };
}

/** Never answers, and rejects as fetch does when its signal aborts. */
const hanging: Answer = (init) => new Promise((_resolve, reject) => { init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }); });

beforeEach(() => { setSystemTime(START); });
afterEach(() => { setSystemTime(); });

describe("Stencil Spotlight ranker", () => {
  test("asks one question about the summary, or about the output without one, on the first account's key", async () => {
    const { requests, rankers } = service([() => ranked()]);
    const rank = rankers(holding("sk-omp-first", "sk-omp-second"));
    expect(await rank(INPUT)).toEqual([0.1, 0, 0.9]);
    const { summary: _summary, ...unnamed } = INPUT;
    expect(await rank(unnamed)).toEqual([0.1, 0, 0.9]);
    const body = { model: "whiskers-latest", source: "make", items: ["a", "", "b"], thinking: "med" };
    expect(requests.map(({ url, body: sent }) => ({ url, sent }))).toEqual([
      { url: "https://cloud.stencil.so/v1/spotlight", sent: { ...body, state: { intent: "Find the cause" }, questions: { line: { probe: "To get {intent}, the key line is: `" } } } },
      { url: "https://cloud.stencil.so/v1/spotlight", sent: { ...body, state: {}, questions: { line: { probe: "The most important line in this output is: `" } } } },
    ]);
    const { headers } = requests[0]!;
    expect(headers.get("authorization")).toBe("Bearer sk-omp-first");
    expect(headers.get("x-session-id")).toBe("conversation");
    expect(headers.get("x-stencil-client")).toStartWith("flywheel/");
  });

  test("sends nothing without a pass", async () => {
    const { requests, rankers } = service([() => ranked()]);
    expect(await rankers(holding())(INPUT)).toBeUndefined();
    expect(await rankers(async () => undefined)(INPUT)).toBeUndefined();
    expect(await rankers(async () => { throw new Error("no capture"); })(INPUT)).toBeUndefined();
    expect(requests).toEqual([]);
  });

  test.each([
    ["the time that the service names", () => new Response('{"error":"rate_limited"}', { status: 429, headers: { "retry-after": "1800" } }), 1_800_000],
    ["one minute after a refusal without a time", () => new Response("", { status: 401 }), 60_000],
    ["one minute after a reply that is not JSON", () => new Response("<html>"), 60_000],
    ["one minute after a reply with a missing score", () => ranked([0.1, 0.2]), 60_000],
    ["one minute after a score that is not a number", () => ranked([0.1, null, 0.2]), 60_000],
    ["one minute after a reply without an answer", () => Response.json({ answers: {} }), 60_000],
    ["one minute after a request that failed", () => { throw new Error("Unable to connect"); }, 60_000],
  ] satisfies [string, Answer, number][])("pauses every agent until %s, and a new key ends the pause", async (_name, failure, pauseMs) => {
    const { requests, rankers } = service([failure, () => ranked()]);
    const connection = holding("sk-omp-refused");
    expect(await rankers(connection)(INPUT)).toBeUndefined();
    setSystemTime(new Date(START.getTime() + pauseMs - 1));
    expect(await rankers(connection)(INPUT)).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(await rankers(holding("sk-omp-replaced"))(INPUT)).toEqual([0.1, 0, 0.9]);
    expect(await rankers(connection)(INPUT)).toBeUndefined();
    setSystemTime(new Date(START.getTime() + pauseMs));
    expect(await rankers(connection)(INPUT)).toEqual([0.1, 0, 0.9]);
    expect(requests).toHaveLength(3);
  });

  test("gives up on a late answer and pauses", async () => {
    // The deadline can also pass before the request leaves, so the scores, not the count of requests, show the pause.
    const { rankers } = service([hanging, () => ranked()], { deadlineMs: 20 });
    const rank = rankers(holding("sk-omp-key"));
    expect(await rank(INPUT)).toBeUndefined();
    expect(await rank(INPUT)).toBeUndefined();
  });

  test("a later failure does not shorten the wait that the service named", async () => {
    const arrived = Promise.withResolvers<void>();
    const refusal = Promise.withResolvers<Response>();
    const { requests, rankers } = service([() => { arrived.resolve(); return refusal.promise; }, () => new Response("", { status: 429, headers: { "retry-after": "1800" } })]);
    const rank = rankers(holding("sk-omp-shared"));
    const first = rank(INPUT);
    // Each request reads its headers from disk first, so requests that overlap can reach the service in either order.
    await arrived.promise;
    await rank(INPUT);
    refusal.resolve(new Response("", { status: 503 }));
    await first;
    setSystemTime(new Date(START.getTime() + 120_000));
    await rank(INPUT);
    expect(requests).toHaveLength(2);
  });

  test("ends with the turn and does not pause for it", async () => {
    const turn = new AbortController();
    const { requests, rankers } = service([(init) => { turn.abort(); return hanging(init); }, () => ranked()]);
    const rank = rankers(holding("sk-omp-key"));
    expect(await rank({ ...INPUT, signal: turn.signal })).toBeUndefined();
    expect(await rank(INPUT)).toEqual([0.1, 0, 0.9]);
    expect(requests).toHaveLength(2);
  });

  test("records a ranking quietly and the first failure of a kind loudly, without content", async () => {
    const records: DebugLogRecordInput[] = [];
    using _record = spyOn(DebugLog, "record").mockImplementation((record) => { records.push(record); });
    const { rankers } = service([() => ranked(), () => new Response("", { status: 401 }), () => new Response("", { status: 401 }), () => ranked()]);
    const rank = rankers(holding("sk-omp-key"));
    await rank(INPUT);
    await rank(INPUT);
    await rank(INPUT);
    setSystemTime(new Date(START.getTime() + 60_000));
    await rank(INPUT);
    setSystemTime(new Date(START.getTime() + 120_000));
    await rank(INPUT);
    const evidence = { lines: 3, bytes: 5, durationMs: expect.any(Number) };
    const settled = { type: "spotlight.ranking.settled", sessionId: "conversation" };
    expect(records).toEqual([
      { ...settled, notable: false, payload: { outcome: "ranked", ...evidence, inputTokens: 12 } },
      { ...settled, notable: true, payload: { outcome: "failed", ...evidence, error: "Stencil Cloud answered 401", pauseMs: 60_000 } },
      { ...settled, notable: false, payload: { outcome: "paused", ...evidence } },
      { type: "spotlight.ranking.failed_again", payload: { error: "Stencil Cloud answered 401", count: 1, windowMs: expect.any(Number) } },
      { ...settled, notable: false, payload: { outcome: "ranked", ...evidence, inputTokens: 12 } },
    ]);
  });
});
