# Implementation Briefs

Read this when you write a brief for an agent that changes project files: one agent that implements, a coordinator of agents that implement, or a phase that repairs review findings.

{{if:type:implementer}}
The brief wires the phase. It does not teach the method. The `implementation` skill owns how to implement, and it composes `test-driven-development` and `verification`. Run a single implementer as `persona: implementer`, which brings `implementation`. Give any other agent that implements `dependencies: [implementation]`. Do not copy the text of these skills into the brief.
{{else}}
The brief wires the phase. It does not teach the method. The `implementation` skill owns how to implement, and it composes `test-driven-development` and `verification`. Give each agent that implements `dependencies: [implementation]`. Do not copy the text of these skills into the brief.
{{end}}

## Wiring checklist

{{if:type:implementer}}
- **Parent.** Name the choices in this task that belong to the person and must go to the parent, including for `implementer`. The `implementation` skill owns other failure and escalation rules.
{{else}}
- **Parent.** Name the choices in this task that belong to the person and must go to the parent. The `implementation` skill owns other failure and escalation rules.
{{end}}
- **Intent.** Keep the approved Design intent and Decisions current in the conversation checkpoint. Children inherit them read-only. At each launch, select the messages and answers relevant to that task by number in `user_messages`. Do not copy the intent, decisions, or selected words into launch descriptions or dispatch briefs.
- **Authorities.** Put binding document paths under PROJECT CONTEXT PATHS in `description`, or forward a spec's `consulted` list with `reads: [<spec phase>]`. The agent that implements reads each before editing.
- **Accounting.** Declare criteria dispositions and deviations. Each original unit, criterion, or commitment uses its input id: done with evidence, replaced by completed work, deviated with reason and risk, or uncertain with missing proof and the next check. Check dispositions against the actual change. Add no second ledger when criteria already cover the obligations. Record requested changes with the quoted instruction and its source, not as deviations. Record each material choice that the brief left open in the deviations, with the option taken and why. The summary names warnings and files for careful review. The `implementation` skill owns deviation format; `verification` owns proof. Finish every write before handoff.
- **Repair record.** Give repair `reads: [<build phase>]`; in a stream, have each phase between them return the build's dispositions and deviations. With one repair agent, it updates that record. With parallel repairs, each reports only its changes, and one verify agent updates the integrated record. Carry inconclusive checks and what would settle them separately through the final report.
- **Repair units.** Assign a group to each cause before checking it. Give dependent fixes and any edits to the same file, including tests, one owner. Use `group` to pass only confirmed causes to one repair agent per group. If a repair finds an overlap that its unit does not own, it reports the dependency without making the coupled edit. Apply the same ownership rule to follow-up fixes.
- **Acceptance.** Name one integrated acceptance owner: the coordinator, a verify phase, or the chat. That owner composes `verification`, through `implementation` for a coordinator or `dependencies: [verification]` for a verify phase. Name the repository's gate commands in the brief or as a launch input. Before handoff, each builder and repair runs the tests that cover each file it changed, and each gate that it can limit to its own files. It searches the tests for each symbol, field, and text that it removes or renames. A single builder also runs the gates that check the whole tree. Parallel builders in one tree leave those gates to a last verify phase or the coordinator, which runs them once on the integrated tree before the run ends, because each parallel builder would read the unfinished edits of its siblings. Do not leave a gate failure for the chat to find. A repair is never the last phase: a verify phase reruns the gates and the confirmed scenarios on the repaired tree.
- **Live acceptance.** By default, a check that needs the installed app, a device, a browser, or the person stays in the chat after the run, and the build output lists each user-visible scenario to accept. When the run holds a UAT phase, put it before the repair, so that the repair reads its problems. A UAT that drives one shared device or server runs as the only agent of its phase, or one at a time from a coordinator, and the chat does not drive that device while it runs.
{{if:skill:code-review}}
- **Work source.** Name the plan, review findings, or other field through `input` or `reads`. From a plan, deliver its outcomes; its units remain revisable design. From findings, resolve only the received findings. The plan and earlier implementation are background, not work to repeat. An empty list of groups starts no repairs. For a single repair, use `if: <review phase>.<field>` to skip empty work. In a stream, which takes no `if`, the fix hands off at once when it has no findings. The `code-review` skill owns finding groups.
{{else}}
- **Work source.** Name the plan, review findings, or other field through `input` or `reads`. From a plan, deliver its outcomes; its units remain revisable design. From findings, resolve only the received findings. The plan and earlier implementation are background, not work to repeat. An empty list of groups starts no repairs. For a single repair, use `if: <review phase>.<field>` to skip empty work. In a stream, which takes no `if`, the fix hands off at once when it has no findings.
{{end}}
- **Units.** Before splitting a migration, give one builder the common operation across equivalent sites. Have it prove one rerunnable tool against a manual example before the bulk run. Use the Migrate shape with a check per site only for independent sites that need individual judgment (SKILL.md section 3).
{{if:type:implementer}}
- **Shape.** Default to one implementer for one bounded unit. For several units with disjoint files, stream the build over the units and end with one verify loop (Skeleton). A build that sizes its own work runs as `persona: implementer`; any other agent that coordinates implementers takes `dependencies: [implementation]`. The `implementation` skill decides between inline work and implementers, and owns the prompt and the verification of each unit.
{{else}}
- **Shape.** Default to one agent for one bounded unit. For several units with disjoint files, stream the build over the units and end with one verify loop (Skeleton). The `implementation` skill owns the verification of each unit.
{{end}}
{{if:bash}}
- **Shared directory.** Agents of one run share the directory that it starts in, unless a unit has a worktree of its own. When units run at the same time, give each an `owns` list of files in its brief. A unit edits its own files and any file that no other unit owns, and returns a change that it needs in another unit's file in a `handed_over` output field, which a later phase or the chat applies. Keep edits to a shared registry, index, or README in one phase or in the chat, so the units stay file-disjoint and can run at the same time.
{{else}}
- **Shared directory.** Agents of one run share the directory that it starts in. When units run at the same time, give each an `owns` list of files in its brief. A unit edits its own files and any file that no other unit owns, and returns a change that it needs in another unit's file in a `handed_over` output field, which a later phase or the chat applies. Keep edits to a shared registry, index, or README in one phase or in the chat, so the units stay file-disjoint and can run at the same time.
{{end}}
{{if:bash}}
- **Worktrees.** An agent that creates a Git worktree, for example a check-only one to run gates apart from the edits of its siblings, removes it before handoff. Give each build, repair, and verify output a `worktrees` list field: each worktree that the agent created, with removed, or kept and why.
{{end}}
{{if:bash}}
- **Base.** If HEAD moved since you explored, read each site that your notes name again before you launch, and pass the commit at launch as `base`. File and line notes are implementation design: an agent that finds a target moved locates it in the current tree and records a deviation, and escalates only when the move contradicts the Design intent.
{{else}}
- **Base.** If files changed since you explored, read each site that your notes name again before you launch. File and line notes are implementation design: an agent that finds a target moved locates it in the current tree and records a deviation, and escalates only when the move contradicts the Design intent.
{{end}}
{{if:type:reviewer-uat}}
- **Live-only units.** A unit that needs only a live check and no source edit goes to `reviewer-uat`. Defects it finds are follow-up work.
{{end}}
{{if:bash&skill:code-review&type:ship}}
- **Review and publication.** Keep review, the check of each finding, the repair, and the verification of the repair in the same workflow as the build (`references/review-briefs.md`); the chat then revises the returned draft against the Design intent. Publish through the chat or a `ship` phase after the repair is verified.
{{end}}
{{if:bash&skill:code-review&!type:ship}}
- **Review and publication.** Keep review, the check of each finding, the repair, and the verification of the repair in the same workflow as the build (`references/review-briefs.md`); the chat then revises the returned draft against the Design intent. Publish through the chat after the repair is verified.
{{end}}
{{if:bash&!skill:code-review&type:ship}}
- **Review and publication.** Keep review, the check of each finding, the repair, and the verification of the repair in the same workflow as the build; the chat then revises the returned draft against the Design intent. Publish through the chat or a `ship` phase after the repair is verified.
{{end}}
{{if:bash&!skill:code-review&!type:ship}}
- **Review and publication.** Keep review, the check of each finding, the repair, and the verification of the repair in the same workflow as the build; the chat then revises the returned draft against the Design intent. Publish through the chat after the repair is verified.
{{end}}
{{if:!bash&skill:code-review}}
- **Review.** Keep review, the check of each finding, the repair, and the verification of the repair in the same workflow as the build (`references/review-briefs.md`); the chat then revises the returned draft against the Design intent.
{{end}}
{{if:!bash&!skill:code-review}}
- **Review.** Keep review, the check of each finding, the repair, and the verification of the repair in the same workflow as the build; the chat then revises the returned draft against the Design intent.
{{end}}

