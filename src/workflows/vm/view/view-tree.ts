import { summaryLine } from "../../../infra/substrate/output/text/summary-line.js";
import type { WorkflowTree, WorkflowTreeAgent, WorkflowTreeDisposition, WorkflowTreeJoin, WorkflowTreeLoop, WorkflowTreeNode, WorkflowTreePhase } from "../../../protocol/session/workflow-view-protocol-types.js";
import type { CommittedWorkflowControl } from "../../control-facts/committed-control.js";
import { readyAttempt } from "../graph/frontier.js";
import { isContainerNode, listJoin, rerunSupersededIds } from "../graph/graph-changes.js";
import { inRound, roundOfNodeId, type AgentNode, type Attempt, type GraphNodeState, type LogicalNode, type RepeatNode } from "../../control-facts/graph-types.js";
import { isJoinNode, nodeById, ownedNodes, settledJoinProjections, type JoinNode } from "../graph/node-outputs.js";
import { evaluatorDecision, latestRound, roundOutcome } from "../transitions/repeat-transitions.js";

// The tree of committed control: the phases of the workflow in run order,
// each with its agents, and the repeats that hold the phases of each round.
// A phase of one agent and a phase of named agents are one phase each, and a
// list is one phase for each phase of its stream.

/** Whether committed control has made the node unreachable, or its `if`
 *  or its repeat skipped it. */
function nodeIsSkipped(state: GraphNodeState): state is Extract<GraphNodeState, { readonly _tag: "blocked" | "cancelled" | "superseded" | "skipped" }> {
  return state._tag === "blocked" || state._tag === "cancelled" || state._tag === "superseded" || state._tag === "skipped";
}

function treeDisposition(node: LogicalNode, attempts: readonly Attempt[]): WorkflowTreeDisposition {
  if (nodeIsSkipped(node.state)) return "skipped";
  switch (node.state._tag) {
    case "pending":
    case "ready": return "pending";
    case "running": return isContainerNode(node) || attempts.some(({ state }) => state._tag === "running") ? "running" : "pending";
    case "completed": return "completed";
    case "failed": return "failed";
  }
}

function treeReason(node: LogicalNode, leafReasons: ReadonlyMap<string, string>): string | undefined {
  if (node.state._tag === "failed" && isContainerNode(node)) return leafReasons.get(node.id) ?? node.state.reason;
  return "reason" in node.state ? node.state.reason : undefined;
}

/** The slots of a join: the items of an expanded list, or the agents of a
 *  phase. Undefined for a list that has not expanded. */
function joinSlots(control: CommittedWorkflowControl, node: JoinNode): readonly string[] | undefined {
  return node.kind === "list" ? listJoin(control.graph, node.id)?.requiredNodeIds : ownedNodes(control, node.id).map(({ id }) => id);
}

function treeJoin(control: CommittedWorkflowControl, node: JoinNode, dispositions: ReadonlyMap<string, WorkflowTreeDisposition>): WorkflowTreeJoin | undefined {
  const slots = joinSlots(control, node);
  if (slots === undefined) return undefined;
  const counts = { completed: 0, failed: 0, pending: 0, missing: 0 };
  for (const slotId of slots) {
    const disposition = dispositions.get(slotId);
    if (disposition === undefined) counts.missing += 1;
    else if (disposition === "completed") counts.completed += 1;
    else if (disposition === "failed") counts.failed += 1;
    else counts.pending += 1;
  }
  const { reducer, settlement } = node.kind === "list" ? node : node.join;
  return {
    reducer: `${reducer.id}@${reducer.version}`,
    state: settlement === null ? "pending" : "settled",
    slots: slots.length,
    ...counts,
    ...settledJoinProjections(control, node),
  };
}

// Keep replace-latest tree facts bounded even for large manifests.
const TREE_TEXT_LIMIT = 240;

function oneLine(text: string): string {
  return bounded(text.split("\n").map((part) => part.trim()).find((part) => part.length > 0) ?? "");
}

function bounded(line: string): string {
  return line.length <= TREE_TEXT_LIMIT ? line : `${line.slice(0, TREE_TEXT_LIMIT - 1)}…`;
}

// The problems of a delivered handoff that the card shows; the completion
// names every one.
const TREE_ISSUE_LINES = 3;

