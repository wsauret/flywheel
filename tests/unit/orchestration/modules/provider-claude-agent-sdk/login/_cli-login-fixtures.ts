import type { FileSink } from "bun";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeBrowserHandoff } from "../../../../../../src/infra/platform/browser-handoff.js";
import type { OsAccount } from "../../../../../../src/infra/platform/os-account.js";
import type { LauncherScope } from "../../../../../../src/infra/process-supervisor.js";
import type { EngineHost } from "../../../../../../src/infra/providers/claude-engine.js";
import type { OwnedProcess, OwnedProcessExit } from "../../../../../../src/infra/supervision/launch/owned-subprocess.js";
import { errorMessage } from "../../../../../../src/infra/diagnostics/error-message.js";
import type { ClaudeProfile } from "../../../../../../src/orchestration/modules/provider-claude-agent-sdk/login/cli-login.js";
import type { LoginKey } from "../../../../../../src/orchestration/modules/provider-claude-agent-sdk/login-observations.js";

export const CLI = "/scratch/bin/claude";
export const STATE = "abc";
export const AUTHORIZE_URL = `https://claude.com/cai/oauth/authorize?code=true&state=${STATE}`;
export const FLYWHEEL_EXECUTABLE = "C:\\Flywheel\\flywheel.exe";

/** Writes the CLI's global config for a login, as the CLI does: a token-free `oauthAccount` beside other state. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the oauthAccount that the Claude CLI writes, in any shape
export function writeLogin(path: string, oauthAccount: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify({ numStartups: 3, projects: {}, oauthAccount }));
}

/** Why `login` failed, or undefined when it completed. A login that never ends then fails its test at the time limit;
 *  `expect(login).rejects` blocks the event loop of Bun 1.4.4, so the limit never comes and the run hangs. */
export async function loginFailure(login: Promise<unknown>): Promise<string | undefined> {
  return await login.then(() => undefined, errorMessage);
}

function stream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const readable = new ReadableStream<Uint8Array>({ start(handle) { controller = handle; } });
  return { readable, write: (text: string) => controller.enqueue(new TextEncoder().encode(text)), close: () => controller.close() };
}

interface FakeCliRun {
  readonly command: readonly string[];
  readonly env: { readonly [name: string]: string | undefined };
}

/**
 * A launcher that plays the CLI's `auth login`: like CLI 2.1.332, it prints the manual URL on its own line after
 * "visit:", waits for a pasted `code#state` line on stdin, then writes `onCode`'s login into the global config of the
 * directory it was started on and exits 0, or prints a failure to stderr and exits 1 when `onCode` returns a failure.
 * Like CLI 2.1.332, it reads every line of its piped stdin, and a line that is not `code#state`, or for which `onCode`
 * returns a refusal, gets the refusal on stderr while the CLI waits on for another line. Like that CLI, a login runs a `BROWSER` path with the URL as its
 * one argument and the CLI's environment; Flywheel's executable as `BROWSER` is the browser handoff helper. `auth
 * logout` exits with `logoutCode`.
 */
export function fakeCli(account: OsAccount, onCode: (code: string) => { readonly oauthAccount: unknown } | { readonly failure: string } | { readonly refusal: string }, logoutCode = 0) {
  const runs: FakeCliRun[] = [];
  const pasted: string[] = [];
  let terminated = 0;
  const launcher: LauncherScope = {
    spawnOwned: async (command, options) => {
      const env = options?.env ?? {};
      runs.push({ command, env });
      const stdout = stream();
      const stderr = stream();
      const exit = Promise.withResolvers<OwnedProcessExit>();
      const finish = (code: number): void => {
        stdout.close();
        stderr.close();
        exit.resolve({ code, signal: null, statusOf: "payload", ownership: "surrendered" });
      };
      const configPath = env.CLAUDE_CONFIG_DIR === undefined ? join(account.home, ".claude.json") : join(env.CLAUDE_CONFIG_DIR, ".claude.json");
      const stdin: FileSink = {
        write: (chunk) => {
          const line = (typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)).trim();
          pasted.push(line);
          const [code, state] = line.split("#");
          const outcome = !code || !state ? { refusal: "That doesn't look like the full code. Copy all of it, including the # in the middle." } : onCode(line);
          if ("refusal" in outcome) stderr.write(`${outcome.refusal}\n`);
          else if ("failure" in outcome) {
            stderr.write(`Login failed: ${outcome.failure}\n`);
            finish(1);
          } else {
            writeLogin(configPath, outcome.oauthAccount);
            stdout.write("Login successful.\n");
            finish(0);
          }
          return 0;
        },
        flush: () => 0,
        end: () => 0,
        start: () => {},
        ref: () => {},
        unref: () => {},
      };
      if (command[2] === "logout") queueMicrotask(() => finish(logoutCode));
      else {
        if (env.BROWSER === FLYWHEEL_EXECUTABLE) writeBrowserHandoff([env.BROWSER, AUTHORIZE_URL], env);
        stdout.write("Opening browser to sign in…\n");
        stdout.write("If the browser didn't open, visit:\n");
        stdout.write(`\u001B[1m${AUTHORIZE_URL}\u001B[22m\n`);
        stdout.write("Paste code here if prompted > ");
      }
      const owned: OwnedProcess = {
        pid: 4242, token: "token", stdin, stdout: stdout.readable, stderr: stderr.readable, exited: exit.promise,
        terminate: async () => { terminated += 1; finish(143); return await exit.promise; },
      };
      return owned;
    },
    adoptOwned: () => Promise.reject(new Error("no adoption")),
    open: () => launcher,
    close: async () => ({ settled: true }),
  };
  return { launcher, runs, pasted, terminated: () => terminated };
}

/** The fixtures that need directories, which `temporaryDirectory` makes and the test file removes. */
export function cliLoginFixtures(temporaryDirectory: (prefix: string) => string) {
  /** The engine host of one test: the fake engine, the test's account, no host variables, and a private directory
   *  that the login and logout commands run in. */
  function engineHost(account: OsAccount): EngineHost {
    return { enginePath: CLI, account, platform: "linux", hostEnvironment: {}, timeZone: "UTC", temporaryDirectory: temporaryDirectory("claude-login-tmp-") };
  }

  /** The profile in `authDir` of `account`'s Flywheel home, which adds each login that ends to `forgotten`. */
  function profile(authDir: string, account: OsAccount, forgotten: LoginKey[] = []): ClaudeProfile {
    return { authDir, host: engineHost(account), accountHome: account.home, checkToken: async () => { throw new Error("no setup token in this test"); }, forget: (login) => { forgotten.push(login); } };
  }

  /** A scratch OS account whose own `claude` is logged in, and the auth directories of two profiles in its Flywheel
   *  home. Flywheel never reads, lists, or changes that login. */
  function place() {
    const home = temporaryDirectory("claude-cli-login-");
    writeLogin(join(home, ".claude.json"), { accountUuid: "uuid-person", emailAddress: "person@example.com" });
    const profiles = join(home, ".flywheel", "auth", "profiles");
    return { account: { home, user: "tester" } satisfies OsAccount, authDir: join(profiles, "default"), otherAuthDir: join(profiles, "work") };
  }

  return { engineHost, profile, place };
}