## Skeleton

{{if:bash&type:reviewer-quality&type:reviewer-elegance&type:implementer}}
For one unit, copy `examples/build-review-loop.workflow.yaml`: a build and review that each size their work, triage that ranks causes and assigns repair units, and one check per cause. A `group` join releases each confirmed repair unit once. One verifier runs the shared gates after all repairs, even when none ran. For several units with disjoint files, stream their builds and run the whole-tree gates once after every unit is done. Give each unit focused checks of its own files. Stream only units that the review method sizes for no reviewer; launch the single-unit example once for each unit that it sizes for review. Write each brief in full for the real task.
{{else}}
For several units with disjoint files, stream their builds: each unit builds at its own pace in the same working tree, and one verify loop runs the whole-tree gates once after every unit is done. Give each unit focused checks of its own files, because a whole-tree gate that runs while other units edit judges their unfinished work. Stream only units that need no review, and give each other unit its own run that builds, reviews, and repairs it. Write each brief in full for the real task.
{{end}}

```yaml
id: build-units
name: Build units
input:
  fields:
{{if:bash}}
    base: { type: string, description: "The commit that the units start from." }
{{end}}
    units:
      type: list
      max: 8
      unique: id
      of:
        type: object
        fields:
          id: { type: string }
          design_path: { type: string, description: "Absolute path of the unit's design, which its agents read in full first." }
          owns: { type: list, of: { type: string }, description: "The files that only this unit edits." }
          checks: { type: list, of: { type: string }, description: "Each focused command that judges only this unit's files." }
    gates: { type: list, of: { type: string }, description: "Each command that judges the whole tree once every unit is done." }
phases:
  - phase: build
    over: input.units
    label: id
{{if:type:implementer}}
    persona: implementer
{{else}}
    dependencies: [implementation]
{{end}}
    brief: Deliver your unit. Other units edit other files in this working tree at the same time. Edit the files that your unit owns and any file that no other unit owns, and record each edit of an unowned file as a deviation. Put a change that you need in a file that another unit owns in handed_over, and do not edit it. Before handoff, run every command of your item's checks, and fix each failure in a file that you changed; a failure in another unit's file is not yours.
    output:
      fields:
        criteria: { type: list, of: { type: string } }
        deviations: { type: list, of: { type: string } }
        files: { type: list, of: { type: string } }
        handed_over: { type: list, of: { type: string } }
{{if:bash}}
        worktrees: { type: list, of: { type: string }, description: "Each worktree that you created: removed, or kept and why." }
{{end}}
  - repeat: { while: verify.open, max: 2 }
    phases:
      - phase: verify
        reads: [build]
        dependencies: [verification]
        brief: Change no project file. Run every command of gates once. Check the integrated result against each unit's design and identify any handed_over change still needed. Compare expected and observed behavior. Revisit earlier gaps and close them only on fresh evidence.
        output:
          summary: "Flag unresolved checks and failures in unchanged files for the chat."
          fields:
            results:
              type: list
              min: 1
              unique: check
              of:
                type: object
                fields:
                  check: { type: string, description: "Unit and criterion id, gate or handover." }
                  expected: { type: string }
                  observed: { type: string }
                  evidence: { type: string, description: "What settles the verdict. If uncertain, name the missing proof and next check." }
                  verdict: { type: enum, values: [verified, failed, uncertain] }
            open: { type: list, max: 20, of: { type: string }, description: "Only confirmed failures in a changed file or a required handover, with the failed check and site." }
{{if:bash}}
            worktrees: { type: list, of: { type: string }, description: "Each worktree that you created: removed, or kept and why." }
{{end}}
      - phase: integrate
{{if:type:implementer}}
        persona: implementer
{{else}}
        dependencies: [implementation]
{{end}}
        reads: [build]
{{if:bash}}
        brief: Resolve only the open items you receive. Run every command of gates after a change, and remove each worktree that you created before handoff.
{{else}}
        brief: Resolve only the open items you receive. Run every command of gates after a change.
{{end}}
        output:
          summary: "Changes and gate results. Carry forward any unresolved checks and what would settle them."
          fields:
{{if:bash}}
            worktrees: { type: list, of: { type: string }, description: "Each worktree that you created: removed, or kept and why." }
{{else}}
            files: { type: list, of: { type: string }, description: "Each file that you changed." }
{{end}}
```
