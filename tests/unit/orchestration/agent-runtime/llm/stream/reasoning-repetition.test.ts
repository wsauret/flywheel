/** Degenerate repetition in a stream attempt's reasoning: the attempt stops a
 *  response whose reasoning collapsed into a loop, and leaves reasoning that
 *  only looks regular, such as ASCII art, alone. The loop
 *  fixture is real reasoning that looped; the ASCII-art fixture is the most
 *  compressible normal reasoning that the detector's calibration found. The
 *  counting-loop fixture is real reasoning that looped while it counted up. */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ProviderAttemptFailure } from "../../../../../../src/orchestration/agent-runtime/llm/stream/provider-failure.js";
import { reasoningRepetitionDetector, type DegenerateRepetitionError } from "../../../../../../src/orchestration/agent-runtime/llm/stream/reasoning-repetition.js";
import { throwIfLivenessFailure, withStreamAttempt } from "../../../../../../src/orchestration/agent-runtime/llm/stream/stream-attempt.js";
import type { RepetitionGuard } from "../../../../../../src/orchestration/agent-runtime/llm/types.js";

const root = join(import.meta.dir, "../../../../../..");
const fixture = (name: string): string => readFileSync(join(root, "tests/fixtures/reasoning-repetition", name), "utf8");

/** Streams `text` as reasoning deltas the way an adapter does, through the
 *  shared liveness controller, and reports how much it streamed and how the
 *  attempt ended. */
async function streamReasoning(text: string, repetitionGuard: RepetitionGuard): Promise<{ streamed: number; disableReasoning: boolean | undefined; error: unknown }> {
  let streamed = 0;
  const stream = withStreamAttempt(async function* (attempt) {
    const liveness = attempt.armLiveness({ label: "test", provider: "Test", telemetry: undefined });
    try {
      liveness.begin("reasoning:0");
      for (let at = 0; at < text.length; at += 64) {
        attempt.signal.throwIfAborted();
        const delta = text.slice(at, at + 64);
        liveness.append(delta);
        streamed += delta.length;
        yield { kind: "thinking_delta", text: delta, blockKey: "reasoning:0" } as const;
      }
      liveness.complete("reasoning:0");
    } catch (error) {
      throwIfLivenessFailure(error, attempt, undefined);
      throw error;
    }
  }, { repetitionGuard });
  let disableReasoning: boolean | undefined;
  try {
    for await (const event of stream) if (event.kind === "stream_attempt_start") disableReasoning = event.disableReasoning;
    return { streamed, disableReasoning, error: undefined };
  } catch (error) {
    return { streamed, disableReasoning, error };
  }
}

describe("reasoning repetition detection", () => {
  const loop = fixture("loop.txt");
  const noise = fixture("ascii-art.txt");

  test("stops the attempt on the same loop window regardless of delta size", async () => {
    const { streamed, disableReasoning, error } = await streamReasoning(loop, "detect");

    if (!(error instanceof ProviderAttemptFailure)) throw new TypeError(`expected a provider attempt failure, got ${String(error)}`);
    expect(error.failure).toMatchObject({ _tag: "DegenerateRepetitionFailure", windowChars: 8192, reasoningChars: streamed });
    if (error.failure._tag !== "DegenerateRepetitionFailure") throw new Error("expected a repetition failure");
    expect(error.failure.ratio).toBeLessThanOrEqual(0.12);
    // The loop in this excerpt starts near char 8,200 and trips within one window of it.
    expect(streamed).toBeGreaterThan(8_192);
    expect(streamed).toBeLessThan(loop.length);
    expect(disableReasoning).toBe(false);

    const firstTrip = (text: string, chunk: number): DegenerateRepetitionError | undefined => {
      const detector = reasoningRepetitionDetector();
      for (let at = 0; at < text.length; at += chunk) {
        const detected = detector.observe(text.slice(at, at + chunk));
        if (detected) return detected;
      }
      return undefined;
    };
    expect(firstTrip(loop, 1_000)?.ratio).toBe(error.failure.ratio);
    // One delta that carries the loop and then more than a window of ordinary text still trips on the loop.
    expect(reasoningRepetitionDetector().observe(loop + noise)?.ratio).toBe(error.failure.ratio);
  });

  test("stops reasoning that counts up in a loop, whose windows compress less than an exact repeat", async () => {
    const counting = fixture("counting-loop.txt");
    const { streamed, error } = await streamReasoning(counting, "detect");

    if (!(error instanceof ProviderAttemptFailure)) throw new TypeError(`expected a provider attempt failure, got ${String(error)}`);
    expect(error.failure).toMatchObject({ _tag: "DegenerateRepetitionFailure", reasoningChars: streamed });
    expect(streamed).toBeLessThan(counting.length);
  });

  test("streams the most compressible normal reasoning fixture in full", async () => {
    expect(await streamReasoning(noise, "detect")).toEqual({ streamed: noise.length, disableReasoning: false, error: undefined });
  });

  test("the last attempt runs without detection, streams a loop in full, and states that reasoning is off", async () => {
    expect(await streamReasoning(loop, "reasoning_off")).toEqual({ streamed: loop.length, disableReasoning: true, error: undefined });
  });
});
