/**
 * Combine two peer mappings without a precedence between them (zodal-dials#52).
 *
 * The cascade (`resolve`) is for ordered layers: a personal tweak over a shared view over the
 * default view, where the higher one wins. `combine` is for two PEERS (two views, two profiles):
 * when both set the same key to different values, the disagreement is part of the result, to show
 * and to resolve, not silently won by whichever came last. This follows CUE-style unification, where
 * a clash is an error value, and the three-way "conflict blocks Apply" rule of zodal-groups' bulk edits.
 *
 * `combine(a, b, { mode })` returns the value both sides agree on plus a list of conflicts
 * (path, both values, their sources). `resolveConflicts` turns the list into a final value once
 * somebody (or a rule) has chosen. Pure and zod-free: it works on plain data, so it is also in the
 * `@zodal/dials-core/cascade` entry. Nothing here mutates an input.
 *
 * Per-key strategy (`strategyFor(path)`; the default is `'merge'` for two objects, `'conflict'`
 * for anything else):
 *
 * - `'merge'`: two objects combine key by key (union: every key of either; intersection: only the keys of both);
 *   one that holds itself is one value, as in `'conflict'`;
 * - `'conflict'`: equal values agree; different ones are a conflict (a scalar, a whole list, a whole object);
 * - `'set'`: two arrays as sets (union: the items of either; intersection: the items of both), never a conflict;
 * - `'ordered'`: two arrays whose shared items must appear in the same order, else a conflict; a union puts
 *   the items only the second has after their predecessor in the second (both adding in one gap: the first's come first);
 * - a function `(a, b) => { value } | { conflict: true }`: the algebra of the value's own type
 *   (a filter expression: AND for an intersection, OR for a union, goes here).
 *
 * A key present on one side only is in a union and not in an intersection; it is never a conflict.
 * Items of a set are compared structurally (key order does not matter). A set that intersects to nothing is `[]`
 * (a real value: "none"), unlike an object with nothing in common, which is left out.
 *
 * Conflicts carry the values as they are, to be shown. With `sensitivityFor` (`dials.sensitivityFor`)
 * the secret ones are a `SecretRef` instead, and `resolveConflicts` still settles them with the real
 * values. A `SecretRef` in the input is a value like any other, unless the two sides come from different
 * stores (`separateStores`): it says that its own store has a secret, not which. `value` is the data to
 * apply: a secret both sides agree on, or only one has, is in it as given.
 */

import { deepClone, deepEqual, holdsItself, isPlainObject } from './util.js';
import { isSecretRef } from './model.js';
import type { MergeStrategy, SecretRef, Sensitivity, SettingKey, SettingValue } from './model.js';
import { concealSecrets } from './conceal.js';

/** Whether to keep what either side has, or only what both have. */
export type CombineMode = 'union' | 'intersection';

/** What the function form of a strategy answers. */
export type CombineAnswer = { value: SettingValue } | { conflict: true };

/** How two values at one path combine. */
export type CombineStrategy = 'merge' | 'conflict' | 'set' | 'ordered' | ((a: SettingValue, b: SettingValue, mode: CombineMode) => CombineAnswer);

export interface CombineOptions {
  /** `union` (default) keeps what either side has; `intersection` only what both have. */
  mode?: CombineMode;
  /** The strategy at a path (keys from the root), or `undefined` for the default. */
  strategyFor?: (path: readonly string[]) => CombineStrategy | undefined;
  /** What to call the two sides in a conflict's sources. Default `['a', 'b']`. */
  sources?: readonly [string, string];
  /**
   * How sensitive a setting is, by its dotted key (pass `dials.sensitivityFor`). A conflict then shows
   * a `SecretRef` for each secret value, also for one inside an object or a list, and never its text.
   * It is asked for the key of every setting on the way; for one in a list, also without the index.
   * A setting that is secret hides all it holds, and so does a value that is no plain data (a class
   * instance, a `Map`, a function): what is in it cannot be told. Keys are shown as they are.
   */
  sensitivityFor?: (key: SettingKey) => Sensitivity;
  /**
   * The two sides were loaded from different stores, and the result is saved to the first's. A `SecretRef` only says
   * that the store it came from has a secret, so two equal ones may stand for different secrets, and one of the
   * second side saves nothing: each is then a conflict (`reason: 'secret'`), to settle with the first side, or with
   * the value itself, read from the second store.
   */
  separateStores?: boolean;
}

