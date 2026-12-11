import { expect, it } from "bun:test"
import { ShellDetailStream } from "../../../../../../src/infra/substrate/output/tools/detail-helpers.js"
import { bashDisplay } from "../../../../../../src/infra/substrate/output/tools/displays/bash.js"
import { ShellSentenceFold } from "../../../../../../src/infra/substrate/output/tools/shell-sentence.js"
import { resolveToolRowPresentation } from "../../../../../../src/infra/substrate/output/tools/tool-display-registry.js"
import { newestCall } from "../../../../../../src/infra/substrate/output/newest-call.js"

const CWD = "/workspace"

function shellSentence(command: string) {
  return bashDisplay.getSentence?.({ command }, CWD, { name: "Bash", detail: command })
}

const READS: readonly (readonly [string, string, string])[] = [
  ["cat webview/README.md", "Read", "README.md"],
  ["bash -lc 'cat README.md'", "Read", "README.md"],
  ["/bin/bash -lc 'cat README.md'", "Read", "README.md"],
  ["zsh -lc 'cat README.md'", "Read", "README.md"],
  ["bat --theme TwoDark README.md", "Read", "README.md"],
  ["batcat README.md", "Read", "README.md"],
  ["bat -n src/infra/substrate/output/text/summary-line.ts", "Read", "summary-line.ts"],
  ["ls -d src/tui", "Listed", "src/tui"],
  ["less -p TODO README.md", "Read", "README.md"],
  ["more README.md", "Read", "README.md"],
  ["cd foo && cat foo.txt", "Read", "foo.txt"],
  ["cd -- -weird && cat foo.txt", "Read", "foo.txt"],
  ["cd dir1 dir2 && cat foo.txt", "Read", "foo.txt"],
  ["cat -- ./-strange-file-name", "Read", "-strange-file-name"],
  ["head -n50 Cargo.toml", "Read", "Cargo.toml"],
  ["tail -n+10 README.md", "Read", "README.md"],
  ["sed -n '12,20p' Cargo.toml", "Read", "Cargo.toml"],
  ["sed -n -e '12,20p' Cargo.toml", "Read", "Cargo.toml"],
  ["awk '{print $1}' Cargo.toml", "Read", "Cargo.toml"],
  ["nl -b a README.md", "Read", "README.md"],
  ["ls -la | sed -n '1,120p'", "Listed", "."],
  ["ls src/tui | head -n 50", "Listed", "src/tui"],
  ["eza --color=always src", "Listed", "src"],
  ["exa -I target .", "Listed", "."],
  ["tree -L 2 src", "Listed", "src"],
  ["du -d 2 .", "Listed", "."],
  ["rg --files webview/src | sed -n '1,20p'", "Listed", "webview/src"],
  ["rg --files | head -n 50", "Listed", "."],
  ["git ls-files --exclude target src", "Listed", "src"],
  ["fd -t f src/", "Listed", "src/"],
  ["fd main src", "Searched", "main in src"],
  ["find . -name '*.rs'", "Searched", "*.rs in ."],
  ["find src -type f", "Listed", "src"],
  ['rg -n "navigate-to-route" -S', "Searched", "navigate-to-route"],
  ['rg -n "BUG|FIXME|TODO" -S | head -n 200', "Searched", "BUG|FIXME|TODO"],
  ["rg -l TODO src", "Searched", "TODO in src"],
  ["rg --files-with-matches TODO src", "Searched", "TODO in src"],
  ["rga -l TODO src", "Searched", "TODO in src"],
  ["grep -R src/main.rs -n .", "Searched", "src/main.rs in ."],
  ["grep -G TODO src/main.ts", "Searched", "TODO in src/main.ts"],
  ["git grep -e TODO -- src", "Searched", "TODO in src"],
  ["ag -G '*.ts' TODO src", "Searched", "TODO in src"],
  ["echo ready && rg TODO src || true", "Searched", "TODO in src"],
  ["ls src && echo done", "Listed", "src"],
  ["cat a.ts && cat a.ts && cat b.ts", "Read", "a.ts, b.ts"],
  ["cat a.ts b.ts", "Read", "a.ts, b.ts"],
  ["rg --files | nl -ba", "Listed", "."],
  ["rg --files | xargs wc -l", "Listed", "."],
  ['python -c "import glob; print(glob.glob(\'*.rs\'))"', "Listed", "."],
  ['python3.12 -c "import os; print(os.listdir(\'.\'))"', "Listed", "."],
  ['python3 -c \'import os; print(os.listdir("src/tui"))\'', "Listed", "src/tui"],
  ['cd webview && python3 -c \'import os; print(os.listdir("src"))\'', "Listed", "webview/src"],
  ['pwsh -NoProfile -Command \'Get-Content -Raw "C:\\skills and plugins\\SKILL.md"\'', "Read", "SKILL.md"],
  ['Get-Content -Raw "C:\\skills and plugins\\SKILL.md"', "Read", "SKILL.md"],
]
it.each(READS)("summarizes %s", (command, name, detail) => {
  expect(shellSentence(command)).toEqual({ name, detail })
})

