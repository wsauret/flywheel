import { describe, expect, test } from "bun:test";
import { Redacted } from "effect";
import type { OwnedSecretResult } from "../../../../../src/infra/owned-command.js";
import type { OwnedProcess, OwnedProcessExit } from "../../../../../src/infra/supervision/launch/owned-subprocess.js";
import type { OwnedLaunchOptions } from "../../../../../src/infra/supervision/launch/owned-subprocess-backend.js";
import {
  createKeyResolver,
  unsetVariableReason,
  createOwnedCredentialCommandRunner,
  type CredentialCommandRunner,
  type KeyResolver,
} from "../../../../../src/infra/providers/auth/resolve-key.js";

function captured(value: string): OwnedSecretResult {
  return { tag: "captured", value: Redacted.make(value) };
}

function failed(exitCode: number | null, timedOut = false): OwnedSecretResult {
  return { tag: "failed", failure: { exitCode, timedOut } };
}

interface Launch {
  readonly argv: readonly string[];
  readonly options: OwnedLaunchOptions | undefined;
}

const valueOf = async (key: ReturnType<KeyResolver>): Promise<string | undefined> => {
  const resolved = await key;
  return resolved && Redacted.value(resolved);
};

/** A launcher scope that records each launch and answers it with a helper that
 *  prints `stdout`, or what `stdout` gives for the command line, and exits cleanly. */
