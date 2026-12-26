import { expect, it } from "bun:test"
import { Schema } from "effect"
import { MutationEvidenceSampleSchema } from "../../../../../../src/infra/substrate/file-mutations/mutation-evidence-schema.js"
import { SessionContentManifestReferenceSchema } from "../../../../../../src/infra/substrate/session-content-schema.js"
import { assertSessionContentManifestSync, parseSessionContentNodeRow, sessionContentNodeRow, type SessionContentNodeRow } from "../../../../../../src/infra/substrate/session-content.js"
import { createEvidencePaths } from "../../../../../../src/orchestration/modules/cloud-agents/connection/evidence-paths.js"
import { createMachinePaths } from "../../../../../../src/orchestration/modules/cloud-agents/connection/machine-paths.js"

it("names the files in the evidence of an edit as a Windows computer does, in content that still proves itself", () => {
  const { toHome } = createMachinePaths(["C:\\proj"], "win32")
  const evidence = createEvidencePaths(toHome)
  const record = (path: string): string => JSON.stringify({ kind: "not_applied", path, reason: "changed" })
  const leaves = [["/mnt/c/proj/a.ts"], ["/mnt/c/proj/src/b.ts", "/mnt/c/proj/c.ts"]].map((paths) => sessionContentNodeRow({ version: 1, kind: "records", records: paths.map(record) }))
  const index = sessionContentNodeRow({ version: 1, kind: "index", tree: "records", children: leaves.map(({ link }) => link) })

  // The list arrives in two steps, and the reference to it later still.
  const stored = new Map<string, SessionContentNodeRow["node"]>()
  for (const rows of [leaves.map(({ row }) => row), [index.row]]) for (const row of evidence.nodes(rows)) stored.set(parseSessionContentNodeRow(row).sha256, row.node)
  const named = evidence.value({ mutationEvidence: { manifest: { version: 1, root: index.link.sha256, bytes: index.link.bytes, entries: 3 }, samples: [{ kind: "not_applied", path: "/mnt/c/proj/a.ts" }] } })

  const { mutationEvidence: { manifest, samples } } = Schema.decodeUnknownSync(Schema.Struct({ mutationEvidence: Schema.Struct({ manifest: SessionContentManifestReferenceSchema, samples: Schema.Array(MutationEvidenceSampleSchema) }) }))(named)
  const paths: string[] = []
  assertSessionContentManifestSync(manifest, (sha256) => stored.get(sha256) ?? null, (value) => { paths.push(JSON.parse(value).path) })
  expect(paths).toEqual(["C:\\proj\\a.ts", "C:\\proj\\src\\b.ts", "C:\\proj\\c.ts"])
  expect(samples[0]?.path).toBe("C:\\proj\\a.ts")
})
