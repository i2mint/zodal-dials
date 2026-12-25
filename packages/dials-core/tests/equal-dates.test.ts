/** Two dates of the same moment are one value, wherever values are compared (#86). */
import { describe, it, expect } from 'vitest';
import { combine, resolve } from '../src/index.js';

const at = (day: number) => new Date(Date.UTC(2026, 0, day));

describe('equal dates', () => {
  it('on both sides are no conflict; two moments are', () => {
    expect(combine({ since: at(2) }, { since: at(2) }).conflicts).toEqual([]);
    expect(combine({ since: at(2) }, { since: at(3) }).conflicts).toHaveLength(1);
    expect(combine({ range: { from: at(1), to: at(2) } }, { range: { from: at(1), to: at(2) } }).conflicts).toEqual([]);
  });

  it('are one item of a set, joined or intersected', () => {
    const days = (mode: 'union' | 'intersection') =>
      combine({ days: [at(1), at(2)] }, { days: [at(2), at(3)] }, { mode, strategyFor: () => 'set' }).value;
    expect(days('union')).toEqual({ days: [at(1), at(2), at(3)] });
    expect(days('intersection')).toEqual({ days: [at(2)] });
  });

  it('in two scopes are no conflict', () => {
    const scopes = (a: Date, b: Date) => [{ scope: 'user', layer: { since: a } }, { scope: 'managed', layer: { since: b } }];
    expect(resolve(scopes(at(2), at(2))).conflicts).toEqual([]);
    expect(resolve(scopes(at(2), at(3))).conflicts).toHaveLength(1);
  });

  it('a date that is none equals another such, and no date equals its text or its number', () => {
    const none = new Date(Number.NaN);
    expect(combine({ a: none }, { a: new Date(Number.NaN) }).conflicts).toEqual([]);
    for (const other of [none, at(2).getTime(), at(2).toISOString(), {}]) {
      expect(combine({ a: at(2) }, { a: other }).conflicts).toHaveLength(1);
    }
  });
});