function recordingScope(stdout: string | ((argv: readonly string[]) => string)) {
  const launches: Launch[] = [];
  const exited = Promise.resolve<OwnedProcessExit>({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" });
  const stream = (text: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (text.length > 0) controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    });
  const scope = {
    spawnOwned(argv: readonly string[], options?: OwnedLaunchOptions): Promise<OwnedProcess> {
      launches.push({ argv: [...argv], options });
      return Promise.resolve({ pid: 4242, token: "owned:test", stdin: undefined, stdout: stream(typeof stdout === "string" ? stdout : stdout(argv)), stderr: stream(""), exited, terminate: () => exited });
    },
  };
  return { scope, launches };
}

/** The command line the launched shell parses. cmd expands `%NAME%` from the
 *  launch environment before it parses, and Windows argument quoting escapes
 *  each `"` as `\"`, which cmd does not read, so on Windows no argument may
 *  carry a quote. */
function commandTheShellParses({ argv, options }: Launch): string {
  const line = argv.at(-1) ?? "";
  if (process.platform !== "win32") return line;
  expect(argv.filter((arg) => arg.includes('"'))).toEqual([]);
  return line.replace(/%([^%]+)%/g, (whole, name: string) => options?.env?.[name] ?? whole);
}

/** A runner that records what it was asked for, so a test can prove how many
 *  operations one credential caused. */
function recordingRunner(answer: (command: string) => Promise<OwnedSecretResult>) {
  const commands: string[] = [];
  const run: CredentialCommandRunner = (reference) => {
    const asked = reference.kind === "command" ? reference.command : `$${reference.name}`;
    commands.push(asked);
    return answer(asked);
  };
  return { run, commands };
}

describe("a key resolver", () => {
  test("returns a literal value without running anything", async () => {
    const runner = recordingRunner(() => Promise.reject(new Error("a literal key must not launch")));
    const resolve = createKeyResolver(runner.run);

    const result = await resolve("[redacted secret]");

    expect(result && Redacted.value(result)).toBe("[redacted secret]");
    expect(runner.commands).toEqual([]);
  });

  test("shares one operation per helper across concurrent and later readers", async () => {
    const pending = Promise.withResolvers<OwnedSecretResult>();
    const runner = recordingRunner((command) => command === "home-key" ? Promise.resolve(captured("home")) : pending.promise);
    const resolve = createKeyResolver(runner.run);

    const key = "!print-my-key --scope work";
    const both = Promise.all([resolve(key), resolve(key)]);
    pending.resolve(captured("helper-key"));
    const [first, second] = await both;

    expect(first && Redacted.value(first)).toBe("helper-key");
    expect(second && Redacted.value(second)).toBe("helper-key");
    const home = await resolve("!home-key");
    expect(home && Redacted.value(home)).toBe("home");
    const cached = await resolve(key);
    expect(cached && Redacted.value(cached)).toBe("helper-key");
    expect(runner.commands).toEqual(["print-my-key --scope work", "home-key"]);
  });

  test("reports no key when the helper could not be run at all", async () => {
    const runner = recordingRunner(() => Promise.reject(new Error("launcher scope is closed")));
    const resolve = createKeyResolver(runner.run);

    expect(await resolve("!print-my-key")).toBeUndefined();
  });

  test("hands the shell a helper command with quoted parts intact", async () => {
    const { scope, launches } = recordingScope("helper-key\n");
    const resolve = createKeyResolver(createOwnedCredentialCommandRunner(scope));
    const command = `"C:\\Program Files\\x\\op.exe" read "op://vault/key" | findstr key`;

    const result = await resolve(`!${command}`);

    expect(result && Redacted.value(result)).toBe("helper-key");
    expect(launches).toHaveLength(1);
    expect(commandTheShellParses(launches[0]!)).toBe(command);
  });

  test("the next reader runs a helper that failed again, but one that timed out holds up no request for a minute", async () => {
    let atMs = 0;
    const answers = [failed(1), failed(null, true), captured("late-key")];
    const runner = recordingRunner(() => Promise.resolve(answers.shift() ?? failed(1)));
    const resolve = createKeyResolver(runner.run, { now: () => atMs });

    for (let request = 0; request < 4; request++) expect(await valueOf(resolve("!slow-helper"))).toBeUndefined();
    expect(runner.commands).toHaveLength(2);
    atMs += 60_000;
    expect(await valueOf(resolve("!slow-helper"))).toBe("late-key");
  });

  test("a login runs a helper again, so a key that changed behind the same command replaces the kept one", async () => {
    const answers = [captured("refused-key"), failed(null, true), captured("new-key")];
    const runner = recordingRunner(() => Promise.resolve(answers.shift() ?? failed(1)));
    const resolve = createKeyResolver(runner.run);

    expect(await valueOf(resolve("!print-my-key"))).toBe("refused-key");
    expect(await valueOf(resolve("!print-my-key", { again: true }))).toBeUndefined();
    expect(await valueOf(resolve("!print-my-key", { again: true }))).toBe("new-key");
    expect(await valueOf(resolve("!print-my-key"))).toBe("new-key");
  });
});

describe("a key that names a variable", () => {
  const unset = { environment: {}, platform: "darwin" } as const;

  test("only a dollar sign and one shell name, and nothing else, is a name", async () => {
    const runner = recordingRunner(() => Promise.resolve(captured("from-shell")));
    const resolve = createKeyResolver(runner.run, unset);

    for (const name of ["$CORP_KEY", "$_", "$_key9", "$a"]) expect(await valueOf(resolve(name))).toBe("from-shell");
    const keys = ["sk-$abc", "$", "$1KEY", "$CORP-KEY", "$CORP KEY", "$CORP_KEY.x", `\${CORP_KEY}`, "$$CORP_KEY", "$CORP_KEY\n", " $CORP_KEY", "$CLÉ", "$(id)"];
    for (const key of keys) expect(await valueOf(resolve(key))).toBe(key);
    expect(runner.commands).toEqual(["$CORP_KEY", "$_", "$_key9", "$a"]);
  });

  test("Flywheel's own environment wins over the login shell, also when a login asks again", async () => {
    const runner = recordingRunner(() => Promise.resolve(captured("changed-in-startup-file")));
    const resolve = createKeyResolver(runner.run, { environment: { CORP_KEY: " from-terminal\n", EMPTY_KEY: " " }, platform: "darwin" });

    // The service keeps the terminal's value, also when a login asks again after the person changed the startup file.
    expect(await valueOf(resolve("$CORP_KEY"))).toBe("from-terminal");
    expect(await valueOf(resolve("$CORP_KEY", { again: true }))).toBe("from-terminal");
    expect(runner.commands).toEqual([]);
    // An empty variable is not set.
    expect(await valueOf(resolve("$EMPTY_KEY"))).toBe("changed-in-startup-file");
  });

  test("one read of the login shell serves every request and is kept until a login asks again", async () => {
    const pending = Promise.withResolvers<OwnedSecretResult>();
    const answers = [pending.promise, Promise.resolve(captured("rotated"))];
    const runner = recordingRunner(() => answers.shift() ?? Promise.reject(new Error("one read too many")));
    const resolve = createKeyResolver(runner.run, unset);

    const requests = Promise.all([valueOf(resolve("$CORP_KEY")), valueOf(resolve("$CORP_KEY")), valueOf(resolve("$CORP_KEY", { again: true }))]);
    pending.resolve(captured("first"));

    expect(await requests).toEqual(["first", "first", "first"]);
    expect(await valueOf(resolve("$CORP_KEY"))).toBe("first");
    expect(runner.commands).toHaveLength(1);
    expect(await valueOf(resolve("$CORP_KEY", { again: true }))).toBe("rotated");
    expect(await valueOf(resolve("$CORP_KEY"))).toBe("rotated");
    expect(runner.commands).toHaveLength(2);
  });

  test("a variable that is not set starts no login shell per request, but a login and a later minute ask again", async () => {
    let atMs = 0;
    const answers = [failed(0), failed(0), captured("set-now")];
    const runner = recordingRunner(() => Promise.resolve(answers.shift() ?? failed(0)));
    const resolve = createKeyResolver(runner.run, { ...unset, now: () => atMs });

    expect(await valueOf(resolve("$CORP_KEY"))).toBeUndefined();
    expect(await valueOf(resolve("$CORP_KEY"))).toBeUndefined();
    expect(runner.commands).toHaveLength(1);
    expect(await valueOf(resolve("$CORP_KEY", { again: true }))).toBeUndefined();
    expect(runner.commands).toHaveLength(2);
    atMs += 60_000;
    expect(await valueOf(resolve("$CORP_KEY"))).toBe("set-now");
  });

  test("Windows reads only its own environment", async () => {
    const runner = recordingRunner(() => Promise.reject(new Error("Windows has no login shell")));
    const resolve = createKeyResolver(runner.run, { environment: { CORP_KEY: "own" }, platform: "win32" });

    expect(await valueOf(resolve("$CORP_KEY"))).toBe("own");
    expect(await valueOf(resolve("$OTHER_KEY"))).toBeUndefined();
    expect(runner.commands).toEqual([]);
    expect(unsetVariableReason("OTHER_KEY", "win32")).toBe("$OTHER_KEY is not set. Flywheel looked only in its own environment, because Windows has no login shell to ask.");
    expect(unsetVariableReason("OTHER_KEY", "linux")).toBe("$OTHER_KEY is not set. Flywheel looked in its own environment and in your login shell.");
  });

  test("asks the interactive login shell and then the login shell for that one variable", async () => {
    const { scope, launches } = recordingScope((argv) => argv.includes("-i") ? "Welcome back\n\0\0" : "Welcome back\n\0made-up-value\n\0Goodbye");
    const shell = { env: () => ({ SHELL: "/bin/zsh", HOME: "/elsewhere", ZDOTDIR: "/poisoned" }), home: () => "/Users/person", registeredShells: () => new Set(["/bin/zsh"]) };
    const resolve = createKeyResolver(createOwnedCredentialCommandRunner(scope, shell), unset);

    expect(await valueOf(resolve("$CORP_KEY"))).toBe("made-up-value");
    const script = "printf '\\0'; printenv CORP_KEY; printf '\\0'";
    expect(launches.map(({ argv }) => argv)).toEqual([["/bin/zsh", "-i", "-l", "-c", script], ["/bin/zsh", "-l", "-c", script]]);
    expect(launches[0]?.options?.env).toEqual({ SHELL: "/bin/zsh", HOME: "/Users/person" });
  });
});
