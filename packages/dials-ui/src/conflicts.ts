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

import { concealSecrets, isSecretRef, makeSecretRef, resolveConflicts } from '@zodal/dials-core';
import type { CombineConflict, CombineResult, ConflictChoice, Sensitivity, SettingKey, SettingValue } from '@zodal/dials-core';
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
  /**
   * Its value, as text. A secret reads as its mask: one `combine` masked (`sensitivityFor`), and one
   * at, above or below which `fields` has a secret setting, by its key, or the list's own `sensitivityFor` finds one.
   * Without any of them it is not known to be one.
   */
  text: string;
  /** Why this side cannot be taken, if it cannot. Written for a developer. */
  refused?: string;
}

/** One disagreement to settle. */
export interface ConflictRow {
  id: string;
  /**
   * The conflict `combine` returned: hand over this very object, not a copy (see its `masked`).
   * Its values are as `combine` gave them: in plain, for a secret, without `sensitivityFor`.
   */
  conflict: CombineConflict;
  label: string;
  a: ConflictSideView;
  b: ConflictSideView;
  /** The side taken, `'value'` for a value of its own, or `undefined` while the row is open. */
  choice: ConflictSide | 'value' | undefined;
  /** The answer as text (once there is one). A value typed for a secret reads as its mask. */
  chosen?: string;
  /** Why the answer given is not taken: the row stays open. Written for a developer. */
  refused?: string;
}

/** What is settled in a set of rows. */
export interface ConflictProgress {
  rows: ConflictRow[];
  /** For each side, how many of all the rows take it. A "take all from …" control shows `takeAllControl`, which differs when a row cannot take a side. */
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
  /**
   * How sensitive a setting is, by its dotted key: pass `dials.sensitivityFor`, as to `combine`. It also judges a key no
   * field names (an `apiKey` in a `z.any()` setting). What it or `fields` calls secret is masked,
   * and so is a value that is no plain data (a `Map`, a `File`): what is in it cannot be told.
   */
  sensitivityFor?: (key: SettingKey) => Sensitivity;
  /** A value as text, instead of the default; `undefined` leaves it to the default. What is masked in the list is masked for it, in the value and in the conflict; it is not asked for a `SecretRef` alone. */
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
    // Only what `resolveConflicts` says itself: an error from inside the value (a getter that throws) may carry a secret.
    const said = error instanceof Error ? error.message : '';
    return said.startsWith('resolveConflicts: ') ? said : 'this value cannot be read';
  }
}

