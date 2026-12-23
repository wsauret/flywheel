import type { CommittedWorkflowControl } from "../../control-facts/committed-control.js";
import type { HandoffIssue } from "../../output-contract/facts.js";
import type { ReassessmentChange, ReassessmentProposal } from "../../control-facts/events.js";
import { repeatRun, roundOfNodeId, type Attempt, type RepeatNode } from "../../control-facts/graph-types.js";
import { replaceNode } from "../graph/graph-changes.js";
import { admitStructureChange } from "../graph/structural-admission.js";
import type { ReassessmentPayload } from "../../definitions/reassessment-contract.js";

interface ReassessmentResult {
  readonly control: CommittedWorkflowControl;
  readonly acceptedChanges: readonly ReassessmentChange[];
}

function acceptedChanges(control: CommittedWorkflowControl, changes: readonly ReassessmentChange[]): readonly ReassessmentChange[] {
  return changes.filter((change) => {
    const remaining = remainingItemIds(control, change.repeatNodeId);
    return change.kind === "insert_item"
      ? remaining.includes(change.afterItemId) || currentItemId(control, change.repeatNodeId) === change.afterItemId
      : remaining.includes(change.itemId);
  });
}

/** The items that the changes insert, and the mutations that they charge to
 *  the attempt that proposed them. */
function costOf(changes: readonly ReassessmentChange[]) {
  return {
    inserts: changes.filter(({ kind }) => kind === "insert_item").length,
    mutations: changes.reduce((total, { kind }) => total + (kind === "replace_item" ? 2 : 1), 0),
  };
}

function assertBudget(control: CommittedWorkflowControl, ownerAttempt: Attempt, proposalId: string, changes: readonly ReassessmentChange[]): void {
  const { inserts, mutations } = costOf(changes);
  const accounting = control.guardrails;
  if (accounting.insertsUsed + inserts > accounting.maxInserts) {
    throw new Error(`Workflow control "reassess:${proposalId}" rejected insert_after: max inserts (${accounting.maxInserts})`);
  }
  const used = accounting.attemptMutationsUsed.find(({ attemptId }) => attemptId === ownerAttempt.id)?.used;
  if (used === undefined) throw new Error(`Workflow invariant rejected missing guardrail accounting for attempt "${ownerAttempt.id}"`);
  if (used + mutations > accounting.maxMutationsPerAttempt) {
    throw new Error(`Workflow control "reassess:${proposalId}" rejected mutation: attempt "${ownerAttempt.id}" exceeds mutation cap (${accounting.maxMutationsPerAttempt})`);
  }
}

function charge(control: CommittedWorkflowControl, ownerAttempt: Attempt, changes: readonly ReassessmentChange[]): CommittedWorkflowControl {
  const { inserts, mutations } = costOf(changes);
  return {
    ...control,
    guardrails: {
      ...control.guardrails,
      insertsUsed: control.guardrails.insertsUsed + inserts,
      attemptMutationsUsed: control.guardrails.attemptMutationsUsed.map((entry) =>
        entry.attemptId === ownerAttempt.id ? { ...entry, used: entry.used + mutations } : entry
      ),
    },
  };
}

/** Apply one accepted reassessment group without selecting frontier work or committing effects. */
export function applyReassessment(
  control: CommittedWorkflowControl,
  proposal: ReassessmentProposal,
  ownerAttempt: Attempt,
): ReassessmentResult {
  const accepted = acceptedChanges(control, proposal.changes);
  if (accepted.length === 0) return { control, acceptedChanges: accepted };
  assertBudget(control, ownerAttempt, proposal.proposalId, accepted);
  const proposed = accepted.reduce(withItemChange, control);
  // The proposal passes the same structural admission as compiled control,
  // judged by the findings it adds.
  admitStructureChange(control, proposed);
  return { control: charge(proposed, ownerAttempt, accepted), acceptedChanges: accepted };
}

/** The reassess attempt that wrote the payload. */
interface ReassessmentOwner {
  readonly attemptId: string;
  readonly logicalNodeId: string;
}

