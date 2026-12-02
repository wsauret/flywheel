---
description: Use when explaining an unfamiliar repository, its structure, and how one request moves through it.
---

# Codebase Orientation

Start with a repository root and the reader's question, such as "I just pulled this repository, tell me what is going on". Determine the project shape from manifests, build scripts, and wired entry points. Find each entry point that a person or an external producer can reach: executables, servers, workers, scheduled jobs, and library exports. Divide the code into modules by ownership, and state what each module owns and which modules it depends on. Find the registries, schemas, and configuration readers that connect the modules. Trace the main data flows: where data enters, where it is stored, and where it leaves. Then follow one representative request from its entry point through each module to its result, and name every step.

Quote every claim at `path:line` from code that you read in this run. Read the code, not only the documentation; use the documentation as background and record each place where it differs from the code. When an area is not clear from the evidence, name it as an open question, never as a guess. Do not judge or change the code.

Stop when every entry point, module, registry, and main data flow has an entry with evidence or an open question, and the request trace is complete or ends at a named open question. Return the orientation map in this order: project shape, entry points, modules with their ownership and dependencies, registries, data flows, the end-to-end request trace, documentation drift, and open questions.