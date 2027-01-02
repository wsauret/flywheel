import { Schema } from "effect";
import { isRecord } from "../../infra/guards/record.js";
import type { Field, FieldMap } from "../output-contract/grammar.js";
import { exampleObject } from "../output-contract/instructions.js";
import { compareCodeUnits, defineReducer, fieldNoun, type JoinContracts, type ReducerInput, type ReducerInputSlot } from "./reducer.js";
import { itemFieldIssue, itemKey, itemList, requireItemList, type ItemValue } from "./list-selection.js";
import { isOneOf } from "../../infra/guards/is-one-of.js";

// `latest@1`: one keyed record of every item that a seed list or any round
// of a repeat reported (PI-AGENT-143). Each key holds its newest entry with
// the round and the agent that reported it, and every other entry it
// received in `history`, in round order. Round 1 folds the seed, and each
// later round folds the record of the round before it, so the record is
// cumulative: a reader outside the repeat reads the last round's record
// alone.
//
// Within one round the agent that the round scheduled on a key wins over an
// agent that only mentions the key, then agent-key order and list order. An
// agent that only mentions a key can add a key that the record lacks, but it
// never replaces an entry. An entry from a handoff that the runtime
// delivered after its correction ran out, or a seed item with such a
// handoff, is unverified (PI-AGENT-059): it never hides a verified entry,
// which stays newest with it in history. The scheduled agent of a key
// decides whether the key is answered: a key whose last scheduled agent did
// not finish is unanswered, and a key that no entry holds is open. An item
// that the round skipped after its evaluator stopped the repeat had no
// agent, so it changes nothing.

/** The fields that the record adds to each entry. */
const PROVENANCE = ["round", "branch", "unverified"] as const;
const RECORD_FIELDS = [...PROVENANCE, "unanswered", "history"] as const;

const LatestParamsSchema = Schema.Struct({
  items: Schema.NonEmptyString,
  by: Schema.NonEmptyString,
  seed: Schema.optionalKey(Schema.NonEmptyString),
});
type LatestParams = typeof LatestParamsSchema.Type;

/** Why a seed value of `seed` can fail the record field `record` that the
 *  fold copies it into, or undefined when every such value fits. */
function fitIssue(seed: Field, record: Field, at: string): string | undefined {
  if (seed.type !== record.type) return `declares "${at}" as ${fieldNoun(seed.type)}, but the record declares ${fieldNoun(record.type)}`;
  if (seed.optional === true && record.optional !== true) return `declares "${at}" optional, which the record requires`;
  if (seed.nullable === true && record.nullable !== true) return `declares "${at}" nullable, which the record does not allow`;
  const missing = (seed.values ?? []).find((value) => !(record.values ?? []).includes(value));
  if (record.type === "enum" && missing !== undefined) return `allows ${JSON.stringify(missing)} for "${at}", which the record does not`;
  if (record.max !== undefined && (seed.max === undefined || seed.max > record.max)) return `allows more than ${record.max} items in "${at}"`;
  if (record.min !== undefined && (seed.min ?? 0) < record.min) return `allows fewer than ${record.min} items in "${at}"`;
  if (record.unique !== undefined && seed.unique !== record.unique) return `does not keep the items of "${at}" unique by "${record.unique}"`;
  if (record.of !== undefined && seed.of !== undefined) return fitIssue(seed.of, record.of, `${at}[]`);
  if (record.type === "object") return mapIssue(seed.fields ?? {}, record.fields ?? {}, `${at}.`);
  if (record.type === "variant") {
    if (seed.tag !== record.tag) return `tags "${at}" by "${String(seed.tag)}", but the record by "${String(record.tag)}"`;
    for (const [value, fields] of Object.entries(seed.cases ?? {})) {
      const cases = record.cases ?? {};
      if (!Object.hasOwn(cases, value)) return `allows case ${JSON.stringify(value)} of "${at}", which the record does not`;
      const issue = mapIssue(fields, cases[value] ?? {}, `${at}.`);
      if (issue !== undefined) return issue;
    }
  }
  return undefined;
}

/** Why the fields `seed` of one value can fail the closed fields `record`.
 *  At the top level, a seed may also hold a field that the record adds to
 *  each entry, such as the `branch` of a dedupe entry. */
function mapIssue(seed: FieldMap, record: FieldMap, prefix: string): string | undefined {
  for (const [key, field] of Object.entries(record)) {
    const declared = Object.hasOwn(seed, key) ? seed[key] : undefined;
    if (declared === undefined && field.optional !== true) return `does not declare "${prefix}${key}", which the record requires`;
    const issue = declared === undefined ? undefined : fitIssue(declared, field, `${prefix}${key}`);
    if (issue !== undefined) return issue;
  }
  const extra = Object.keys(seed).find((key) => !Object.hasOwn(record, key) && (prefix !== "" || !isOneOf(RECORD_FIELDS, key)));
  return extra === undefined ? undefined : `declares "${prefix}${extra}", which the record does not`;
}