/** A path where the two sides disagree and nothing in the strategy settles it. */
export interface CombineConflict {
  /** The keys from the root to the disagreement. */
  path: string[];
  /** `path` as one string (`'editor.theme'`), the key `resolveConflicts` choices use. */
  key: string;
  /** The first side's value (`undefined` when it has none). */
  a: SettingValue;
  /** The second side's value (`undefined` when it has none). */
  b: SettingValue;
  /** The names of the two sides, as given in `sources`. */
  sources: readonly [string, string];
  /** Why they disagree. `'secret'`: a `SecretRef` of the second side, of another store (`CombineOptions.separateStores`). */
  reason: 'different' | 'order' | 'secret';
  /** Present when `a` or `b` shows a `SecretRef` in place of a secret (`CombineOptions.sensitivityFor`): keep it with them. */
  masked?: true;
}

/**
 * The real values behind a masked conflict. Kept outside the conflict, so nothing that prints, stores
 * or sends one carries the secret: only the very object `combine` returned can still be settled by a
 * side, by the `resolveConflicts` loaded with it (not a copy, a proxy, or another build of this module).
 */
const unmasked = new WeakMap<CombineConflict, { a: SettingValue; b: SettingValue; /** The refs shown in place of a real value, in all the conflicts of the result. */ standIns: readonly SecretRef[] }>();

export interface CombineResult {
  /** What the sides agree on (a conflicted path is absent from it). */
  value: Record<SettingKey, SettingValue>;
  conflicts: CombineConflict[];
}

/** A path as one string, joined by dots (a key that contains a dot is ambiguous: use `conflict.path`). */
export const pathKey = (path: readonly string[]): string => path.join('.');