/** The committed control a reassessment payload is judged against. */
export type ReassessmentControl = Pick<CommittedWorkflowControl, "attempts" | "graph">;

/** The id of an item: its `id` field. Validation proves that every `each`
 *  source of a `reassess` phase declares it. */
function itemIdOf(item: Attempt["item"]): string | undefined {
  if (item === null || typeof item !== "object" || Array.isArray(item) || !("id" in item)) return undefined;
  return typeof item.id === "string" ? item.id : undefined;
}

/** The repeat over items that one node id names. */
type EachLoop = Extract<RepeatNode["loop"], { readonly _tag: "each" }>;

/** The loop of the repeat over items that one node id names. */
function requireEachLoop(control: Pick<CommittedWorkflowControl, "graph">, repeatNodeId: string): EachLoop {
  const node = control.graph.nodes.find(({ id }) => id === repeatNodeId);
  if (node?.kind !== "repeat" || node.loop._tag !== "each") throw new Error(`Workflow invariant rejected missing repeat over items "${repeatNodeId}"`);
  return node.loop;
}

/** The round of a repeat that runs now: the latest round of its current run. */
function currentRound(control: Pick<CommittedWorkflowControl, "graph">, repeatNodeId: string): number {
  const run = repeatRun(control.graph, repeatNodeId);
  return control.graph.nodes.reduce((latest, node) =>
    node.ownership._tag === "round" && node.ownership.parentNodeId === repeatNodeId && (roundOfNodeId(node.id)?.run ?? 1) === run ? Math.max(latest, node.ownership.round) : latest, 0);
}

/** The ids of the items of a repeat that no round has run yet. */
function remainingItemIds(control: Pick<CommittedWorkflowControl, "graph">, repeatNodeId: string): readonly (string | undefined)[] {
  return (requireEachLoop(control, repeatNodeId).items ?? []).slice(currentRound(control, repeatNodeId)).map(itemIdOf);
}

/** The id of the item that the current round of a repeat runs. */
function currentItemId(control: Pick<CommittedWorkflowControl, "graph">, repeatNodeId: string): string | undefined {
  return itemIdOf(requireEachLoop(control, repeatNodeId).items?.[currentRound(control, repeatNodeId) - 1] ?? null);
}

/** The repeat with one item change applied to its remaining items. Completed
 *  items are immutable, so a change acts only after the current round.
 *  Validation judged each change against the items that the changes before
 *  it leave, so every change finds its item. */
function withItemChange(control: CommittedWorkflowControl, change: ReassessmentChange): CommittedWorkflowControl {
  const items = [...requireEachLoop(control, change.repeatNodeId).items ?? []];
  const round = currentRound(control, change.repeatNodeId);
  const at = (id: string): number => {
    const index = items.findIndex((item, position) => position >= round - 1 && itemIdOf(item) === id);
    if (index < 0) throw new Error(`Workflow invariant rejected item change of "${change.repeatNodeId}" that names no remaining item "${id}"`);
    return index;
  };
  switch (change.kind) {
    case "drop_item": items.splice(at(change.itemId), 1); break;
    case "replace_item": items.splice(at(change.itemId), 1, change.item); break;
    case "insert_item": items.splice(at(change.afterItemId) + 1, 0, change.item); break;
  }
  return replaceNode(control, change.repeatNodeId, (node) => node.kind === "repeat" && node.loop._tag === "each" ? { ...node, loop: { ...node.loop, items } } : node);
}

/** The repeat over items whose `reassess` agent an attempt runs. Throws for
 *  any other attempt. */
function reassessedRepeat(owner: ReassessmentOwner, control: ReassessmentControl): RepeatNode {
  const place = roundOfNodeId(owner.logicalNodeId);
  const repeat = place === null ? undefined : control.graph.nodes.find(({ id }) => id === place.repeatNodeId);
  if (repeat?.kind !== "repeat" || repeat.loop._tag !== "each") throw new Error(`Workflow invariant rejected reassess attempt "${owner.attemptId}" outside a repeat over items`);
  return repeat;
}