function treeEvidence(current: Attempt | undefined): WorkflowTreeAgent["evidence"] {
  if (current?.state._tag !== "completed") return undefined;
  const summary = current.handoff?.["summary"];
  const issues = current.handoffIssues ?? [];
  const evidence = {
    ...(typeof summary === "string" && summary.trim().length > 0 ? { summary: bounded(summaryLine(summary)) } : {}),
    ...(issues.length === 0 ? {} : { contractIssues: { count: issues.length, lines: issues.slice(0, TREE_ISSUE_LINES).map(({ path, message }) => oneLine(`${path}: ${message}`)) } }),
  };
  return Object.keys(evidence).length === 0 ? undefined : evidence;
}

function canRun(control: CommittedWorkflowControl, node: LogicalNode, current: Attempt | undefined): boolean {
  return (control.status === "ready" || control.status === "executing" || control.status === "paused")
    && !nodeIsSkipped(node.state)
    && node.state._tag !== "completed" && node.state._tag !== "failed"
    && (current === undefined || current.state._tag === "pending" || current.state._tag === "running");
}

/** Whether control started a node: it runs or ran. */
function started(state: GraphNodeState): boolean {
  return state._tag === "running" || state._tag === "completed" || state._tag === "failed";
}

/** Whether a node of round `round` of a repeat comes after the evaluator of
 *  that round, so it runs only when the evaluator keeps the repeat going. */
function afterEvaluator(control: CommittedWorkflowControl, repeat: RepeatNode, node: LogicalNode, round: number): boolean {
  if (repeat.loop._tag !== "while") return false;
  const evaluatorId = inRound(repeat.loop.evaluator, repeat.id, round, roundOfNodeId(node.id)?.run);
  const evaluator = control.graph.nodes.find(({ id }) => id === evaluatorId);
  return evaluator !== undefined && node.order > evaluator.order;
}

/** The round that a node of round `round` of a repeat shows. A node of a
 *  `while` repeat shows the round of the check that it leads to, so a node
 *  after the evaluator, which repairs what that evaluator found, shows the
 *  next round. */
function shownRound(control: CommittedWorkflowControl, repeat: RepeatNode, node: LogicalNode, round: number): number {
  return afterEvaluator(control, repeat, node, round) ? round + 1 : round;
}

/** Whether a phase of a `while` repeat leads to no check, so the tree
 *  leaves it out: it comes after the evaluator of the last round, `max`,
 *  where the repeat ends. */
function leadsToNoCheck(control: CommittedWorkflowControl, repeat: RepeatNode, node: LogicalNode): boolean {
  const { ownership } = node;
  return repeat.loop._tag === "while" && ownership._tag === "round" && ownership.round >= repeat.loop.max
    && afterEvaluator(control, repeat, node, ownership.round);
}

/** The loop state of a repeat: the round of its current phase, or else of
 *  the phase that ran last, the most rounds it can run, and, once a `while`
 *  repeat completed, how its last round ended. No round of a `while`
 *  repeat past `max` runs a check, so a repair after the check of round
 *  `max` counts as round `max`. An `each` repeat ends when it runs out of items, which is no
 *  outcome. */
function repeatLoop(control: CommittedWorkflowControl, node: RepeatNode, current: Attempt | undefined, superseded: ReadonlySet<string>): WorkflowTreeLoop {
  const latest = Math.max(1, latestRound(control, node));
  const { loop } = node;
  const maxIterations = loop._tag === "while" ? loop.max : Math.max(1, loop.items?.length ?? loop.width ?? 1);
  const shown = control.graph.nodes.reduce((round, candidate) => {
    const { ownership } = candidate;
    const reached = started(candidate.state) || candidate.id === current?.logicalNodeId;
    return ownership._tag === "round" && ownership.parentNodeId === node.id && reached && !superseded.has(candidate.id) ? Math.max(round, shownRound(control, node, candidate, ownership.round)) : round;
  }, latest);
  const round = loop._tag === "while" ? Math.min(loop.max, shown) : shown;
  if (node.state._tag !== "completed" || loop._tag === "each") return { iteration: round, maxIterations };
  const decided = evaluatorDecision(control, node, latest)?.decision;
  return { iteration: round, maxIterations, outcome: decided === "dry" || decided === "stuck" ? decided : "bound" };
}

/** Whether an agent that has not started runs only on a decision that no
 *  agent has made yet, so the tree shows it as "if needed": a phase with
 *  `if` whose prerequisite has not settled, or a phase of a round of a while
 *  repeat after the agent whose field decides whether the round goes on. */
