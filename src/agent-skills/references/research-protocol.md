## Research Protocol

**Gate:** Start from the supplied evidence, such as a map, an earlier result or files named in the request. Check a supplied claim only when the work depends on it. This gate alone owns research breadth. Stop if no gap remains. Stay within permitted sources and available tools. Report inaccessible evidence as a gap.

### Discover: which approaches are we missing?

Use Discover for open-ended requests for outside ideas, overlooked approaches or alternative designs. Skip it for routine lookups and local code, however complex.
{{if:web}}
If you already have one assigned angle or the synthesis, do only that part. The following routing instructions are for the caller.
Choose independent angles that could uncover different mechanisms, not rewordings of one query. For a hard problem, start with 6-10 when distinct directions, stakes and budget justify them. Use fewer for simpler questions. Include adjacent fields and ways the obvious approach fails. Expand when evidence reveals a new direction that could change the decision, not to meet a quota. Without permission or a safe public query, report the gap and stop.
{{else}}
Web access is unavailable. For Discover, report the gap and stop. Do not substitute local code.
{{end}}
{{if:web&workflow}}

First load `workflow-authoring` and launch the Discover workflow before any search or read of your own, on the web or in local files. Put the examples that the person named into the angles. Look at local copies of outside sources only after the launch. Parallel queries in chat are not independent searches. Use its Discover shape: one parallel search per angle, then a separate `synthesize` brief. Omit `join` to retain every claim. Neither phase edits files or runs experiments.

**Launch is not completion.** Wait for the workflow to finish and read the full synthesis. Even when encouraged to work in parallel, do not choose, prepare or run experiments while Discover runs. Experiment selection depends on the synthesis.
{{end}}
{{if:web&workflow&subagent&type:explorer}}
Set `persona: explorer` only on the search phase.
{{end}}
{{if:web&workflow}}
Leave search model and effort unset. For synthesis, call `models` before setting defaults: `model: powerful` and `effort: xhigh` when supported. Use the highest supported effort up to xhigh, omitting unsupported fields. Saved settings take precedence. Check the actual selection at launch.

Start each discovery brief with `Discover mode` and include the search assignment below. Require `findings`, `search_trail` and `gaps` in its output. Each finding has a claim, URL, location, limits, a test and `evidence: { type: quote }` for a short exact passage from the opened source. A string skips the evidence check. Allow an empty list for a failed search. Give synthesis the original question, constraints and Consolidation instructions below. Specify the synthesis output and tell that agent: call `handoff` alone, only at the end, with the complete result. Never call it empty to learn the syntax.
{{end}}
{{if:web&subagent&type:explorer&!workflow}}
Before searching yourself, send one `explorer` per angle in parallel with the Discover mode assignment below. Keep the configured model and effort. Wait for independent results, then synthesize them yourself.
{{end}}
{{if:web&!workflow&!subagent|web&!workflow&!type:explorer}}
Research the angles one at a time using the assignment below. Keep separate notes until synthesis.
{{end}}
{{if:web}}

#### Discover mode search assignment

Give each search the problem, constraints, facts and one angle, not a preferred solution or sibling findings.

Search the public web first, after required tool instructions. Never send private details or investigate local code. Without permitted access or a safe public query, report the gap and stop. Stay read-only. Send one query per call: `web({search_query:[{q:"..."}]})`. Open by ID or URL in `ref_id`. Use `lineno` to center a page and `pattern` to find text.

Look beyond first hits into adjacent fields, specialist blogs, obscure papers and implementations. Follow unfamiliar terms and citations with fresh searches. For each promising mechanism, run a separate search for failures or counterexamples. Open the original evidence on both sides. Report what you found, not a proposed search or a speculative drawback.

Return a compact list of findings. For each, give the direct URL and page or section supporting the claim. State what transfers, limits, contrary evidence and a test with competing predictions. Keep the trail brief: initial query, term learned, follow-up and disconfirming queries, and links to sources opened. Record dead ends and missing evidence as gaps.
{{end}}

### Targeted: what is the answer?

