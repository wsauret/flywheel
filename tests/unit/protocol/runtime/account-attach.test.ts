import { describe, expect, it } from "bun:test";
import { Redacted } from "effect";
import { encodeServeStatusRecord } from "../../../../src/protocol/runtime/serve-handshake";
import {
  createAccountAttachReader,
  createAccountAttachResponseReader,
  createAccountModuleAnswerReader,
  encodeAccountAttach,
  encodeAccountAttachResponse,
  newAccountAttachCredential,
} from "../../../../src/protocol/runtime/account-attach";

const encoder = new TextEncoder();
const identity = "a".repeat(64);
const bundle = { dir: "/opt/flywheel/webview/editor", identity };

describe("AccountAttach", () => {
  it("reports split and coalesced startup phases before ready and preserves trailing RPC bytes", () => {
    const phases = [{ label: "Preparing workspace state" }, { label: "Upgrading stored facts", progress: { step: 2, total: 3 } }];
    const starting = encoder.encode(encodeAccountAttachResponse({ kind: "starting" }));
    const records = encoder.encode(phases.map((phase) => encodeServeStatusRecord({ flywheel: "serve.startup.phase", ...phase })).join(""));
    const ready = encoder.encode(encodeAccountAttachResponse({ kind: "ready" }));
    const protocol = Uint8Array.of(0, 255, 10, 4);
    const reported: unknown[] = [];
    const stream = createAccountAttachResponseReader((phase) => reported.push(phase));
    expect(stream.push(starting)).toEqual({ kind: "starting" });
    expect(stream.push(records.subarray(0, 7))).toEqual({ kind: "pending" });
    expect(stream.push(Uint8Array.of(...records.subarray(7), ...ready.subarray(0, -4)))).toEqual({ kind: "pending" });
    expect(reported).toEqual(phases);
    expect(stream.push(Uint8Array.of(...ready.subarray(-4), ...protocol))).toEqual({ kind: "ready", remainder: protocol });
    const wire = Uint8Array.of(...starting, ...records, ...ready);
    expect(createAccountAttachResponseReader().push(wire)).toEqual({ kind: "ready", remainder: new Uint8Array(0) });
    const reader = createAccountAttachResponseReader();
    expect(reader.push(encoder.encode('{"flywheel":"serve.startup.phase","label":"bad","progress":{"step":4,"total":3}}\n')).kind).toBe("failed");
  });
  it("mints independent CSPRNG credentials", () => {
    const first = newAccountAttachCredential();
    const second = newAccountAttachCredential();
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(second).not.toBe(first);
  });

  it("accepts a split bounded JSON line and preserves every byte after its delimiter", () => {
    const credential = newAccountAttachCredential();
    const canonicalized: string[] = [];
    const reader = createAccountAttachReader({
      credential: Redacted.make(credential),
      canonicalizeProjectRoot: (root) => {
        canonicalized.push(root);
        return `/canonical${root}`;
      },
    });
    const frame = encoder.encode(encodeAccountAttach({ intent: "runtime", projectRoot: "/project", credential }));
    expect(reader.push(frame.subarray(0, 7))).toEqual({ kind: "pending" });
    const payload = Uint8Array.of(0, 255, 10, 4);
    const joined = new Uint8Array(frame.length - 7 + payload.length);
    joined.set(frame.subarray(7));
    joined.set(payload, frame.length - 7);
    const result = reader.push(joined);
    expect(result).toEqual({
      kind: "accepted",
      intent: "runtime",
      projectRoot: "/canonical/project",
      remainder: payload,
    });
    expect(canonicalized).toEqual(["/project"]);
  });

  it("rejects the credential before canonicalizing the project root", () => {
    let pathWork = 0;
    const reader = createAccountAttachReader({
      credential: Redacted.make(newAccountAttachCredential()),
      canonicalizeProjectRoot: (root) => {
        pathWork += 1;
        return root;
      },
    });
    const result = reader.push(encoder.encode(encodeAccountAttach({
      intent: "runtime",
      projectRoot: "/must-not-be-touched",
      credential: newAccountAttachCredential(),
    })));
    expect(result).toEqual({ kind: "rejected" });
    expect(pathWork).toBe(0);
  });

  it("authenticates a project-root-less cutover or restart without canonicalizing a path", () => {
    const credential = newAccountAttachCredential();
    let pathWork = 0;
    const canonicalizeProjectRoot = (root: string): string => {
      pathWork += 1;
      return root;
    };
    for (const intent of ["cutover", "restart"] as const) {
      const reader = createAccountAttachReader({ credential: Redacted.make(credential), canonicalizeProjectRoot });

      expect(reader.push(encoder.encode(encodeAccountAttach({
        intent,
        credential,
      })))).toEqual({ kind: "accepted", intent, remainder: new Uint8Array() });
    }
    expect(pathWork).toBe(0);
  });

  it("authenticates a project-root-less client attach and names its host", () => {
    const credential = newAccountAttachCredential();
    let pathWork = 0;
    const reader = createAccountAttachReader({
      credential: Redacted.make(credential),
      canonicalizeProjectRoot: (root) => {
        pathWork += 1;
        return root;
      },
    });

    expect(reader.push(encoder.encode(encodeAccountAttach({
      intent: "client",
      host: "editor",
      credential,
    })))).toEqual({ kind: "accepted", intent: "client", host: "editor", remainder: new Uint8Array() });
    expect(pathWork).toBe(0);
  });

  it("accepts a look at a project and keeps the protocol bytes that follow it", () => {
    const credential = newAccountAttachCredential();
    const reader = createAccountAttachReader({ credential: Redacted.make(credential), canonicalizeProjectRoot: (root) => `/canonical${root}` });
    const payload = Uint8Array.of(0, 255, 10, 4);
    expect(reader.push(Uint8Array.of(...encoder.encode(encodeAccountAttach({ intent: "look", projectRoot: "/project", project: "a-1", credential })), ...payload)))
      .toEqual({ kind: "accepted", intent: "look", projectRoot: "/canonical/project", project: "a-1", remainder: payload });
  });

  it("requires an explicit supported intent", () => {
    const credential = newAccountAttachCredential();
    const reader = createAccountAttachReader({
      credential: Redacted.make(credential),
      canonicalizeProjectRoot: (root) => root,
    });
    expect(reader.push(encoder.encode(`${JSON.stringify({
      flywheel: "account.attach",
      projectRoot: "/project",
      credential,
    })}\n`))).toEqual({ kind: "rejected" });
  });

  it("rejects an over-limit line before a delimiter", () => {
    const reader = createAccountAttachReader({
      credential: Redacted.make(newAccountAttachCredential()),
      canonicalizeProjectRoot: (root) => root,
    });
    expect(reader.push(new Uint8Array(4097).fill(32))).toEqual({ kind: "rejected" });
  });

  it("reads an explicit failed response", () => {
    const reader = createAccountAttachResponseReader();
    expect(reader.push(encoder.encode(encodeAccountAttachResponse({
      kind: "failed",
      error: "project preparation failed",
    })))).toEqual({ kind: "failed", error: "project preparation failed" });
  });

  it("reads the client bundle response and refuses a malformed identity", () => {
    expect(createAccountAttachResponseReader().push(encoder.encode(
      encodeAccountAttachResponse({ kind: "client", bundle }),
    ))).toEqual({ kind: "client", bundle });
    for (const invalid of [identity.toUpperCase(), identity.slice(1)]) {
      expect(createAccountAttachResponseReader().push(encoder.encode(
        encodeAccountAttachResponse({ kind: "client", bundle: { ...bundle, identity: invalid } }),
      ))).toEqual({ kind: "failed", error: "Account attach response is malformed" });
    }
  });

  it("reads the link that answers a browser attach, and refuses one without a link", () => {
    const link = `http://127.0.0.1:41000/#code=${"c".repeat(48)}`;
    expect(createAccountAttachResponseReader().push(encoder.encode(encodeAccountAttachResponse({ kind: "browser", link })))).toEqual({ kind: "browser", link });
    expect(createAccountAttachResponseReader().push(encoder.encode('{"flywheel":"account.browser"}\n'))).toEqual({ kind: "failed", error: "Account attach response is malformed" });
  });

  it("reads explicit cutover outcomes", () => {
    expect(createAccountAttachResponseReader().push(encoder.encode(
      encodeAccountAttachResponse({ kind: "busy" }),
    ))).toEqual({ kind: "busy" });
    expect(createAccountAttachResponseReader().push(encoder.encode(
      encodeAccountAttachResponse({ kind: "retiring" }),
    ))).toEqual({ kind: "retiring" });
  });

  it("authenticates a project-root-less module attach and carries its request unread", () => {
    const credential = newAccountAttachCredential();
    let pathWork = 0;
    const reader = createAccountAttachReader({
      credential: Redacted.make(credential),
      canonicalizeProjectRoot: (root) => {
        pathWork += 1;
        return root;
      },
    });
    const request = { type: "remote.pair.open", relayUrl: "wss://relay.example.test" };

    expect(reader.push(encoder.encode(encodeAccountAttach({ intent: "module", module: "remote", request, credential }))))
      .toEqual({ kind: "accepted", intent: "module", module: "remote", request, remainder: new Uint8Array() });
    expect(pathWork).toBe(0);
    expect(createAccountAttachReader({ credential: Redacted.make(credential), canonicalizeProjectRoot: (root) => root })
      .push(encoder.encode(`${JSON.stringify({ flywheel: "account.attach", intent: "module", module: "remote", request: "pair", credential })}\n`)))
      .toEqual({ kind: "rejected" });
  });

  it("reads split and coalesced module answers through the end, and a failure as the last event", () => {
    const answers = encoder.encode([
      encodeAccountAttachResponse({ kind: "answer", payload: { type: "pairing" } }),
      encodeAccountAttachResponse({ kind: "answer", payload: { type: "paired", label: "Phone" } }),
      encodeAccountAttachResponse({ kind: "end" }),
    ].join(""));
    const reader = createAccountModuleAnswerReader();

    expect(reader.push(answers.subarray(0, 10))).toEqual([]);
    expect(reader.push(answers.subarray(10))).toEqual([
      { kind: "answer", payload: { type: "pairing" } },
      { kind: "answer", payload: { type: "paired", label: "Phone" } },
      { kind: "end" },
    ]);
    const payload = { log: "line\n".repeat(20_000) };
    const long = encoder.encode(encodeAccountAttachResponse({ kind: "answer", payload }));
    const parts = createAccountModuleAnswerReader();
    const chunks = Array.from({ length: Math.ceil(long.length / 8_192) }, (_, index) => long.subarray(index * 8_192, (index + 1) * 8_192));
    expect(chunks.flatMap((chunk) => parts.push(chunk))).toEqual([{ kind: "answer", payload }]);
    expect(createAccountModuleAnswerReader().push(new Uint8Array(1024 * 1024 + 1).fill(32)))
      .toEqual([{ kind: "failed", error: "Account module answer exceeds the protocol bound" }]);
    expect(createAccountModuleAnswerReader().push(encoder.encode(encodeAccountAttachResponse({ kind: "failed", error: "the remote module is off" }))))
      .toEqual([{ kind: "failed", error: "the remote module is off" }]);
    expect(createAccountModuleAnswerReader().push(encoder.encode(encodeAccountAttachResponse({ kind: "ready" }))))
      .toEqual([{ kind: "failed", error: "Account module answer is malformed" }]);
  });

  it("authenticates a feed and a forget attach without a project root, and answers a forget once", () => {
    const credential = newAccountAttachCredential();
    const read = (line: string) => createAccountAttachReader({ credential: Redacted.make(credential), canonicalizeProjectRoot: () => { throw new Error("no project root crosses here"); } }).push(encoder.encode(line));
    expect(read(encodeAccountAttach({ intent: "feed", credential }))).toEqual({ kind: "accepted", intent: "feed", remainder: new Uint8Array() });
    expect(read(encodeAccountAttach({ intent: "forget", project: "opaque-a", credential }))).toEqual({ kind: "accepted", intent: "forget", project: "opaque-a", remainder: new Uint8Array() });
    expect(read(encodeAccountAttach({ intent: "forget", project: "", credential }))).toEqual({ kind: "rejected" });
    expect(createAccountAttachResponseReader().push(encoder.encode(encodeAccountAttachResponse({ kind: "forgot", outcome: "removed" })))).toEqual({ kind: "forgot", outcome: "removed" });
    expect(createAccountAttachResponseReader().push(encoder.encode('{"flywheel":"account.forget","outcome":"later"}\n')).kind).toBe("failed");
  });

  it("carries the acts of the Projects view and their answers, and refuses an act that this build does not know", () => {
    const credential = newAccountAttachCredential();
    const read = (line: string) => createAccountAttachReader({ credential: Redacted.make(credential), canonicalizeProjectRoot: () => { throw new Error("no project root crosses here"); } }).push(encoder.encode(line));
    expect(read(encodeAccountAttach({ intent: "projects", credential }))).toEqual({ kind: "accepted", intent: "projects", remainder: new Uint8Array() });
    for (const request of [{ kind: "connect", project: "a", into: "b" }, { kind: "place", project: "a", folder: "/work/a", joins: true }, { kind: "join-waiting", project: "a", since: 1.5 }, { kind: "color", project: "a", slot: 0 }] as const) {
      expect(read(encodeAccountAttach({ intent: "project", request, credential }))).toEqual({ kind: "accepted", intent: "project", request, remainder: new Uint8Array() });
    }
    for (const slot of [-1, 1.5, 12]) {
      expect(read(encodeAccountAttach({ intent: "project", request: { kind: "color", project: "a", slot }, credential }))).toEqual({ kind: "rejected" });
    }
    expect(read(`${JSON.stringify({ flywheel: "account.attach", intent: "project", request: { kind: "rename", project: "a" }, credential })}\n`)).toEqual({ kind: "rejected" });
    const answer = { kind: "refused", refusal: { kind: "held", by: "another-system", label: "app" } } as const;
    expect(createAccountAttachResponseReader().push(encoder.encode(encodeAccountAttachResponse({ kind: "project", answer })))).toEqual({ kind: "project", answer });
    expect(createAccountAttachResponseReader().push(encoder.encode('{"flywheel":"account.project","answer":{"kind":"later"}}\n')).kind).toBe("failed");
  });
});
