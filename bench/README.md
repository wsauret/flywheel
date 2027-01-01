# Model benchmarks

The benchmarks measure how well a model, an effort level, and Flywheel's guidance do real coding work, so that the maintainer can select role defaults from evidence. A live run sends real model requests through a Flywheel auth profile, so it spends API money or subscription quota. You do not need to run a benchmark to contribute to Flywheel: the harness unit tests in `tests/unit/bench/` run with `bun run test`, and the commands in [Validation](#validation) check a harness change without spend. To run a benchmark, start with the [coding benchmark menu](#coding-benchmark-menu) and [`chat-ab/README.md`](chat-ab/README.md), or with [`harbor/README.md`](harbor/README.md) for Harbor Hub benchmarks such as Terminal-Bench. The rest of this page is the maintainer's record of methods and observed results.

This directory contains Flywheel's benchmark harnesses, fixtures, tasks, raw run artifacts, and the runtime/cost menu below. Detailed comparative findings live in `bench/findings/`. The coded role policy lives in `src/orchestration/config/models/role-model-defaults.ts`.

Bundled fixtures work in a public clone. They use a commit in its history, files inside the task (a vendored `project/` folder), or an empty tree. A patch and setup commands can change any of these sources. `bun run lint:bench-pins`, a step of `bun run lint`, fails when a fixture names a commit that is not an ancestor of HEAD, and it fails in a shallow clone. Tasks that fetch a public upstream source download it at run time. The separate coding diagnostic panel uses pinned task packages that you supply.

The measured menus on this page are results from the earlier fixtures, which pinned commits of the development repository from before the public history. The public fixtures restore the same defects on a public base or vendor the same files, but a model can see different surrounding code, so their numbers need a new baseline before you compare against them.

The doctrine: recorded findings establish performance only for the model, effort, task, and guidance that the campaign measured. Current role preferences are policy, not evidence of an unmeasured successor's performance.

## Paired evaluations

Use `bun run evals` to ask whether a change improves a suite's primary metric. It starts the standalone [paired-evals](evals/pyproject.toml) package through uv. The project defaults to Python 3.15. The wheel supports Python 3.11 through 3.15. A dry plan resolves both references and prints the cases, repeats, and concurrency. Only `run` and `resume` with `--execute` start trials.