/** Committed-control invariants that an item reassessment must satisfy
 *  before it can become a proposal: every change names an item that remains
 *  after the changes before it, or for an insert the item that the round
 *  just ran, and every proposed item id is new. The changes apply in order,
 *  so each one is judged against the items that the earlier ones leave. */
function itemReassessmentIssues(payload: ReassessmentPayload, repeat: RepeatNode, control: ReassessmentControl): HandoffIssue[] {
  const issues: HandoffIssue[] = [];
  const original = new Set(remainingItemIds(control, repeat.id));
  const remaining = new Set(original);
  const current = currentItemId(control, repeat.id);
  for (const [index, change] of payload.changes.entries()) {
    if (remaining.has(change.item_id) || (change.action === "insert" && change.item_id === current)) {
      if (change.action !== "insert") remaining.delete(change.item_id);
      if (change.action !== "drop") remaining.add(change.item.id);
      continue;
    }
    issues.push(original.has(change.item_id) ? {
      path: `changes.${index}.item_id`,
      message: `Item id "${change.item_id}" names an item that an earlier change of this reassessment dropped or replaced`,
      hint: "Name each item that a change acts on once, and anchor an insert on an item that stays.",
    } : {
      path: `changes.${index}.item_id`,
      message: `Item id "${change.item_id}" names no item this change can act on`,
      hint: "Name a remaining item. An insert can also name the item that this round ran.",
    });
  }
  const known = new Set((requireEachLoop(control, repeat.id).items ?? []).map(itemIdOf));
  const proposed = new Set<unknown>();
  for (const [index, change] of payload.changes.entries()) {
    if (change.action === "drop") continue;
    const id = change.item.id;
    if (proposed.has(id)) {
      issues.push({ path: `changes.${index}.item.id`, message: `Item id "${id}" is proposed twice by this reassessment`, hint: "Give every proposed item its own id." });
    }
    proposed.add(id);
    const keepsTargetId = change.action === "replace" && change.item_id === id;
    if (!keepsTargetId && known.has(id)) {
      issues.push({ path: `changes.${index}.item.id`, message: `Item id "${id}" already names an item`, hint: "Give the new item an id that no item uses." });
    }
  }
  return issues;
}

function itemReassessmentProposal(payload: ReassessmentPayload, owner: ReassessmentOwner, repeat: RepeatNode): ReassessmentProposal | null {
  const changes = payload.changes.map((change): ReassessmentChange => {
    if (change.action === "drop") return { kind: "drop_item", repeatNodeId: repeat.id, itemId: change.item_id, reason: `Reassess dropped item "${change.item_id}"` };
    if (change.action === "replace") return { kind: "replace_item", repeatNodeId: repeat.id, itemId: change.item_id, item: change.item, reason: `Reassess replaced item "${change.item_id}"` };
    return { kind: "insert_item", repeatNodeId: repeat.id, afterItemId: change.item_id, item: change.item, reason: `Reassess inserted an item after "${change.item_id}"` };
  });
  const first = changes[0];
  if (!first) return null;
  return { proposalId: `${owner.attemptId}:reassessment`, ownerNodeId: owner.logicalNodeId, reason: payload.summary, changes: [first, ...changes.slice(1)] };
}

/** Why a reassess attempt's decoded handoff cannot become a proposal, as
 *  handoff issues; empty when it can. */
export function reassessmentIssues(payload: ReassessmentPayload, owner: ReassessmentOwner, control: ReassessmentControl): HandoffIssue[] {
  return itemReassessmentIssues(payload, reassessedRepeat(owner, control), control);
}

/** Map a decoded reassessment handoff into a proposal over read-only
 *  committed control. An empty `changes` list confirms the remaining items,
 *  so it proposes nothing. Call it only for a handoff that
 *  {@link reassessmentIssues} accepted. */
export function reassessmentProposal(payload: ReassessmentPayload, owner: ReassessmentOwner, control: ReassessmentControl): ReassessmentProposal | null {
  return itemReassessmentProposal(payload, owner, reassessedRepeat(owner, control));
}
