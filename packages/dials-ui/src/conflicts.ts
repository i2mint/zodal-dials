/**
 * The conflict list: what a screen shows when two peers (`combine`) disagree, and what it does with
 * the answers. Headless and pure: the app keeps one plain object of choices wherever it keeps state,
 * `toConflictList(result, choices)` turns it into rows, groups and a none / some / all state per side,
 * `takeSide` answers for one row, a group or everything, and `applyConflicts` gives the final value.
 *
 * Two rules, as in zodal-groups' bulk edits: an open conflict blocks Apply (`canApply`, and
 * `applyConflicts` throws), and what cannot be chosen is known before the click (`refused`). Both ask
 * `resolveConflicts`, so the list never calls settled what applying would refuse.
 */

import { isSecretRef, resolveConflicts } from '@zodal/dials-core';
import type { CombineConflict, CombineResult, ConflictChoice, SettingKey, SettingValue } from '@zodal/dials-core';
import { humanizeFieldName } from '@zodal/core';
import { formatValue, optionLabel } from './display.js';
import type { LeafFieldConfig } from './leaves.js';
import type { SettingFieldConfig } from './types.js';

export type ConflictSide = 'a' | 'b';

/** How many of the rows take a side: none of them, some, or all. */
export type SideState = 'none' | 'some' | 'all';

/** The answers so far, by row id (`conflictId`). Plain data: keep it in any state library. */
export type ConflictChoices = Readonly<Record<string, ConflictChoice>>;

/** One side of a row. */
export interface ConflictSideView {
  /** The side's name, from `combine`'s `sources`. */
  source: string;
  /** Its value, as text. A secret reads as its mask when `combine` was given `sensitivityFor`. */
  text: string;
  /** Why this side cannot be taken, if it cannot. Written for a developer. */
  refused?: string;
}

/** One disagreement to settle. */
export interface ConflictRow {
  id: string;
  /** The conflict `combine` returned: hand over this very object, not a copy (see its `masked`). */
  conflict: CombineConflict;
  label: string;
  a: ConflictSideView;
  b: ConflictSideView;
  /** The side taken, `'value'` for a value of its own, or `undefined` while the row is open. */
  choice: ConflictSide | 'value' | undefined;
  /** The answer as text (once there is one). */
  chosen?: string;
  /** Why the answer given is not taken: the row stays open. Written for a developer. */
  refused?: string;
}

/** What is settled in a set of rows. */
export interface ConflictProgress {
  rows: ConflictRow[];
  /** For each side, how many rows take it: what a "take all from …" control shows. */
  state: Record<ConflictSide, SideState>;
  /** How many rows are still open. */
  open: number;
}

/** The conflicts of one top-level setting. */
export interface ConflictGroup extends ConflictProgress {
  key: SettingKey;
  label: string;
}

export interface ConflictList extends ConflictProgress {
  groups: ConflictGroup[];
  /** Nothing is open: `applyConflicts` will answer. */
  canApply: boolean;
}

export interface ConflictListOptions {
  /** Field configs for labels, units and option names: `describeSettings(dials)`, and `describeLeaves` for nested ones. */
  fields?: ReadonlyArray<SettingFieldConfig | LeafFieldConfig>;
  /** A value as text, instead of the default; `undefined` leaves it to the default. Not asked for a `SecretRef`. */
  format?: (value: SettingValue, conflict: CombineConflict) => string | undefined;
  /** What a side with no value reads as. Default `'not set'`. */
  notSet?: string;
}

/** The id of a conflict in `ConflictChoices`: its path, unambiguous also when a key has a dot. */
export const conflictId = (conflict: Pick<CombineConflict, 'path'>): string => JSON.stringify(conflict.path);

const answerFor = (choices: ConflictChoices, conflict: CombineConflict): ConflictChoice => {
  const id = conflictId(conflict);
  return Object.hasOwn(choices, id) ? choices[id] : undefined;
};

