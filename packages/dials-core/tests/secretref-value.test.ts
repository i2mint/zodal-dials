import { describe, expect, it } from 'vitest';
import { combine, makeSecretRef } from '../src/index.js';
import { mergeValues } from '../src/merge.js';

const ref = makeSecretRef('login.token', true);
const other = makeSecretRef('login.token', false);

describe('a SecretRef is one value', () => {
  it('is not merged into or out of by deep-merge', () => {
    expect(mergeValues([{ t: ref }, { t: { host: 'x' } }], 'deep-merge')).toEqual({ t: { host: 'x' } });
    expect(mergeValues([{ t: { host: 'x' } }, { t: ref }], 'deep-merge')).toEqual({ t: ref });
    expect(mergeValues([ref, other], 'deep-merge')).toEqual(other);
  });

  it('is one conflict in combine, also under a merge strategy', () => {
    for (const strategyFor of [undefined, () => 'merge' as const]) {
      const result = combine({ k: ref }, { k: other }, { strategyFor });
      expect(result.conflicts.map((c) => [c.key, c.a, c.b])).toEqual([['k', ref, other]]);
      expect(result.value).toEqual({});
    }
    expect(combine({ k: ref }, { k: { ...ref } }).value).toEqual({ k: ref });
  });
});