function awaitsDecision(control: CommittedWorkflowControl, node: AgentNode): boolean {
  if (node.state._tag !== "pending") return false;
  if (node.condition !== null) return true;
  const { ownership } = node;
  if (ownership._tag !== "round") return false;
  const repeat = control.graph.nodes.find(({ id }) => id === ownership.parentNodeId);
  return repeat?.kind === "repeat" && afterEvaluator(control, repeat, node, ownership.round) && evaluatorDecision(control, repeat, ownership.round) === undefined;
}

/** The agent that an agent node projects: its attempts are one execution,
 *  because a retry and a continuation each run their parent's work again. */
function treeAgent(control: CommittedWorkflowControl, node: AgentNode, attempts: readonly Attempt[]): WorkflowTreeAgent {
  const current = attempts.find(({ state }) => state._tag === "running") ?? attempts.at(-1);
  const base = { id: node.id, kind: "agent", definitionId: node.definitionId, label: node.name, parentId: null } as const;
  // A run that can no longer go on never makes the decision, so its
  // undecided agent reads skipped.
  const undecided = awaitsDecision(control, node) ? canRun(control, node, current) ? "conditional" : "skipped" : undefined;
  const nodeReason = "reason" in node.state ? node.state.reason : undefined;
  if (current === undefined) return { ...base, disposition: undecided ?? treeDisposition(node, []), attempts: 0, ...(nodeReason === undefined ? {} : { reason: nodeReason }) };
  const unreachable = nodeIsSkipped(node.state);
  const disposition: WorkflowTreeDisposition = unreachable || current.state._tag === "skipped" ? "skipped"
    : current.state._tag === "pending" ? undecided ?? "pending" : current.state._tag;
  const reason = unreachable && current.state._tag === "pending" ? nodeReason : "reason" in current.state ? current.state.reason : undefined;
  const evidence = treeEvidence(current);
  return {
    ...base, disposition, attempts: attempts.length, currentAttemptId: current.id,
    ...(reason === undefined ? {} : { reason }), ...(evidence === undefined ? {} : { evidence }),
    ...(current.state._tag === "failed" && current.state.providerDetail !== undefined ? { providerDetail: current.state.providerDetail } : {}),
  };
}

/** The round of a node that a round of a repeat owns, as every surface
 *  shows it: the number of the round whose check the node leads to
 *  (`shownRound`), and how that round ended once the repeat decided. Every
 *  run reaches round 1 of a `while` repeat, so it shows no round there,
 *  except on a list that is its own evaluator, whose join line names the
 *  round that each of its runs decides. */
function treeRound(control: CommittedWorkflowControl, node: LogicalNode): WorkflowTreePhase["round"] {
  if (node.ownership._tag !== "round") return undefined;
  const repeat = nodeById(control, node.ownership.parentNodeId);
  if (repeat?.kind !== "repeat") throw new Error(`Workflow invariant rejected round node "${node.id}" outside a repeat`);
  const number = shownRound(control, repeat, node, node.ownership.round);
  const { loop } = repeat;
  if (number === 1 && loop._tag === "while" && !(node.kind === "list" && inRound(loop.evaluator, repeat.id, 1, roundOfNodeId(node.id)?.run) === node.id)) return undefined;
  const outcome = roundOutcome(control, repeat, number);
  return { number, ...(outcome === undefined ? {} : { outcome }) };
}

/** The id that round `number` of the same run gives the round 1 node
 *  `nodeId` of a repeat. */
function toRound(nodeId: string, repeatNodeId: string, number: number): string {
  const place = roundOfNodeId(nodeId);
  return place === null ? nodeId : inRound(`${repeatNodeId}:round:1${place.rest}`, repeatNodeId, number, place.run);
}

function sectionOf(control: CommittedWorkflowControl, phaseId: string) {
  const section = control.phaseSections?.[phaseId];
  // A valid phase id such as "constructor" can name an inherited property.
  return typeof section === "string" ? { section } : {};
}

/** A phase of one agent around `agent`. */
function singlePhase(control: CommittedWorkflowControl, agent: WorkflowTreeAgent, parentId: string | null, round: WorkflowTreePhase["round"]): WorkflowTreeNode[] {
  const id = `${agent.id}:phase`;
  const phase: WorkflowTreePhase = {
    id, kind: "phase", form: "single", phaseId: agent.definitionId, label: agent.label, parentId,
    ...sectionOf(control, agent.definitionId),
    disposition: agent.disposition, ...(agent.reason === undefined ? {} : { reason: agent.reason }),
    ...(round === undefined ? {} : { round }),
  };
  return [phase, { ...agent, parentId: id }];
}

/** Project committed control into its complete operational hierarchy.
 * This function writes no facts. */