Handle a few targeted reads or searches inline. For a specific external question, check the relevant documentation, issue or version and cite it.
{{if:subagent&type:explorer}}
Send one targeted explorer for a specific external question or a single gap that needs deeper investigation. Do not repeat its search.
{{end}}

### Enumerate: what exists?

For broad coverage of known territory, not Discover, split the search by subsystem, layer or question.
{{if:subagent&type:explorer}}
Split the topic into 2-5 disjoint facets. Dispatch one `explorer` per facet in its enumerative mode, all in one turn.

```
Topic: <topic>

Research this facet exhaustively: <one slice of the topic>.

Enumerate first: find every location plausibly relevant to this facet (<implementation files | pattern instances at file:line | docs and ADRs - whichever fit the facet>). Bias toward inclusion; do not stop at the first hits. Then read what you enumerated, filter the false positives, and document what exists with file:line citations for every claim.

Flag (only when present; do not invent):
- EXISTING_SOLUTION - code that already covers the topic
- PATTERN_CONFLICT - established conventions the topic would deviate from
- DRY_VIOLATION - duplicated logic across the analyzed inputs
- INTEGRATION_RISK - consumers or tests that changes would impact
- OPEN_QUESTION - ambiguities or multiple plausible interpretations
- CLAIM_INVALID - external source contradicts an assumption
- VERSION_ISSUE - referenced version is deprecated or has breaking changes

Documentarian mode - document what exists, do not suggest changes.
```

{{else}}
Split the topic into 2-5 disjoint facets. Research each facet this way: enumerate first, finding every location plausibly relevant to it, biased toward inclusion. Then read what you enumerated, filter the false positives, and record what exists with file:line citations for every claim.

Flag only what is present: EXISTING_SOLUTION (code that already covers the topic), PATTERN_CONFLICT (established conventions the topic would deviate from), DRY_VIOLATION (duplicated logic), INTEGRATION_RISK (consumers or tests that changes would impact), OPEN_QUESTION (ambiguities or multiple plausible interpretations), CLAIM_INVALID (an external source contradicts an assumption), and VERSION_ISSUE (a referenced version is deprecated or has breaking changes).
{{end}}

#### Run the enumeration

{{if:subagent&type:explorer}}
For local research, pass file paths, not file content. Send only the relevant part of a plan, under 100 lines where possible. Keep the configured explorer model and effort: never set `model` or `effort` on a search.
{{end}}
{{if:workflow}}
When you can launch a workflow file, run two or more facets as one workflow instead of any other dispatch for them. Use the Understand shape of `workflow-authoring` for code enumeration and Research with `dedupe` only for unique sources.
{{end}}
{{if:workflow&subagent&type:explorer}}
Set `persona: explorer` only on the search phase. Name the chosen mode in its brief.
{{end}}
{{if:subagent&type:explorer|workflow}}
{{else}}
Research the facets one at a time. Keep separate notes until synthesis.
{{end}}

### Consolidation

{{if:subagent&type:explorer}}
Combine explorer findings into one picture that answers the original question.
{{else}}
Combine the facet findings into one picture that answers the original question.
{{end}}

Merge only identical claims, preserving their citations and flags. Reopen the original sources to resolve contradictions by evidence, applicability and recency. Report missing or failed searches as gaps.

{{if:web}}
#### Discover synthesis

Before comparing a shortlist, audit each trail for independent strategies, actual follow-ups and searches for contrary evidence. Reopen the few decisive originals, including support for the leading option even when nobody disputes it. A verified quote proves only that the agent saw the text. Check that the source supports the claim and preserve its URL and location. Fill decision-changing gaps when permitted or report incomplete coverage. Never count a blocked search as success.

Group by mechanism, not terminology or votes. Compare the strongest alternatives against the constraints and contrary evidence. Separate what each source demonstrates under its conditions from what might transfer. Propose the smallest test that distinguishes the alternatives: setup, observable, competing predictions, what would rule each out and failure cases that could reverse the choice. Label predictions untested. Leave local validation to the caller after synthesis.
{{end}}