function checkLatest(params: LatestParams, contracts: JoinContracts): string | undefined {
  const list = itemList(params.items, contracts);
  if (typeof list === "string") return list;
  const issue = itemFieldIssue(list, params.by, ["string"], params.items);
  if (issue !== undefined) return `by "${params.by}" ${issue}`;
  const taken = RECORD_FIELDS.find((field) => Object.hasOwn(list.fields, field));
  if (taken !== undefined) return `items "${params.items}" holds items that declare "${taken}", which the record adds to each entry`;
  const { seed } = contracts;
  if (seed === undefined) return undefined;
  // The record copies each declared item field from a seed item, and the
  // pinned record contract decodes it, so a seed field never allows a value
  // that the record's field refuses, and a seed field that the record does
  // not declare, which the record would drop without a word, is refused.
  const fit = mapIssue(seed.fields, list.fields, "");
  if (fit !== undefined) return `seed "${params.seed}" ${fit}`;
  const key = seed.fields[params.by];
  if (key?.type !== "string" || key.optional === true || key.nullable === true) return `seed "${params.seed}" must hold items with a required string "${params.by}"`;
  return undefined;
}

function latestOutput(params: LatestParams, contracts: JoinContracts, width: number): FieldMap {
  const list = requireItemList(params.items, contracts);
  const rounds = contracts.rounds ?? 1;
  const provenance: FieldMap = {
    round: { type: "number", description: "The round whose agent reported this entry; 0 for the seed." },
    branch: { type: "string", description: "The key of the agent, or of the seed item, that reported this entry." },
    unverified: { type: "boolean", description: "The handoff that reported this entry failed its contract checks, so its evidence is unproven." },
  };
  return {
    round: { type: "number", description: "The round of the repeat that this record is current through." },
    failed: { type: "list", max: width, of: { type: "string" }, description: "The keys of the agents of this round that did not finish, ordered by key." },
    open: { type: "list", max: width * rounds, of: { type: "string" }, description: "The keys that a round scheduled an agent on and that no entry holds, because no agent scheduled on them finished, ordered by key." },
    items: {
      type: "list",
      max: (contracts.seed?.max ?? 0) + width * list.max * rounds,
      unique: params.by,
      description: `One entry per "${params.by}" that the seed or any round reported, ordered by key: the newest entry, with every other entry in history.`,
      of: {
        type: "object",
        fields: {
          ...list.fields,
          ...provenance,
          unanswered: { type: "boolean", description: "The last agent scheduled on this key did not finish, so the entry is open." },
          history: {
            type: "list",
            max: rounds,
            description: "Every other entry of this key, in round order.",
            of: { type: "object", fields: { ...list.fields, ...provenance } },
          },
        },
      },
    },
  };
}

/** One entry of the record: the item fields with `round`, `branch`, and
 *  `unverified`. */
type Entry = ItemValue;
interface Ledger { readonly entry: Entry; readonly history: readonly Entry[]; readonly unanswered: boolean }

const EntrySchema = Schema.Record(Schema.String, Schema.Json);
const decodeItem = Schema.decodeUnknownSync(EntrySchema);
const decodeRecord = Schema.decodeUnknownSync(Schema.Struct({
  open: Schema.Array(Schema.String),
  items: Schema.Array(Schema.StructWithRest(Schema.Struct({ history: Schema.Array(EntrySchema), unanswered: Schema.Boolean }), [EntrySchema])),
}));

/** The item fields of `item` that the items list declares. */
function itemFields(item: ItemValue, declared: FieldMap): ItemValue {
  return Object.fromEntries(Object.entries(item).filter(([key]) => Object.hasOwn(declared, key)));
}

/** Entries in round order; entries of one round keep their order. */
function inRoundOrder(entries: readonly Entry[]): Entry[] {
  return entries.toSorted((left, right) => Number(left["round"]) - Number(right["round"]));
}

/** The record that this round starts from: the record of the round before,
 *  or the seed for the first fold, with its open keys. */
interface StartingRecord { readonly ledger: Map<string, Ledger>; readonly open: Set<string> }

