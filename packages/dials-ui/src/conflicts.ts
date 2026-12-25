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

import { concealSecrets, isSecretRef, isUnset, makeSecretRef, resolveConflicts } from '@zodal/dials-core';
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
   * and so is a value that is no plain data (a `Map`, a `File`): what is in it cannot be told. An error it throws is let through.
   */
  sensitivityFor?: (key: SettingKey) => Sensitivity;
  /** A value as text, instead of the default; `undefined` leaves it to the default. What is masked in the list is masked for it, in the value and in the conflict; it is not asked for a `SecretRef` alone. */
  format?: (value: SettingValue, conflict: CombineConflict) => string | undefined;
  /** What a side with no value, or that resets the setting (`UNSET`), reads as. Default `'not set'`. */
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
    const said = messageOf(error);
    return said.startsWith('resolveConflicts: ') ? said : 'this value cannot be read';
  }
}

/** The message of anything thrown; empty when it has none that is a text, or that can be read. */
function messageOf(error: unknown): string {
  try {
    const said: unknown = error instanceof Error ? error.message : '';
    return typeof said === 'string' ? said : '';
  } catch {
    return '';
  }
}

/** The rows, groups and progress to show for a `combine` result and the answers given so far. Answers to anything else are ignored. */
export function toConflictList(result: Pick<CombineResult, 'conflicts'>, choices: ConflictChoices = {}, options: ConflictListOptions = {}): ConflictList {
  const sensitivityFor = sensitivityFrom(options);
  const labelOf = labelsFor(result.conflicts.map(({ path }) => path), options.fields);
  const rows = result.conflicts.map((conflict) => toRow(conflict, answerFor(choices, conflict), options, sensitivityFor, labelOf));
  const byKey = new Map<SettingKey, ConflictRow[]>();
  for (const row of rows) {
    const key = row.conflict.path[0]!;
    byKey.set(key, [...(byKey.get(key) ?? []), row]);
  }
  const groups = [...byKey].map(([key, own]) => ({ key, label: labelOf([key]), ...progressOf(own) }));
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

function toRow(conflict: CombineConflict, answer: ConflictChoice, options: ConflictListOptions, sensitivityFor: ReturnType<typeof sensitivityFrom>, labelOf: ReturnType<typeof labelsFor>): ConflictRow {
  const { path } = conflict;
  const conceal = (value: SettingValue, by = sensitivityFor): SettingValue => {
    if (!by) return value;
    let failed: { error: unknown } | undefined;
    const judge = (key: SettingKey): Sensitivity => {
      try {
        return by(key);
      } catch (error) {
        failed = { error };
        throw error;
      }
    };
    try {
      return concealSecrets(value, judge, { path });
    } catch {
      if (failed) throw failed.error; // the app's `sensitivityFor` itself: every row would read as a secret, and nothing say why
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
  const row: ConflictRow = { id: conflictId(conflict), conflict, label: labelOf(path), a, b, choice: undefined };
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

/**
 * How each of these paths is labelled: the setting and each step below it, `Layout › Width`. Keys side by side whose names
 * read the same (`eu-1` and `eu_1`) are shown as they are.
 */
function labelsFor(paths: readonly (readonly string[])[], fields: ConflictListOptions['fields']): (path: readonly string[]) => string {
  const stepAt = (path: readonly string[], i: number): string => fieldAt(path.slice(0, i + 1), fields)?.label ?? humanizeFieldName(path[i]!);
  const placeOf = (path: readonly string[], i: number): string => JSON.stringify([...path.slice(0, i), stepAt(path, i)]);
  /** The keys that have a label, at each place. */
  const keysAt = new Map<string, Set<string>>();
  for (const path of paths) {
    path.forEach((key, i) => {
      const place = placeOf(path, i);
      keysAt.set(place, (keysAt.get(place) ?? new Set()).add(key));
    });
  }
  return (path) =>
    path
      .map((key, i) => {
        const label = stepAt(path, i);
        const isShared = (keysAt.get(placeOf(path, i))?.size ?? 0) > 1;
        return isShared && label === humanizeFieldName(key) ? key : label; // a label of the app's own stays
      })
      .join(' › ');
}

/**
 * How the values of one row read. When two that differ would read the same, all are written out in full.
 * `conflict` is the one `format` is given: its secrets concealed, as in `values`.
 */
function textsOf(values: readonly SettingValue[], conflict: CombineConflict, field: SettingFieldConfig | undefined, options: ConflictListOptions): string[] {
  const isNone = (value: SettingValue): boolean => value === undefined || isUnset(value);
  const plain = (value: SettingValue): string => {
    if (isNone(value)) return options.notSet ?? 'not set';
    if (field?.enumLabels && typeof value === 'string') return optionLabel(field, value);
    if (field && typeof value === 'number') return formatValue(field, value);
    return typeof value === 'string' && value !== '' ? value : inFull(value);
  };
  const read = values.map((value) => {
    const own = isSecretRef(value) ? value.masked : options.format?.(value, conflict);
    return own === undefined ? { text: plain(value), full: isNone(value) ? undefined : inFull(value) } : { text: own, own: true };
  });
  const alike = read.some((x, i) => read.some((y, j) => j < i && !x.own && !y.own && x.text === y.text && x.full !== y.full));
  return read.map(({ text, full }) => (alike ? (full ?? text) : text));
}

/** The most numbers of an array of bytes that are written out. */
const MAX_NUMBERS = 1000;
/** How many are when there are more. */
const FIRST_NUMBERS = 16;

/**
 * The numbers in an `ArrayBuffer`, a typed array or a `DataView` (its bytes), or `undefined` for anything else.
 * Of many, the first, how many there are, and a checksum of all: two that differ almost always read differently (it has 32 bits).
 */
function numbersIn(value: object): string | undefined {
  const isView = ArrayBuffer.isView(value);
  if (!isView && !/^\[object (Shared)?ArrayBuffer\]$/.test(Object.prototype.toString.call(value))) return undefined;
  const bytes = isView ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : new Uint8Array(value as ArrayBuffer);
  const numbers = isView && !(value instanceof DataView) ? (value as Uint8Array) : bytes;
  if (numbers.length <= MAX_NUMBERS) return numbers.join();
  return `${numbers.subarray(0, FIRST_NUMBERS).join()},… ${numbers.length} in all, checksum ${checksumOf(bytes)}`;
}

/** FNV-1a, 32 bits. */
function checksumOf(bytes: Uint8Array): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) hash = Math.imul(hash ^ bytes[i]!, 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** What tells one `File` or `Blob` from another without reading it, or `undefined` for anything else. */
function fileFacts(value: object): Record<string, unknown> | undefined {
  if (typeof Blob === 'undefined' || !(value instanceof Blob)) return undefined;
  const { name, size, type, lastModified } = value as Blob & Partial<File>;
  return { ...(name === undefined ? {} : { name }), size, type, ...(lastModified === undefined ? {} : { lastModified }) };
}

/**
 * A value written out: as JSON, plus the forms JSON has none for (`NaN`, `undefined`, `1n`, a date, a `Map`, a `File`, bytes),
 * and a `SecretRef` as its mask. What it holds that leads back into itself is written once,
 * then `…`, with a number when it is not the whole value: `…3` is the third object or list written.
 */
function inFull(root: unknown): string {
  const inside = new Set<unknown>();
  /** Which object or list this is, in the order they are written. */
  const numbered = new Map<unknown, number>();
  let count = 0;
  // Once per way to reach it has no practical end where many lead to each other.
  const looped = new Set<unknown>();
  let loops = 0;
  const write = (value: unknown): string => {
    if (typeof value === 'string') return JSON.stringify(value);
    if (typeof value === 'bigint') return `${value}n`;
    const before = loops;
    try {
      if (typeof value !== 'object' || value === null) return String(value);
      if (isSecretRef(value)) return value.masked;
      if (inside.has(value) || looped.has(value)) {
        loops++;
        const number = numbered.get(value);
        return number === 1 ? '…' : `…${number}`;
      }
      inside.add(value);
      numbered.set(value, ++count);
      const named = (body: string): string => `${(value.constructor as { name?: string } | undefined)?.name ?? 'Object'} ${body}`;
      if (value instanceof Date) return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
      if (Array.isArray(value)) return `[${value.map(write).join(',')}]`;
      if (value instanceof Map) return named(`{${[...value].map(([k, v]) => `${write(k)} => ${write(v)}`).join(',')}}`);
      if (value instanceof Set) return named(`{${[...value].map(write).join(',')}}`);
      const numbers = numbersIn(value);
      if (numbers !== undefined) return named(`[${numbers}]`);
      const proto: unknown = Object.getPrototypeOf(value);
      const isPlain = proto === null || proto === Object.prototype;
      const own = isPlain ? undefined : String(value); // a `URL`, a `RegExp`: it says what it is
      if (own !== undefined && !own.startsWith('[object ')) return own; // before what it holds is numbered
      const body = `{${Object.entries({ ...fileFacts(value), ...value }).map(([k, v]) => `${JSON.stringify(k)}:${write(v)}`).join(',')}}`;
      return isPlain ? body : named(body);
    } catch {
      return 'unreadable value';
    } finally {
      if (loops > before) looped.add(value);
      inside.delete(value);
    }
  };
  return write(root);
}

// ── secrets ─────────────────────────────────────────────────────────────────

/** What the options call secret: the field configs, by exact key, and their own `sensitivityFor`; `undefined` when neither says anything. */
function sensitivityFrom(options: ConflictListOptions): ((key: SettingKey) => Sensitivity) | undefined {
  const { fields = [] } = options;
  const secret = new Set(fields.filter((field) => field.sensitivity === 'secret').map((field) => segmentsOf(field).join('.')));
  if (secret.size === 0 && !options.sensitivityFor) return undefined;
  return (key) => (secret.has(key) ? 'secret' : (options.sensitivityFor?.(key) ?? 'public'));
}