/** The rows, groups and progress to show for a `combine` result and the answers given so far. Answers to anything else are ignored. */
export function toConflictList(result: Pick<CombineResult, 'conflicts'>, choices: ConflictChoices = {}, options: ConflictListOptions = {}): ConflictList {
  const sensitivityFor = sensitivityFrom(options);
  const rows = result.conflicts.map((conflict) => toRow(conflict, answerFor(choices, conflict), options, sensitivityFor));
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

function toRow(conflict: CombineConflict, answer: ConflictChoice, options: ConflictListOptions, sensitivityFor: ReturnType<typeof sensitivityFrom>): ConflictRow {
  const { path } = conflict;
  const conceal = (value: SettingValue, by = sensitivityFor): SettingValue => {
    try {
      return by ? concealSecrets(value, by, { path }) : value;
    } catch {
      return makeSecretRef(conflict.key, true); // it cannot be read, so not what is in it either
    }
  };
  const shown = { ...conflict, a: conceal(conflict.a), b: conceal(conflict.b) };
  const refused = answer === undefined ? undefined : refusalOf(conflict, answer);
  const typed = typeof answer === 'object' && refused === undefined;
  const values = [shown.a, shown.b];
  // A `SecretRef` on a side says that a secret goes here, not which part of an object is one: a value typed for it is hidden whole.
  const secretHere = conflict.masked || isSecretRef(conflict.a) || isSecretRef(conflict.b);
  if (typed) values.push(conceal(answer.value, secretHere ? () => 'secret' : sensitivityFor));
  const [aText, bText, typedText] = textsOf(values, shown, fieldAt(path, options.fields), options);

  const side = (name: ConflictSide, source: string, text: string): ConflictSideView => {
    const no = refusalOf(conflict, name);
    return { source, text, ...(no === undefined ? {} : { refused: no }) };
  };
  const [a, b] = [side('a', conflict.sources[0], aText!), side('b', conflict.sources[1], bText!)];
  const row: ConflictRow = { id: conflictId(conflict), conflict, label: labelOf(path, options.fields), a, b, choice: undefined };
  if (answer === undefined) return row;
  if (refused !== undefined) return { ...row, refused };
  if (typed) return { ...row, choice: 'value', chosen: typedText! };
  const taken = answer === 'a' || answer === conflict.sources[0] ? 'a' : 'b';
  return { ...row, choice: taken, chosen: { a, b }[taken].text };
}

/** What a "take all from …" control shows, and what a press on it hands to `takeSide`. */
export interface TakeAllControl {
  /** How many of the rows that can take the side do (`ConflictProgress.state` counts all the rows). */
  state: SideState;
  /** No row can take the side. */
  disabled: boolean;
  /** `takeSide(choices, rows, side)`. Once all that can have taken it, this opens those rows again, and no other. */
  rows: readonly ConflictRow[];
  side: ConflictSide | undefined;
}

export function takeAllControl(rows: readonly ConflictRow[], side: ConflictSide): TakeAllControl {
  const able = rows.filter((row) => row[side].refused === undefined);
  const { state } = progressOf(able);
  const all = state[side] === 'all';
  return { state: state[side], disabled: able.length === 0, rows: all ? able : rows, side: all ? undefined : side };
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

/**
 * How the values of one row read. When two that differ would read the same, all are written out in full.
 * `conflict` is the one `format` is given: its secrets concealed, as in `values`.
 */
function textsOf(values: readonly SettingValue[], conflict: CombineConflict, field: SettingFieldConfig | undefined, options: ConflictListOptions): string[] {
  const plain = (value: SettingValue): string => {
    if (value === undefined) return options.notSet ?? 'not set';
    if (field?.enumLabels && typeof value === 'string') return optionLabel(field, value);
    if (field && typeof value === 'number') return formatValue(field, value);
    return typeof value === 'string' && value !== '' ? value : inFull(value);
  };
  const read = values.map((value) => {
    const own = isSecretRef(value) ? value.masked : options.format?.(value, conflict);
    return own === undefined ? { text: plain(value), full: value === undefined ? undefined : inFull(value) } : { text: own, own: true };
  });
  const alike = read.some((x, i) => read.some((y, j) => j < i && !x.own && !y.own && x.text === y.text && x.full !== y.full));
  return read.map(({ text, full }) => (alike ? (full ?? text) : text));
}

/** The numbers in an `ArrayBuffer`, a typed array or a `DataView` (its bytes), or `undefined` for anything else. */
function numbersIn(value: object): string | undefined {
  if (ArrayBuffer.isView(value)) return value instanceof DataView ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength).join() : (value as Uint8Array).join();
  return /^\[object (Shared)?ArrayBuffer\]$/.test(Object.prototype.toString.call(value)) ? new Uint8Array(value as ArrayBuffer).join() : undefined;
}

/** What tells one `File` or `Blob` from another without reading it, or `undefined` for anything else. */
function fileFacts(value: object): Record<string, unknown> | undefined {
  if (typeof Blob === 'undefined' || !(value instanceof Blob)) return undefined;
  const { name, size, type, lastModified } = value as Blob & Partial<File>;
  return { ...(name === undefined ? {} : { name }), size, type, ...(lastModified === undefined ? {} : { lastModified }) };
}

/** A value written out: as JSON, plus the forms JSON has none for (`NaN`, `undefined`, `1n`, a date, a `Map`, a `File`, bytes), and a `SecretRef` as its mask. */
function inFull(value: unknown, inside: readonly unknown[] = []): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'bigint') return `${value}n`;
  try {
    if (typeof value !== 'object' || value === null) return String(value);
    if (isSecretRef(value)) return value.masked;
    if (inside.includes(value)) return '…'; // it holds itself
    const write = (v: unknown): string => inFull(v, [...inside, value]);
    const named = (body: string): string => `${(value.constructor as { name?: string } | undefined)?.name ?? 'Object'} ${body}`;
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
    if (Array.isArray(value)) return `[${value.map(write).join(',')}]`;
    if (value instanceof Map) return named(`{${[...value].map(([k, v]) => `${write(k)} => ${write(v)}`).join(',')}}`);
    if (value instanceof Set) return named(`{${[...value].map(write).join(',')}}`);
    const numbers = numbersIn(value);
    if (numbers !== undefined) return named(`[${numbers}]`);
    const body = `{${Object.entries({ ...fileFacts(value), ...value }).map(([k, v]) => `${JSON.stringify(k)}:${write(v)}`).join(',')}}`;
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto === null || proto === Object.prototype) return body;
    const own = String(value); // a `URL`, a `RegExp`: it says what it is
    return own.startsWith('[object ') ? named(body) : own;
  } catch {
    return 'unreadable value';
  }
}

// ── secrets ─────────────────────────────────────────────────────────────────

/** What the options call secret: the field configs, by exact key, and their own `sensitivityFor`; `undefined` when neither says anything. */
function sensitivityFrom(options: ConflictListOptions): ((key: SettingKey) => Sensitivity) | undefined {
  const { fields = [] } = options;
  const secret = new Set(fields.filter((field) => field.sensitivity === 'secret').map((field) => segmentsOf(field).join('.')));
  if (secret.size === 0 && !options.sensitivityFor) return undefined;
  return (key) => (secret.has(key) ? 'secret' : (options.sensitivityFor?.(key) ?? 'public'));
}
