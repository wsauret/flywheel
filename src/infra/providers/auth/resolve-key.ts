import { Redacted } from "effect";

import { Log } from "../../diagnostics/log.js";
import { askLoginShell, type LoginShellSource } from "../../environment/login-shell.js";
import { captureOwnedSecret, type OwnedSecretResult } from "../../owned-command.js";
import type { LauncherScope } from "../../process-supervisor.js";
import { shellCommandLaunch } from "../../process/shell-command.js";
import { apiKeyReference, type ApiKeyReference } from "./store/api-key-reference.js";

const log = Log.create({ service: "resolve-key" });

const COMMAND_TIMEOUT_MS = 10_000;
/** How long a variable that the login shell did not hold, or a command that timed out, gives no key before a reader asks
 *  again. Without this wait, each request of a profile with another route would first wait for a login shell or a command
 *  that has no answer. A command that fails at once is run again by the next reader. */
const FAILED_READ_RETRY_MS = 60_000;

/** Runs the command that prints one referenced key: the helper that `!command` states, or the person's login shell
 *  for the variable that `$NAME` names. Injected, so auth resolution needs no launch capability of its own. The
 *  result is the capture seam's own outcome: a `Redacted` key, or exit metadata and nothing else. */
export type CredentialCommandRunner = (reference: ApiKeyReference) => Promise<OwnedSecretResult>;

type CredentialCommandFailure = Extract<OwnedSecretResult, { readonly tag: "failed" }>["failure"];

/** Resolves one stored key: a literal value, the output of the helper a leading `!` names, or the variable that
 *  `$NAME` names (PI-MODEL-113). Undefined when a reference gave no key. A key that a reference gave is kept;
 *  `again` reads it once more, for a person who enters the reference in a login after they set or changed the key.
 *  `onReadFailure` receives how the command or the login shell ended without a key. */
export type KeyResolver = (value: string, options?: { readonly again?: boolean; readonly onReadFailure?: (failure: CredentialCommandFailure) => void }) => Promise<Redacted.Redacted<string> | undefined>;

/** A stored key names a command or a variable that gave no key. The message states the cause for the person and never
 *  the command, which can hold a secret, or its output. */
export class KeyUnavailableError extends Error {
  override readonly name = "KeyUnavailableError";
}

/** The key that `stored` is or names. Rejects with a `KeyUnavailableError` when it gives none. */
export async function requireKey(resolveKey: KeyResolver, stored: string, options?: { readonly again?: boolean }): Promise<Redacted.Redacted<string>> {
  let failure: CredentialCommandFailure | undefined;
  const key = await resolveKey(stored, { ...options, onReadFailure: (reported) => { failure = reported; } });
  if (key !== undefined) return key;
  const reference = apiKeyReference(stored);
  throw new KeyUnavailableError(reference?.kind === "variable" ? unsetVariableReason(reference.name) : helperFailureReason(failure));
}

function helperFailureReason(failure: CredentialCommandFailure | undefined): string {
  const subject = "The command that gives this API key";
  if (failure === undefined) return `${subject} could not run.`;
  if (failure.timedOut) return `${subject} did not finish in ${COMMAND_TIMEOUT_MS / 1_000} seconds.`;
  if (failure.exitCode === 0) return `${subject} printed no usable key.`;
  return failure.exitCode === null ? `${subject} was stopped before it gave a key.` : `${subject} failed with exit code ${failure.exitCode}.`;
}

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

/** One read of a referenced key from its command or the login shell. It still runs until `settled` is set, and every
 *  reader joins it. The result is undefined when nothing could be launched. */
interface KeyRead {
  readonly result: Promise<OwnedSecretResult | undefined>;
  settled?: { readonly found: boolean; readonly retryAtMs: number };
}

export function createKeyResolver(run: CredentialCommandRunner, { environment = process.env, platform = process.platform, now = Date.now }: {
  /** Flywheel's own environment, where a variable is read first. */
  readonly environment?: { readonly [name: string]: string | undefined };
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
} = {}): KeyResolver {
  // One read per stored reference per resolver: running a helper again for every
  // request would be slow and could prompt for a password each time.
  const reads = new Map<string, KeyRead>();

  const read = (stored: string, reference: ApiKeyReference, again: boolean): KeyRead["result"] => {
    const held = reads.get(stored);
    const due = held?.settled !== undefined && (again || (!held.settled.found && now() >= held.settled.retryAtMs));
    if (held !== undefined && !due) return held.result;

    const startedAt = performance.now();
    // A launch that never happened: the scope refused it, or the shell is missing. The reason is not reported, because
    // a rejection raised around a credential helper is the one place a partial secret could ride out in an error message.
    const started: KeyRead = {
      result: run(reference).catch((): undefined => undefined).then((result) => {
        const found = result?.tag === "captured";
        const failure = result?.tag === "failed" ? result.failure : undefined;
        started.settled = { found, retryAtMs: now() + (reference.kind === "variable" || failure?.timedOut === true ? FAILED_READ_RETRY_MS : 0) };
        const evidence = { source: reference.kind, durationMs: Math.round(performance.now() - startedAt), ...(found ? {} : { launched: result !== undefined, exitCode: failure?.exitCode ?? null, timedOut: failure?.timedOut ?? false }) };
        // A reference that stays without a key is read again, so only the first answer is a record.
        if (found) log.info("the reference of an API key gave the key", evidence);
        else if (held?.settled?.found === false) log.debug("the reference of an API key still gives no key", evidence);
        else log.info("the reference of an API key gave no key", evidence);
        return result;
      }),
    };
    reads.set(stored, started);
    return started.result;
  };

  return async (value, options) => {
    const reference = apiKeyReference(value);
    if (reference === undefined) return Redacted.make(value);
    if (reference.kind === "variable") {
      const own = environment[reference.name]?.trim();
      if (own) return Redacted.make(own);
      // Windows has no login shell to ask.
      if (platform === "win32") return undefined;
    }
    const result = await read(value, reference, options?.again === true);
    if (result?.tag === "captured") return result.value;
    if (result !== undefined) options?.onReadFailure?.(result.failure);
    return undefined;
  };
}
