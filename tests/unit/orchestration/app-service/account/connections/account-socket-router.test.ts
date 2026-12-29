import { describe, expect, it } from "bun:test";
import { Redacted } from "effect";
import { join } from "node:path";
import { createAccountSocketRouter } from "../../../../../../src/orchestration/app-service/account/connections/account-socket-router";
import { createAccountAttachResponseReader, encodeAccountAttach, newAccountAttachCredential } from "../../../../../../src/protocol/runtime/account-attach";
import type { AccountProjectRequest } from "../../../../../../src/protocol/runtime/project-acts";
import { ServeStartupFailure } from "../../../../../../src/protocol/runtime/serve-handshake";

const encoder = new TextEncoder();
const remainBusy = async (): Promise<"busy"> => "busy";
const browserLink = async (): Promise<string> => "http://127.0.0.1:41000/#code=one";
const identity = "b".repeat(64);
const clientRoot = "/opt/flywheel/webview";
const client = async () => ({ kind: "resolved", root: clientRoot, identity } as const);
/** The answers to what most of these tests never ask for. A test that does states its own. */
const unserved = {
  answerCutover: remainBusy,
  answerRestart: remainBusy,
  browserLink,
  client,
  confirmEnded: async (): Promise<void> => { throw new Error("no person's word in this test"); },
  moduleRequest: async (): Promise<void> => { throw new Error("no module service in this test"); },
  feed: async (): Promise<void> => { throw new Error("no feed in this test"); },
  forgetProject: (): "unknown" => "unknown",
  projectOffers: (): never => { throw new Error("no picker in this test"); },
  projectRows: async (): Promise<void> => { throw new Error("no Projects view in this test"); },
  projectAct: async (): Promise<never> => { throw new Error("no act on a project in this test"); },
};

