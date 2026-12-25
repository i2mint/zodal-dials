/**
 * Internal value utilities shared across the cascade engine: plain-object detection, structural
 * deep clone, deep equality, and structural deep merge. Pure and dependency-free. All object
 * construction goes through `setOwn` (a defineProperty-based assignment) so a value carrying a
 * literal `__proto__` / `constructor` / `prototype` own key cannot corrupt a prototype or pollute
 * the global `Object.prototype`. Not part of the public API.
 */

import { isSecretRef } from './model.js';

/** Keys whose plain assignment could mutate a prototype — always assigned via defineProperty. */
const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Assign an own, enumerable property safely (never triggers the `__proto__` setter). */
function setOwn(obj: Record<string, unknown>, key: string, value: unknown): void {
  if (PROTO_KEYS.has(key)) {
    Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true });
  } else {
    obj[key] = value;
  }
}

/** True for a non-null, non-array object with a plain prototype (a JSON-style object). */
export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * Structural deep clone of JSON-shaped values (objects, arrays, primitives). Proto-safe. What leads back into
 * itself does so in the copy too, once. Anything else met twice is copied twice, so a change to one place stays there.
 * Give the same `looped` to several calls when they copy parts of one value: what leads back into itself is then copied
 * once for all of them, not whole for each part.
 */
export function deepClone<T>(v: T, looped = new Map<unknown, unknown>()): T {
  /** The copy of each object the walk is inside of; `looped`: of each that led back into one of these (or holds one that did). */
  const inside = new Map<unknown, unknown>();
  let loops = 0;
  const copy = (x: unknown): unknown => {
    const isList = Array.isArray(x);
    if (!isList && !isPlainObject(x)) return x;
    const met = inside.get(x) ?? looped.get(x);
    if (met !== undefined) {
      loops++;
      return met;
    }
    const before = loops;
    const out: unknown = isList ? new Array(x.length) : {};
    inside.set(x, out);
    if (isList) x.forEach((item, i) => ((out as unknown[])[i] = copy(item)));
    else for (const [k, val] of Object.entries(x)) setOwn(out as Record<string, unknown>, k, copy(val));
    inside.delete(x);
    if (loops > before) looped.set(x, out);
    return out;
  };
  return copy(v) as T;
}

/**
 * Structural deep equality for JSON-shaped values and dates (key-order-insensitive), also of two that hold themselves.
 * `NaN` equals itself, two dates of the same moment are equal, and a hole in an array is read as `undefined`.
 */
export function deepEqual(a: unknown, b: unknown): boolean {
  /** The pairs compared so far: the first that differs ends it all, so one met again is equal, or about to be told. */
  const met = new Map<unknown, Set<unknown>>();
  const isMet = (x: unknown, y: unknown): boolean => {
    const before = met.get(x);
    if (before?.has(y)) return true;
    if (before) before.add(y);
    else met.set(x, new Set([y]));
    return false;
  };
  const same = (x: unknown, y: unknown): boolean => {
    if (x === y || Object.is(x, y)) return true; // `NaN` is itself; `0` and `-0` are one value
    if (x instanceof Date && y instanceof Date) return Object.is(x.getTime(), y.getTime());
    if (Array.isArray(x) && Array.isArray(y)) {
      if (x.length !== y.length) return false;
      if (isMet(x, y)) return true;
      // A loop: `every` skips a hole, which would then equal anything.
      for (let i = 0; i < x.length; i++) if (!same(x[i], y[i])) return false;
      return true;
    }
    if (isPlainObject(x) && isPlainObject(y)) {
      const xk = Object.keys(x);
      return xk.length === Object.keys(y).length && (isMet(x, y) || xk.every((k) => Object.prototype.hasOwnProperty.call(y, k) && same(x[k], y[k])));
    }
    return false;
  };
  return same(a, b);
}

/** Does this object or list hold itself, at any depth? */
export function holdsItself(v: unknown): boolean {
  const met = new Set<unknown>();
  const leadsTo = (x: unknown): boolean => {
    if (!Array.isArray(x) && !isPlainObject(x)) return false;
    return Object.values(x).some((item) => {
      if (item === v) return true;
      if (typeof item !== 'object' || item === null || met.has(item)) return false;
      met.add(item);
      return leadsTo(item);
    });
  };
  return leadsTo(v);
}

/**
 * Structural deep merge: `b` wins per leaf; nested plain objects merge recursively; arrays,
 * scalars and `SecretRef`s from `b` replace `a`. Pure (inputs never mutated) and proto-safe. Two objects
 * that both hold themselves under the same key have no merge: that does not end.
 */
export function deepMerge(a: unknown, b: unknown): unknown {
  // A `SecretRef` is one value: merging into it, or it into another object, would make neither.
  if (isPlainObject(a) && isPlainObject(b) && !isSecretRef(a) && !isSecretRef(b)) {
    const out: Record<string, unknown> = deepClone(a);
    for (const [k, vb] of Object.entries(b)) {
      setOwn(out, k, Object.prototype.hasOwnProperty.call(out, k) ? deepMerge(out[k], vb) : deepClone(vb));
    }
    return out;
  }
  return deepClone(b);
}
