import { Redacted } from "effect";

import { Log } from "../../diagnostics/log.js";
import { askLoginShell, type LoginShellSource } from "../../environment/login-shell.js";
import { captureOwnedSecret, type OwnedSecretResult } from "../../owned-command.js";
import type { LauncherScope } from "../../process-supervisor.js";
import { shellCommandLaunch } from "../../process/shell-command.js";
import { apiKeyReference, type ApiKeyReference } from "./store/api-key-reference.js";

const log = Log.create({ service: "resolve-key" });

const COMMAND_TIMEOUT_MS = 10_000;
/** How long a variable that the login shell did not hold stays unset before a reader asks the shell again. Without
 *  this wait, each request of a profile with another route would first wait for a login shell that has no answer. */
const UNSET_VARIABLE_RETRY_MS = 60_000;

/** Runs the command that prints one referenced key: the helper that `!command` states, or the person's login shell
 *  for the variable that `$NAME` names. Injected, so auth resolution needs no launch capability of its own. The
 *  result is the capture seam's own outcome: a `Redacted` key, or exit metadata and nothing else. */
export type CredentialCommandRunner = (reference: ApiKeyReference) => Promise<OwnedSecretResult>;

/** Resolves one stored key: a literal value, the output of the helper a leading `!` names, or the variable that
 *  `$NAME` names (PI-MODEL-113). Undefined when a reference gave no key. The answer of the login shell is kept;
 *  `again` asks the shell once more, for a person who names the variable in a login after they set or changed it. */
export type KeyResolver = (value: string, options?: { readonly again?: boolean }) => Promise<Redacted.Redacted<string> | undefined>;

/** The production runner: the command runs in a container the guardian owns and
 *  its output is captured as a secret, never as text. A test names its own
 *  login shell with `shell`. */
export function createOwnedCredentialCommandRunner(scope: Pick<LauncherScope, "spawnOwned">, shell: LoginShellSource = {}): CredentialCommandRunner {
  return async (reference) => {
    if (reference.kind === "command") {
      const { argv, env } = shellCommandLaunch(reference.command);
      return captureOwnedSecret(scope, argv, { timeoutMs: COMMAND_TIMEOUT_MS, env });
    }
    let failed: OwnedSecretResult = { tag: "failed", failure: { exitCode: null, timedOut: false } };
    const answer = await askLoginShell(shell, `printf '\\0'; printenv ${reference.name}; printf '\\0'`, async (command, launch) => {
      // A shell that could not start in one mode can still start in the next.
      const result = await captureOwnedSecret(scope, command, { ...launch, framed: true }).catch(() => failed);
      if (result.tag === "captured") return { ok: true, value: result };
      failed = result;
      return { ok: false, reason: "the login shell gave no value" };
    });
    return answer.ok ? answer.value : failed;
  };
}

/** Why the variable `name` gave no key, for the person who named it: the variable, and every place that Flywheel
 *  looked in. */
export function unsetVariableReason(name: string, platform: NodeJS.Platform = process.platform): string {
  return `$${name} is not set. Flywheel looked ${platform === "win32" ? "only in its own environment, because Windows has no login shell to ask" : "in its own environment and in your login shell"}.`;
}

/** One read of a variable from the login shell. It still runs until `settled` is set, and every reader joins it. */
interface VariableRead {
  readonly value: Promise<Redacted.Redacted<string> | undefined>;
  settled?: { readonly found: boolean; readonly atMs: number };
}

export function createKeyResolver(run: CredentialCommandRunner, { environment = process.env, platform = process.platform, now = Date.now }: {
  /** Flywheel's own environment, where a variable is read first. */
  readonly environment?: { readonly [name: string]: string | undefined };
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
} = {}): KeyResolver {
  // One resolution per helper per resolver. Re-running the helper on every
  // auth-context read would be slow and could re-prompt a credential agent, so
  // the entry is the operation itself: concurrent readers of one credential
  // join the flight already running instead of starting a second. A helper that
  // delivered nothing is dropped rather than remembered, so the next read
  // retries it.
  const resolutions = new Map<string, Promise<Redacted.Redacted<string> | undefined>>();
  const variables = new Map<string, VariableRead>();

  const runHelper = (value: string, reference: ApiKeyReference): Promise<Redacted.Redacted<string> | undefined> => {
    const running = resolutions.get(value);
    if (running) return running;

    const resolution = run(reference).then(
      (result) => {
        if (result.tag === "captured") return result.value;
        log.info("credential helper delivered no key", { exitCode: result.failure.exitCode, timedOut: result.failure.timedOut });
        resolutions.delete(value);
        return undefined;
      },
      () => {
        // A launch that never happened: the scope refused it, or the shell is
        // missing. The reason is not reported, because a rejection raised
        // around a credential helper is the one place a partial secret could
        // ride out in an error message.
        log.info("credential helper could not be run");
        resolutions.delete(value);
        return undefined;
      },
    );
    resolutions.set(value, resolution);
    return resolution;
  };

  const askShell = (reference: Extract<ApiKeyReference, { readonly kind: "variable" }>, again: boolean): VariableRead["value"] => {
    const held = variables.get(reference.name);
    const due = held?.settled !== undefined && (again || (!held.settled.found && now() - held.settled.atMs >= UNSET_VARIABLE_RETRY_MS));
    if (held !== undefined && !due) return held.value;

    const startedAt = performance.now();
    const read: VariableRead = {
      value: run(reference).catch((): OwnedSecretResult => ({ tag: "failed", failure: { exitCode: null, timedOut: false } })).then((result) => {
        const durationMs = Math.round(performance.now() - startedAt);
        read.settled = { found: result.tag === "captured", atMs: now() };
        if (result.tag === "captured") {
          log.info("the login shell gave the variable of an API key", { durationMs });
          return result.value;
        }
        const evidence = { durationMs, exitCode: result.failure.exitCode, timedOut: result.failure.timedOut };
        // A variable that stays unset is asked for again, so only the first answer is a record.
        if (held?.settled?.found === false) log.debug("the login shell still has no variable for an API key", evidence);
        else log.info("the login shell has no variable for an API key", evidence);
        return undefined;
      }),
    };
    variables.set(reference.name, read);
    return read.value;
  };

  return (value, options) => {
    const reference = apiKeyReference(value);
    if (reference === undefined) return Promise.resolve(Redacted.make(value));
    if (reference.kind === "command") return runHelper(value, reference);
    const own = environment[reference.name]?.trim();
    if (own) return Promise.resolve(Redacted.make(own));
    // Windows has no login shell to ask.
    return platform === "win32" ? Promise.resolve(undefined) : askShell(reference, options?.again === true);
  };
}