describe("account socket router", () => {
  it("answers an authenticated cutover or restart through its own answer, before project canonicalization or opening", async () => {
    const credential = newAccountAttachCredential();
    const responses: string[] = [];
    const answered: string[] = [];
    let pathWork = 0;
    let projectOpens = 0;
    const answer = (intent: string, outcomes: Array<"busy" | "retiring">) => async (beforeRetire?: () => Promise<void>) => {
      answered.push(intent);
      const outcome = outcomes.shift() ?? "retiring";
      if (outcome === "retiring") await beforeRetire?.();
      return outcome;
    };
    const router = createAccountSocketRouter({
      ...unserved,
      credential: Redacted.make(credential),
      canonicalizeProjectRoot: (root) => {
        pathWork += 1;
        return root;
      },
      send: (_connection, bytes) => { responses.push(new TextDecoder().decode(bytes)); },
      answerCutover: answer("cutover", ["busy", "retiring"]),
      answerRestart: answer("restart", ["busy", "retiring"]),
      openProject: async () => {
        projectOpens += 1;
        return { receive: async () => {}, release() {} };
      },
    });

    for (const intent of ["cutover", "restart"] as const) {
      expect(await router.receive(`${intent}-busy`, encoder.encode(encodeAccountAttach({ intent, credential })))).toBe("accepted");
      expect(await router.receive(`${intent}-retiring`, encoder.encode(encodeAccountAttach({ intent, credential })))).toBe("accepted");
    }

    expect(pathWork).toBe(0);
    expect(projectOpens).toBe(0);
    expect(answered).toEqual(["cutover", "cutover", "restart", "restart"]);
    expect(responses).toEqual([
      '{"flywheel":"account.cutover.busy"}\n',
      '{"flywheel":"account.cutover.retiring"}\n',
      '{"flywheel":"account.cutover.busy"}\n',
      '{"flywheel":"account.cutover.retiring"}\n',
    ]);
  });

  it("waits for admission, preserves following bytes, and gives each socket its own binding", async () => {
    const credential = newAccountAttachCredential();
    const opened: string[] = [];
    const received: Array<{ socket: number; bytes: Uint8Array }> = [];
    const released: number[] = [];
    const responses: string[] = [];
    const router = createAccountSocketRouter({
      ...unserved,
      credential: Redacted.make(credential),
      canonicalizeProjectRoot: (root) => `/real${root}`,
      send: async (_connection, bytes) => {
        await Promise.resolve();
        responses.push(new TextDecoder().decode(bytes));
      },
      openProject: async ({ projectRoot: root }, intent, connection, onStartupStep) => {
        opened.push(`${intent}:${root}`);
        onStartupStep?.({ step: "stored-facts", pass: { label: "memory facts", step: 1, total: 2 } });
        expect(String(connection)).toBe(opened.length === 1 ? "first" : "second");
        const socket = opened.length;
        return {
          receive: async (bytes) => {
            received.push({ socket, bytes });
          },
          release: () => { released.push(socket); },
        };
      },
    });

    const attach = encoder.encode(encodeAccountAttach({ intent: "runtime", projectRoot: "/one", credential }));
    const protocol = Uint8Array.of(9, 8, 7);
    await router.receive("first", attach.subarray(0, 5));
    expect(opened).toEqual([]);
    const combined = new Uint8Array(attach.length - 5 + protocol.length);
    combined.set(attach.subarray(5));
    combined.set(protocol, attach.length - 5);
    await router.receive("first", combined);
    await router.receive("first", Uint8Array.of(6));

    const duplicate = encoder.encode(encodeAccountAttach({ intent: "runtime", projectRoot: "/one", credential }));
    await router.receive("second", duplicate);
    await router.receive("second", Uint8Array.of(5));
    expect(opened).toEqual(["runtime:/real/one", "runtime:/real/one"]);
    expect(received).toEqual([
      { socket: 1, bytes: protocol },
      { socket: 1, bytes: Uint8Array.of(6) },
      { socket: 2, bytes: Uint8Array.of(5) },
    ]);
    expect(responses).toEqual([
      '{"flywheel":"account.attach.starting"}\n',
      '{"flywheel":"serve.startup.phase","label":"Upgrading stored facts, pass 1 of 2: memory facts","progress":{"step":8,"total":14}}\n',
      '{"flywheel":"account.attach.ready"}\n',
      '{"flywheel":"account.attach.starting"}\n',
      '{"flywheel":"serve.startup.phase","label":"Upgrading stored facts, pass 1 of 2: memory facts","progress":{"step":8,"total":14}}\n',
      '{"flywheel":"account.attach.ready"}\n',
    ]);
    router.close("first");
    router.close("second");
    expect(released).toEqual([1, 2]);
  });

  it("hands on which project the client expects at the folder", async () => {
    const credential = newAccountAttachCredential();
    const expected: unknown[] = [];
    const router = createAccountSocketRouter({
      ...unserved,
      credential: Redacted.make(credential),
      canonicalizeProjectRoot: (root) => `/real${root}`,
      openProject: async (folder) => {
        expected.push([folder.projectRoot, folder.project]);
        return { receive: async () => {}, release: () => {} };
      },
    });
    await router.receive("a", encoder.encode(encodeAccountAttach({ intent: "runtime", projectRoot: "/a", project: "a-1", credential })));
    await router.receive("b", encoder.encode(encodeAccountAttach({ intent: "runtime", projectRoot: "/b", credential })));
    await router.receive("c", encoder.encode(encodeAccountAttach({ intent: "look", projectRoot: "/c", project: "c-1", credential })));
    expect(expected).toEqual([["/real/a", "a-1"], ["/real/b", undefined], ["/real/c", "c-1"]]);
  });

  it("carries the protocol of a look at an open project, and says why a project that is not open refuses one", async () => {
    const credential = newAccountAttachCredential();
    const received: number[] = [];
    let releases = 0;
    const responses: string[] = [];
    const router = createAccountSocketRouter({
      ...unserved,
      credential: Redacted.make(credential),
      answerCutover: remainBusy,
      answerRestart: remainBusy,
      browserLink,
      client,
      canonicalizeProjectRoot: (root) => root,
      send: (_connection, bytes) => { responses.push(new TextDecoder().decode(bytes)); },
      openProject: async ({ projectRoot }, intent) => {
        if (intent !== "look" || projectRoot !== "/open") throw new Error("The project is not open");
        return { receive: async (bytes) => { received.push(...bytes); }, release: () => { releases += 1; } };
      },
    });
    const look = (projectRoot: string) => encoder.encode(encodeAccountAttach({ intent: "look", projectRoot, credential }));
    expect(await router.receive("open", Uint8Array.of(...look("/open"), 1, 2))).toBe("accepted");
    expect(await router.receive("open", Uint8Array.of(3))).toBe("accepted");
    expect(received).toEqual([1, 2, 3]);
    expect(responses.at(-1)).toBe('{"flywheel":"account.attach.ready"}\n');
    router.close("open");
    expect(releases).toBe(1);
    await router.receive("asleep", look("/asleep"));
    const answer = createAccountAttachResponseReader();
    expect(answer.push(encoder.encode(responses.at(-1)))).toEqual({ kind: "failed", error: "The project is not open" });
  });

  it("keeps different project handlers isolated", async () => {
    const credential = newAccountAttachCredential();
    const routed = new Map<string, number[]>();
    const router = createAccountSocketRouter({
      ...unserved,
      credential: Redacted.make(credential),
      canonicalizeProjectRoot: (root) => root,
      openProject: async ({ projectRoot: root }) => ({
        receive: async (bytes) => {
          routed.set(root, [...(routed.get(root) ?? []), ...bytes]);
        },
        release: () => {},
      }),
    });
    await router.receive("a", encoder.encode(encodeAccountAttach({ intent: "runtime", projectRoot: "/a", credential })));
    await router.receive("b", encoder.encode(encodeAccountAttach({ intent: "runtime", projectRoot: "/b", credential })));
    await router.receive("a", Uint8Array.of(1));
    await router.receive("b", Uint8Array.of(2));
    expect(routed).toEqual(new Map([["/a", [1]], ["/b", [2]]]));
  });

  it("closes rejected connections without opening a project", async () => {
    let opens = 0;
    const router = createAccountSocketRouter({
      ...unserved,
      credential: Redacted.make(newAccountAttachCredential()),
      canonicalizeProjectRoot: (root) => root,
      openProject: async () => {
        opens += 1;
        return { receive: async () => {}, release: () => {} };
      },
    });
    const accepted = await router.receive("bad", encoder.encode(encodeAccountAttach({
      intent: "runtime",
      projectRoot: "/a",
      credential: newAccountAttachCredential(),
    })));
    expect(accepted).toBe("rejected");
    expect(opens).toBe(0);
  });

  it("releases a binding acquired after close exactly once", async () => {
    const credential = newAccountAttachCredential();
    const opened = Promise.withResolvers<{
      receive: (bytes: Uint8Array) => Promise<void>;
      release: () => void;
    }>();
    let releases = 0;
    const router = createAccountSocketRouter({
      ...unserved,
      credential: Redacted.make(credential),
      canonicalizeProjectRoot: (root) => root,
      send: () => {},
      openProject: () => opened.promise,
    });
    const admission = router.receive("closing", encoder.encode(encodeAccountAttach({
      intent: "runtime",
      projectRoot: "/project",
      credential,
    })));

    await Promise.resolve();
    router.close("closing");
    opened.resolve({ receive: async () => {}, release: () => { releases += 1; } });

    expect(await admission).toBe("rejected");
    router.close("closing");
    expect(releases).toBe(1);
  });

  it("queues later runtime bytes while the starting response is in flight", async () => {
    const credential = newAccountAttachCredential();
    const sent = Promise.withResolvers<void>();
    const received: Uint8Array[] = [];
    const router = createAccountSocketRouter({
      ...unserved,
      credential: Redacted.make(credential),
      canonicalizeProjectRoot: (root) => root,
      send: () => sent.promise,
      openProject: async () => ({
        receive: async (bytes) => { received.push(bytes); },
        release: () => {},
      }),
    });
    const admission = router.receive("opening", encoder.encode(encodeAccountAttach({
      intent: "runtime",
      projectRoot: "/project",
      credential,
    })));
    expect(await router.receive("opening", Uint8Array.of(4, 5))).toBe("pending");
    sent.resolve();
    await admission;

    expect(received).toEqual([Uint8Array.of(4, 5)]);
  });

  it("reports an authenticated project-open failure before rejecting", async () => {
    const credential = newAccountAttachCredential();
    const responses: string[] = [];
    const router = createAccountSocketRouter({
      ...unserved,
      credential: Redacted.make(credential),
      canonicalizeProjectRoot: (root) => root,
      send: (_connection, bytes) => { responses.push(new TextDecoder().decode(bytes)); },
      openProject: async () => { throw new Error("preparation failed"); },
    });

    expect(await router.receive("failed", encoder.encode(encodeAccountAttach({
      intent: "runtime",
      projectRoot: "/project",
      credential,
    })))).toBe("rejected");
    expect(responses).toEqual([
      '{"flywheel":"account.attach.starting"}\n',
      '{"flywheel":"account.attach.failed","error":"preparation failed"}\n',
    ]);
  });

  it("repeats the step a project open has reached until the open settles, so a long step is never silence", async () => {
    const credential = newAccountAttachCredential();
    const responses: string[] = [];
    const opened = Promise.withResolvers<void>();
    const router = createAccountSocketRouter({
      ...unserved,
      credential: Redacted.make(credential),
      canonicalizeProjectRoot: (root) => root,
      heartbeatIntervalMs: 1,
      send: (_connection, bytes) => { responses.push(new TextDecoder().decode(bytes)); },
      openProject: async (_root, _intent, _connection, onStartupStep) => {
        onStartupStep?.({ step: "stored-facts", pass: { label: "inline images", step: 4, total: 8 } });
        await opened.promise;
        return { receive: () => {}, release: () => {} };
      },
    });
    const received = router.receive("slow", encoder.encode(encodeAccountAttach({ intent: "runtime", projectRoot: "/project", credential })));
    const phases = () => responses.filter((response) => response.includes("pass 4 of 8: inline images"));
    while (phases().length < 3) await new Promise((resolve) => setTimeout(resolve, 1));
    opened.resolve();
    expect(await received).toBe("accepted");
    expect(responses.at(-1)).toBe('{"flywheel":"account.attach.ready"}\n');
    const settled = responses.length;
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(responses).toHaveLength(settled);
  });

  it("names the refusal a failed project open carries, however deep its owners wrapped it", async () => {
    const credential = newAccountAttachCredential();
    const responses: string[] = [];
    const refusal = { kind: "state-from-newer-release", stateEpoch: 99, readableEpoch: 2 } as const;
    const router = createAccountSocketRouter({
      ...unserved,
      credential: Redacted.make(credential),
      canonicalizeProjectRoot: (root) => root,
      send: (_connection, bytes) => { responses.push(new TextDecoder().decode(bytes)); },
      openProject: async () => { throw new Error("project state is unavailable", { cause: new ServeStartupFailure("newer state", refusal) }); },
    });

    expect(await router.receive("failed", encoder.encode(encodeAccountAttach({ intent: "runtime", projectRoot: "/project", credential })))).toBe("rejected");
    const failure = createAccountAttachResponseReader().push(encoder.encode(responses[1]));
    expect(failure).toEqual({ kind: "failed", error: "project state is unavailable: newer state", refusal });
  });

  it("takes the person's word that another system ended, opens nothing, and says why it could not act", async () => {
    const credential = newAccountAttachCredential();
    const responses: string[] = [];
    const confirmed: (readonly [string, number])[] = [];
    const router = createAccountSocketRouter({
      ...unserved,
      credential: Redacted.make(credential),
      confirmEnded: async (root, since) => {
        confirmed.push([root, since]);
        if (root === "/real/busy") throw new Error("the project's gate is held");
      },
      canonicalizeProjectRoot: (root) => `/real${root}`,
      send: (_connection, bytes) => { responses.push(new TextDecoder().decode(bytes)); },
      openProject: async () => expect.unreachable("a confirmation opened the project"),
    });
    const ask = (projectRoot: string) => router.receive(projectRoot, encoder.encode(encodeAccountAttach({ intent: "confirm-ended", projectRoot, since: 5.5, credential })));

    expect(await ask("/project")).toBe("accepted");
    expect(await ask("/busy")).toBe("accepted");
    expect(confirmed).toEqual([["/real/project", 5.5], ["/real/busy", 5.5]]);
    expect(responses.map((line) => createAccountAttachResponseReader().push(encoder.encode(line)))).toEqual([
      { kind: "confirmed" },
      { kind: "failed", error: "the project's gate is held" },
    ]);
  });

  it("answers a browser demand with a link in place of ready, without routing protocol bytes", async () => {
    const credential = newAccountAttachCredential();
    const demands: string[] = [];
    const received: Uint8Array[] = [];
    const responses: string[] = [];
    const router = createAccountSocketRouter({
      ...unserved,
      credential: Redacted.make(credential),
      canonicalizeProjectRoot: (root) => `/real${root}`,
      send: (_connection, bytes) => { responses.push(new TextDecoder().decode(bytes)); },
      openProject: async ({ projectRoot: root }, intent) => {
        demands.push(`${intent}:${root}`);
        return { receive: async (bytes) => { received.push(bytes); }, release: () => {} };
      },
    });

    const result = await router.receive("browser", encoder.encode(encodeAccountAttach({
      intent: "browser",
      projectRoot: "/project",
      credential,
    })));
    await router.receive("browser", Uint8Array.of(1, 2, 3));

    expect(result).toBe("accepted");
    expect(demands).toEqual(["browser:/real/project"]);
    expect(received).toEqual([]);
    expect(createAccountAttachResponseReader().push(encoder.encode(responses.join("")))).toEqual({ kind: "browser", link: await browserLink() });
  });

  it("answers a browser demand with the reason when no link can be given, and lets the project go", async () => {
    const credential = newAccountAttachCredential();
    const responses: string[] = [];
    let released = 0;
    const router = createAccountSocketRouter({
      ...unserved,
      credential: Redacted.make(credential),
      browserLink: async () => { throw new Error("the key cannot be kept"); },
      canonicalizeProjectRoot: (root) => root,
      send: (_connection, bytes) => { responses.push(new TextDecoder().decode(bytes)); },
      openProject: async () => ({ receive: async () => {}, release: () => { released += 1; } }),
    });

    expect(await router.receive("browser", encoder.encode(encodeAccountAttach({ intent: "browser", projectRoot: "/project", credential })))).toBe("rejected");
    expect(createAccountAttachResponseReader().push(encoder.encode(responses.join("")))).toEqual({ kind: "failed", error: "the key cannot be kept" });
    expect(released).toBe(1);
  });

  it("admits client and runtime attaches before work, serves the editor without opening a project, and excludes partial or refused attaches", async () => {
    const credential = newAccountAttachCredential();
    const admitted: string[] = [];
    const responses: string[] = [];
    const openedRoots: string[] = [];
    const build = Promise.withResolvers<void>();
    const opening = Promise.withResolvers<void>();
    const router = createAccountSocketRouter({
      ...unserved,
      credential: Redacted.make(credential),
      client: async () => {
        await build.promise;
        return client();
      },
      canonicalizeProjectRoot: (root) => root,
      admitted: (connection) => { admitted.push(String(connection)); },
      send: (connection, bytes) => {
        if (connection === "client") responses.push(new TextDecoder().decode(bytes));
      },
      openProject: async ({ projectRoot: root }) => {
        openedRoots.push(root);
        await opening.promise;
        return { receive: async () => {}, release: () => {} };
      },
    });
    const clientAttach = encoder.encode(encodeAccountAttach({ intent: "client", host: "editor", credential }));
    const answered = router.receive("client", clientAttach);
    const opened = router.receive("runtime", encoder.encode(encodeAccountAttach({ intent: "runtime", projectRoot: "/one", credential })));
    expect(await router.receive("partial", clientAttach.subarray(0, 5))).toBe("pending");
    expect(await router.receive("refused", encoder.encode(encodeAccountAttach({ intent: "client", host: "editor", credential: newAccountAttachCredential() })))).toBe("rejected");
    // Neither the client build nor the project open has settled.
    expect(admitted).toEqual(["client", "runtime"]);
    build.resolve();
    opening.resolve();
    expect(await answered).toBe("accepted");
    expect(await opened).toBe("accepted");
    expect(admitted).toEqual(["client", "runtime"]);
    expect(openedRoots).toEqual(["/one"]);
    expect(responses).toEqual([`${JSON.stringify({ flywheel: "account.client", dir: join(clientRoot, "editor"), identity })}\n`]);
  });

  it("rejects a client attach followed by protocol bytes", async () => {
    const credential = newAccountAttachCredential();
    const responses: string[] = [];
    const router = createAccountSocketRouter({
      ...unserved,
      credential: Redacted.make(credential),
      canonicalizeProjectRoot: (root) => root,
      send: (_connection, bytes) => { responses.push(new TextDecoder().decode(bytes)); },
      openProject: async () => ({ receive: async () => {}, release: () => {} }),
    });
    const attach = encoder.encode(encodeAccountAttach({ intent: "client", host: "editor", credential }));
    const combined = new Uint8Array(attach.length + 1);
    combined.set(attach);
    combined.set(Uint8Array.of(7), attach.length);

    expect(await router.receive("client", combined)).toBe("rejected");
    expect(responses).toEqual([]);
  });

  it("reports a client the runtime cannot serve as an attach failure", async () => {
    const credential = newAccountAttachCredential();
    const responses: string[] = [];
    let opens = 0;
    const router = createAccountSocketRouter({
      ...unserved,
      credential: Redacted.make(credential),
      client: async () => ({ kind: "failed", error: "the web client is not at /opt/webview" }),
      canonicalizeProjectRoot: (root) => root,
      send: (_connection, bytes) => { responses.push(new TextDecoder().decode(bytes)); },
      openProject: async () => {
        opens += 1;
        return { receive: async () => {}, release: () => {} };
      },
    });

    expect(await router.receive("client", encoder.encode(encodeAccountAttach({ intent: "client", host: "editor", credential })))).toBe("accepted");
    expect(opens).toBe(0);
    expect(responses).toEqual(['{"flywheel":"account.attach.failed","error":"the web client is not at /opt/webview"}\n']);
  });

  it("serves a module request without opening a project: its answers stream until it ends, and a close withdraws it", async () => {
    const credential = newAccountAttachCredential();
    const responses: string[] = [];
    const requests: unknown[] = [];
    const leave = Promise.withResolvers<void>();
    const waiting = Promise.withResolvers<AbortSignal>();
    let opens = 0;
    let pathWork = 0;
    const router = createAccountSocketRouter({
      ...unserved,
      credential: Redacted.make(credential),
      moduleRequest: async (module, request, answer, signal) => {
        requests.push({ module, request });
        if (request.type === "fail") throw new Error("the remote module is off for this account");
        await answer({ step: 1 });
        if (request.type === "wait") {
          waiting.resolve(signal);
          signal.addEventListener("abort", () => leave.resolve(), { once: true });
          await leave.promise;
          await answer({ step: 2 });
        }
      },
      canonicalizeProjectRoot: (root) => { pathWork += 1; return root; },
      send: (connection, bytes) => { responses.push(`${String(connection)} ${new TextDecoder().decode(bytes)}`); },
      openProject: async () => {
        opens += 1;
        return { receive: async () => {}, release: () => {} };
      },
    });
    const attach = (type: string) => encoder.encode(encodeAccountAttach({ intent: "module", module: "remote", request: { type }, credential }));

    expect(await router.receive("done", attach("once"))).toBe("accepted");
    expect(await router.receive("failed", attach("fail"))).toBe("accepted");
    const answered = router.receive("waiting", attach("wait"));
    const withdrawn = await waiting.promise;
    router.close("waiting");
    expect(await answered).toBe("accepted");

    expect(withdrawn.aborted).toBe(true);
    expect(requests).toEqual([{ module: "remote", request: { type: "once" } }, { module: "remote", request: { type: "fail" } }, { module: "remote", request: { type: "wait" } }]);
    expect(responses).toEqual([
      'done {"flywheel":"account.module.answer","payload":{"step":1}}\n',
      'done {"flywheel":"account.module.end"}\n',
      'failed {"flywheel":"account.attach.failed","error":"the remote module is off for this account"}\n',
      'waiting {"flywheel":"account.module.answer","payload":{"step":1}}\n',
    ]);
    expect(opens).toBe(0);
    expect(pathWork).toBe(0);
  });

  it("streams the feed or the rows of the Projects view until its connection closes, answers one forget and one act, and opens no project", async () => {
    const credential = newAccountAttachCredential();
    const responses: string[] = [];
    const admitted: string[] = [];
    const forgotten: string[] = [];
    const feeds: AbortSignal[] = [];
    const views: AbortSignal[] = [];
    let opens = 0;
    const router = createAccountSocketRouter({
      ...unserved,
      credential: Redacted.make(credential),
      canonicalizeProjectRoot: (root) => root,
      admitted: (connection) => { admitted.push(String(connection)); },
      send: (connection, bytes) => { responses.push(`${String(connection)} ${new TextDecoder().decode(bytes)}`); },
      feed: async (write, closed) => {
        if (feeds.push(closed) > 1) throw new Error("the known projects could not be read");
        await write(encoder.encode("line\n"));
        const ended = Promise.withResolvers<void>();
        closed.addEventListener("abort", () => ended.resolve(), { once: true });
        if (!closed.aborted) await ended.promise;
      },
      forgetProject: (project) => {
        forgotten.push(project);
        return "in-use";
      },
      projectOffers: (caller) => ({
        read: async () => [{ kind: "used", id: caller, name: "data" }],
        add: async () => ({ kind: "refused", reason: "No such entry" }),
      }),
      projectRows: async (write, closed) => {
        views.push(closed);
        await write(encoder.encode("row\n"));
      },
      projectAct: async (request) => {
        if (request.kind !== "delete") throw new Error("only a deletion is answered");
        return { kind: "refused", refusal: { kind: "open-here" } };
      },
      openProject: async () => {
        opens += 1;
        return { receive: async () => {}, release: () => {} };
      },
    });
    const attach = encoder.encode(encodeAccountAttach({ intent: "feed", credential }));
    const served = router.receive("feed", attach);
    router.close("feed");
    expect(await served).toBe("accepted");
    expect(feeds[0]?.aborted).toBe(true);
    expect(await router.receive("broken", attach)).toBe("accepted");
    expect(await router.receive("forget", encoder.encode(encodeAccountAttach({ intent: "forget", project: "opaque-a", credential })))).toBe("accepted");
    const offers = encoder.encode(encodeAccountAttach({ intent: "offers", credential, caller: "terminal", request: { kind: "read" } }));
    expect(await router.receive("offers", offers)).toBe("accepted");
    const view = router.receive("view", encoder.encode(encodeAccountAttach({ intent: "projects", credential })));
    router.close("view");
    expect(await view).toBe("accepted");
    expect(views[0]?.aborted).toBe(true);
    const act = (request: AccountProjectRequest) => encoder.encode(encodeAccountAttach({ intent: "project", request, credential }));
    expect(await router.receive("act", act({ kind: "delete", project: "opaque-a" }))).toBe("accepted");
    expect(await router.receive("failed act", act({ kind: "decline", project: "opaque-a", other: "opaque-b" }))).toBe("accepted");
    expect(await router.receive("trailing", Uint8Array.of(...attach, 1))).toBe("rejected");
    expect(await router.receive("stranger", encoder.encode(encodeAccountAttach({ intent: "feed", credential: newAccountAttachCredential() })))).toBe("rejected");

    expect(responses).toEqual([
      "feed line\n",
      'broken {"flywheel":"account.attach.failed","error":"the known projects could not be read"}\n',
      'forget {"flywheel":"account.forget","outcome":"in-use"}\n',
      'offers {"flywheel":"account.module.answer","payload":{"kind":"used","id":"terminal","name":"data"}}\n',
      'offers {"flywheel":"account.module.end"}\n',
      "view row\n",
      'act {"flywheel":"account.project","answer":{"kind":"refused","refusal":{"kind":"open-here"}}}\n',
      'failed act {"flywheel":"account.attach.failed","error":"only a deletion is answered"}\n',
    ]);
    expect(forgotten).toEqual(["opaque-a"]);
    expect(admitted).toEqual(["feed", "broken", "forget", "offers", "view", "act", "failed act", "trailing"]);
    expect(feeds).toHaveLength(2);
    expect(opens).toBe(0);
  });
});
