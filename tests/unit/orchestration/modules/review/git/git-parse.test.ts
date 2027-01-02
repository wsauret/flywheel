import { describe, expect, test } from "bun:test"
import { changedFiles, nameStatus, numStats } from "../../../../../../src/orchestration/modules/review/git/git-parse.js"
import { expectCopy } from "./_expect-copy.js"

describe("the output of Git", () => {
  test("statuses read with both paths of a rename", () => {
    expect(nameStatus("M\0src/a.ts\0R087\0old.md\0new.md\0A\0b.ts\0D\0c.ts\0")).toEqual([
      { status: "modified", path: "src/a.ts" },
      { status: "renamed", path: "new.md", previous: "old.md" },
      { status: "added", path: "b.ts" },
      { status: "deleted", path: "c.ts" },
    ])
  })

  test("counts read under the new path of a rename, and as none for a binary file", () => {
    const counts = numStats(["3\t1\tsrc/a.ts", "0\t0\t", "old.md", "new.md", "-\t-\tlogo.png", ""].join("\0"))
    expect(counts.get("src/a.ts")).toEqual({ additions: 3, deletions: 1 })
    expect(counts.get("new.md")).toEqual({ additions: 0, deletions: 0 })
    expect(counts.get("logo.png")).toEqual({ additions: undefined, deletions: undefined })
  })

  test("counts read under a path that holds tabs", () => {
    expect([...numStats("3\t1\ta\tb\t\0")]).toEqual([["a\tb\t", { additions: 3, deletions: 1 }]])
  })

  test("statuses and counts merge into files in path order", () => {
    expect(changedFiles(
      [
        { status: "modified", path: "z.ts" },
        { status: "added", path: "logo.png" },
        { status: "renamed", path: "b.md", previous: "a.md" },
      ],
      numStats("2\t2\tz.ts\0-\t-\tlogo.png\0"),
    )).toEqual([
      { path: "b.md", status: "renamed", additions: 0, deletions: 0, binary: false, previous: "a.md" },
      { path: "logo.png", status: "added", additions: 0, deletions: 0, binary: true },
      { path: "z.ts", status: "modified", additions: 2, deletions: 2, binary: false },
    ])
  })
})

test("the copied parser is the pinned upstream file with only its listed edits", async () => {
  await expectCopy("git-parse", "f2635e25a604cb03cfef421b5a933d607f0a6e688c739bc64831284e47d73df9", [
    ["`log` records, ", ""],
    ["import { epochOf } from \"@earendil-works/pi-roam/v1\";\nimport type { ChangedFile, FileStatus, Revision } from \"@earendil-works/pi-roam/v1/vcs\";\n\n/** The `log --format` that `logRevisions` reads: hash, short hash, author, author time, subject, a record end. */\nexport const LOG_FORMAT = \"--format=%H%x00%h%x00%an%x00%at%x00%s%x1e\";\n\n/** The commits `git log` printed with `LOG_FORMAT`, in its order (newest first). */\nexport function logRevisions(stdout: string): Revision[] {\n\tconst revisions: Revision[] = [];\n\tfor (const record of stdout.split(\"\\x1e\")) {\n\t\tconst fields = record.replace(/^\\n/, \"\").split(\"\\0\");\n\t\tif (fields.length < 5) continue;\n\t\tconst [revision, short, author, at, title] = fields as [string, string, string, string, string];\n\t\trevisions.push({\n\t\t\trevision,\n\t\t\tkind: \"commit\",\n\t\t\tshort: short.slice(0, 40),\n\t\t\ttitle: title.slice(0, 500),\n\t\t\tauthor: author.slice(0, 200),\n\t\t\tat: epochOf(Number(at) * 1000),\n\t\t});\n\t}\n\treturn revisions;\n}\n\n", "import type { ChangedFile, FileStatus } from \"../../../../protocol/git/diff/tree-model.js\";\n\n"],
    ["const STATUS_OF: Readonly<Record<string, FileStatus>> = {\n\tA: \"added\",\n\tM: \"modified\",\n\tD: \"deleted\",\n\tT: \"typechange\",\n\tU: \"modified\",\n};", "const STATUS_OF: ReadonlyMap<string, FileStatus> = new Map<string, FileStatus>([\n\t[\"A\", \"added\"],\n\t[\"M\", \"modified\"],\n\t[\"D\", \"deleted\"],\n\t[\"T\", \"typechange\"],\n\t[\"U\", \"modified\"],\n]);"],
    ["STATUS_OF[letter ?? \"\"]", "STATUS_OF.get(letter ?? \"\")"],
    ["const [added = \"\", deleted = \"\", inline = \"\"] = head.split(\"\\t\");", "const [added = \"\", deleted = \"\", ...rest] = head.split(\"\\t\");\n\t\tconst inline = rest.join(\"\\t\");"],
  ])
})