const COMMON_PATTERNS: readonly (readonly [string, string, string])[] = [
  [`cd dbt && grep -rln "int_kyparse_address_cache" models | head; f=$(grep -rl "int_kyparse_address_cache" models --include=*.sql | grep -v parsed | head -1); echo $f; cat models/intermediate/property_graph/locators/parsed/int_parsed_regrid.sql`,
    "Searched", "int_kyparse_address_cache in models; Read int_parsed_regrid.sql"],
  [`direnv exec . uv run dbt test -s "mart_index,test_type:unit" --target dev 2>&1 | grep -E "PASS|FAIL" | head -20`, "Tested", "mart_index,test_type:unit"],
  ["direnv exec . uv run snow sql --warehouse w -f .flywheel/sessions/x/scratch/q2b.sql --format csv", "Ran", "q2b.sql in Snowflake"],
  [`snow sql -q "use role r; select * from sandbox.w.street_candidates where n > 1"`, "Queried", "sandbox.w.street_candidates"],
  ["S=.flywheel/sessions/x/scratch; cat > $S/sql/chk.sql <<'EOF'\nselect 1 from t;\nEOF", "Wrote", "chk.sql"],
  [`{ echo "use role r;"; cat base.sql; } > q.sql`, "Wrote", "q.sql; Read base.sql"],
  ["cd common/kyparse && direnv exec . uv run pytest tests/test_labeled_data.py -q 2>&1 | tail -3", "Tested", "test_labeled_data.py"],
  ["bun run test ./tests/unit/a.test.ts ./tests/unit/b.test.ts", "Tested", "a.test.ts, b.test.ts"],
  [`python3 -c 'import json; a = json.loads(open("raw_evidence.json").read())'`, "Ran", "Python on raw_evidence.json"],
  ["python3 - rows.csv <<'EOF'\nimport sys\nEOF", "Ran", "Python on rows.csv"],
  [`bun -e 'const d = JSON.parse(fs.readFileSync("scenario.json"))'`, "Ran", "JavaScript on scenario.json"],
  [".venv/bin/python scripts/holdout.py --limit 5", "Ran", "holdout.py"],
  ["./scripts/deploy.sh prod", "Ran", "deploy.sh"],
  ["for c in 9810a26 0ca8433; do git show --stat $c | head -25; echo ====; done", "Showed", "9810a26, 0ca8433"],
  ["git status --short && git diff --stat origin/develop && git diff origin/develop -- dbt/models/x.sql", "Checked", "git status; Diffed origin/develop, x.sql"],
  ["git add -A && git commit -m 'fix: keep rows' && git push origin pd-420", "Staged", "all changes; Committed fix: keep rows; Pushed pd-420"],
  ["git push origin pd-420 && gh pr edit 4475 --body \"$(cat <<'EOF'\n## What\nIt's done (really).\nEOF\n)\"", "Pushed", "pd-420; Edited PR 4475"],
  ["gh pr view 4475 --json title,body", "Viewed", "PR 4475"],
  ["gh api repos/acme/data/pulls/1/comments --paginate", "Called", "GitHub API repos/acme/data/pulls/1/comments"],
  ["curl -s 'http://localhost:8788/api/state?x=1' | jq .", "Fetched", "localhost:8788/api/state"],
  ["sed -i '' 's/a/b/' models/x.sql", "Edited", "x.sql"],
  ["mkdir -p out && cp a.sql out/b.sql", "Copied", "a.sql to b.sql"],
  ["tmux send-keys -t uat 'hello' Enter", "Typed", "hello in uat"],
  ["xcrun simctl boot ABC", "Drove", "simulator boot"],
  ["agent-browser --session fw open 'http://localhost:8788/?p=1'", "Drove", "browser open localhost:8788"],
  [`sqlite3 -readonly .flywheel/flywheel.sqlite "select * from event limit 1"`, "Queried", "event"],
  ["sleep 5", "Waited", "5s"],
  ["bun run lint", "Ran", "bun run lint"],
  ["direnv exec . uv run kcat -b broker -t topic 2>/dev/null | head", "Ran", "kcat -b broker -t topic"],
]
it.each(COMMON_PATTERNS)("summarizes the common pattern %s", (command, name, detail) => {
  expect(shellSentence(command)).toEqual({ name, detail })
})

