---
description: Use when inventorying a product's reachable user-visible surface from code.
---

# Surface Mapping

Start with a repository root and product scope. Determine project shape from manifests and wired entry points. Enumerate applicable user-visible categories and locate defining registries, schemas, routes, handlers, components, public configuration readers, persistence outputs, output types, lifecycle states, and failure states. Verify each candidate is production-reachable and externally observable. Emit one row per distinct behavior, connect prerequisites and external dependencies, compare documentation only as background, record drift, and run a category completeness pass.

Each row contains stable ID, category, name, defining `path:line`, observable expected behavior, dependencies, and variants. The code decides which rows exist, but take each row's expected behavior from a source other than the implementation, such as help text, docs, or product intent, and quote it; mark a row whose only source is the implementation as implementation-only. Stop when every applicable public registry is exhausted or recorded as an explicit gap. Return project shape, flat rows, inspected files, and open gaps. A sparse project returns an empty map with evidence. An unenumerable category is a gap, never a sample. Exclude private mechanisms with no observable consequence and do not create QA artifacts.

Keep one record entry for each item and behavior class, and give each entry an outcome. An explained entry quotes its evidence at `path:line`. An out-of-scope entry states its reason. A required cell with no entry is unexamined, never clean. A later round deepens the unclear entries and does not restate settled ones. Every outcome rests on a fresh observation of the current code in this run, never on the record of an earlier run.