const own = (o: Record<string, unknown>, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

function setOwn(o: Record<string, unknown>, k: string, v: unknown): void {
  Object.defineProperty(o, k, { value: v, writable: true, enumerable: true, configurable: true });
}

const sameItem = (x: unknown, y: unknown): boolean => deepEqual(x, y);
const has = (list: readonly unknown[], item: unknown): boolean => list.some((x) => sameItem(x, item));

/** Items of `a`, then the items of `b` that `a` lacks (each once). */
function unionOf(a: readonly unknown[], b: readonly unknown[]): unknown[] {
  const out: unknown[] = [];
  for (const item of [...a, ...b]) if (!has(out, item)) out.push(deepClone(item));
  return out;
}

const intersectionOf = (a: readonly unknown[], b: readonly unknown[]): unknown[] => unionOf(a, []).filter((item) => has(b, item));

/** The shared items of two lists, in each list's own order. */
function sharedOrders(a: readonly unknown[], b: readonly unknown[]): [unknown[], unknown[]] {
  return [unionOf(a.filter((x) => has(b, x)), []), unionOf(b.filter((x) => has(a, x)), [])];
}

/**
 * Two lists whose shared items are in the same order, merged: the items only `b` has go right after
 * the item before them in `b` (or first). Where both sides add items in the same gap, a's come first.
 */
function mergeOrdered(a: readonly unknown[], b: readonly unknown[]): unknown[] {
  const out = unionOf(a, []);
  let anchor = -1; // index in `out` of b's previous item
  for (const item of unionOf(b, [])) {
    const at = out.findIndex((x) => sameItem(x, item));
    if (at >= 0) {
      anchor = at;
      continue;
    }
    // items only `a` has that sit right after the anchor come first: insert after them
    let insertAt = anchor + 1;
    while (insertAt < out.length && !has(b, out[insertAt])) insertAt++;
    out.splice(insertAt, 0, deepClone(item));
    anchor = insertAt;
  }
  return out;
}

export function combine(a: Record<SettingKey, SettingValue>, b: Record<SettingKey, SettingValue>, options: CombineOptions = {}): CombineResult {
  const mode = options.mode ?? 'union';
  const sources: readonly [string, string] = options.sources ? [options.sources[0], options.sources[1]] : ['a', 'b'];
  if (sources[0] === sources[1] || sources[0] === 'b' || sources[1] === 'a') throw new TypeError(`combine: the two sources must be different names, and not 'b' for the first or 'a' for the second (got '${sources[0]}', '${sources[1]}')`);
  const conflicts: CombineConflict[] = [];
  /** The copies of what leads back into itself, in the value and in the conflicts: made once, not for each key that leads there. */
  const [inValue, inConflicts] = [new Map<unknown, unknown>(), new Map<unknown, unknown>()];
  const loops = new Map<unknown, boolean>();
  const isLoop = (v: unknown): boolean => {
    const known = loops.get(v) ?? holdsItself(v);
    loops.set(v, known);
    return known;
  };

  const conflict = (path: string[], va: SettingValue, vb: SettingValue, reason: CombineConflict['reason'] = 'different'): void => {
    const real = { a: deepClone(va, inConflicts), b: deepClone(vb, inConflicts) };
    const shown = { a: shownAt(path, real.a), b: shownAt(path, real.b) };
    const masked = !Object.is(shown.a, real.a) || !Object.is(shown.b, real.b);
    const c: CombineConflict = { path, key: pathKey(path), ...shown, sources, reason, ...(masked ? { masked } : {}) };
    if (options.sensitivityFor) unmasked.set(c, { ...real, standIns });
    conflicts.push(c);
  };

  const standIns: SecretRef[] = []; // one list for all the conflicts: a ref shown in one is no value for another
  const shownAt = (path: readonly string[], v: SettingValue): SettingValue =>
    options.sensitivityFor ? concealSecrets(v, (key) => options.sensitivityFor!(key), { path, onStandIn: (ref) => void standIns.push(ref) }) : v;

  /** The combined value at `path`, or `ABSENT` when nothing is to be kept there (a conflict, or an intersection with no overlap). */
  const ABSENT = Symbol('absent');
  const both = (path: string[], va: SettingValue, vb: SettingValue): unknown => {
    // A `SecretRef` is one value: two that differ are one conflict, never one per field.
    // So are two objects that both hold themselves: they have no last key to merge.
    const areObjects = (): boolean => isPlainObject(va) && isPlainObject(vb) && !isSecretRef(va) && !isSecretRef(vb) && !(isLoop(va) && isLoop(vb));
    const strategy = options.strategyFor?.(path) ?? 'merge';
    if (options.separateStores && !(strategy === 'merge' && areObjects()) && refsIn(vb).some((ref) => ref.isSet)) {
      conflict(path, va, vb, 'secret');
      return ABSENT;
    }
    if (typeof strategy === 'function') {
      const answer = strategy(deepClone(va), deepClone(vb), mode);
      if (typeof answer !== 'object' || answer === null) throw new TypeError(`combine: the strategy at '${pathKey(path)}' must answer { value } or { conflict: true }`);
      if ('conflict' in answer && answer.conflict === true) {
        conflict(path, va, vb);
        return ABSENT;
      }
      if (!own(answer as Record<string, unknown>, 'value')) throw new TypeError(`combine: the strategy at '${pathKey(path)}' must answer { value } or { conflict: true }`);
      return deepClone((answer as { value: SettingValue }).value);
    }
    switch (strategy) {
      case 'merge': {
        if (!areObjects()) break; // not two objects: they either agree or clash
        const [ma, mb] = [va as Record<string, unknown>, vb as Record<string, unknown>];
        const merged = mapping(path, ma, mb);
        // an intersection of two objects that share nothing keeps nothing (not an empty object)
        if (mode === 'intersection' && Object.keys(merged).length === 0 && (Object.keys(ma).length > 0 || Object.keys(mb).length > 0)) return ABSENT;
        return merged;
      }
      case 'set': {
        if (Array.isArray(va) && Array.isArray(vb)) return mode === 'union' ? unionOf(va, vb) : intersectionOf(va, vb);
        break;
      }
      case 'ordered': {
        if (Array.isArray(va) && Array.isArray(vb)) {
          const [sa, sb] = sharedOrders(va, vb);
          if (!deepEqual(sa, sb)) {
            conflict(path, va, vb, 'order');
            return ABSENT;
          }
          return mode === 'union' ? mergeOrdered(va, vb) : intersectionOf(va, vb);
        }
        break;
      }
      case 'conflict':
        break;
    }
    if (deepEqual(va, vb)) return deepClone(va, inValue);
    conflict(path, va, vb);
    return ABSENT;
  };

  const mapping = (path: string[], ma: Record<string, unknown>, mb: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    const keys = [...Object.keys(ma), ...Object.keys(mb).filter((k) => !own(ma, k))];
    for (const key of keys) {
      const inA = own(ma, key);
      const inB = own(mb, key);
      const here = [...path, key];
      if (inA && inB) {
        const v = both(here, ma[key], mb[key]);
        if (v !== ABSENT) setOwn(out, key, v);
      } else if (mode === 'union' && !inA && options.separateStores && refsIn(mb[key]).some((ref) => ref.isSet)) {
        conflict(here, undefined, mb[key], 'secret');
      } else if (mode === 'union') {
        setOwn(out, key, deepClone(inA ? ma[key] : mb[key], inValue));
      }
    }
    return out;
  };

  return { value: mapping([], a, b), conflicts };
}

/** Every `SecretRef` in plain data (one that is there twice, maybe once). */
function refsIn(value: unknown): SecretRef[] {
  const met = new Set<unknown>();
  const read = (v: unknown): SecretRef[] => {
    if (isSecretRef(v)) return [v];
    if ((!Array.isArray(v) && !isPlainObject(v)) || met.has(v)) return [];
    met.add(v);
    return Object.values(v).flatMap(read);
  };
  return read(value);
}

function pick(c: CombineConflict, choice: Exclude<ConflictChoice, undefined> | string): SettingValue {
  const side = choice === 'a' || choice === c.sources[0] ? 'a' : choice === 'b' || choice === c.sources[1] ? 'b' : undefined;
  if (side) {
    if (side === 'b' && c.reason === 'secret') throw new TypeError(`resolveConflicts: '${c.key}' of ${c.sources[1]} is a SecretRef, which only its own store can read: read the secret there (revealSetting) and answer { value }`);
    if (!c.masked) return c[side];
    const real = unmasked.get(c);
    if (!real) throw new TypeError(`resolveConflicts: '${c.key}' has a masked secret, and this is not the conflict object combine() returned (it is a copy, a proxy, or from another build of the module), so the value is not known here: settle that object, or answer { value }`);
    return real[side];
  }
  if (typeof choice === 'object' && choice !== null && own(choice as unknown as Record<string, unknown>, 'value')) {
    if (c.reason === 'secret' && refsIn(choice.value).some((ref) => refsIn(c.b).some((theirs) => theirs.key === ref.key && ref.isSet))) {
      throw new TypeError(`resolveConflicts: the value given for '${c.key}' holds the SecretRef of ${c.sources[1]}, which only its own store can read: give the secret itself (revealSetting there), or answer 'a'`);
    }
    // On a copy it is not known which of the refs shown were there before: none of them is taken.
    const standIns = unmasked.get(c)?.standIns ?? (c.masked ? refsIn([c.a, c.b]) : []);
    if (standIns.length > 0 && refsIn(choice.value).some((ref) => standIns.some((shown) => shown.key === ref.key && shown.isSet === ref.isSet))) {
      throw new TypeError(`resolveConflicts: the value given for '${c.key}' holds the SecretRef shown in place of a secret, which would overwrite the secret: answer 'a' or 'b', or a real value`);
    }
    return choice.value;
  }
  throw new TypeError(`resolveConflicts: unknown choice for '${c.key}': expected 'a', 'b', a source name (${c.sources.join(', ')}) or { value }`);
}

/** What to do with one conflict: take a side (`'a'`, `'b'`, or the side's name from `sources`), or give the value. `undefined` leaves it unresolved. */
export type ConflictChoice = 'a' | 'b' | (string & {}) | { value: SettingValue } | undefined;

/**
 * Settle conflicts: `decide` is asked for each and answers `'a'`, `'b'`, a value, or `undefined`
 * (leave it). Returns the value with the settled paths filled in, and the conflicts still open.
 * A result with conflicts left is not a value to apply.
 */
export function resolveConflicts(
  result: CombineResult,
  decide: ((conflict: CombineConflict) => ConflictChoice) | Readonly<Record<string, ConflictChoice>>,
): CombineResult {
  const ask = typeof decide === 'function' ? decide : (c: CombineConflict): ConflictChoice => (own(decide as Record<string, unknown>, c.key) ? (decide as Record<string, ConflictChoice>)[c.key] : undefined);
  if (typeof decide !== 'function') {
    const seen = new Set<string>();
    for (const c of result.conflicts) {
      if (seen.has(c.key)) throw new TypeError(`resolveConflicts: two conflicts share the key '${c.key}' (a key with a dot); pass a function and use conflict.path`);
      seen.add(c.key);
    }
  }
  const value = deepClone(result.value);
  const open: CombineConflict[] = [];
  for (const c of result.conflicts) {
    const choice = ask(c);
    if (choice === undefined) {
      open.push(c);
      continue;
    }
    const chosen = pick(c, choice);
    let at: Record<string, unknown> = value;
    for (const key of c.path.slice(0, -1)) {
      if (!own(at, key) || !isPlainObject(at[key])) setOwn(at, key, {});
      at = at[key] as Record<string, unknown>;
    }
    const last = c.path[c.path.length - 1]!;
    if (chosen === undefined) delete at[last];
    else setOwn(at, last, deepClone(chosen));
  }
  return { value, conflicts: open };
}

/**
 * The strategy of a top-level key from the cascade's own per-key strategy (`dials.mergeStrategyFor`):
 * `deep-merge` combines object by object, `append` combines as a set (two peers appending are the
 * union of what they append), `replace` is a conflict when the two differ.
 */
export function combineStrategyFrom(mergeStrategyFor: (key: SettingKey) => MergeStrategy | undefined): (path: readonly string[]) => CombineStrategy | undefined {
  return (path) => {
    if (path.length !== 1) return undefined;
    switch (mergeStrategyFor(path[0]!)) {
      case 'deep-merge':
        return 'merge';
      case 'append':
        return 'set';
      case 'replace':
        return 'conflict';
      default:
        return undefined;
    }
  };
}
