## Research Protocol

**Gate:** Start from the supplied evidence, such as a map, an earlier result or files named in the request. Check a supplied claim only when the work depends on it. This gate alone owns research breadth. Stop if no gap remains. Handle a few targeted reads or searches inline. For a specific external question, check the relevant documentation, issue or version and cite it. Stay within permitted sources and available tools. Report inaccessible evidence as a gap.
{{if:subagent&type:explorer}}
Send one targeted explorer for a specific external question or a single gap that needs deeper investigation. Do not repeat its search.
{{end}}

### Discover: which approaches are we missing?

For hard, open-ended questions where the viable approaches are unclear, search independently from different angles before narrowing. Choose as many distinct angles as the uncertainty, stakes and budget justify, not a fixed count. Treat each angle as one facet. The questions may overlap; the search strategies should not.

Give each search the problem, constraints, observed facts and one angle, not a preferred explanation or another search's findings. Label it `Discover`. For example, look for the same constraint in an adjacent field, follow unfamiliar vocabulary back to original work, trace a working implementation, or find failed attempts and counterexamples. Keep searches read-only. For each mechanism return primary citations, what transfers, limits, contrary evidence and a small test with a predicted result. Keep dead ends and unanswered questions visible.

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

### Run the chosen searches

{{if:subagent&type:explorer}}
Pass file paths, not file content. Send only the relevant part of a plan, under 100 lines where possible. Keep the configured explorer model and effort: never set `model` or `effort` on a search.
{{end}}
{{if:workflow}}
When you can launch a workflow file, run two or more facets as one workflow instead of any other dispatch for them. Use the Discover shape of `workflow-authoring`: one parallel search per angle, then a separate `synthesize` brief. Omit `join` so synthesis receives every handoff, including distinct claims from the same source. Use the Research shape with `dedupe` only for a list of unique sources. Give synthesis the original question, constraints and Consolidation instructions below. Neither phase changes files or runs experiments.
{{end}}
{{if:workflow&subagent&type:explorer}}
Set `persona: explorer` only on the search phase. Name the chosen mode in its brief.
{{end}}
{{if:workflow}}
For Discover synthesis only, call `models` first. Default the synthesis brief to `model: powerful` and `effort: xhigh` when supported. Use the highest supported effort up to xhigh, omitting unsupported fields. Saved settings take precedence. Check the actual selection at launch.
{{end}}
{{if:subagent&type:explorer&!workflow}}
For Discover, send one `explorer` per angle in parallel. Wait for the independent results, then synthesize them yourself.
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

For Discover, group by mechanism, not by terminology or votes. Compare the strongest alternatives against the constraints, including contrary evidence. Pursue a new angle only if it could change the shortlist or the test. Return the smallest practical experiment that separates the contenders: setup, observable, competing predictions and what result would rule each out.