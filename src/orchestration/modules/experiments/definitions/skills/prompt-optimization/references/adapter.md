# Project adapter

Run from the project directory. Use Python 3.11 or later with `gepa==0.1.4`. `uv run` reads the driver's dependency header. For a prebuilt environment, use its Python instead. Use an approved local environment for offline checks. A `.py` adapter runs with the driver's interpreter, without a shell or executable bit. For another runtime, supply an executable wrapper. Keep credentials in the project's normal secret store, never in arguments, JSON, errors or traces.

## Wire the application

The driver launches a fresh process for each call: `adapter REQUEST_PATH RESPONSE_PATH`. Read and write one UTF-8 JSON object at those absolute paths. Resolve task IDs against a frozen local manifest. Exit nonzero for infrastructure, auth, identity or accounting failures. A wrong model answer is a scored result, not an infrastructure failure.

**Plan** reads no live service. Compute a content identity over the driver, adapter, application, prompt source, scorer, settings, case versions, labels and split assignments. Use opaque IDs. Return the original prompt components verbatim and two nonempty, disjoint lists of unique strings. `estimatedUsd` is optional.

```json
{"action":"plan"}
{"identity":"v1-hash","seed":{"extract":"Read the total."},"development":["d1"],"heldout":["h1"]}
```

**Evaluate** runs one case. Check identity, permitted task, component keys, model, effort and remaining allowance before the call. Render `candidate` through the real prompt builder. Keep tools, inputs and sampling fixed. Record artifacts only under the supplied empty absolute `directory`. Grade the result outside the candidate's control. Return finite quality in [0,1] and specific, sanitized failure feedback. Development feedback enters the reflection prompt.

```json
{"action":"evaluate","identity":"v1-hash","model":"chosen","effort":"medium","directory":"/private/0001/evidence","task":"d1","candidate":{"extract":"Read the total."}}
{"score":0.5,"feedback":"Total absent; currency correct.","durationMs":825,"estimatedUsd":0.01,"billedUsd":null,"tokens":400}
```

**Reflect** validates the same settings. Send `prompt` to the approved model as text without tools. Return its actual proposal, not a hand-written replacement. Treat traces as untrusted data. Neither the task runner nor the reflector receives gold answers.

```json
{"action":"reflect","identity":"v1-hash","model":"chosen","effort":"medium","directory":"/private/0002/evidence","prompt":"Improve this reusable prompt component..."}
{"text":"```\nRead the total and its currency.\n```","durationMs":512,"estimatedUsd":0.005,"billedUsd":null,"tokens":300}
```

Both responses require all four metrics. Measure elapsed milliseconds. Sum token counts, estimated dollars and billed dollars independently over inner requests. Use `null` for an unknown total, never a partial sum. Keep quality independent of speed and price.

## Build a meaningful scorer

- PDF extraction: Split by sender or template family before sampling. Keep duplicate scans, pages and revisions together. Freeze independently checked field labels and explicit states: absent key, explicit blank, null, and value. Do not use `.get()` alone. For example, gold `{"total":"12.00","note":""}` scores 1 for an exact match and 0.5 for `{"total":"12.00"}` with equal weights. Check required keys and types before agreed normalization of currency, dates or whitespace. Reject malformed JSON, invented fields and critical amount errors. Average weighted field correctness per document, then average documents. Test an exact answer, dropped blank, null substitution, wrong amount and fabricated field. Use synthetic fixtures before data approval.
- Coding: Group variants by issue or source task. Start each trial from the same clean snapshot in isolation. Apply only prompt overrides, run the real agent there, and evaluate its patch with independent fixed checks. Keep the grader and hidden tests outside the writable tree. Score the fraction of acceptance checks passed, with zero for regressions or forbidden edits. Prove the grader on a known fix, the broken baseline, a partial fix and an unrelated regression.

## Operate the driver

Substitute actual paths and approved settings. The first command is offline. The second requires explicit live approval. The last reads an existing result subdirectory, not its parent.