const WRITES_AND_UNKNOWN: readonly (readonly [string, string, string])[] = [
  ["echo foo > bar", "Wrote", "bar"],
  ["cat README.md > copy.md", "Wrote", "copy.md; Read README.md"],
  ["rg --files | tee files.txt", "Wrote", "files.txt; Listed ."],
  ["sed -i -n '1,20p' README.md", "Edited", "README.md"],
  ["rg -l TODO src | xargs perl -i -pe 's/old/new/g'", "Edited", "files; Searched TODO in src"],
  ["find . -exec rm {} \\;", "Removed", "files; Listed ."],
  ["find src -name '*.tmp' -delete", "Removed", "files in src"],
  ["rg --files | sort -o files.txt", "Ran", "sort -o files.txt; Listed ."],
  ["cat README.md | sed 'w copy.md'", "Ran", "sed w copy.md; Read README.md"],
  ["sed -n -e '1p' -e 'w copy.md' README.md", "Ran", "sed -n -e 1p -e w copy.md README.md"],
  [`cat README.md | awk '{system("touch changed")}'`, "Ran", `awk {system("touch changed")}; Read README.md`],
  [`python -c "import pathlib; pathlib.Path('notes.txt').write_text('changed')"`, "Ran", "Python on notes.txt"],
  ["rg --files | xargs unknown-command", "Ran", "unknown-command; Listed ."],
  ["awk -f script.awk Cargo.toml", "Ran", "awk -f script.awk Cargo.toml"],
  ["head -n invalid README.md", "Ran", "head -n invalid README.md"],
  ["Get-Content -Unknown a.md", "Ran", "Get-Content -Unknown a.md"],
]
it.each(WRITES_AND_UNKNOWN)("never presents the writing or unknown command %s as a read", (command, name, detail) => {
  expect(shellSentence(command)).toEqual({ name, detail })
})

it.each([
  ...[...READS, ...COMMON_PATTERNS, ...WRITES_AND_UNKNOWN].map(([command]) => command),
  "cat > notes.md <<'EOF'\nrun ./build.sh; rg TODO\nEOF\nwc -l notes.md",
  "cd web\ncat out.txt | head -n 3\ncd ../api && rg TODO src",
  "rg --files src | xargs wc -l | sort -n",
])("folding %j one character at a time gives its whole-command sentence", (command) => {
  const stream = new ShellDetailStream(CWD)
  const fold = new ShellSentenceFold()
  for (const char of command) fold.add(stream.advance(char).complete)
  fold.add(stream.finish().complete)
  expect(fold.sentence()).toEqual(shellSentence(command))
})

// PI-INTERACTION-198: the activity line of a subagent or workflow card names a summarized command by its summary,
// and landed files of a mutating command still name it.
it("names a summarized command's activity by its summary, and a mutation's landed files over it", () => {
  const row = resolveToolRowPresentation("bash", { summary: "Check CI status for PR 5576", command: "gh pr checks 5576" }, CWD)
  expect(row.sentence).toEqual({ name: "Check", detail: "CI status for PR 5576" })
  expect(resolveToolRowPresentation("bash", { summary: "Rebuild", command: "make" }, CWD).sentence).toEqual({ name: "Rebuild", detail: "" })
  const block = { kind: "tool" as const, id: "call", name: "bash", status: "completed" as const, timestamp: 1, ...row }
  expect(newestCall([block])).toEqual({ name: "Check", detail: "CI status for PR 5576" })
  const evidence = { version: 2 as const, manifest: { version: 1 as const, root: "a".repeat(64), bytes: 1, entries: 1 }, applied: 1, retainedFiles: 1, omissions: 0, notApplied: 0, added: 0, modified: 1, removed: 0, addedLines: 1, removedLines: 1, conflictMarkers: 0, samples: [{ kind: "applied" as const, path: "src/a.ts" }] }
  expect(newestCall([{ ...block, declaresMutation: true, mutationEvidence: evidence }])).toEqual({ name: "Edited", detail: "a.ts" })
})