function startingLedger(params: LatestParams, input: ReducerInput, declared: FieldMap): StartingRecord {
  const ledger = new Map<string, Ledger>();
  const previous = input.earlierRounds.at(-1);
  if (previous !== undefined) {
    const record = decodeRecord(previous.output);
    for (const { history, unanswered, ...entry } of record.items) {
      const key = itemKey(entry, params.by);
      if (key !== null) ledger.set(key, { entry, history, unanswered });
    }
    return { ledger, open: new Set(record.open) };
  }
  for (const { item, unverified } of input.seed ?? []) {
    if (!isRecord(item)) continue;
    const value = decodeItem(item);
    const key = itemKey(value, params.by);
    const branch = value["branch"];
    if (key !== null && !ledger.has(key)) {
      ledger.set(key, { entry: { ...itemFields(value, declared), round: 0, branch: typeof branch === "string" ? branch : key, unverified }, history: [], unanswered: false });
    }
  }
  return { ledger, open: new Set() };
}

/** One reported item of this round, with the agent that reported it and
 *  whether that agent was scheduled on the item's key. */
interface Report {
  readonly key: string;
  readonly entry: Entry;
  readonly scheduled: boolean;
}

/** Every item that this round's completed agents reported: scheduled
 *  reports first, then agent-key order and list order. */
function roundReports(params: LatestParams, slots: readonly ReducerInputSlot[], round: number, declared: FieldMap): readonly Report[] {
  const reports: (Report & { readonly position: number })[] = [];
  for (const slot of slots.toSorted((left, right) => compareCodeUnits(left.key, right.key))) {
    const list: unknown = slot.disposition === "completed" ? slot.content?.[params.items] : undefined;
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const value = isRecord(item) ? decodeItem(item) : null;
      const key = value === null ? null : itemKey(value, params.by);
      if (value === null || key === null) continue;
      const entry = { ...itemFields(value, declared), round, branch: slot.key, unverified: slot.issues !== undefined };
      reports.push({ key, entry, scheduled: key === slot.key, position: reports.length });
    }
  }
  return reports.toSorted((left, right) => Number(right.scheduled) - Number(left.scheduled) || left.position - right.position);
}

function foldLatest(params: LatestParams, input: ReducerInput) {
  const declared = itemsOf(input.contract);
  const { ledger, open } = startingLedger(params, input, declared);
  const scheduled = input.slots.filter((slot) => slot.skipped !== true);
  const written = new Set<string>();
  for (const { key, entry, scheduled: own } of roundReports(params, scheduled, input.round, declared)) {
    const earlier = ledger.get(key);
    if (written.has(key) || (earlier !== undefined && !own)) continue;
    written.add(key);
    if (earlier === undefined) ledger.set(key, { entry, history: [], unanswered: false });
    else if (entry["unverified"] === true && earlier.entry["unverified"] !== true) ledger.set(key, { ...earlier, history: inRoundOrder([...earlier.history, entry]) });
    else ledger.set(key, { ...earlier, entry, history: inRoundOrder([...earlier.history, earlier.entry]) });
  }
  // The agent scheduled on a key decides whether the key is answered,
  // whichever report wrote its entry.
  for (const slot of scheduled) {
    const failed = slot.disposition === "failed";
    const held = ledger.get(slot.key);
    if (held !== undefined) ledger.set(slot.key, { ...held, unanswered: failed });
    else if (failed) open.add(slot.key);
    else open.delete(slot.key);
  }
  return {
    round: input.round,
    failed: scheduled.filter(({ disposition }) => disposition === "failed").map(({ key }) => key).toSorted(compareCodeUnits),
    open: [...open].filter((key) => !ledger.has(key)).toSorted(compareCodeUnits),
    items: [...ledger.entries()]
      .toSorted(([left], [right]) => compareCodeUnits(left, right))
      .map(([, { entry, history, unanswered }]) => ({ ...entry, unanswered, history })),
  };
}

/** The item fields of the record that the pinned contract declares. */
function itemsOf(contract: FieldMap): FieldMap {
  const { round: _round, branch: _branch, unverified: _unverified, unanswered: _unanswered, history: _history, ...fields } = contract["items"]?.of?.fields ?? {};
  return fields;
}

export const latestV1 = defineReducer({
  id: "latest",
  version: 1,
  parameters: [
    { name: "items", optional: false, description: "A list field of each agent's output whose entries the record keys." },
    { name: "by", optional: false, description: "The required string field of each entry that is its key. The agent scheduled on a key replaces its entry; another agent can only add a new key." },
    { name: "seed", optional: true, description: "A `<phase>.<field>` list of an earlier phase outside the repeat, whose items the first fold starts from." },
  ],
  params: LatestParamsSchema,
  cumulative: true,
  seedList: (params) => params.seed,
  check: checkLatest,
  countedLists: (params) => [params.items],
  output: latestOutput,
  reduce: foldLatest,
  syntheticReport: (params, contract, count) => ({
    [params.items]: Array.from({ length: count }, (_, index) => ({ ...exampleObject(itemsOf(contract), true), [params.by]: `synthetic-${index + 1}` })),
  }),
});
