import { Schema } from "effect";
import { isRecord } from "../../infra/guards/record.js";
import type { FieldMap } from "../output-contract/grammar.js";
import { collectOutput, collectV1 } from "./collect.js";
import { byKey, compareCodeUnits, defineReducer, requiredFieldIssue, type JoinContracts, type JoinSelection, type ReducerInput, type ReducerOutput } from "./reducer.js";

const GroupParamsSchema = Schema.Struct({
  by: Schema.NonEmptyString,
  where: Schema.NonEmptyString,
  equals: Schema.Union([Schema.String, Schema.Finite]),
});
type GroupParams = typeof GroupParamsSchema.Type;

function checkGroup({ by, where, equals }: GroupParams, { item, joined }: JoinContracts): string | undefined {
  const byIssue = requiredFieldIssue(item.fields.find(({ key }) => key === by), ["string"], `of the ${item.name}`, "item");
  if (byIssue !== undefined) return `by "${by}" ${byIssue}`;
  const outcome = joined.fields.find(({ key }) => key === where);
  const whereIssue = requiredFieldIssue(outcome, ["enum"], `of the ${joined.name}`, "agent");
  if (whereIssue !== undefined) return `where "${where}" ${whereIssue}`;
  if (!outcome?.values?.includes(equals)) return `equals ${JSON.stringify(equals)} is not a declared value of "${where}"`;
  return undefined;
}

function groupOutput(width: number): FieldMap {
  return {
    ...collectOutput(width),
    groups: {
      type: "list",
      max: width,
      unique: "group",
      description: "Each group with a matching result, ordered by group key.",
      of: {
        type: "object",
        fields: {
          group: { type: "string", description: "The group key from the original items." },
          members: { type: "list", min: 1, max: width, of: { type: "string" }, description: "The keys of every matching item of this group, in key order." },
        },
      },
    },
    dropped: {
      type: "list",
      max: width,
      unique: "key",
      description: "Completed items that did not match or whose handoff did not pass its contract, ordered by key.",
      of: { type: "object", fields: { key: { type: "string" }, reason: { type: "string" } } },
    },
  };
}

function foldGroup({ by, where, equals }: GroupParams, input: ReducerInput): ReducerOutput {
  const grouped = new Map<string, string[]>();
  const dropped: { key: string; reason: string }[] = [];
  for (const { key, disposition, content, issues, item } of input.slots.toSorted(byKey)) {
    if (disposition === "failed") continue;
    if (issues !== undefined && issues.length > 0) {
      dropped.push({ key, reason: "handoff did not pass its contract" });
      continue;
    }
    if (content?.[where] !== equals) {
      dropped.push({ key, reason: `"${where}" does not equal ${JSON.stringify(equals)}` });
      continue;
    }
    const group = isRecord(item) ? item[by] : undefined;
    if (typeof group !== "string") throw new TypeError(`Workflow invariant rejected group by "${by}" of agent "${key}"`);
    const members = grouped.get(group);
    if (members === undefined) grouped.set(group, [key]);
    else members.push(key);
  }
  const groups = [...grouped].toSorted(([left], [right]) => compareCodeUnits(left, right)).map(([group, members]) => ({ group, members }));
  return { ...collectV1.reduce({}, input), groups, dropped };
}

const decodeSelection = Schema.decodeUnknownSync(Schema.Struct({
  groups: Schema.Array(Schema.Struct({ members: Schema.Array(Schema.String) })),
  dropped: Schema.Array(Schema.Struct({ key: Schema.String, reason: Schema.String })),
  items: Schema.Array(Schema.Struct({ key: Schema.String, disposition: Schema.Literals(["completed", "failed"]) })),
}));

function groupSelection(output: ReducerOutput): JoinSelection {
  const { groups, dropped, items } = decodeSelection(output);
  return {
    verb: "kept",
    kept: groups.flatMap(({ members }) => members).toSorted(compareCodeUnits).map((key) => ({ key })),
    dropped,
    failed: items.filter(({ disposition }) => disposition === "failed").map(({ key }) => key),
  };
}

/** `group@1`: select accepted matches, group them by an original item field, and retain all handoff references. */
export const groupV1 = defineReducer({
  id: "group",
  version: 1,
  parameters: [
    { name: "by", optional: false, description: "A required string field of the original item that names its group." },
    { name: "where", optional: false, description: "A required enum field of each agent's output that the join checks." },
    { name: "equals", optional: false, description: "The declared enum value that keeps an item whose handoff passed its contract." },
  ],
  params: GroupParamsSchema,
  check: checkGroup,
  output: (_params, _contracts, width) => groupOutput(width),
  reduce: foldGroup,
  itemFields: ({ by }) => [by],
  syntheticReport: ({ where, equals }) => ({ [where]: equals }),
  selection: groupSelection,
});
