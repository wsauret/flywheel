import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

/** `src/protocol/` is the published client contract (ARCH-PROTOCOL-003), and not every
 *  client runs on Bun: the editor client hosts this protocol inside a Node
 *  extension host. A protocol module that reaches a Bun API is unusable there,
 *  and the failure is not a type error. It is a module-load throw on the first
 *  `bun:sqlite` import that the whole client falls over on.
 *
 *  The reach is easy to reintroduce and invisible in review, because it travels
 *  through one innocent-looking value import. Sourcing a module id from the
 *  registry rather than the vocabulary once pulled the file tools and their Bun
 *  bindings behind the wire schema: 247 modules where 20 belong.
 *
 *  So the closure itself is the assertion, over the whole package: every module
 *  in `src/protocol/` is an entry. The layer test reads the import graph as
 *  written (type-only included), because the layer rule is about what a file
 *  names, and the Bun test walks the value-import graph the way a bundler does,
 *  counting only imports that survive to runtime. */

const SRC = resolve(import.meta.dir, "../../../src");
const PROTOCOL = `${SRC}/protocol`;

const PROTOCOL_ENTRIES = readdirSync(PROTOCOL, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
  .map((entry) => resolve(entry.parentPath, entry.name));

/** Bun's global and its built-in module namespace. A client on another runtime
 *  has neither. */
const BUN_REACH = /\bBun\.|from\s+["']bun:/;

/** `import type {...}` is erased wholesale. `import { type A }` is not: it
 *  leaves `import {} from "m"`, which still loads the module and everything it
 *  imports. That distinction is the whole point of the walk, and oxlint's
 *  no-import-type-side-effects rule is what keeps the second form out of the
 *  tree in the first place. */
const IMPORT = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?[^"';]*?from\s+["']([^"']+)["']/g;
const TYPE_ONLY = /(?:^|\n)\s*(?:import|export)\s+type\s/;

function resolveRelative(specifier: string, fromFile: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), specifier).replace(/\.js$/, "");
  for (const candidate of [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`]) {
    try {
      readFileSync(candidate);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

function valueImportClosure(entries: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const pending = [...entries];
  while (pending.length > 0) {
    const file = pending.pop();
    if (file === undefined || seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(IMPORT)) {
      if (TYPE_ONLY.test(match[0])) continue;
      const target = resolveRelative(match[1] ?? "", file);
      if (target !== null) pending.push(target);
    }
  }
  return [...seen];
}

describe("protocol package closure", () => {
  test("names no module above its layer, so the contract stays independently compilable", () => {
    const forbidden = ["workflows/", "orchestration/", "tui/", "cli/"].map((layer) => `${SRC}/${layer}`);
    const offenders: string[] = [];
    for (const file of PROTOCOL_ENTRIES) {
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(IMPORT)) {
        const target = resolveRelative(match[1] ?? "", file);
        if (target === null) continue;
        if (forbidden.some((layer) => target.startsWith(layer))) {
          offenders.push(`${relative(SRC, file)} -> ${relative(SRC, target)}`);
        }
      }
    }
    expect(offenders.toSorted()).toEqual([]);
  });

  test("reaches no Bun API, so a non-Bun client can host the protocol", () => {
    const offenders = valueImportClosure(PROTOCOL_ENTRIES)
      .filter((file) => BUN_REACH.test(readFileSync(file, "utf8")))
      .map((file) => relative(SRC, file))
      .toSorted();
    expect(offenders).toEqual([]);
  });

  test("a module's protocol home reaches only the generic contract: its value closure is itself plus protocol-module", () => {
    // The view carries plain data derived from session facts. Its schemas
    // must not pull orchestration types or infra helpers behind the wire.
    for (const id of ["experiments", "papercuts", "persistent-mode"]) {
      const entry = `${PROTOCOL}/modules/${id}.ts`;
      expect(valueImportClosure([entry]).map((file) => relative(SRC, file).replaceAll("\\", "/")).toSorted()).toEqual([`protocol/modules/${id}.ts`, "protocol/protocol-module.ts"]);
    }
  });

  test("keeps a reviewed foundation footprint behind every protocol entry", () => {
    // New contract modules are deliberate roots, not dependency expansion.
    // Pin their transitive foundation footprint so a new dependency or a
    // same-count substitution requires review before it reaches a Bun API.
    const roots = new Set(PROTOCOL_ENTRIES);
    expect(valueImportClosure(PROTOCOL_ENTRIES)
      .filter((file) => !roots.has(file))
      .map((file) => relative(SRC, file).replaceAll("\\", "/"))
      .toSorted()).toEqual([
        // Reviewed: the status row and the runtime's notice say what a system prompt file changes in one sentence. The
        // file has no import that runs.
        "infra/definitions/definition-resolution.ts",
        "infra/definitions/learning/skill-id.ts",
        "infra/definitions/workflow/session-workflow-membership.ts",
        "infra/definitions/workflow/workflow-identifiers.ts",
        "infra/definitions/workflow/workflow-types.ts",
        "infra/diagnostics/error-message.ts",
        "infra/guards/exact-struct.ts",
        "infra/guards/invariant.ts",
        "infra/guards/is-one-of.ts",
        "infra/guards/record.ts",
        "infra/parsing/bounded-text.ts",
        // The lowercase rule of a profile id and its codec use Effect Schema only.
        "infra/platform/auth-profile-id-schema.ts",
        "infra/platform/auth-profile-id.ts",
        // The record and wire validate the same color slots. The validator imports nothing.
        "infra/projects/project-color.ts",
        // Reviewed: the reasons why a project's data stays are one list for the record and the wire. The file imports nothing.
        "infra/projects/project-stay.ts",
        "infra/providers/canonical-name.ts",
        "infra/providers/llm/access/provider-options.ts",
        "infra/providers/llm/models/model-speed.ts",
      "infra/providers/llm/models/reasoning-effort.ts",
        "infra/providers/llm/usage/request-purpose.ts",
        "infra/providers/llm/usage/subscription-usage.ts",
        "infra/providers/llm/usage/usage-entry.ts",
        "infra/providers/model-id.ts",
        "infra/providers/role-settings.ts",
        "infra/redact-secrets.ts",
        "infra/substrate/events/chat-input-schema.ts",
        "infra/substrate/events/error-presentation.ts",
        "infra/substrate/events/notification-episode.ts",
        "infra/substrate/events/output-blocks.ts",
        // Reviewed: every client words a capacity wait from the notice's facts. The file imports only the presentation
        // registry above.
        "infra/substrate/events/session-notice.ts",
        "infra/substrate/events/tool-result-action.ts",
        "infra/substrate/file-mutations/mutation-evidence-schema.ts",
        "infra/substrate/file-mutations/not-applied-files.ts",
        "infra/substrate/output/run-labels.ts",
        "infra/substrate/output/text/summary-line.ts",
        "infra/substrate/output/tools/tool-row-header.ts",
        // The project shell and row codecs use Effect Schema and Web Crypto only.
        "infra/substrate/person-shell.ts",
        "infra/substrate/session-content-schema.ts",
        // Reviewed: a client names the chat it opens with the one session id
        // allocator, which needs only the Web Crypto global.
        "infra/substrate/session-id.ts",
        "infra/timing/backoff.ts",
        "infra/timing/with-deadline.ts",
        "infra/update/version-order.ts",
        "infra/update/wrapper-directory.ts",
      ]);
  });
});
