import { readFileSync, rmSync } from "node:fs";
import { basename, dirname } from "node:path";
import { Redacted } from "effect";
import { Log } from "../../../../infra/diagnostics/log.js";
import { openContainedDirectory } from "../../../../infra/platform/files/descriptor-directory.js";
import { errnoCode } from "../../../../infra/platform/files/system-error.js";
import type { ExternalAccount } from "../../../../infra/providers/auth/provider-account.js";
import type { LauncherScope } from "../../../../infra/process-supervisor.js";
import { cliLaunch, type ClaudeAgentSdkSeams } from "../cli-launch.js";
import { SETUP_TOKEN_PREFIX, setupTokenPath } from "../names.js";

// A setup token is the one Claude credential that Flywheel stores (PI-MODEL-112, ARCH-BOUNDARIES-012). It lies in the
// config directory of its login, and only the engine receives it.

const log = Log.create({ service: "provider-claude-agent-sdk" });
const warnedFiles = new Set<string>();

/** The setup token that the person pasted, or undefined for anything else, such as the code of the sign-in page. A
 *  terminal wraps the long token that `claude setup-token` prints, so a copy of it can hold line breaks, which are no
 *  part of the token. */
export function pastedSetupToken(pasted: Redacted.Redacted<string>): Redacted.Redacted<string> | undefined {
  const text = Redacted.value(pasted).replace(/\s+/gu, "");
  return text.startsWith(SETUP_TOKEN_PREFIX) ? Redacted.make(text) : undefined;
}

/** Writes the setup token of the login in `configDir`, in place of an earlier one, so that only its owner can read it.
 *  The private directory gives that protection on Windows too, where a file mode does not. */
export function writeSetupToken(configDir: string, token: Redacted.Redacted<string>): void {
  const directory = openContainedDirectory(dirname(configDir), [basename(configDir)], { privateDirectories: true, noFollowBase: true });
  try {
    const failure = directory.writeFile(basename(setupTokenPath(configDir)), JSON.stringify({ version: 1, token: Redacted.value(token) }));
    if (failure !== undefined) throw failure;
  } finally {
    directory.close();
  }
}

/** The setup token of the login in `configDir`, or undefined when the engine keeps the login itself. A file with other
 *  content is kept and gives no token, with one warning. Throws when the file is there and cannot be read. */
export function readSetupToken(configDir: string): Redacted.Redacted<string> | undefined {
  const path = setupTokenPath(configDir);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return undefined;
    throw error;
  }
  const token = storedToken(text);
  if (token === undefined && !warnedFiles.has(path)) {
    warnedFiles.add(path);
    log.warn("a setup token file does not have the known format; it is ignored and kept", { path });
  }
  return token;
}

function storedToken(text: string): Redacted.Redacted<string> | undefined {
  try {
    const stored: unknown = JSON.parse(text);
    return typeof stored === "object" && stored !== null && "version" in stored && stored.version === 1 && "token" in stored && typeof stored.token === "string"
      ? pastedSetupToken(Redacted.make(stored.token))
      : undefined;
  } catch {
    return undefined;
  }
}

/** Deletes the setup token of the login in `configDir`, when it has one. */
export function removeSetupToken(configDir: string): void {
  rmSync(setupTokenPath(configDir), { force: true });
}

/** The account of a setup token. The engine names no account for a token, so the login's own folder is the account:
 *  a new token in the same folder keeps it. The last four characters tell a person two tokens apart. */
export function setupTokenAccount(configDir: string, token: Redacted.Redacted<string>): ExternalAccount {
  return { accountId: basename(configDir), identity: `Setup token \u2022\u2022\u2022\u2022${Redacted.value(token).slice(-4)}`, configDir, token };
}

/** Why Flywheel did not store a pasted setup token. */
type SetupTokenFault =
  /** The account to log in again left the profile. */
  | "account-gone"
  /** The profile already holds the token. */
  | "duplicate"
  | "engine-failed"
  /** Claude refused the token. */
  | "refused"
  /** Claude answered with another error status. */
  | "error-status"
  | "no-answer";

/** A setup token that Flywheel did not store. The message is the reason as the person reads it, without the token. */
export class SetupTokenError extends Error {
  constructor(readonly fault: SetupTokenFault, message: string) {
    super(message);
    this.name = "SetupTokenError";
  }
}

/** The model of the check's token count. A service that does not serve it to the login still accepted the token. */
const CHECK_MODEL = "claude-haiku-5-5";
/** How long the check may take: the engine's start and one token count. */
const CHECK_TIMEOUT_MS = 60_000;

/**
 * Asks Claude whether it accepts `token`, with the engine's free token count (`probeCliModel`), which sends no model
 * request. The engine runs on `configDir` and gets the token only in its own environment. Resolves when Claude
 * accepted the token, and rejects with a `SetupTokenError` when Claude refused it, gave no answer, or could not be asked. An
 * abort of `signal` rejects with its reason. Nothing here stores the token.
 */
export async function checkSetupToken(configDir: string, token: Redacted.Redacted<string>, { launcher, signal }: { readonly launcher: LauncherScope; readonly signal: AbortSignal }, seams: ClaudeAgentSdkSeams): Promise<void> {
  const launch = cliLaunch({ type: "external", configDir, token }, launcher, seams);
  if (launch.kind !== "ready") throw engineFailed();
  const deadline = AbortSignal.timeout(CHECK_TIMEOUT_MS);
  // The Agent SDK loads only when an engine starts.
  const probe = seams.probeModel ?? (await import("../engine/query-launcher.js")).probeCliModel;
  const { totalTokens, refused, failedStatus } = await probe(launch.config, CHECK_MODEL, AbortSignal.any([signal, deadline])).catch(() => {
    signal.throwIfAborted();
    throw deadline.aborted ? noAnswer() : engineFailed();
  });
  if (totalTokens > 0 || refused) return;
  if (failedStatus === undefined) throw noAnswer();
  if (failedStatus === 401 || failedStatus === 403) {
    throw new SetupTokenError("refused", `Claude refused this token (HTTP ${failedStatus})${failedStatus === 401 ? ": it is invalid, expired, or revoked" : ""}. Nothing was stored. Make a new one with claude setup-token.`);
  }
  throw new SetupTokenError("error-status", `Claude could not check this token (HTTP ${failedStatus}). Nothing was stored. Try again later.`);
}

// The engine's own error stays out of the message, because it can quote what the engine was started with.
function engineFailed(): SetupTokenError {
  return new SetupTokenError("engine-failed", "The Claude engine did not run, so Flywheel could not check this token. Nothing was stored. Run flywheel doctor to find the cause.");
}

function noAnswer(): SetupTokenError {
  return new SetupTokenError("no-answer", "Claude did not answer the check of this token. Nothing was stored. Check the network connection, then try again.");
}
