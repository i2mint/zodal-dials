/**
 * The bounds of the search for a nested secret, and what it leaves of a schema that is not all there
 * yet (#64).
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { classifySensitivity } from '../src/schema.js';

const names = (n: number, prefix = 'n'): [string, ...string[]] => Array.from({ length: n }, (_, i) => `${prefix}${i}`) as [string, ...string[]];
const timed = <T>(run: () => T): { value: T; ms: number } => {
  const start = performance.now();
  return { value: run(), ms: performance.now() - start };
};
/** Far above what the bounded search takes, far below what the unbounded one did. */
const SOON = 15_000;

describe('a getter that answers undefined for now', () => {
  it('leaves the schema able to parse once the schema it names is made', () => {
    let later: z.ZodType | undefined;
    const schema = z.object({
      get b() {
        return later as z.ZodType;
      },
    });
    expect(classifySensitivity('k', schema)).toBe('secret');
    later = z.string();
    expect(schema.parse({ b: 'x' })).toEqual({ b: 'x' });
    expect(classifySensitivity('k', schema)).toBe('public');
  });

  it('keeps the other fields, and the same for an object nested in others', () => {
    let later: z.ZodType | undefined;
    const inner = z.object({
      host: z.string(),
      get b() {
        return later as z.ZodType;
      },
    });
    const schema = z.array(z.object({ inner }));
    expect(classifySensitivity('k', schema)).toBe('secret');
    later = z.number();
    expect(schema.parse([{ inner: { host: 'h', b: 1 } }])).toEqual([{ inner: { host: 'h', b: 1 } }]);
  });
});

describe('one bound for the whole search', () => {
  it(
    'counts a schema once per name it is met under',
    () => {
      const key = z.enum(names(3000));
      const schema = z.record(key, z.record(key, z.record(key, z.string())));
      const { value, ms } = timed(() => classifySensitivity('k', schema));
      expect(value).toBe('secret');
      expect(ms).toBeLessThan(SOON);
    },
    SOON * 2,
  );

  it(
    'covers records whose keys are built afresh, each within the bound of one',
    () => {
      const key = (): z.ZodType => z.union(Array.from({ length: 5000 }, () => z.lazy(() => z.string())) as [z.ZodType, z.ZodType]);
      const endless = (left: number): z.ZodType => (left === 0 ? z.string() : z.record(key() as z.ZodString, z.lazy(() => endless(left - 1))));
      const { value, ms } = timed(() => classifySensitivity('k', endless(100_000)));
      expect(value).toBe('secret');
      expect(ms).toBeLessThan(SOON);
    },
    SOON * 2,
  );

  it(
    'counts the names a union repeats',
    () => {
      const shared = z.enum(names(1000));
      const key = z.union(Array.from({ length: 20_000 }, () => z.union([shared, shared])) as [z.ZodType, z.ZodType]);
      const { value, ms } = timed(() => classifySensitivity('k', z.record(key as z.ZodString, z.string())));
      expect(value).toBe('secret');
      expect(ms).toBeLessThan(SOON);
    },
    SOON * 2,
  );

  it('reads the names of a key schema once for every map that uses it', () => {
    const key = z.enum(names(2000));
    const schema = z.object(Object.fromEntries(names(200, 'field').map((field) => [field, z.map(key, z.string())])));
    const { value, ms } = timed(() => classifySensitivity('k', schema));
    expect(value).toBe('public');
    expect(ms).toBeLessThan(SOON);
  });

  it('leaves a large ordinary schema public', () => {
    const row = z.object(Object.fromEntries(names(30, 'field').map((field) => [field, z.string().optional()])));
    expect(classifySensitivity('k', z.record(z.enum(names(2000)), row))).toBe('public');
    expect(classifySensitivity('k', z.record(z.enum(names(5000)), z.object({ host: z.string(), port: z.number() })))).toBe('public');
  });
});