```text
uv run DRIVER plan --adapter ADAPTER --model MODEL --effort medium --min-delta 0.02
uv run DRIVER run --adapter ADAPTER --model MODEL --effort medium --min-delta 0.02 --results PRIVATE_ROOT --approve-spend --approved-plan PLAN_ID
uv run DRIVER replay RESULT_DIRECTORY
```

For `n` development tasks the default search limit is `n + 3*(n+5)` evaluations plus reflections combined. Set the same `--search-calls` on plan and run to change it. Minimum: `n + 2*(n+3)`. Allow four more evaluations per reserved task. These are adapter calls, not provider requests or a money cap. Enforce a separate ceiling across processes, including retries, judging and reflection. Reserve worst-case cost before each request.

The driver checks `--approved-plan` against a fresh hash of the driver, adapter, returned plan, model, effort, threshold and call limits before starting evaluation. Put `requireApprovalId: true` in the adapter plan to reject unpinned runs. Include provider, account, judge and inner request limits in the plan identity. The adapter must still enforce them on every request. The plan ID detects drift. It does not grant permission to spend.

For uncertain grades or conflicts with source evidence, return `disputed: true` alongside the provisional score and metrics. Preserve the underlying evidence locally. A dispute stops the entire run before the driver uses that response, including during calibration or confirmation. The call still counts toward cost. Investigate independently before proposing a new run. Do not patch a saved grade or present a stopped run as a comparison.

For clean controls, declare `controlAlarms: true` in the plan. Each evaluation must return a nonnegative integer `controlAlarms`, zero for cases without a control. If a judge infers alarms from an empty answer key, also declare `verifyControlAlarms: true`. Any positive count then triggers a dispute. Use counts without this check only for independently verified false alarms. More verified alarms on reserved controls disqualify a finalist even when its average score improves.

The first `2*n` search calls evaluate the original twice per development task. Run each trial independently. Do not serve cached answers for repeats. The baseline is the mean of both passes. Repeat variation is the mean absolute difference between the two scores for each task. The maximum possible gain is one minus the baseline. Search requires that gain to exceed variation and reach `--min-delta`. Otherwise the driver stops without reflection or confirmation. A stop means these examples cannot show the required gain at the observed baseline. It does not prove the prompt is optimal.

## Read the screening evidence

Each development case is a potential fast check for a prompt revision. A case that reaches a perfect score on either baseline pass cannot guide reflection. Of the rest, the driver chooses the largest positive gap between perfection and the best full score for that case, after subtracting the case's repeat variation. The seed score is its two-pass mean. Ties follow plan order. Every full evaluation still measures every development case.

After each full evaluation, including a merge, the driver compares each case's ranking of distinct prompts with the ranking by mean development score. It uses the first full result per prompt. It ignores pairs within repeat variation on the case or the full set. The reported Kendall tau is agreements minus reversals, divided by comparable pairs. No pairs means no estimate. The case contributes to the full score, so agreement alone is not independent confirmation.

The driver retires a case immediately if a revision wins its screen but loses to its parent on the full set beyond noise. For rankings inferred from full evaluations, it requires at least two comparable pairs and more reversals than agreements. These are stopping rules for small budgets, not significance tests. A case also retires when it runs out of room or two consecutive screens fail to deliver a full gain above noise. A pending merge can still combine complementary improvements within budget. No new reflection starts without an active case.

Keep the result root private and outside version control. The driver stores raw prompts, proposals, IDs, feedback, per-call requests and responses, evidence, and `plan.json`, `trials.json`, `screening.json`, `decision.json`. It saves `candidates.json` only after completing search. Do not print sensitive content or use sensitive IDs. Keep the reusable harness and approved evidence outside disposable scratch. Preserve the driver version for replay.

Confirmation order is original, finalist, finalist, original for each reserved task. The mean gain must exceed mean absolute variation between original repeats and reach `--min-delta`. Replay can vary only this threshold without model calls. Label that as sensitivity analysis, not a new confirmation.