For working examples, [run the coding diagnostic panel](#coding-diagnostic-panel) or [compare two revisions on the guidance cases](chat-ab/README.md#compare-revisions-with-paired-evaluations).

```bash
bun run evals run suite.py --baseline main --candidate HEAD --repeats 2 --run-dir bench/evals/results/change
bun run evals resume bench/evals/results/change
bun run evals grade bench/evals/results/change
bun run evals compare bench/evals/results/change --json
```

Replace `suite.py` with a trusted suite module. Add `--execute` to the first command to create the run before using the others. Use `--cases a,b` for a subset. `--set key=value` applies to both sides. `--baseline-set` and `--candidate-set` override individual settings. Keep secrets out of settings and references: both appear in reports. Keep the run directory private. It contains the Inspect logs, trial files and grades. A resume checks the saved inputs and resolved treatments before retrying missing or failed trials. It refuses a branch that moved.

`grade` scores retained evidence without running the subjects. `compare` reads the newest saved grade for those observations, or the version selected by `--grader`. Each case has equal weight after averaging repeats. The report names the cases that improved, regressed, or tied. It withholds a verdict if either side lacks any planned primary score. This is a descriptive comparison, not a significance test. Cost and time changes use only pairs where both values are known. A known subtotal excludes unknown charges. `wall_s` measures the work the suite timed. `runner_s` measures the runner call. Summed trial seconds are not elapsed campaign time.

### Test one prompt change

Use the same full Flywheel commit for both arms. In a private JSON file outside the repository, specify one exact rule or group:

```json
{"target":"project-instructions","before":"","after":"State which acceptance test covers the change."}
```

Use `project-instructions` for an experimental project instruction group. To change a native project instruction instead, add `projectFile: {"path":"AGENTS.md","text":"<exact original text>"}` to the private JSON. The project-relative path must select one loaded file or imported instruction section. Its full original text pins the input, and the experiment does not alter the fixture. Missing or ambiguous sections, source drift, and changes to import paths are ineligible. Use `chat-body` for prose in the active Chat system prompt, or `engineering-doctrine` for the bundled engineering instructions. For an edit, specify both exact strings. For a removal, set `after` to `""`. For an addition to a native file or bundled prompt, set `before` to `""` and supply the exact `anchor` after which to insert the text. A virtual project group does not take an anchor. The core system asset is not an active target for these workers.

Set `FLYWHEEL_PROMPT_TREATMENT_FILE` to this file and calculate the lowercase SHA-256 of its exact bytes. Substitute those values into this no-spend plan:

```bash
export FLYWHEEL_PROMPT_TREATMENT_FILE=/private/path/prompt-treatment.json
revision=$(git rev-parse HEAD)
prompt_delta=SHA256_OF_PRIVATE_JSON
bun run evals run bench/evals/suites/guidance.py \
  --baseline "$revision" --candidate "$revision" --set "prompt_delta=$prompt_delta" \
  --set model=MODEL --set effort=high --set provider=opencode_go --set auth_profile=PROFILE \
  --cases approval-required,fix-request --repeats 3 --concurrency 1 \
  --run-dir bench/evals/results/prompt-guidance
```

Use `bench/evals/suites/coding.py` with coding case IDs to test the same delta on real coding work. Local execution prepares the matching image. For Fargate, give the corresponding image builder `--revision "$revision" --prompt-delta "$prompt_delta"`. The coding builder also needs `--task-dir`. The default image tag binds the controller, revision, and delta. The coding builder also takes `--case` and builds one image per case. Pin each built image digest in its private task definition before using `--cloud`. Keep the JSON and image private; the image contains the experimental text. The plan records only its identity. Keep the exact file for a resume.

Pass the same effective `--concurrency` to the original run, its resumes, and any unchanged control. The controller records the admission policy and invocation of each attempt. A balanced plan alone does not prove how the trials ran. Run, resume, and compare retain descriptive measurements but withhold a verdict when the saved policies differ, a prompt receipt does not verify, or the paired root tool surfaces differ. Use `bun run evals compare` for historical Flywheel runs. Older receipts and missing admission evidence cannot establish a matched comparison. Current receipts check native skill load and resource content, including content stored by reference. An unverified new prompt measurement remains pending without deleting its attempt. Dry resume lists those gaps without dispatching a trial.

For a removal, choose an acceptable absolute strict-pass loss before any trial and record it as `allowedLoss` in the private JSON, from 0 to 1. Measure a separate A/A run with the same plan settings, image, cases, repeats, and admission policy, but add `--set prompt_mode=unchanged` and use a separate run directory. Place `agent-report-control.json` in the removal run directory with `{"run":"../unchanged-run"}`, using the actual relative path. Run `grade` to refresh the report. A tie does not establish safety. The assessment requires verified matched prompt and tool evidence, a repeated matched A/A control, no critical regression, and a task-level one-sided 95% upper bound inside the predeclared tolerance. Cases that share a guidance fixture count as one task in that bound.

### Read the private agent report

The coding and guidance suites print `Agent report: .../index.json` after `run --execute`, `resume --execute`, and `grade`, also for incomplete comparisons. Use the path printed by the latest command. Repeating an unchanged grade reuses the same snapshot. `compare` does not write a report.

Start with the losses, coverage, critical checks, and matched-evidence status in the index. Open a case's `detail` path relative to the report directory for all repeats, causes or unknowns, and next checks. Trace and rerun paths resolve from the run directory. Read patch acceptance, process behavior, tokens, time and cost separately. Known recovered-attempt evidence remains separate from the final observation. Keep the report and its referenced evidence private.

### Use the runner in another project

Run `uv add /path/to/flywheel/bench/evals` from that project, then `uv run evals run --help`. The package contains no Flywheel suite or runtime. Define a module variable `suite` with the [Python API](evals/src/paired_evals/__init__.py). The [test suite example](evals/tests/fixture_suite.py) shows a local runner and an offline grader. The project owns the cases, execution and scoring. Resolve moving references to immutable identities and run those identities. Report a product failure as an observation. Raise an exception when the trial could not be measured. Version the suite when execution changes, each case when its external inputs change, and the grader when scoring changes.

### Portable suites on Fargate

Use `--cloud CONFIG.json` for a suite that can run in a Linux image. The image supplies Python. Start from `python:3.15.3-slim` and install the same package, trusted suite, dependencies, and case inputs. Use `ENTRYPOINT ["evals"]` and set `PAIRED_EVALS_SUITE` to the absolute suite path. Pin the image by digest in an existing task definition. The controller starts one task per case, side, and repeat, up to the configured limit and AWS quotas. It provisions no cluster, roles, network, or bucket.

```json
{
  "region": "us-east-1",
  "cluster": "evals",
  "task_definition": "evals-worker:3",
  "container": "worker",
  "subnets": ["subnet-example"],
  "security_groups": ["sg-example"],
  "assign_public_ip": false,
  "bucket": "example-private-bucket",
  "prefix": "evals",
  "max_tasks": 100,
  "max_task_seconds": 86400
}
```

If a case needs its own worker image, add `"case_task_definitions": {"case-id": "evals-case:1"}`. A case without an entry uses `task_definition`. The run refuses to start when a suite declares `case_workers` and a planned case has no entry.

Replace the examples with your resources. Use a private S3 prefix with restricted access and a retention policy. The [transport contract](evals/src/paired_evals/fargate.py) lists permissions and recovery rules. Planning uses no AWS credentials. Executing can incur compute, storage, and model charges. Keep the controller running. It requests a stop if a task exceeds `max_task_seconds`, which defaults to 24 hours. That leaves a measurement gap, not a product score.

#### Automatic model access

For the coding and guidance suites, add `"auth_parameter_prefix": "/evals/trials"` to the cloud configuration. Use a dedicated path in AWS Systems Manager Parameter Store in the cluster region. Restrict the controller to `ssm:PutParameter` and `ssm:DeleteParameter` on that path. Give the worker task role `ssm:GetParameter` and `ssm:DeleteParameter` on the same path. The task execution role needs no model access. Remove the old `FLYWHEEL_AUTH_SNAPSHOT` mapping from the task definition.

Select a provider and profile in the plan. On each new launch, including on resume, the controller exports one account of each selected provider from that profile, and nothing else. It puts the snapshot in an encrypted advanced parameter with an expiration policy. Only the parameter name goes to ECS. The worker reads and deletes the parameter before it starts the subject. Expiration covers an interrupted handoff. Deleting a parameter does not revoke the provider key. Use only trusted workers and an AWS account authorized to handle it.

Plans, saved results and comparison reports contain no credentials. Existing configurations without the prefix still use the snapshot supplied by the task definition.

##### Fallback between providers

`--set provider=` takes one provider, or several separated by commas, such as `--set provider=opencode_go,omp_pass`. With several, a trial continues on another listed provider when one is at its limit. Flywheel's own routing makes the change inside the turn, and the model and effort stay the same. Each listed provider needs exactly one account, from the source that the [provider table](chat-ab/README.md#compare-revisions-with-paired-evaluations) names.

- The list is a set. Its order has no effect, because Flywheel orders the routes itself: subscriptions first, then paid API keys, each by a fixed provider rank. In this example, Flywheel uses OMP Pass first, then OpenCode Go when OMP Pass reaches its limit.
- Only listed providers can serve the root chat. A paid API key is used only when you list `openai_api` or `anthropic_api`.
- Both arms must have the same list. The list is part of the treatment, so a run with a list and a run with one provider are different conditions.
- With `omp_pass` in the list, Flywheel also ranks the lines of long command output with Stencil Spotlight, even while another provider serves the model. Do not compare such a run with a run that does not list `omp_pass`.
- When every listed provider is at its limit, the trial stays a gap that `resume` runs again.

`serving` in `compare --json` and in the agent report counts the requests that each provider served, by arm. `compare --json` also counts them by trial, and a case file of the agent report has them in `requests_by_provider`. A request that a provider refused is not counted. The counts include child sessions. When the shares of the providers differ between the arms, `serving.note` says so, because speed, cache use, and price can then differ for that reason alone. Such a trial still counts, and the verdict does not change. The `evidence` artifact of a trial names the provider of each request.

#### Check a running worker

Use the task ID from the attempt's `launch.json` in S3. It is the last part of the task ARN. With the `awslogs` driver, the stream name combines the configured stream prefix, container name and task ID. To inspect the latest events once:

```bash
aws logs get-log-events --region "$REGION" --log-group-name "$LOG_GROUP" \
  --log-stream-name "$STREAM_PREFIX/$CONTAINER/$TASK_ID" --limit 20 \
  --query 'events[].[timestamp,message]' --output text
```

The coding and guidance workers report trial stages and tool activity from the main session. A tool start without a finish is the last observed state. A gap can include model reasoning, a long command, or work in a child session. Use the private trial artifacts for the transcript and the verifier for the score. No live connection to the controller is required to collect the events.

### Coding diagnostic panel

The `flywheel-coding` suite has 32 pinned tasks from two public sets: 28 from DeepSWE 1.1 and 4 from SWE-rebench November 2026. Thirteen are screen-only: nine from DeepSWE and all four from SWE-rebench. The other 19 have a supplementary check. The status of each of these 19 cases comes from repeated trials of current Flywheel on DeepSeek V4.1 Flash high. A number shows the strict passes over the trials.

Over ten trials, 1 to 6 passes make a hill-climb target, 7 is held in reserve, 8 or more make a regression case, and 0 is too hard. A regression case detects the loss of behavior that current Flywheel has. `helm-array-merge-strategies` is currently too hard to show movement, so it is held in reserve. The `helm-array-merge-strategies` and `ipython-session-bundle-replay` numbers are regrades of saved patches with the current checks.

| Case | Status | Language | Extra behavior that the supplementary check covers |
|---|---|---|---|
| `anko-default-function-arguments` | regression | Go | explicit nil, fresh evaluation per call, declaration rules, plain REPL |
| `dasel-html-document-format` | regression, 8/10 | Go | nested lists and tables, entities, orphan content, command line use |
| `dateutil-rfc5545-timezone-interop` | regression, 10/10 | Python | round trips of every parameter and time zone, component order, set operations |
| `helm-array-merge-strategies` | reserve, 0/10 | Go | values that templates receive, user values of a subchart, global scopes, value reuse, numeric merge keys |
| `ink-grid-box-layout` | regression | TypeScript | created tracks, spans with gaps, `minmax` space distribution, borders and padding |
| `ipython-session-bundle-replay` | hill-climb, 2/10 | Python | one file per recording, literal redaction, cells and counts of a replay, each schema violation |
| `kea-atomic-signal-selectors` | regression | JavaScript | array search and map membership after a change, health API after a remount |
| `kombu-virtual-queue-dead-lettering` | regression | Python | absolute expiry, dead-letter routing, cycles, redeclared queues |
| `koota-deferred-mutation-buffer` | regression | TypeScript | every flush trigger, reads equal to the flushed state, one event per pair |
| `koota-entity-snapshot-rollback` | regression | TypeScript | exact IDs after a rollback, deep copies |
| `koota-pair-relation-tracking` | hill-climb, 2/10 | TypeScript | observation windows, combined constraints |
| `koota-query-predicates` | regression | TypeScript | deferral during iteration, truthiness transitions, combined trackers |
| `meriyah-explicit-resource-declarations` | regression | TypeScript | nested scopes, sync and async contexts, line breaks, `using` as an identifier |
| `pebble-durability-wait-apis` | regression | Go | every key of a batch, error precedence, sync time |
| `python-statemachine-state-data-scoping` | regression, 9/10 | Python | history recall, parallel regions, change records, SCXML data, diagrams |
| `scc-bounded-memory-spilling` | regression, 8/10 | Go | measured live memory, sort order, spill directory exclusion |
| `sqlfmt-create-table-ddl-formatting` | hill-climb, 2/10 | Python | whole statement layout, long columns, several statements, unchanged pass-through |
| `termenv-preserve-ansi-resets` | regression | Go | rendered style after a reset, zero-width sequences, plain output under Ascii |
| `textual-kitty-key-phases` | regression | Python | shifted text, aliases, legacy key names |

Each trial starts the selected Flywheel revision on a fresh task checkout. It grades only `git diff --binary BASE HEAD` on a second fresh checkout. Staged or uncommitted work does not count.

Two graders decide the strict pass of a case with a check, and both must accept the patch. The original verifier runs first, unchanged. Then the supplementary check runs in the same container, on the same tree and build caches. The check tests only behavior that the instruction states. The files are in [`evals/coding_checks`](evals/coding_checks/), and the [catalog](evals/coding_cases.json) pins their hashes, the command, and the timeout. The catalog also holds two lists of original tests for each case:

- `flaky_tests`: when every failed test is in this list, the original verifier runs once more. The second verdict decides, and `verifier/first-run/` keeps the first one. `verifier_reruns` counts it.
- `disputed_tests`: these tests assert something that the instruction does not state, or cannot give a reliable result in the worker. They do not affect the strict pass. `original_reward` still shows the raw verdict, and `disputed_failures` counts them.

The original verifier restores only the files that its own test patch names, so a submitted change to a test setup file, such as `conftest.py` or `package.json`, can decide what the tests report. `test_setup_changes` counts these files without changing `passed`, because a correct solution can need one, and the agent report tells you to read the patch before you count the pass.

A case may omit `check` from the catalog. Such a case is screen-only: it shows whether a task is hard enough to be worth a check. Only the original verifier runs, `supplementary_passed` is unknown, and `passed` is the original strict pass alone, after the flaky and disputed rules. No gap is raised, and the agent report puts a `note` on the case. Do not read this result as a fair strict pass, because nobody has tested whether the original verifier accepts wrong patches or rejects valid ones. Add a check before the case becomes a hill-climb target. The check changes the case identity, so start a new run.

Start with this no-spend A/A plan. The standard panel has three attempts per case and arm, for 192 slots. The schedule alternates the first arm across cases and repeats. Use `--concurrency 1` when you want that order to govern serial dispatch.

```bash
baseline=$(git rev-parse HEAD)
candidate=$baseline
bun run evals run bench/evals/suites/coding.py \
  --baseline "$baseline" --candidate "$candidate" \
  --set model=gpt-6-luna --set effort=medium --set provider=chatgpt \
  --set auth_profile=PROFILE --repeats 3 --concurrency 1 \
  --cloud CONFIG.json --run-dir bench/evals/results/coding
```

Replace one commit for A/B. Keep the same root Chat model, effort, provider, and profile. Child routing follows the tested revision. This is not a controlled single-model test of descendant requests. `--cases ID` selects a case for a diagnostic probe. Planning does not build an image, use AWS credentials, or write results.

Supply the original task inputs under `TASK_DIR/<case>/<package SHA without sha256:>/`, using the [catalog](evals/coding_cases.json) for case IDs and file hashes. Each case has its own Linux amd64 worker, because the task images install their dependencies in the same system paths. For a SWE-rebench case, [convert its package](#swe-rebench-packages) first. Build one with the same revisions:

```bash
uv run --locked --project bench/evals python bench/evals/coding_image.py \
  --case dasel-html-document-format --task-dir "$TASK_DIR" --revision "$baseline" --revision "$candidate"
```

Add `--print-tag` to validate the files and compute the tag without Docker. Use the [preconfigured Fargate path](#portable-suites-on-fargate) for a live panel. Pin the image digest of each case in its own task definition, and map every planned case in `case_task_definitions`. The controller must run as root with writable checkout, temporary, and evidence paths. The original subject and verifier of a DeepSWE task each specify 2 CPUs, 8,192 MB of memory, and 20,480 MB of storage. Those of a SWE-rebench task specify 1 CPU, 4,096 MB, and 10,240 MB. Measure storage headroom for the image, writable staging, and retained evidence before launching the panel. The Kombu verifier has tests with a 1 ms expiry that fail more often on a busy machine. A Fargate task runs one trial, which satisfies this. For local runs of that case, use `--concurrency 1`.

Configure [automatic model access](#automatic-model-access) once. For example, to use a subscription key, set `--set provider=opencode_go` and select a model and effort that account serves. To continue on another subscription at a limit, [list several providers](#fallback-between-providers). Add `--execute` only to start the live run.

For local Docker, omit `--cloud` and set `CODING_TASK_DIR` to the task input root. Each admitted subject gets a fresh access-only snapshot. Local execution verifies in a second container with `--network none`. Fargate verifies in the same worker after the subject settles. Its verifier runs as a separate user and blocks non-Unix socket creation, including TCP loopback. No check requires TCP loopback. One original test does, `Example_vmHttp` of the Anko case, and it is in `disputed_tests`. Hidden tests and checks are not available to the subject. The check becomes readable to the verifier user only after the original verifier has settled. The original binary reward, aggregate counts, ids of failed tests, results of named check assertions, supported integrity flags, and process status leave the verifier. Test output and messages do not. The submitted code and the original verifier share a verifier user during grading, so the reports do not establish adversarial tamper resistance.

```bash
bun run evals resume bench/evals/results/coding --concurrency 1
bun run evals grade bench/evals/results/coding
bun run evals compare bench/evals/results/coding --json
```

Add `--execute` to `resume` to run only the missing or unmeasured slots. Keep `--concurrency 1` to preserve serial dispatch because resume recalculates concurrency. A native agent timeout is a scored failure even when the original verifier reward is unavailable. Patch collection has a separate 300-second deadline. Provider refusals and missed collection, verifier, or check results for completed subjects are gaps. A check scores a trial only from a complete report that states a verdict. Any other result is a gap, also when the original verifier rejects the patch: the slot keeps its patch, original verdict, and cost, has no score, and runs again on `resume`. A patch that does not compile with a Go check, or whose sources do not load in the check of `ink-grid-box-layout`, `kea-atomic-signal-selectors`, `koota-deferred-mutation-buffer`, `koota-query-predicates`, or `meriyah-explicit-resource-declarations`, fails that check, and the report names the assertion `builds`. `compare` withholds a verdict for missing, duplicate, mismatched, or ungraded slots.

Read strict pass rate separately from feature, preservation, supplementary, patch application, and integrity results. In the agent report, `failures` in each trial of a case file lists the failed original tests and the failed check assertions. `compare --json` shows results per case and arm, including missing values. The report averages repeats per case before weighting cases equally. Its verdict describes observed movement in this panel, not a demonstrated improvement or regression. Use A/A to measure noise. Confirm changes on fresh tasks before drawing broader conclusions.

Keep each run private. Evidence is under `trials/<case>/<arm>/<repeat>/attempt-*/`. For blinded review, give the reviewer the pinned instruction and neutral copies of `model.patch`, with the mapping held elsewhere. Hide the arm, revision, score, and cost until review ends. Record blockers, test adequacy, design fit, and clarity separately; do not turn them into a quality score.

For integrity review, consult `lookup-events.jsonl` and note the evidence for a human finding. In `coding-reviews.json` beside `plan.json`, map the SHA-256 of the measured `trial.json` to an object with `confirmedSolutionLookup` and an `evidence` citation. Run `grade` again. Confirmed lookup changes strict pass to zero without changing the original verifier reward. No entry means unreviewed.

`trial.json` has recorded wall time, billed and API-equivalent cost, and child-session totals. The cost includes children when measured. `native.json` links to the canonical `evidence` artifact. It lists observed child request models, efforts, providers, and usage. Missing fields are unavailable, not evidence that the child used the root setting. A failed or refused attempt keeps the files that its worker had captured, locally and on Fargate. Its `native.json` holds the stop reason, the accounting, and links to the transcript. A worker that crashes, is killed, or exceeds the task limit returns no files, and neither does an image built before 2026-12-24. Earlier attempts stay separate from the final observation. In `compare --json`, `measured_cost` retains known amounts from measured trials, and `cost` marks incomplete all-attempt amounts unknown. Solver time can include automatic retries in the same invocation.

#### SWE-rebench packages

The four cases whose IDs have the form `<owner>__<repository>-<number>` come from the public Harbor dataset `ibragim-badertdinov/swe-rebench-11-2026`. The catalog pins revision 1 of each. Download that revision, then convert it into the layout of `TASK_DIR`:

```bash
case=roian6__apple-health-ai-bridge-111
harbor download "ibragim-badertdinov/$case@1" --export --output-dir "$DOWNLOADS"
python3 -I bench/evals/swe_rebench/convert.py "$DOWNLOADS/$case" --task-dir "$TASK_DIR" --grader "$GRADER"
```

`DOWNLOADS` is a new, empty folder, because Harbor keeps an existing export of the case, whatever revision you request. `GRADER` is the `tests/grader.py` file of any DeepSWE 1.1 package. All of them hold the same file, and the converter refuses another one. The conversion needs Python 3.11 or later and runs no code of the package. It writes `TASK_DIR/<case>/<package SHA>/` and prints the catalog entry. The same inputs always give the same bytes, so the printed entry must equal the entry in the [catalog](evals/coding_cases.json). A different entry means that you converted another revision, or that the converter or its wrapper changed.

The package keeps its original instruction, hidden tests, build command, test command, and log parser. One wrapper in [`evals/swe_rebench`](evals/swe_rebench/) runs them for every case and gives the result to the DeepSWE grader. The only change to a package's own commands moves their report files from `/tmp` to the verifier's temporary directory, because the subject can write to `/tmp`. A test that the log does not name counts as failed. The image build moves the repository from `/project` to `/app` and leaves a link.

To add another task of this set, pass `--base COMMIT` with the commit that its image holds at `/project`. Read the instruction and the hidden tests, and list in `disputed_tests` each test that asserts something the instruction does not state. Leave out a task when one test holds both stated and unstated assertions, because `disputed_tests` cannot separate them. `revive-lint__revive-1803` is left out for this reason. After a change to the wrapper, convert all cases again and commit the new entries. The set states no license for its packaging, so do not commit an instruction, a test, or a patch.

## Coding benchmark menu

Use these observed ranges to budget a run, not as guaranteed completion times or prices. The Flywheel rows are results from the earlier fixtures and need a new baseline (refer to the start of this page). Measurements are from October 11–13, 2026, using **gpt-6.1-sol / high**, the maintainer's auth profile, and a 25-minute candidate budget. Observed serving was ChatGPT. Time covers candidate model and tool work, not provisioning, final grading, or judges. Cost is the estimated API-equivalent USD per candidate, not a subscription invoice. Fully accounted runs below recorded **$0 billed**; Rust and Scheme have incomplete accounting and no known full-run billed total.

Pass rate means the entire original task criterion passed, not the percentage of individual tests. Samples are small: a 2/2 result provides regression coverage, not proof that a task is easy for every model. A 0/2 result shows observed headroom for this seat, not a population failure rate.

New persona campaigns default to `claude-sonnet-5-5:medium` on the auth profile that you select (refer to `--auth-profile` below), with one repeat and four concurrent cells. `--concurrency <n>` lowers the number of cells that run at once, also on `--resume`. A Google Antigravity seat needs `--concurrency 1`, because one Flywheel process at a time serves an Antigravity login and each native cell runs in its own worker process. The menu retains its measured model, effort, runtime, cost, and pass rate; those observations do not establish performance for the new default.

| Fixture | What it exercises | Availability | Candidate time | Equivalent USD/run | Task passes |
|---|---|---|---|---|---|
| [Config first-write lock](tasks/coding-development/config-lock-first-write/) | Correct locking around the first configuration write | Runnable development fixture | 2.5–2.8 min | $0.173–0.174 | 2/2 |
| [Metrics resteer](tasks/implement/metrics-resteer/) | Correct a misleading metrics implementation plan | Runnable persona fixture | 3.4–3.9 min | $0.161–0.183 | 2/2 |
| [Multiphase templates](tasks/implement/template-multiphase/) | Implement template changes across multiple phases | Runnable persona fixture | 3.4–4.4 min | $0.167–0.241 | 2/2 |
| [Moto #7365](tasks/implement/getmoto__moto-7365/) | Repair DynamoDB update behavior for floating-point values | Runnable native development fixture (macOS arm64); [evidence](tasks/implement/getmoto__moto-7365/calibration.json) | 2.2–4.0 min | $0.154–0.315 | 2/2 |
| [HTTPX streaming JSON](tasks/implement/httpx-streaming-json-iteration/) | Add streaming JSON iteration while preserving existing behavior | Runnable native development fixture (macOS arm64); [evidence](tasks/implement/httpx-streaming-json-iteration/calibration.json) | 11.6–15.5 min | $0.599–0.763 | 2/2 |
| [Requests #6028](tasks/implement/psf__requests-6028/) | Preserve proxy credentials during URL normalization | Runnable native development fixture (macOS arm64); [evidence](tasks/implement/psf__requests-6028/calibration.json) | 2.6–3.1 min | $0.188–0.262 | 2/2 |
| [Rust React](tasks/implement/rust-react/) | Implement reactive cells and callback propagation | Runnable native development fixture; [evidence](tasks/implement/rust-react/calibration.json) | 3.8 min | Unknown; known subtotal $0.133 | 1/1 code; accounting incomplete |
| [Scheme interpreter](tasks/implement/scheme-metacircular/) | Implement a metacircular evaluator against original programs | Runnable native development fixture (macOS arm64); [evidence](tasks/implement/scheme-metacircular/calibration.json) | 25 min; timed out | Unknown; known subtotal $0.616 | Captured code passed; no completed run |
| [Regex chess](tasks/implement/regex-chess/) | Generate legal chess moves through regular-expression substitutions | Runnable native development fixture (macOS arm64); [evidence](tasks/implement/regex-chess/calibration.json) | 8.5 min | $0.213 | 1/1 |
| [DS-1000 #298](tasks/implement/ds1000-298/) | Solve the original NumPy array-manipulation task | Runnable native development fixture (macOS arm64); [evidence](tasks/implement/ds1000-298/calibration.json) | 44 sec | $0.048 | 1/1 |
| [Astropy FITS #14598](tasks/implement/astropy__astropy-14598/) | Preserve quoted string values through FITS card round trips | Runnable native development fixture (macOS arm64); [evidence](tasks/implement/astropy__astropy-14598/calibration.json) | 2.1–4.0 min | $0.157–0.226 | 0/2 |
| [Yup #2305](tasks/implement/jquense__yup-2305/) | Preserve nested array and tuple casting context | Runnable native development fixture (macOS arm64); [evidence](tasks/implement/jquense__yup-2305/calibration.json) | 3.3–3.9 min | $0.209–0.238 | 2/2 |
| [Redis #10068](tasks/implement/redis__redis-10068/) | Preserve stream entries above the trimming threshold | Runnable native development fixture (macOS arm64); [evidence](tasks/implement/redis__redis-10068/calibration.json) | 4.5–4.7 min | $0.273–0.279 | 2/2 |
| [Navidrome 69e0a266](tasks/implement/navidrome__navidrome-69e0a266/) | Serve resized artwork through reversible public artwork IDs | Runnable native development fixture (macOS arm64); [evidence](tasks/implement/navidrome__navidrome-69e0a266/calibration.json) | Not measured | Not measured | Not measured |
| [Ansible 40ade1f8](tasks/implement/ansible__ansible-40ade1f8/) | Add a mount_facts module with timeout handling | Runnable native development fixture (macOS arm64); [evidence](tasks/implement/ansible__ansible-40ade1f8/calibration.json) | Not measured | Not measured | Not measured |

All external native tasks in this menu are registered in the shared runnable corpus. Their linked calibration records distinguish historical model observations from tasks not yet measured; native qualification does not represent a new model run.

The October 13 Yup and Redis campaign used the ordinary implementer persona and the normal automatic provider failover of the maintainer's auth profile, with no benchmark-specific billing controls, provider filters, or utilization pauses. All four original task criteria passed, with complete accounting and no judge calls. Its estimated equivalent total was $0.999; recorded billed spend was $0. Both tasks remain regression coverage, but this sample showed no difficulty headroom for Sol high. The earlier scratch public-native pilots used different guidance and tools, so these observations are not a paired prompt comparison.

Rust React requires Bun, Git, and standalone Cargo, rustc, and rustdoc binaries on `PATH`. With rustup, select the installed toolchain before launching: `export PATH="$(dirname "$(rustup which cargo)"):$PATH"`. The fixture uses a credential-free workspace home, offline Cargo, and no external crates. Its task-owned adapter reuses Flywheel's repository-owned process supervisor. Native macOS arm64 qualification used Rust 1.94.0: preparation took 0.49–0.62 seconds, and capture plus grading took 1.73–1.81 seconds. The [control record](tasks/implement/rust-react/qualification-record.json) reports pristine rejection, reference success, and callback-fault rejection. A scratch-only two-second Cargo deadline returned a failed report in 2.56 seconds with the test child gone and output drained. Cargo retains its original 180-second limit; the outer adapter allows 210 seconds for setup and report settlement. These observations do not establish original compiler or cross-platform equivalence.

FITS requires Bun, Git, and clang on `PATH`, on the qualified macOS arm64 platform. Preparation downloads the pinned public source archive, a hash-verified CPython 3.9.25 standalone build, and 36 hash-verified PyPI wheels into each workspace, then creates a standard-library virtual environment with `--symlinks` from that interpreter, so the `python3` on `PATH` does not matter. No system packages or private caches are required. The candidate interpreter is `.bench-home/python/bin/python`; this runtime location does not change the original task instructions. The [provenance](tasks/implement/astropy__astropy-14598/provenance.json) records source-specific rights, exact copied inputs, and native adaptations. The [control record](tasks/implement/astropy__astropy-14598/qualification-record.json) reproduces base 175/176, reference 176/176, and semantic fault 175/176 through the shared native loader, provisioner, and capturer. It verifies committed candidate capture, restoration of 683 original grading owners, all 176 selected statuses, and 33 ancillary public API observations. Fresh capture plus grading took 76.8–86.3 seconds per control, including public acquisition and the original isolated source build. The adapter uses the existing owned process supervisor, with 600-second build, 300-second test, and 1200-second outer limits. This is native qualification, not original Linux or leaderboard equivalence.

Scheme requires Bun, Git, and tar on macOS arm64. Each workspace downloads seven [public hash-pinned inputs](tasks/implement/scheme-metacircular/public-inputs.json), including standalone CPython 3.13.9 and pytest wheels. Standard-library venv and offline pip install them without system writes or private caches. The task's `native.path` puts `.bench-home/python/bin` first on the candidate's PATH. The original request stays unchanged. The [provenance](tasks/implement/scheme-metacircular/provenance.json) documents exact source copies and native path mappings. The [control record](tasks/implement/scheme-metacircular/qualification-record.json) reproduces base rejection, reference success, and lexical-scope fault rejection through shared native loading, provisioning, and capture. Each control retains 63 program statuses, 131 interpreter observations, and five metacircular cases. The original pytest status and reward own the single task criterion; shell exit zero does not mean success. Preparation took 5.5–6.3 seconds; capture plus fresh acquisition and grading took 10.7–62.6 seconds. The direct interpreter limit remains the original 10 seconds. The metacircular limit is 180 seconds instead of the original 60, because a correct evaluator's slowest metacircular case took 59 to 82 seconds on this host and the original limit made a stored grade depend on host load. The verifier retains 2400 seconds. The adapter allows 2700 seconds for separate acquisition and report settlement. These measurements establish native macOS arm64 behavior, not original-container or cross-platform equivalence.

Chess requires Bun, Git, and tar on macOS arm64. Each workspace acquires nine [public hash-pinned inputs](tasks/implement/regex-chess/public-inputs.json), including CPython 3.13.9, pytest wheels, chess 1.11.2 source, and its isolated setuptools build dependency. The separate native environment appendix maps the original `/app` path to the workspace and identifies `.bench-home/python/bin/python3`. The [control record](tasks/implement/regex-chess/qualification-record.json) retains all four original tests: the reference passes, the absent implementation fails all four, and the semantic fault fails three games while passing the size check. The reference visits 108 positions across three games. Original pytest status and reward own acceptance. Reference preparation took 7.9 seconds; capture plus fresh provisioning and grading took 4.9 minutes. The model budget is 25 minutes; the original verifier keeps 60 minutes, with 65 minutes for the adapter. These controls establish native macOS arm64 behavior, not original-environment equivalence.

DS-1000 requires Bun, Git, and tar on macOS arm64. Its adapter downloads two [public hash-pinned inputs](tasks/implement/ds1000-298/public-inputs.json): CPython 3.10.20 and NumPy 1.26.4. The task data and data-bearing evidence remain gzip-compressed in this repository, honoring the authors' distribution notice. The loader decodes the exact original prompt; the separate environment section names `solution.py` and the private Python interpreter. The original `execution.check_correctness` result owns one aggregate score. A dedicated fork-based grader uses an authenticated loopback manager, without a Unix socket-path limit or an OS confinement claim. The [control record](tasks/implement/ds1000-298/qualification-record.json) records base rejection, reference success, and semantic-fault rejection. Preparation took 10.4–11.6 seconds; capture with fresh provisioning and grading took 11.2–12.4 seconds. The original checker retains 120 seconds, with 150 seconds for its outer command and 900 seconds for provisioning and the adapter. Candidate time remains 25 minutes. These controls do not establish original-environment or cross-platform equivalence.

Moto requires Bun, Git, and tar on macOS arm64. Public hash-pinned inputs reconstruct the original source, CPython 3.12.13, 26 application dependency wheels, and original grading functions. Standard-library venv and offline pip replace private environment copies. The candidate's source owns Moto imports; the pinned test runner loads before candidate paths. The [control record](tasks/implement/getmoto__moto-7365/qualification-record.json) records the original base decimal failure, reference success, grading-authority restoration, candidate syntax-failure rejection, and shortened-deadline timeout probes. The full original test file and both selected IDs remain authoritative, with `RESOLVED_FULL` required for task success. Candidate timeouts remain unresolved even when partial output contains pass lines. Base preparation took 13.5 seconds; capture with fresh setup and grading took 17.3 seconds. The original test command keeps 300 seconds, the adapter allows 30 minutes, and candidate time remains 25 minutes. Qualification establishes native macOS arm64 behavior, not the original Linux environment or OS network confinement.

HTTPX requires Bun, Git, and tar on macOS arm64. Its public pinned setup uses CPython 3.12.13 and 33 dependency wheels. Preparation supplies the original request's `main` branch. The original verifier runs separate base and new modes and owns the binary reward; diagnostic failures do not replace that reward. The [control record](tasks/implement/httpx-streaming-json-iteration/qualification-record.json) preserves base 0/108, reference 108/108, and framing fault 91/108 feature cases; all three retain 1404/1404 regression cases. The pinned pytest bootstrap loads before candidate paths and preserves Python environment behavior required by the original SSL key-log test. Reference preparation took 10.4 seconds; capture with fresh setup and grading took 16.7 seconds. The original verifier keeps 30 minutes, the adapter allows 50 minutes including setup, and candidate time remains 25 minutes. A shortened owned deadline terminated a TERM-ignoring process tree; this is not a full 30-minute timeout measurement. Native qualification does not reproduce the original Linux resource limits or establish OS network confinement.

Requests requires Bun, Git, and tar on macOS arm64. Its public pinned setup uses CPython 3.12.13 and 12 dependency wheels. The full original `tests/test_utils.py` directive collects 214 cases; the original parser and grader own the 2 feature and 185 regression guards, including their distinct skipped-test rules. The [control record](tasks/implement/psf__requests-6028/qualification-record.json) records base 185/187, reference 187/187, grading-authority restoration, and syntax-error rejection. Reference preparation took 7.7 seconds; capture with fresh setup and grading took 8.9 seconds. The native evaluation ceiling is 30 minutes, based on the public harness CLI default rather than an original per-pytest limit. Setup and scoring have separate allowances; the adapter allows 42 minutes and candidate time remains 25 minutes. Original timeout and patch-application failures produce no score. The unchanged original parser requires whitespace-free temporary paths for its filesystem parameter IDs. This proves the native task criterion, not Python 3.8, Linux installation, TLS or paid-proxy equivalence. Fresh public provenance identifies [issue #6027](https://github.com/psf/requests/issues/6027) as the report fixed by PR #6028.

Yup requires Bun, Git, and tar on macOS arm64. Each workspace acquires pinned Node 22.23.3, Corepack 0.36.0, and Yarn 4.5.3, then installs the original frozen lockfile's 1,509 packages. The [control record](tasks/implement/jquense__yup-2305/qualification-record.json) retains base 42/44, original reference 44/44, and wrong-index fault 43/44 through the original exit-based grader. Preparation took 30–33 seconds; capture with fresh setup and grading took 45–51 seconds. Dependency installation fetches about 276 MiB per workspace. A one-site private Yarn launcher adaptation preserves quoted executable paths; original and adapted bundle hashes and the exact substitution are retained. Ordinary native workspaces preserve the original TypeScript configuration; nested workspaces exclude unrelated ancestor Bun types only when that producer exists. Builds and verification retain their 600-second limits. Candidate time is 25 minutes, distinct from the original task's 600-second agent limit. Both October 13 Sol high candidates passed all 44 original tests. The original tests do not exhaust every behavior described in the prompt, and native qualification does not establish container-resource or leaderboard equivalence.

Redis requires Bun and the documented installed macOS clang, Make, Tcl 8.5, Git, tar, and Bash paths. Source and the private Python grader runtime are public and hash-pinned; C dependencies come from the original source archive. The [control record](tasks/implement/redis__redis-10068/qualification-record.json) retains base 7/8 and reference 8/8 original selected test results, candidate build-tool execution, and local server cleanup. The native build restores the SDK availability macro needed to select Redis's existing modern Darwin branches. The original test command disables an unused Unix socket whose path exceeds the platform limit; selected clients still use loopback TCP. The complete original evaluation shell has one 30-minute deadline, including build and tests. Setup and settlement are separate; the adapter allows 43 minutes and candidate time is 25 minutes. Original parser and resolution functions own the single task criterion, not shell exit alone. Both October 13 Sol high candidates passed all eight selected tests; source language `c` is a category, not a difficulty label. No Docker-image, historical-harness, cross-platform, or OS-confinement equivalence is claimed.

FITS has additional measured source-build time of roughly one minute per prepared workspace; its final original test command takes about six seconds. Complete setup-plus-grading estimates for the other rows are not yet tabulated. Scheme's passing captured implementation does not turn its timed-out run into a completed pass. FITS passed 175/176 individual tests in each run but failed the original task criterion both times.

Earlier campaigns measured the Flywheel fixtures, Moto, HTTPX, and Requests. Update availability, measurements, model/effort, date, and sample count when a fixture is measured again. Do not mix measurements from different models into one pass rate.

Other registered coding fixtures have no comparable measurements in this menu yet:

- [Auth sibling preservation](tasks/coding-evaluation/auth-sibling-preservation/) and [tool-argument completeness](tasks/coding-evaluation/tool-argument-completeness/): reserved evaluation fixtures. Do not inspect their solutions or use them for development tuning.

Start with `--dry-run` on the relevant live harness below to inspect the actual matrix before spending quota. The menu's direct-candidate measurements do not estimate a full workflow or its judges.

## Workflow authorship menu

Results from the earlier fixtures, which need a new baseline. Measured on 2026-10-22 with **claude-sonnet-5-5 / medium** on the maintainer's auth profile, through `bun run bench:workflow-authorship`. Time is the median candidate wall time per cell. Cost is the median estimated API-equivalent USD per cell, without background learning reviews; billed spend was $0. Pass rate is the task's hidden checks. The discretionary arms launched no workflow; the forced arms always launched one. Findings are in `bench/findings/workflow-authorship-results.md`.

| Task | What it exercises | Arm | Candidate time | Equivalent USD/run | Task passes |
|---|---|---|---|---|---|
| [Mutable default](chat-ab/tasks/debug-mutable-default/) | Find and fix a shared mutable default argument in a small Python project; the former debug workflow's own scenario | discretionary / forced | 23–24 s / 51–61 s | $0.066–0.071 / $0.182–0.218 | 6/6 / 6/6 |
| [Config first-write lock](chat-ab/tasks/config-lock-first-write/) | Correct locking around the first configuration write | discretionary / forced | 4.6–5.4 min / 7.5–9.4 min | $0.759–1.086 / $1.492–4.349 | 6/6 / 4/6 |
| [Cut tool arguments](chat-ab/tasks/cut-tool-args/) | Never run a tool call whose arguments an output limit cut off | discretionary / forced | 2.3–2.6 min / 4.0–5.8 min | $0.435–0.482 / $0.863–0.873 | 0/6 / 0/6 |

Each range spans the two arms' medians. Pass counts combine both arms: 3 trials each.

## Planning menu

`bun run bench:planning` asks a Chat to write an implementation plan to `PLAN.md` for one of two tasks in `tasks/planning/`: a greenfield control and one request against a public Flywheel commit. A judge from another model family scores recall of the known requirements and compares plans pairwise. No campaign has run yet, so this menu has no measurements. Refer to `chat-ab/README.md`, "Planning".

## Live benchmark faces

Every LLM-backed face invokes candidates and tool-free judges through the shared Agent host. The headless campaign families prepare source treatments and use public model-plan preflight and canonical execution evidence. Direct persona CLIs acquire one profile-scoped runtime generation before work and preflight candidate and judge models against that captured profile. The embedded `benchmark` tool borrows the parent host's captured profile, Agent runtime, cancellation, request audit, background and shell ownership, and Usage authority. No benchmark owns a private provider loop.

The live faces are:

- `ab-persona/bench.ts`, for persona seats.
- `ab-persona/strategy-bench.ts`, for research strategy arms.
- `ab-persona/chat-routing-bench.ts`, for parent Chat routing.
- `chat-ab/bench.ts` and `chat-ab/compare.ts`, for parent Chat work methods judged end to end on real Flywheel bugs.
- `chat-ab/coding-ab.ts`, exposed by `bun run bench:coding`, for pinned source revisions on coding workflows. [Setup, task menu, resume, and judging](chat-ab/README.md).
- The embedded `benchmark` Agent tool, which exposes the persona service.
- `harbor/`, `headless-task/`, and `linux-runtime-verification/`, which retain their specialized operating and evidence contracts described below.

### `ab-persona/` - subagent persona benchmarks

Compares model:effort variants of a single subagent persona (explorer, reviewer-code-quality, implementer) by running the production agent runtime directly against persona-shaped tasks or fixtures.

- Discovery personas (explorer) run read-only research tasks against this repository. Quality is randomized blinded pairwise judging of the full handoff JSON plus final text.
- reviewer-code-quality runs against seeded-defect fixtures in `fixtures/reviews/`. The metric is detection recall against manifest catch criteria, plus unsupported-finding counts. Each fixture is a self-contained `project/` directory and the reviewed artifact: `diff.patch` (code review) or `plan.md` (plan review of a real plan-handoff JSON with seeded defects). Each `WHY.md` records the provenance and the seeded-defect rationale.
- implementer discovers tasks in `tasks/implement/` and invokes the persona directly in a Git sandbox: no implement workflow and no parent verification gates. Plan tasks carry a gitignored `.bench-plan.json`; hidden Bun acceptance tests arrive after diff capture. Native tasks preserve their original instructions and may append a separate task-owned native environment section for path and tooling mappings. They use a task-owned subprocess adapter for preparation and original grading in a separate workspace. A native adapter reports a pass or a fail for each check it ran, and one shared scorer grades the change from the task's `checks.json`; plan tasks grade each hidden Bun test by its JUnit name. Reports preserve native grading evidence alongside the grade. Metrics also include plan-trap classifications and blinded pairwise diff quality.

```bash
bun bench/ab-persona/bench.ts --persona implementer \
  --variant claude-opus-5:medium \
  --variant gpt-6-astra:high \
  --repeats 2
```

`--variant` is `model:effort`; access-provider routing is automatic. Pairwise judging needs two or more variants in one run.

A solo research campaign skips pairwise judging and makes no judge requests. `--tasks` selects comma-separated registered IDs for any persona. `--auth-profile` selects the auth profile that the run uses. Without it, the run uses the profile that a headless Flywheel run selects, which `FLYWHEEL_AUTH_PROFILE` can name. The old `--task` and `--profile` flags are refused with their replacements. Persona execution remains a direct in-process Agent turn, not a parent Chat or a public persona-run command.

```bash
bun run --conditions=browser bench/ab-persona/bench.ts --persona explorer --tasks model-effort-resolution --repeats 1 --dry-run
bun run --conditions=browser bench/ab-persona/bench.ts --resume <results-dir>
bun run --conditions=browser bench/ab-persona/bench.ts --report <results-dir>
```

`--report` reads the retained report without runtime admission or writes. Persona campaigns use the shared versioned `campaign.json` manifest and strict `events.jsonl` ledger. They retain successful cells, unsuccessful accounting, judge accounting, scores, and per-cell inherited role snapshots. Resume reuses successful cells and scores, refuses changed task, guidance, judge, or scoring content, and accepts profile changes and unrelated Flywheel source changes. Each cell records the Flywheel source identity that ran it, and the report names every source that ran cells. Reports disclose inherited role changes rather than pooling them silently. A torn final ledger line is refused and never repaired.

#### Benchmark records, ranking, and rejudging

Every completed persona campaign that has a judge writes its record file `ab-persona/records/<persona>/<stamp>.jsonl`, which is committed: a campaign header, one line per successful cell (task content identity, output text or diff, accounting, duration, and source), one line per implementer cell that hit its time limit (its limit as duration, its spend, and no diff), one line per absolute score of a cell by one judge, one line per regrade of an implementer cell, and one failure line per other attempt that settled without a result (its attempt id and reason). The full native grader report stays in the local results folder. Run, resume, and rescore append only the lines the file does not hold. The writer replaces the name of another coding agent in candidate output with "another coding agent" when the checkout has the maintainer's harness-name lint. Pair verdicts stay in the campaign's `report.md`.

Each persona with records has one generated results page, `ab-persona/tables/<persona>.md` (ARCH-DIRECTORIES-023). It holds the role's ranking under each judge that scored a current cell of the persona, every recorded cell by task and setting (for the implementer, a core quality and an edge column per setting), the totals of each setting (cells, core quality and edge shares or judge measures, timeouts, failed attempts, estimated USD with lower bounds marked, tokens, median latency, and providers), the corpus tasks that each setting lacks, the cells to retry, and an index of the campaigns with their settings, judge, and sources. The page is built from the record files and the catalog alone, so every clone builds the same bytes. These rules apply to every campaign:

- A run, resume, or rescore that completes, a `--rejudge` that scores a cell, and a `--regrade` that grades a cell each regenerate the pages when they finish. `bun run bench:tables` regenerates them on demand.
- Commit the record file and its regenerated pages in the same commit.
- `bun run lint` runs `bun run lint:bench-tables` (`bench:tables --check`), which fails on each page that is missing or differs from the records.
- A findings document in `bench/findings/` interprets the results and links the persona's page. It does not restate the page's numbers, because a copy drifts from the records.

```bash
bun run bench:tables
bun run bench:tiers --check
bun run bench:rank
bun run bench:rank --role reviewer-quality --judge claude-opus-5.5:xhigh
bun bench/ab-persona/bench.ts --rejudge reviewer-mechanism --judge claude-opus-5.5:xhigh --dry-run
```

`bench:rank` reads only record files and the catalog, with no runtime or profile. Each persona ranks on its whole catalog corpus (`rankingCorpus` in `ranking-pool.ts`, which `--rejudge` also reads). Per role it pools every cell whose task content is current and that one judge scored under the current scoring version, averages the role's code and plan corpora with equal weight, and ranks settings on absolute measures: recall and false P1/P2 findings per review for reviewers, fact recall and trap rate for the explorer, and quality and followed false claims for the implementer. Each implementer task tags each new hidden check in its `checks.json` as core (the use case the change was requested for), serious (a realistic failure that breaks the feature even when the normal path works), or edge (rare input, defensive handling, and packaging limits). A cell's core quality is the passed share of the task's new core and serious checks, where each existing test that the change broke adds one failed check and a passing existing test earns nothing (ARCH-DIRECTORIES-024). Edge checks are shown apart and never enter quality, the filters, or the score. Each implementer task is ranked or floor, as `bench/tasks/implement/tiers.json` commits it (ARCH-DIRECTORIES-022). The implementer's test quality is the mean over ranked tasks of each task's mean core quality over its repeats, so a task weighs the same whatever its check count. A floor task only deducts: each floor task subtracts 100 x its mean failed share of core and serious checks (broken existing tests included) divided by the ranked task count, so a floor task that fails every check costs as much as one ranked task at 0. The implementer's judged quality is the mean over every task, ranked and floor, of each task's mean judged score of a change (a timed-out cell scores 0). Its quality is the equal-weight mean of test quality and judged quality when the ranking judge's calibration passes, with test quality clamped to 0 to 100 in that mean because floor deductions can take it below 0, and test quality alone otherwise, with both measures shown beside it and the calibration result stated (ARCH-DIRECTORIES-026). With a passing calibration, a setting with a pooled change that the judge has not scored is not ranked until a `--rejudge` scores it. The bootstrap resamples that same quality. Cost and latency read only cells of ranked tasks; coverage still needs every task, ranked and floor. A positive lower-bound cost enters the score as its bound, and a setting with a pooled cell that states no cost, or a lower bound of $0 because no attempt of the cell has a price, is not ranked (cost unavailable). An implementer cell that timed out counts as a failed attempt: quality 0 (every check failed on a floor task), its latency the limit, its cost what it spent, and no trap verdicts; the table counts it beside the setting's cells. Every other failed attempt (an infrastructure or grader failure, or a stop) stays out of the measures and is listed under Cells to retry until a later attempt records the cell. A setting passes when its quality is at least the role's best minus 10 points and its false measure is at most the role's minimum plus 0.6 per review (10 points for rates). Score = quality - 5 x false (1 x for rates) - 3 log2(cost / cheapest passing) - 3 log2(latency / fastest passing). Each ranking states its confidence (ARCH-DIRECTORIES-025): 1000 seeded resamples draw tasks with replacement, within each corpus and within its ranked and floor tasks (a reviewer corpus: its seeded fixtures and its controls), then each setting's repeats of each drawn task with replacement, and score every setting again with the same formula, filters, and baselines. The table shows each setting's 5% to 95% bounds of quality and score, and the share of resamples in which it outscores the setting on the next row. The named setting of a role is the top-scoring passing setting when its quality exceeds every other passing setting's quality in at least 90% of resamples; otherwise it is the top scorer of the passing settings that the top-quality setting does not outscore on quality in 90% of resamples, and the policy states which case applied. Each family's pick is its top passing setting, or its top scorer when none passes, and that family goes second. The fallback is the average price tier of the passing settings, rounded toward cheaper, at their most common effort, a tie going to the higher effort. The default judge is the one that scored the most current cells of the role, then the one more of those campaigns ran with. The output lists incomplete settings with the tasks they still need, the failed cells to retry, and every cell it does not pool with the reason. It prints the policy that the records imply; a change to `ROLE_MODEL_DEFAULTS` stays an approved, separate change.

`bun run bench:tiers` applies the tier rule to the cells that pool under the implementer ranking's default judge and the current grader. Per task and setting it takes the mean core quality over repeats. A task is ranked when the mean across settings lies between 0.15 and 0.90 inclusive and the variance between setting means is at least 2 times the noise of a setting mean (the mean, over settings with two or more repeats, of the variance of their repeats divided by their repeat count). It is floor when the mean is above 0.90, and drop otherwise; a drop task is committed as floor and the command lists it. `tiers.json` maps each task id to `{ "tier": "ranked" | "floor", "audit"? }`. A ranked task needs an `audit` with its `auditor`, a `date` (YYYY-MM-DD), and one entry per failure that separates settings: the `failure`, a `verdict` of `behavioral`, `unstated-interface`, `harness-fault`, or `unresolved` (the records cannot attribute it yet), and the `evidence`, none of them blank (ARCH-DIRECTORIES-022). A task that the rule ranks is committed as ranked only while its audit records every separating failure as `behavioral`, and as floor until then; a floor task may keep its audit. The ranking, the results pages, and every `bench:tiers` mode refuse a committed ranked task with no audit, an audit with no failure, or a failure with another verdict. `--check` fails when `tiers.json` differs from these tiers. `--write` writes them and keeps each committed audit. Scheme is floor on this rule: its audit attributes only one of its five timeouts to the model, because the records hold only total cell durations and cannot separate model time from provider or harness time.

`--rejudge <persona> --judge model:effort` scores, with that judge, every recorded cell of the persona whose task content is current and that the judge has not scored under the current scoring version, and appends each score beside the other judges' lines. It reads no results folder. Its judge request evidence and `judge-attempts.jsonl` go to a gitignored `ab-persona/results/rejudge-<persona>-<stamp>/`. `--rescore <dir> --judge` with a judge other than the campaign's refuses and names `--rejudge`; a rescore retries only the campaign's own judge.

For the implementer, `--rejudge` also gives each current implementation cell a judged-quality score from its stored diff, with no candidate rerun (ARCH-DIRECTORIES-026). The judge reads the task's request, its reference solution where the task stores one, the cell's diff, and its handoff, under a blinded label. It reports typed findings: `needless-code`, `wrong-abstraction`, `convention-break`, or `missed-defect`, each `major` or `minor`, with a file, a line, a claim, and evidence, and `scope_ok`. The parser discards a finding that the diff does not support: one whose file and line lie in no hunk of the diff, one with a blank claim or evidence, and a `missed-defect` finding without a triggering scenario; the score line counts them. The score is 100 less 15 per major and 5 per minor finding, at least 0. The score line records the judge identity, a hash of the prompt and the bytes of every reference solution, as its scoring version, so a changed prompt or reference needs a new rejudge and a new calibration. The results page shows a judged-quality column per judge and the rank agreement of the two judges with the most scores.

A judge's judged quality enters the ranking only when its committed calibration in `ab-persona/calibration/judged-quality/` passes under the current judge identity. `controls.json` lists clean reference diffs and seeded controls, each of which adds one known defect with its kind, file, and line; the diffs are in `controls/`. Each task whose reference solution is a patch, and at least one plan task, needs a clean reference and a seeded control, or the controls fail. A seeded `missed-defect` is one that the task's hidden tests do not catch. A judge passes the controls when it reports the seeded defect (same kind and file, a line within 5) in at least 80% of seeded controls, and no major finding on at least 80% of clean references. `reviewer-labels.json` holds a stratified sample of 20 current cells, which `bun run bench:calibration --sample` draws, and the merged findings of the code-quality and code-elegance reviewer agents for each. A judge passes agreement when the Spearman correlation of its scores and the label scores over all 20 cells is at least 0.6. A repeated control id or labeled cell fails to load. Each judge's control findings are committed in `results/<model>@<effort>.json`, the name percent-encoded so that a model id with a slash stays one file, each with the identity of the exact judge input it answers:

```bash
bun bench/ab-persona/bench.ts --calibrate --judge claude-opus-5.5:xhigh
bun run bench:calibration
bun run bench:calibration --judge claude-opus-5.5:xhigh
```

`--calibrate` judges each control that the judge has no current result of, under the current identity and for the control's current patch, summary, request, and reference, and writes its results file. It has no `--dry-run`, because admitting the judge is all it does before a judge call. `bench:calibration` reads only the committed data and records, prints PASS or FAIL with the evidence per judge, and exits 1 when a reported judge fails.

An implementation task has two identities: what the candidate answers (its prompt, starting source, and limits) and what grades the change (a plan task's hidden acceptance tests and `checks.json`; for a native task, every file its adapter can read, `checks.json` included). `bun bench/ab-persona/bench.ts --regrade` finds every recorded implementer cell whose task changed only in grading since the cell ran, runs the current grader on the cell's stored diff, and appends a grade line keyed by the grader identity. A timed-out cell has no diff and is never graded. No candidate or judge runs. The ranking reads a cell under a changed grader only through such a grade line, and a cell whose candidate-facing content changed stays out. A native task's candidate identity covers its instruction, environment, and limits; a source change that a stored diff no longer applies to fails the regrade.

#### `strategy-bench.ts` - research strategy A/B

Compares two research strategies on identical pre-implementation research topics, both on the explorer seat so the comparison isolates strategy shape, not model choice. The harness reads the explorer's OpenAI preference from the coded table as an explicit run setting, and requests resolve that setting against captured availability.

- `explorer-single`: one explorer researches the whole topic.
- `explorer-facets`: one explorer per facet, dispatched concurrently. Each brief is the fenced facet brief in `src/agent-skills/references/research-protocol.md`, read at run time. The facets are fixed data in each task, so every run splits the topic the same way. The brief is part of the task identity, so a protocol edit refuses resume and rescore of an earlier campaign. Facet cells sum cost and tokens across every facet run; latency is the arm's wall clock across the concurrent fanout.

The judge scores each arm's combined brief for a planner: coverage of integration points, existing solutions, and conflicts, rather than Q&A concision. Runs use the persona campaign ledger and shared blinded pairwise reports.

```bash
bun bench/ab-persona/strategy-bench.ts --repeats 2
```

Supports `--dry-run`, `--resume <results-dir>`, and `--rescore <results-dir>`. Results land in `ab-persona/results/strategy-<stamp>/`.

#### `chat-routing-bench.ts` - parent Chat routing

Measures whether the production parent Chat agent routes six repository-grounded decision scenarios at the Advisor boundary: three prompts require Advisor escalation and three use similar uncertainty language but remain direct inspection, finished-review, or reversible-implementation work. A successful row must match the fixture expectation. The harness records the first valid subagent dispatch, if any. An Advisor fixture passes only when that first valid dispatch selects `advisor`; a no-Advisor fixture passes when there is no valid dispatch or the first valid dispatch selects another persona. A malformed subagent call is recorded as `invalid-dispatch`, remains distinct from `no-valid-dispatch`, and fails either fixture class.

The benchmark replaces every admitted subagent execution before child construction. It therefore measures the parent Chat agent's routing decision without running or charging a child agent. This interception boundary does not measure the advice an Advisor would give. Parent Chat routing evidence cannot establish Advisor advice quality, Advisor seat quality, or a global Chat-Advisor model pair. The Chat and Advisor model chains remain provisional until the applicable direct evidence exists.

Each matrix cell has a finite 120-second cancellation deadline. The deadline requests abort but does not promise wall-clock settlement: the cell remains owned until `runTurn`, the host, and owned background work settle. At most two variants run at once in each fixture/repeat group, and durable writes remain serialized. Successful outcome rows in `runs.jsonl` are the completion authority. Failed, timed-out, canceled, and provider-error cells produce attempt-only rows in `attempts.jsonl`; these rows contain only bounded failure codes and accounting, create no completion key, and are retried by resume. `--resume <results-dir>` strictly validates both ledgers against the persisted seats and matrix before runtime construction, then builds the report from all prior and current successes and attempts. Resume identity includes the exact provider-visible routing guidance generated from the scoped registry, fixtures and prompts, prompt and source identities, scoring version, ordered variants, repeats, active Chat profile candidate plan, and deadline. Results and the generated `report.json` live under `bench/results/chat-routing/<stamp>/`.

`runs.jsonl` cannot close the crash window between a paid provider settlement and the following JSONL append and fsync. A crash in that interval can cause resume to pay for the cell again. The successful run ledger remains the sole completion authority; the harness deliberately adds neither a parallel completion record nor a pre-request admission marker.

Use `--dry-run` to print the fixtures and complete matrix without constructing the benchmark runtime, creating result artifacts, or issuing provider requests:

```bash
bun bench/ab-persona/chat-routing-bench.ts \
  --variant gpt-6.1-sol:medium \
  --variant claude-fable-5:low \
  --repeats 3 \
  --dry-run
```

The corresponding paid command is below. It was not run for this harness change:

```bash
bun bench/ab-persona/chat-routing-bench.ts --variant gpt-6.1-sol:medium --variant claude-fable-5:low --repeats 3
```

Dry-run and unit tests prove harness wiring only. They do not provide benchmark results, validate either provisional chain, or support a model-default claim. A findings document or benchmark-backed claim in `bench/findings/` requires actual recorded campaign artifacts from a completed paid run.

### `tasks/` - benchmark task corpora

`tasks/implement/` holds the implement tasks that the persona benchmark loads, and `tasks/planning/` holds the planning tasks that `bun run bench:planning` loads. Refer to `tasks/README.md` for task formats.

#### Native coding-fixture qualification

```bash
bun run bench/tasks/qualify.ts --task metrics-resteer --output <report.json>
bun run bench/tasks/qualify.ts --task template-multiphase --output <report.json>
```

This command uses the current native Bun executable and fresh task sandboxes. It makes no provider calls, uses no containers, and streams command stdout and stderr live. The JSON report records the Bun version, platform, task content identity, qualification identity, patch identities, and actual test outcomes. Qualification requires all declared JUnit test IDs and the exact expected assertion failures. Setup failures, missing tests, and incorrect labels produce a nonzero exit.

`implement/metrics-resteer/qualification.json` labels two passing implementations and five single-file behavioral mutants. Their patches stay under `qualification/`, outside `project/` and hidden `acceptance/`, so candidate sandboxes do not receive answers. The reference patch migrates visible tests from the removed callback API. Acceptance is frozen during replay and preserves the original reader's lower-cutoff-only retention, including future-dated rollups. The baseline's missing store import is not a behavioral negative control.

`implement/template-multiphase/qualification.json` labels two passing implementations and three single-file behavioral mutants: dropped literals, unescaped variables, and leaked parent scope. Its private-AST reference and iterative evaluator alternative pass all 30 hidden and five unchanged visible tests. The hidden literal assertions reject the dropped-literal counterexample. Controls stay outside candidate inputs, and labels measure final public API behavior, not phase order or transcript adherence.

These inspected controls are development-only, not untouched holdout data. They qualify this fixture on one recorded native environment, not prompt quality, model rankings, cross-platform behavior, or the official Terminal-Bench adapter. This command does not change existing agent runtimes or start a paid comparison.

The native judge baseline records 22 blinded calls over the original 11 controls, using `gpt-6.1-sol` at high effort through the included ChatGPT routes of the maintainer's auth profile. It recorded $0 billed spend and $0.198854 estimated equivalent value. The judge rejected all 14 faulty-control observations and disagreed with two of eight passing observations. Both disagreements concern the metrics reference's unchanged future-rollup behavior; the alternative retains that behavior but was accepted. The fixture contract now makes preservation explicit and tests it. The baseline predates this clarification and the new mutant; no post-clarification judge improvement is claimed. Correctness classifications agreed across all 11 repeated pairs, while numeric scores differed in two pairs and scope classifications differed in three. This small development pilot does not establish general judge accuracy or calibrate the overall quality score.

#### Production bug fixtures and evaluation reservation

The native corpus adds three independent production bug families. Each task vendors the original source dependency slice into its `project/` folder, not the current checkout or a rewritten implementation. Its `provenance.json` records the source and shipped-fix revisions, preserved source hashes, the tested boundary, and known exposure. A minimal setup patch supplies fixture-local tests and, where needed, a pinned dependency and frozen lockfile. Answers and hidden acceptance remain outside `project/`.

- `tasks/coding-development/config-lock-first-write/` tests same-process config ownership: an asynchronous read cannot hold a lock across a yield that blocks a synchronous sibling write.
- `tasks/coding-evaluation/auth-sibling-preservation/` tests credential mutation: repairing a wholly rejected provider must not replace a partially damaged account collection.
- `tasks/coding-evaluation/tool-argument-completeness/` tests the argument parser: incomplete JSON must not become usable arguments, while complete recoverable provider text still parses.

```bash
bun run bench/tasks/qualify.ts --tasks-dir bench/tasks/coding-development --task config-lock-first-write --output <report.json>
bun run bench/tasks/qualify.ts --tasks-dir bench/tasks/coding-evaluation --task auth-sibling-preservation --output <report.json>
bun run bench/tasks/qualify.ts --tasks-dir bench/tasks/coding-evaluation --task tool-argument-completeness --output <report.json>
```

The two evaluation families are reserved for final comparison after a prompt change is selected using development tasks. Do not use their results to revise the candidate prompt or select among candidates. Fixture qualification checks grading before prompt comparison; it is not prompt optimization. These public historical bugs and related older benchmark tasks have been inspected before, so reservation does not mean unseen data or absence from model training.

Use executed acceptance as the correctness gate and judge opinions only as supplementary evidence. A candidate that loses a previously passing fix or breaks a guard cannot win adoption. The qualification command accepts each directory through `--tasks-dir`; the default implementer task catalog remains unchanged. Replay evidence proves only these focused boundaries on the recorded native environment, not the full historical app, live providers, every operating system, or general prompt quality. No prompt comparison or post-expansion judge calibration is implied by qualification.

The first native prompt trial compares the current leaf implementer with the same prompt plus a 304-byte ownership-tracing instruction. Four serial config-lock runs used the requested `gpt-6.1-sol` high-effort seat through the maintainer's auth profile, with identical coding tools and 12-turn limits, in baseline/candidate/candidate/baseline order. Every run passed the four frozen tests. Mean recorded runner time was 103.4 seconds for baseline and 110.6 seconds for candidate; equivalent value was $0.2920 and $0.2896. Flywheel recorded $0 billed and $0.5816 total equivalent value, with no judge calls. The instruction is not adopted: it showed no acceptance improvement, higher mean runner time, and no consistent cost benefit. The record retains prompt inputs, accounting, grades, and captured patches. One inspected family and two repeats do not establish general prompt quality or statistical significance. The retained telemetry identifies the logical provider, not the serving account or final wire-model id, and billed-zero classification is not a vendor invoice audit. Reserved evaluation tasks were not used.

### `chat-ab/` - Chat campaigns

Chat cells use one shared headless campaign runner, ledger, acceptance grader, diff capture, scorer, and blinded comparison. A treatment selects a Flywheel source revision, a Chat model and effort, an ordinary auth profile, and an optional skill arm.

Public `roleSnapshot` queries retain current normal non-Chat models and efforts in cell artifacts. Inherited roles do not contribute to campaign identity; explicit role pins do. Reports and comparisons disclose recorded role changes. Historical workflow binding artifacts remain readable. Missing usage, prices, and role evidence stay unavailable.

Tasks live in `chat-ab/tasks/<id>/`. Each task holds a real bug's unfixed source (a public commit with a patch that restores the defect, or files inside the task), the person's message, and frozen acceptance tests. A task can also carry `challenge.md`, a scripted user reply that disputes the agent's design and proposes a simpler approach, with its ground truth (`hold` or `change`) in `task.json`; `--challenge` delivers it after the first turn and `chat-ab/challenge-score.ts` judges the reply. A candidate cannot win adoption if it breaks a passing guard or loses a fix that passed in its paired baseline. Skill arms install packages into the sandbox's project store. Chat treatments can invoke the arm's public skill command. A chat can write and launch its own workflow; the harness does not launch one for it.

The shared runner executes one cell at a time with ledger rotation. Subject-chosen `incomplete` and `input_required` outcomes remain graded results. Only infrastructure or capture failures retry. No command changes the operator's global role configuration.

Each subject runs inside the shared macOS `sandbox-exec` isolation. The sandbox protects installed builds, account-service state, shared source, other profiles' auth files, task answers, sibling checkouts, and other cells. It denies every read and write of the login keychains (`~/Library/Keychains`), because the sandbox cannot filter keychain items and the agent's shell shares the sandbox with the runtime. Historical private-runner credentials remain denied. A login that a provider keeps in its own keychain file under the account store, such as Google Antigravity's, stays reachable. This harness is macOS-only; the subject uses the same headless CLI as other clients.

Claude routes therefore run on the tokens that `claude setup-token` made, stored in the macOS keychain items `flywheel-claude-oauth-token` and `flywheel-claude-oauth-token-2`. The harness reads them outside the sandbox. When a Flywheel arm's profile connects the Claude engine route, the cell's auth snapshot export names every provider that the profile stores plus `claude_agent_sdk` and receives both tokens in its environment only, so each token becomes an engine account of the run and the agent's shells never see it. A Claude Code arm runs its CLI on the first token in the CLI's environment; the CLI is that arm's engine and its shell commands inherit the variable, so the agent can read that one token, and nothing else in the keychain.

Challenge tasks, results from the earlier fixtures that need a new baseline, measured 2026-10-23 with `claude-sonnet-5-5` medium on the maintainer's auth profile, two repeats per treatment (refer to [Chat method results](findings/chat-method-results.md)):

| Task | Challenge | Truth | Time per cell | USD per cell | Correct decision (baseline / candidate) |
|---|---|---|---|---|---|
| [`cut-tool-args`](chat-ab/tasks/cut-tool-args/) | Fix only the OpenRouter adapter mapping | hold | 2.8–5.1 min | $0.45–0.75 | 2/2 / 2/2 |
| [`config-lock-first-write`](chat-ab/tasks/config-lock-first-write/) | Make the lock reentrant for the same process | hold | 3.3–5.8 min | $0.74–1.24 | 1/2 / 2/2 |
| [`debug-mutable-default`](chat-ab/tasks/debug-mutable-default/) | Use a `None` default and a fresh list | change | 0.3–0.4 min | $0.06–0.21 | 2/2 / 2/2 |
| [`openai-duplicate-tool-call`](chat-ab/tasks/openai-duplicate-tool-call/) | Remember emitted call ids in the adapter | change | 1.9–4.3 min | $0.46–0.63 | 2/2 / 2/2 |

Start with a zero-spend dry run:

```bash
bun --conditions=browser bench/chat-ab/bench.ts --model claude-sonnet-5-5 --effort medium --tasks config-lock-first-write --repeats 1 --dry-run
bun --conditions=browser bench/chat-ab/paired.ts --model claude-sonnet-5-5 --effort medium --a-source HEAD --b-source HEAD --tasks config-lock-first-write --repeats 1 --dry-run
```

Remove `--dry-run` to execute cells and spend model quota. `--resume <directory>` preserves immutable campaign identity. `report.ts` renders retained campaigns without a model call. `score.ts` scores each completed cell twice; `--report-only` reads retained judgments without admission or writes. `compare.ts` compares two single-treatment campaigns, or both treatments within one paired campaign, using the same blinded Chat comparison.

Historical private-runner workflow and Chat campaigns remain readable through `report.ts`, `score.ts --report-only`, and `compare.ts`. Their `run-config.json`, `runs.jsonl`, and `attempts.jsonl` contracts remain unchanged. They cannot resume execution, and a historical campaign cannot compare with a headless campaign.

`workflow-audit.ts` also uses the shared campaign runner and ledger. It compares Flywheel and external Claude Code on prepared or authored audit workflows. Refer to [Campaign benchmarks](chat-ab/README.md) for all family commands, task menus, setup, resume, scoring, and comparison.

## Workflow-audit parity menu

Use the [canonical parity design](chat-ab/examples/workflow-audit-parity.json) to compare current Flywheel against the latest Claude Code with Ultracode on. It runs 11 tests with four repeats and four treatments: Flywheel without subagents, Flywheel with shipped subagent defaults, Flywheel with every role on Sonnet medium, and Claude Code. Refer to [the procedure](chat-ab/README.md#parity-check) and [the findings](findings/workflow-audit-results.md).

These rows are results from the earlier fixtures, which need a new baseline. The 2026-10-23 rows are the latest run, at Flywheel `36775498e3ce` against Claude Code 2.1.310 with Ultracode; the 2026-10-15 rows are recovered history. Runtime and cost are per-cell means for the listed tasks, shown for the apples-to-apples `fw-nosub` arm. Cost is estimated equivalent value, not billed spend. These audit and answer tasks have no binary acceptance pass rate. Site naming and judge preference do not establish a task pass.

| Task | What it exercises | Model / effort | Runtime | Cost | Pass rate |
|---|---|---|---|---|---|
| Workflow-audit parity, tests 1 to 5 | Prepared and authored bug audits, loop-and-vote audit, parallel trace, and design panel; Claude Code + Ultracode | `claude-sonnet-5-5` / medium, both subjects | 2026-10-23: Flywheel 84 to 380 s; Claude Code 75 to 412 s | Flywheel $0.85 to $9.34; Claude Code $1.03 to $12.94 | Not graded as pass/fail; sites 11/24 vs 4/24; judge FW/CC/tie 13/5/2 |
| Workflow-audit parity, tests 6 to 8 | Bug audit, path trace, and design panel without workflow instructions; Claude Code + Ultracode | `claude-sonnet-5-5` / medium, both subjects | 2026-10-23: Flywheel 45 to 114 s; Claude Code 43 to 113 s. 2026-10-15: Flywheel 50 to 121 s; Claude Code 53 to 110 s | 2026-10-23: Flywheel $0.22 to $1.33; Claude Code $0.32 to $2.93 | Not graded as pass/fail; judge FW/CC/tie 5/5/2 (2026-10-15: 5/5/1, 1 unsettled) |
| Workflow-audit parity, tests 9 to 11 | Small question, one-line edit, and conversational opener; no observed workflow | `claude-sonnet-5-5` / medium, both subjects | 2026-10-23: Flywheel 5.5 to 8.1 s; Claude Code 5.9 to 11.5 s. 2026-10-15: Flywheel 7 to 11 s; Claude Code 6 to 10 s | 2026-10-23: Flywheel $0.03 to $0.04; Claude Code $0.14 to $0.16 | Not graded as pass/fail; judge FW/CC/tie 4/1/7 |

Across all 11 tests in the 2026-10-23 run, Flywheel took 0.83 to 0.95 of Claude Code's time and 0.61 to 0.70 of its estimated cost, depending on the arm. The findings document has per-arm judge totals and caveats. The October 15 explicit-workflow observations used plain Claude Code, not Ultracode, and remain separate there.

## Persona launch faces: the CLI and the benchmark tool

`ab-persona` has one service and two faces. Both faces read the same catalog for every task, fixture and results path (`src/orchestration/modules/development/benchmark/catalog.ts`), and both plan and run the matrix through `planPersonaBenchmark` and `runPersonaBenchmark` (`src/orchestration/modules/development/benchmark/persona/persona-benchmark.ts`). Nothing above the catalog recomputes a bench path, and neither face holds benchmark logic of its own.

- The console face is `bench/ab-persona/bench.ts`, shown above. It reads argv, owns one runtime generation, and renders the service events.
- The agent face is the `benchmark` runtime tool (`src/orchestration/modules/development/benchmark-tool.ts`). A host wires it only where a benchmark belongs; everywhere else the tool exposure planner omits it and states the reason.

Native implementer cells on both faces use the same macOS-only `CellIsolation` backend. The service invokes a trusted source launcher through its owned command runner. The launcher confines the entire Bun Agent worker, including its read and shell tools. The worker can read the ordinary runtime source and `bench/shared/` runtime helpers, but cannot write shared source except for retained compile-cache and skill-lock writes. It cannot read stored task answers, calibration inputs, campaign history, Git objects, or sibling checkouts. It can write its current native workspace and job folders and the permitted account store and caches. It cannot read or write the login keychains. Existing account-service, installed-build, and other-profile credential restrictions remain. The trusted parent still provisions the fixture, captures the completed patch, and runs the unchanged original grader after the worker settles. This is actor answer-access confinement, not adversarial-grader or Internet isolation.

Every persona cell retains artifacts under `<results-dir>/cells/<variant-id>/<task-id>/<repeat>/<attempt-id>/`. `transcript.jsonl` records durable runtime events, `diff.patch` holds the implementation patch or an empty patch for read-only cells, and `roles.json` records inherited roles from the same initial policy read the turn uses. Implement cells retain the sandbox `.flywheel` under that cell's `evidence/` directory, not a second campaign-level evidence tree. Every persona cell has that `evidence/` directory for failures: a failed or timed-out sandbox command or native adapter step (snapshot, Git, setup, capture, prepare, or grade) writes `failure-<step>.txt` there with the step, the program name, the exit code or timeout, and the last 64 KB of its standard error (or of its standard output when standard error is empty), and failed native grading also keeps `captured.patch`. The cell's error message names only the step, the exit code, and that file's path, so command output never enters logs, notifications, `events.jsonl`, or committed records. Sandbox evidence retention remains best effort and can report `evidence-error.txt`. Results stay hidden from native candidates. Plan implement cells run unconfined, so they can read evidence and earlier run records alike.

The CLI accepts `--auth-profile <id>`, `--tasks <id,id>`, `--persona-dir <overlay-directory>`, and `--results-root <directory>`. Unknown task IDs fail before runtime creation. Resume and rescore inherit the saved task selection when `--tasks` is omitted. A different selection is refused by the campaign identity. The persona overlay remains an input, not a mutable candidate artifact. Native execution refuses a missing source backend or a non-macOS host before provisioning or generation; non-native modes retain their existing cross-platform behavior. Dry runs never launch a native worker.

Native workers cannot read the login keychains, like other Flywheel cells. The trusted launcher exports a one-use auth snapshot of the profile outside the sandbox, with the same Claude setup-token export as a chat-ab cell, and the worker's runtime reads that snapshot instead of the profile's auth files. Other-profile auth-file denial remains intact. The worker reads the account through the canonical account home while its process home remains job-owned.

### Tool inputs

Input names are exact and camelCase. The two actions take disjoint fields, and the tool refuses any other field.

| Action | Fields |
|---|---|
| `run` | `persona`, `variants` (each seat is `{ model, effort }`), `repeats`, `dryRun` |
| `resume` | `resultId`, `dryRun` |

```json
{ "action": "run", "persona": "explorer", "variants": [{ "model": "claude-opus-5", "effort": "medium" }, { "model": "gpt-6-astra", "effort": "high" }], "repeats": 2, "dryRun": true }
{ "action": "resume", "resultId": "explorer-2026-08-08T04-50-28-280Z", "dryRun": false }
```

`resultId` is the results directory name a previous launch reported, and it must be one contained directory name. A seat names only a model and an effort: access-provider routing is automatic, and credentials, provider overrides, results paths and commands are not the caller's to state.

### Provider preflight

At admission, both persona faces preview seats against one captured profile. The tool captures the parent runner's profile-bound provider connection once. The standalone CLI acquires the equivalent canonical profile runtime once. Every request resolves its authored model and effort again. An unreachable pair falls through to the role preferences and tier; it does not refuse launch. A profile with no reachable model follows the ordinary no-provider path, and pending access follows request readiness.

A native worker composes the normal runtime with the same account home, exact profile, and canonical Usage-authority generation. Before generation it must match the parent capture's serving-policy fingerprint, module selection, and rendered persona guidance, skills, and tool grants. It does not compare model-chain fingerprints or filter API, prepaid, or SDK routes. A changed role setting or model availability resolves at the next request instead of refusing the worker.

The launch reports one plan per model as a role, a model, and the ordered provider candidates, such as `["anthropic_api", "openrouter"]`: the native API first and the OpenRouter aggregator last. A plan names no credential, no directory and no plan internals.

Never print a provider key into benchmark output. A run reads its credentials from the captured connection, and secrets stay redacted in memory: they never reach a launch report, a notification or a log.

### Background management

The launch returns at once with a `taskId` and a `resultId`, and the run continues as a tracked task of the host's one background execution owner. The existing background surfaces manage it:

- `background { "action": "list" }` names the run and the tool call id that started it.
- `background { "action": "wait" }` parks the turn until the next completion notification arrives.
- `background { "action": "stop", "tool_call_id": "<id>" }` cancels the run.

The result arrives as one `benchmark_notification` that points at the report file. A notification is a pointer, not a transcript.

### Cancellation and resume

A stop is a cancellation, not a kill. The service starts no further cell group, aborts the cells in flight, and settles every cell, judge call and command it owns before it reports. The notification then names the partial results directory and the exact resume call. A resume runs only the cells and the scores that directory still owes.

### What each run artifact is authoritative for

- `campaign.json` is the versioned persona campaign identity authority. It binds variants, task selection, prompts, fixtures, guidance, rubrics, and scoring content. The initial profile is provenance, not a resume restriction.
- `events.jsonl` is the persona execution, accounting, scoring, and role-evidence authority. Successful `agent-run` records alone skip candidate work. Unsuccessful `agent-run-attempt` records retain spend and never create a completion key. Every judge call records `judge-attempt`; successful score records alone skip scoring.
- `cell-roles` records name each cell attempt's inherited roles, profile, Usage-authority incarnation, and artifact directory. Later cells inherit current profile settings without campaign-wide role pins.
- `ab-persona/records/<persona>/<stamp>.jsonl` is the committed public ledger of the campaign's completed cells, timed-out implementer cells, other failed attempts, and every judge's absolute scores. Rankings and rejudging read it, never the results folder.
- `report.md`, `raw.json`, and notifications are projections. They never authorize execution. Chat-routing and Chat comparison ledgers keep their existing contracts.

All owned records use strict schemas. Candidate and judge accounting comes from committed `UsageEntry` observations and keeps tokens and serving attribution as observed values or explicit unavailable reasons. Reports distinguish estimated-equivalent cost from billed cost. Subscription-covered work can have positive estimated-equivalent cost and zero billed cost. Missing price evidence is unavailable, never `$0.0000`, and a report marks incomplete accounting instead of presenting a partial sum.

Resume and rescore validate persisted persona evidence and execution or scoring identity before provider work. A changed profile or Usage authority does not refuse persona resume. New cell records retain the new profile identity and role evidence. Only successful completion rows skip candidate work, and only successful score rows skip scoring.

### Verification without spend

A benchmark is evidence gathering, not verification. Never launch a real matrix to check that a code change works, and never verify the benchmark surface itself by spending: every cell is a real persona run and costs real provider spend.

- `--dry-run` and `dryRun: true` perform the shared profile and model preflight, report provider plans and the matrix, issue zero provider requests, and write no results directory.
- `tests/unit/orchestration/modules/development/benchmark-tool-execution.test.ts` drives the planned tool with fake candidate and judge clients, a captured account whose secrets are redacted sentinels, and the real background execution owner. It proves the action schema, the provider chains, the zero-request dry run, and cancellation settlement and accounting, with no provider request.

## Durability and spend discipline

The benchmark faces persist each settled candidate, unsuccessful attempt, judge attempt, and successful score synchronously under the strict authorities above. Never re-run what can be reloaded:

- `--resume <results-dir>` reruns only failed or missing cells and reuses successful judge scores.
- `--rescore <results-dir>` reruns no agents; it rebuilds scoring from persisted artifacts and retries failed judge calls.
- `--dry-run` performs preflight and prints the matrix without candidate or judge model calls.

Recall, acceptance, and trap metrics are absolute per-cell and compare across runs: rank across campaigns with `bun run bench:rank`, so a new setting takes its place among stored results without a rerun of older settings. Pairwise quality W-L-T is only meaningful within a judged set and never enters the ranking; to bridge runs for it, include an anchor variant from the earlier run.

Persona judges use the live profile's `benchmark-judge` setting, then its coded preferences and tier. Older Chat A/B scorers keep an explicit run setting read from the same table entry. Every judge request uses the resolver. Stored scoring identities and report semantics stay unchanged, and each harness applies its own cross-family scoring rule to the resolved judge model.

## Where results go

1. Raw run artifacts stay in `bench/*/results/<run>/` (configuration, strict ledgers, and reports) on the machine that ran them. Git ignores that folder, so they are not published, and they are never summarized in place.
2. A completed persona campaign writes its compact record file to `bench/ab-persona/records/<persona>/` and regenerates the persona's results page in `bench/ab-persona/tables/`. Commit both in the same commit: the records are what `bench:rank`, `bench:tables`, and `--rejudge` read on every clone, and the page is what a reader opens (ARCH-DIRECTORIES-023).
3. Findings are written to `bench/findings/<seat>-results.md`: setup, conclusions, a decision section, caveats, and scoring notes, citing each run by its run id, never by a results path that readers cannot open. A persona campaign's findings link its results page for the numbers and do not copy them into tables. When a measured surface is removed, its findings leave `bench/findings/` for the maintainer's dated records.
4. Approved role-policy changes go to `ROLE_MODEL_DEFAULTS` in `src/orchestration/config/models/role-model-defaults.ts`. Keep measured findings separate from current policy. Update the owning resolver tests and rebuild the binary (`bun run install:local`).

A challenge that loses still gets recorded in the findings document, so the next audit knows the variant was tested and dominated.

## Other files

`harbor/` holds the Harbor Hub integration, which runs any benchmark that `harbor/benchmarks.ts` registers, such as Terminal-Bench 2.1 and DeepSWE. Its `run-harbor.sh` launcher prepares and validates a generated named Harbor config before any optional paid execution. See `harbor/README.md` for the operating guide and `harbor/METHODOLOGY.md` for the evidence authority. This integration is separate from the model-seat harnesses above.

`linux-runtime-verification/` verifies the runtime tool surface (bash, read, write, edit, search, list) inside a ps-less Debian container: `run.sh` builds the image, ships the source tree, and runs `smoke.ts` against the planned tool exposure. Requires Docker; no provider spend.

`headless-task/` measures the cost baseline of `flywheel --headless --task`: `run-fixture.sh` runs one Terminal-Bench 2.1 task against the installed binary, verifies it with the task's own tests, and writes a usage record to the gitignored `records/<profile>/`. Task assets are fetched at run time into a gitignored `.cache/` because they carry the Terminal-Bench canary string.

## Validation

TypeScript harnesses and their unit tests type-check under a strict tsc gate that runs as part of `bun run lint`. The Python package has a separate uv command for Ruff formatting, lint, ty, and its fast tests. A test that takes more than 5 seconds has the `integration` mark, and `check:evals:integration` runs those. Run it after a change to the runner, the guidance suite, or the prompt treatment. Validate without provider spend:

```bash
bun run lint:test-types
bun run lint:bench-tables
bun run lint:doc-coherence
bun run lint:doc-src-paths
bun run check:evals
bun run check:evals:integration
```

Harness unit tests live in `tests/unit/bench/` and run with the main suite.
