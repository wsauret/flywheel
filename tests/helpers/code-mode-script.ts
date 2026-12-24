import { Effect } from "effect";
import type { ToolStateSnapshot } from "../../src/infra/substrate/session-content-schema.js";
import type { RetainedOutput } from "../../src/orchestration/modules/code-mode/result-format.js";
import { makeScriptRuntime, type RetainedView, type ScriptRuntimeOptions } from "../../src/orchestration/modules/code-mode/script/runtime.js";

export interface ScriptFixtureOptions extends Omit<ScriptRuntimeOptions, "calls" | "onWait"> {
  /** Answers one call, from its start on. */
  readonly call: (name: string, input: unknown) => Effect.Effect<unknown, unknown>;
}

/** Collects one stream of a run, as the host does. */
function collect() {
  const kept: string[] = [];
  let view: RetainedView | undefined;
  return {
    add(entry: string, latest: RetainedView): void {
      view = latest;
      if (!latest.truncated) kept.push(entry);
    },
    entries: (): string[] => view?.truncated ? [...kept, view.marker()] : kept,
    truncated: (): boolean => view?.truncated === true,
  };
}

/** The script runtime without a host: `call` answers each call, no script is suspended, and one runs at a time. */
export function scriptRuntime({ call, ...options }: ScriptFixtureOptions) {
  const inputs = new Map<string, unknown>();
  let [logs, texts] = [collect(), collect()];
  const output = (): RetainedOutput => ({
    ...(texts.entries().length > 0 ? { texts: texts.entries() } : {}),
    ...(logs.entries().length > 0 ? { logs: logs.entries() } : {}),
    ...(logs.truncated() ? { truncated: true } : {}),
  });
  const runtime = makeScriptRuntime({
    ...options,
    onLog: (line, view) => { logs.add(line, view); options.onLog?.(line, view); },
    onText: (text, view) => { texts.add(text, view); options.onText?.(text, view); },
    calls: {
      start: ({ key, input }) => { inputs.set(key, input); },
      wait: (key, name) => Effect.suspend(() => call(name, inputs.get(key))).pipe(Effect.map((value) => ({ value }))),
      pull: () => Effect.die("no call of this fixture streams its reply"),
      cancel: () => {},
    },
  });
  return {
    execute: (source: string, snapshot?: ToolStateSnapshot, onStart?: () => void) => Effect.suspend(() => {
      [logs, texts] = [collect(), collect()];
      return runtime.execute({ source }, { cwd: "/scratch", snapshot, onStart });
    }).pipe(Effect.map((result) => {
      if ("suspended" in result) throw new Error("no test of this fixture suspends its script");
      return { ...result, ...output() };
    })),
  };
}