/** Why `resolveConflicts` would refuse this answer, or `undefined` when it takes it. */
function refusalOf(conflict: CombineConflict, choice: ConflictChoice): string | undefined {
  try {
    resolveConflicts({ value: {}, conflicts: [conflict] }, () => choice);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** The rows, groups and progress to show for a `combine` result and the answers given so far. Answers to anything else are ignored. */
export function toConflictList(result: Pick<CombineResult, 'conflicts'>, choices: ConflictChoices = {}, options: ConflictListOptions = {}): ConflictList {
  const rows = result.conflicts.map((conflict) => toRow(conflict, answerFor(choices, conflict), options));
  const byKey = new Map<SettingKey, ConflictRow[]>();
  for (const row of rows) {
    const key = row.conflict.path[0]!;
    byKey.set(key, [...(byKey.get(key) ?? []), row]);
  }
  const groups = [...byKey].map(([key, own]) => ({ key, label: labelOf([key], options.fields), ...progressOf(own) }));
  const all = progressOf(rows);
  return { ...all, groups, canApply: all.open === 0 };
}

function progressOf(rows: ConflictRow[]): ConflictProgress {
  const state = (side: ConflictSide): SideState => {
    const count = rows.filter((row) => row.choice === side).length;
    return count === 0 ? 'none' : count === rows.length ? 'all' : 'some';
  };
  return { rows, state: { a: state('a'), b: state('b') }, open: rows.filter((row) => row.choice === undefined).length };
}

function toRow(conflict: CombineConflict, answer: ConflictChoice, options: ConflictListOptions): ConflictRow {
  const field = fieldAt(conflict.path, options.fields);
  const text = textsOf(conflict, field, options);
  const side = (name: ConflictSide): ConflictSideView => {
    const refused = refusalOf(conflict, name);
    return { source: conflict.sources[name === 'a' ? 0 : 1], text: text(conflict[name]), ...(refused === undefined ? {} : { refused }) };
  };
  const [a, b] = [side('a'), side('b')];
  const row: ConflictRow = { id: conflictId(conflict), conflict, label: labelOf(conflict.path, options.fields), a, b, choice: undefined };
  if (answer === undefined) return row;
  const refused = refusalOf(conflict, answer);
  if (refused !== undefined) return { ...row, refused };
  if (typeof answer === 'object') return { ...row, choice: 'value', chosen: text(answer.value) };
  const taken = answer === 'a' || answer === conflict.sources[0] ? 'a' : 'b';
  return { ...row, choice: taken, chosen: { a, b }[taken].text };
}

/** `choices` with `side` taken for every one of `rows` that can take it; `undefined` opens them again. */
export function takeSide(choices: ConflictChoices, rows: readonly ConflictRow[], side: ConflictSide | undefined): ConflictChoices {
  const next: Record<string, ConflictChoice> = { ...choices };
  for (const row of rows) {
    if (side === undefined) delete next[row.id];
    else if (row[side].refused === undefined) next[row.id] = side;
  }
  return next;
}

/** The value to apply, every conflict settled. Throws, naming them, while any is open; and where `resolveConflicts` refuses an answer. */
export function applyConflicts(result: CombineResult, choices: ConflictChoices): CombineResult['value'] {
  const { value, conflicts } = resolveConflicts(result, (conflict) => answerFor(choices, conflict));
  if (conflicts.length > 0) throw new Error(`applyConflicts: still open: ${conflicts.map((c) => `'${c.key}'`).join(', ')}`);
  return value;
}

// ── labels and text ─────────────────────────────────────────────────────────

const segmentsOf = (field: SettingFieldConfig | LeafFieldConfig): readonly string[] => ('segments' in field ? field.segments : [field.key]);

const fieldAt = (path: readonly string[], fields: ConflictListOptions['fields'] = []): SettingFieldConfig | undefined =>
  fields.find((field) => {
    const at = segmentsOf(field);
    return at.length === path.length && at.every((key, i) => key === path[i]);
  });

/** The label of the setting and of each step below it: `Layout › Width`. */
const labelOf = (path: readonly string[], fields: ConflictListOptions['fields']): string =>
  path.map((key, i) => fieldAt(path.slice(0, i + 1), fields)?.label ?? humanizeFieldName(key)).join(' › ');

/** How a value of this conflict reads. Two values that would read the same are written out in full, since they differ. */
function textsOf(conflict: CombineConflict, field: SettingFieldConfig | undefined, options: ConflictListOptions): (value: SettingValue) => string {
  const read = (value: SettingValue): string => {
    if (isSecretRef(value)) return value.masked;
    const own = options.format?.(value, conflict);
    if (own !== undefined) return own;
    if (value === undefined) return options.notSet ?? 'not set';
    if (field && typeof value === 'string' && field.enumLabels) return optionLabel(field, value);
    if (field && typeof value === 'number') return formatValue(field, value);
    return typeof value === 'string' && value !== '' ? value : inFull(value);
  };
  const same = !conflict.masked && !options.format && read(conflict.a) === read(conflict.b);
  return same ? (value) => (value === undefined || isSecretRef(value) ? read(value) : inFull(value)) : read;
}

/** A value written out: JSON, with a `SecretRef` as its mask, and plain text for what JSON has no form for. */
function inFull(value: SettingValue): string {
  try {
    const json = JSON.stringify(value, (_key, v: unknown) => (isSecretRef(v) ? v.masked : typeof v === 'bigint' ? `${v}n` : v));
    return json ?? String(value);
  } catch {
    return String(value);
  }
}
