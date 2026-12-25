/** Change-lifecycle tests: dirty detection (incl. UNSET vs absent), reset/unset, undo via patches. */
import { describe, it, expect } from 'vitest';
import { dirtyKeys, isDirty, resetToDefault, unsetKey, recordLayerChange, applyLayerPatch } from '../src/lifecycle.js';
import { UNSET, isUnset, makeSecretRef } from '@zodal/dials-core'; import type { Layer } from '@zodal/dials-core';

describe('dirty detection', () => {
  it('flags value changes, additions, removals, and UNSET vs absent', () => {
    expect(dirtyKeys({ a: 1, b: 2 }, { a: 1, b: 3 })).toEqual(['b']);
    expect(dirtyKeys({ a: 1, c: 9 }, { a: 1 })).toEqual(['c']);
    expect(dirtyKeys({ a: 1 }, { a: 1, c: 9 })).toEqual(['c']);
    expect(dirtyKeys({ a: UNSET }, { a: 1 })).toEqual(['a']);
    expect(dirtyKeys({ a: UNSET }, {})).toEqual(['a']); // explicit reset vs never-set
    expect(dirtyKeys({ a: 1 }, { a: 1 })).toEqual([]);
  });

  it('tells apart values that JSON has no form for', () => {
    const differ: [unknown, unknown][] = [
      [new Set(['a', 'b']), new Set(['a'])],
      [new Map([['a', 1]]), new Map([['a', 2]])],
      [NaN, null],
      [Infinity, NaN],
      [1n, 2n],
      [1n, '1'],
      [{ in: [new Set([1])] }, { in: [new Set()] }],
      [new Set(), {}],
    ];
    for (const [now, then] of differ) expect(dirtyKeys({ a: now }, { a: then })).toEqual(['a']);
    const same: [unknown, unknown][] = [
      [new Set(['a', 'b']), new Set(['b', 'a'])],
      [new Map([['a', new Set([1])]]), new Map([['a', new Set([1])]])],
      [new Map([['a', 1], ['b', 2]]), new Map([['b', 2], ['a', 1]])],
      [NaN, NaN],
      [2n, 2n],
      [new Date(0), new Date(0).toISOString()], // as a store that writes JSON gives it back
    ];
    for (const [now, then] of same) expect(dirtyKeys({ a: now }, { a: then })).toEqual([]);
  });

  it('one that holds itself is the same as itself only', () => {
    const around = () => {
      const node: { self?: unknown } = {};
      node.self = node;
      return new Map([['a', node]]);
    };
    const [one, other] = [around(), around()];
    const set = new Set<unknown>();
    set.add(set);
    expect([dirtyKeys({ a: one }, { a: one }), dirtyKeys({ a: one }, { a: other }), dirtyKeys({ a: set }, { a: new Set() })]).toEqual([[], ['a'], ['a']]);
  });

  it('isDirty', () => {
    expect(isDirty({ a: 1 }, { a: 2 })).toBe(true);
    expect(isDirty({ a: 1 }, { a: 1 })).toBe(false);
  });
});

describe('reset / unset', () => {
  it('resetToDefault removes the key (lower scope re-wins)', () => {
    expect(resetToDefault({ a: 1, b: 2 }, 'a')).toEqual({ b: 2 });
  });

  it('unsetKey records an explicit UNSET', () => {
    expect(isUnset(unsetKey({ a: 1 }, 'b').b)).toBe(true);
  });
});

describe('undo via reversible patches (UNSET survives)', () => {
  it('recordLayerChange + applyLayerPatch round-trips an edit and its undo', () => {
    const before = { a: 1, b: 2, gone: UNSET };
    const after = { a: 9, c: 3, gone: UNSET };
    const change = recordLayerChange(before, after);
    expect(applyLayerPatch(before, change.forward)).toEqual(after);
    const undone = applyLayerPatch(after, change.inverse);
    expect(undone).toEqual(before);
    expect(isUnset(undone.gone)).toBe(true);
  });
});

describe('undo of an edit of a stored secret (#78)', () => {
  const before: Layer = { apiKey: makeSecretRef('apiKey', true), theme: 'light' };

  it('puts the ref back while the edit is not stored: the store has the old secret still', () => {
    for (const edit of [{ apiKey: 'NEW' }, { apiKey: UNSET }, {}] as Layer[]) {
      const after = { ...edit, theme: 'dark' };
      const change = recordLayerChange(before, after);
      expect(applyLayerPatch(after, change.inverse)).toEqual(before);
      expect(applyLayerPatch(applyLayerPatch(after, change.inverse), change.forward)).toEqual(after);
    }
  });

  it('once it is, leaves the secret as the edit left it, and names it', () => {
    for (const edit of [{ apiKey: 'NEW' }, { apiKey: UNSET }] as Layer[]) {
      const after = { ...edit, theme: 'dark' };
      const change = recordLayerChange(before, after);
      expect(change.irreversible).toEqual(['apiKey']);
      const undone = applyLayerPatch(after, change.inverseStored);
      expect(undone).toEqual({ ...edit, theme: 'light' });
      expect(applyLayerPatch(undone, change.forward)).toEqual(after); // redo
      expect(applyLayerPatch(before, change.forward)).toEqual(after);
    }
  });

  it('also when it was reset, or its key has a slash', () => {
    const slashed: Layer = { 'a/b~c': makeSecretRef('a/b~c', true), theme: 'light' };
    const after = { theme: 'dark' };
    const change = recordLayerChange(slashed, after);
    const undone = applyLayerPatch(after, change.inverseStored);
    expect([change.irreversible, undone]).toEqual([['a/b~c'], { theme: 'light' }]);
    expect(applyLayerPatch(undone, change.forward)).toEqual(after);
    expect(applyLayerPatch(slashed, change.forward)).toEqual(after);
  });

  it('a secret that was typed, or that the edit leaves alone, is undone as before', () => {
    const typed = { apiKey: 'OLD', theme: 'light' };
    expect(recordLayerChange(typed, { ...typed, apiKey: 'NEW' }).irreversible).toEqual([]);
    const change = recordLayerChange(before, { ...before, theme: 'dark' });
    expect(change.irreversible).toEqual([]);
    expect(applyLayerPatch({ ...before, theme: 'dark' }, change.inverse)).toEqual(before);
  });
});