export function workflowTree(control: CommittedWorkflowControl): WorkflowTree {
  const { graph } = control;
  const running = control.attempts.find(({ state }) => state._tag === "running");
  const open = control.status === "ready" || control.status === "executing" || control.status === "paused";
  const current = running ?? (open ? readyAttempt(control) : undefined);
  const nodes = graph.nodes.toSorted((a, b) => a.order - b.order);
  const attemptsByNode = Map.groupBy(control.attempts, ({ logicalNodeId }) => logicalNodeId);
  const attemptsOf = (id: string): readonly Attempt[] => attemptsByNode.get(id) ?? [];
  const currentAttempt = (id: string): Attempt | undefined => {
    const attempts = attemptsOf(id);
    return attempts.find(({ state }) => state._tag === "running") ?? attempts.at(-1);
  };
  const dispositions = new Map(nodes.map((node) => [node.id, treeDisposition(node, attemptsOf(node.id))]));
  const parentOf = new Map(nodes.map((node) => [node.id, node.ownership._tag === "workflow" ? null : node.ownership.parentNodeId]));
  // The tree shows the current run of each list and repeat; the nodes of
  // their earlier runs are history that it leaves out.
  const superseded = rerunSupersededIds(graph);
  const owned = Map.groupBy(nodes.filter(({ id }) => !superseded.has(id)), ({ id }) => parentOf.get(id) ?? null);
  const leafReasons = new Map<string, string>();
  for (const node of nodes) {
    const failed = currentAttempt(node.id)?.state;
    if (isContainerNode(node) || failed?._tag !== "failed") continue;
    for (let owner = parentOf.get(node.id); owner; owner = parentOf.get(owner)) {
      if (!leafReasons.has(owner)) leafReasons.set(owner, failed.reason);
    }
  }
  /** A phase or a list whose `if` has not decided reads as conditional. */
  const containerDisposition = (node: LogicalNode): WorkflowTreeDisposition => {
    const own = dispositions.get(node.id) ?? "pending";
    return own === "pending" && "condition" in node && node.condition !== null && canRun(control, node, undefined) ? "conditional" : own;
  };
  const reasonOf = (node: LogicalNode) => {
    const reason = treeReason(node, leafReasons);
    return reason === undefined ? {} : { reason };
  };
  const agentsOf = (owner: LogicalNode): readonly AgentNode[] => (owned.get(owner.id) ?? []).filter((node): node is AgentNode => node.kind === "agent");

  /** The disposition of a list phase that its agents decide. */
  const phaseAgentsDisposition = (agents: readonly WorkflowTreeAgent[]): "completed" | "running" | "conditional" | "pending" => {
    if (agents.length > 0 && agents.every(({ disposition }) => disposition === "completed" || disposition === "failed" || disposition === "skipped")) return "completed";
    if (agents.some(({ disposition }) => disposition === "running" || disposition === "completed" || disposition === "failed")) return "running";
    return agents.length > 0 && agents.every(({ disposition }) => disposition === "conditional") ? "conditional" : "pending";
  };

  const listPhases = (list: Extract<LogicalNode, { kind: "list" }>, parentId: string | null): WorkflowTreeNode[] => {
    const join = treeJoin(control, list, dispositions);
    const expanded = listJoin(graph, list.id) !== undefined;
    const own = expanded || canRun(control, list, undefined) ? containerDisposition(list) : "skipped";
    const items = (owned.get(list.id) ?? []).filter((node): node is Extract<LogicalNode, { kind: "item" }> => node.kind === "item").toSorted((a, b) => a.ordinal - b.ordinal);
    const round = treeRound(control, list);
    return list.phases.flatMap(({ definitionId, name }, place): WorkflowTreeNode[] => {
      const id = `${list.id}:phase:${place + 1}`;
      const agents = items.flatMap((item): WorkflowTreeAgent[] => {
        const node = agentsOf(item)[place];
        if (node === undefined) return [];
        const text = oneLine(typeof item.item === "string" ? item.item : JSON.stringify(item.item));
        return [{ ...treeAgent(control, node, attemptsOf(node.id)), parentId: id, item: { nodeId: item.id, key: item.key, label: item.label, ordinal: item.ordinal, text } }];
      });
      const last = place === list.phases.length - 1;
      const settledByList = !expanded || own === "skipped" || (last && (own === "completed" || own === "failed"));
      const disposition = settledByList ? own : phaseAgentsDisposition(agents);
      const phase: WorkflowTreePhase = {
        id, kind: "phase", form: "list", phaseId: definitionId, label: name, parentId, disposition,
        ...sectionOf(control, definitionId),
        ...(disposition === "skipped" || disposition === "failed" ? reasonOf(list) : {}),
        ...(round === undefined ? {} : { round }),
        list: { id: list.id, expanded },
        ...(last && join !== undefined ? { join } : {}),
      };
      return [phase, ...agents];
    });
  };

  const nodePhases = (node: LogicalNode, parentId: string | null): WorkflowTreeNode[] => {
    const round = treeRound(control, node);
    switch (node.kind) {
      case "agent":
        return singlePhase(control, treeAgent(control, node, attemptsOf(node.id)), parentId, round);
      case "phase": {
        const join = isJoinNode(node) ? treeJoin(control, node, dispositions) : undefined;
        const disposition = containerDisposition(node);
        const phase: WorkflowTreePhase = {
          id: node.id, kind: "phase", form: "parallel", phaseId: node.phaseId, label: node.name, parentId, disposition,
          ...sectionOf(control, node.phaseId),
          ...(disposition === "failed" || disposition === "skipped" ? reasonOf(node) : {}),
          ...(round === undefined ? {} : { round }),
          ...(join === undefined ? {} : { join }),
        };
        return [phase, ...agentsOf(node).map((agent): WorkflowTreeAgent => ({ ...treeAgent(control, agent, attemptsOf(agent.id)), parentId: node.id }))];
      }
      case "list":
        return listPhases(node, parentId);
      case "repeat": {
        const repeat: WorkflowTreeNode = {
          id: node.id, kind: "repeat", label: node.name, parentId,
          disposition: dispositions.get(node.id) ?? "pending", ...reasonOf(node), loop: repeatLoop(control, node, current, superseded),
        };
        const reached = (owned.get(node.id) ?? []).filter((child) => !leadsToNoCheck(control, node, child));
        return [repeat, ...reached.flatMap((child) => nodePhases(child, node.id)), ...plannedRounds(node)];
      }
      case "item":
        // An item is never in a flow: its list projects its agents.
        return [];
    }
  };

  /** The rounds of a repeat over items that no round has started yet, with
   *  the phases of round 1 under the ids that each round will give them, so
   *  the tree shows every item that the repeat can still reach. A repeat
   *  that reads its items when it opens plans none until then. */
  const plannedRounds = (repeat: RepeatNode): WorkflowTreeNode[] => {
    if (repeat.loop._tag !== "each" || repeat.loop.items === null) return [];
    const rounds = owned.get(repeat.id) ?? [];
    const latest = rounds.reduce((round, candidate) => candidate.ownership._tag === "round" ? Math.max(round, candidate.ownership.round) : round, 0);
    const template = rounds.filter((candidate) => candidate.ownership._tag === "round" && candidate.ownership.round === 1);
    const disposition: WorkflowTreeDisposition = canRun(control, repeat, undefined) ? "pending" : "skipped";
    return repeat.loop.items.slice(latest).flatMap((_, index) => {
      const number = latest + index + 1;
      const round = { number };
      return template.flatMap((node): WorkflowTreeNode[] => {
        const id = toRound(node.id, repeat.id, number);
        const planned = (agent: AgentNode, phaseId: string): WorkflowTreeAgent => ({
          id: toRound(agent.id, repeat.id, number), kind: "agent", definitionId: agent.definitionId, label: agent.name, parentId: phaseId, disposition, attempts: 0,
        });
        switch (node.kind) {
          case "agent": return singlePhase(control, planned(node, ""), repeat.id, round);
          case "phase": {
            const agents = agentsOf(node).map((agent) => planned(agent, id));
            return [{ id, kind: "phase", form: "parallel", phaseId: node.phaseId, label: node.name, parentId: repeat.id, disposition, round }, ...agents];
          }
          case "list":
            return node.phases.map(({ definitionId, name }, place): WorkflowTreeNode => ({
              id: `${id}:phase:${place + 1}`, kind: "phase", form: "list", phaseId: definitionId, label: name, parentId: repeat.id, disposition, round,
              list: { id, expanded: false },
            }));
          default: return [];
        }
      });
    });
  };

  const projected = (owned.get(null) ?? []).flatMap((node) => nodePhases(node, null));
  const currentAgentNodeId = current === undefined ? undefined : projected.find((node) => node.kind === "agent" && node.currentAttemptId === current.id)?.id;
  return { nodes: projected, ...(currentAgentNodeId === undefined ? {} : { currentAgentNodeId }) };
}
