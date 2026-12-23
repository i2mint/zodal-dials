/**
 * Show a value without the secrets in it: `concealSecrets` puts a `SecretRef` in place of each one,
 * at any depth. The one rule for what may be shown of a value whose settings have a sensitivity;
 * `combine` uses it for the conflicts it returns, a UI for a value just typed. Pure and zod-free.
 */

import { isSecretRef, isUnset } from './model.js';
import type { SecretRef, Sensitivity, SettingKey, SettingValue } from './model.js';
import { isMeaningfullySet, makeSecretRef } from './secrets.js';
import { deepEqual, isPlainObject } from './util.js';

export interface ConcealOptions {
  /** Where `value` sits, as keys from the root (default: it is the root). A secret setting on the way hides it whole. */
  path?: readonly string[];
  /** Told each `SecretRef` that was put in place of a real value (one that was there before is not told). */
  onStandIn?: (ref: SecretRef) => void;
}

/** Does it have a property that `Object.keys` does not name: a hidden one, or one under a symbol? */
const hidesKeys = (v: object): boolean => Reflect.ownKeys(v).length > Object.keys(v).length + (Array.isArray(v) ? 1 : 0); // a list's own `length`

/** Of a list, or a record's key that looks like one. */
const isIndex = (key: string): boolean => /^\d+$/.test(key);

/**
 * `value` with a `SecretRef` in place of every secret in it, or `value` itself when it holds none.
 * `sensitivityFor` is asked for the dotted key of every setting on the way, and where a key is a
 * number (as in a list) also without it. A setting that is secret hides all it holds, and so does a
 * value that is no plain data (a class instance, a `Map`, a function; not a `Date`): what is in it cannot be told.
 * A value met again inside itself is hidden too; so is one that leads back into itself, the second time it is met.
 * A property that `Object.keys` does not name (not enumerable, or under a symbol) is left out: the value is then a copy without it.
 * A `SecretRef` in the value is shown as its key, whether it is set, and the standard mask only.
 */
export function concealSecrets(value: SettingValue, sensitivityFor: (key: SettingKey) => Sensitivity, options: ConcealOptions = {}): SettingValue {
  const standIn = (path: readonly string[], isSet: boolean): SecretRef => {
    const ref = makeSecretRef(path.join('.'), isSet);
    options.onStandIn?.(ref);
    return ref;
  };
  const declared = (path: readonly string[]): boolean => sensitivityFor(path.join('.')) === 'secret';
  /** `named` is `path` without the indices of lists. */
  const isSecret = (path: readonly string[], named: readonly string[]): boolean =>
    declared(path) || (named !== path && declared(named)) || (path.some(isIndex) && declared(path.filter((key) => !isIndex(key))));

  // Each object that leads back into itself is written out once: once per way to reach it has no practical end.
  let loops = 0;
  const looped = new Set<unknown>();
  const inside = new Set<unknown>();
  const show = (path: readonly string[], named: readonly string[], v: SettingValue, secret: boolean): SettingValue => {
    if (isSecretRef(v)) {
      const { _tag, key, isSet, masked: _text, ...more } = v as SecretRef & Record<string, unknown>;
      // Whatever else it carries is not shown; its own display text may be lost for the standard one.
      if (Object.keys(more).length > 0 || typeof key !== 'string') return standIn(path, isSet === true);
      const ref = makeSecretRef(key, isSet === true);
      return !hidesKeys(v) && deepEqual(ref, v) ? v : ref;
    }
    const list = Array.isArray(v);
    const opaque = typeof v === 'function' || (typeof v === 'symbol' && !isUnset(v)) || (typeof v === 'object' && v !== null && !list && !isPlainObject(v) && !(v instanceof Date && Reflect.ownKeys(v).length === 0));
    // Before its name is judged, which takes long where many objects lead to each other: it is hidden either way.
    if (inside.has(v) || looped.has(v)) {
      loops++;
      return standIn(path, true);
    }
    if (secret || opaque || isSecret(path, named)) return standIn(path, isMeaningfullySet(v));
    if (!list && !isPlainObject(v)) return v;
    const before = loops;
    inside.add(v);
    const items = Object.entries(v).map(([k, item]) => {
      const at = [...path, k];
      return [k, item, show(at, list ? named : named === path ? at : [...named, k], item, false)] as const;
    });
    inside.delete(v);
    if (loops > before) looped.add(v);
    if (!hidesKeys(v) && items.every(([, item, shown]) => Object.is(item, shown))) return v;
    const out: Record<string, unknown> | unknown[] = Array.isArray(v) ? [] : {};
    for (const [k, , shown] of items) Object.defineProperty(out, k, { value: shown, writable: true, enumerable: true, configurable: true });
    return out;
  };
  const path = options.path ?? [];
  const above = path.slice(0, -1).some((_, i) => {
    const at = path.slice(0, i + 1);
    return isSecret(at, at);
  });
  return show(path, path, value, above);
}
