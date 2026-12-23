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

describe('a schema met under many names', () => {
  it(
    'is read once per word that can begin a secret name',
    () => {
      const key = z.enum(names(3000));
      const { value, ms } = timed(() => classifySensitivity('k', z.record(key, z.record(key, z.record(key, z.string())))));
      expect(value).toBe('public');
      expect(ms).toBeLessThan(SOON);
    },
    SOON * 2,
  );

  it('still finds a secret name that begins above it', () => {
    const tail = z.object({ key: z.string() });
    const many = Object.fromEntries(names(50, 'field').map((field) => [field, tail]));
    for (const prefix of ['api', 'access', 'private']) {
      expect(classifySensitivity('k', z.object({ ...many, [prefix]: tail }))).toBe('secret');
      expect(classifySensitivity('k', z.object({ [prefix]: tail, ...many }))).toBe('secret');
    }
    expect(classifySensitivity('k', z.object(many))).toBe('public');
  });

  it('takes a word after any white space for one', () => {
    const t = z.object({ '': z.object({ key: z.string() }) });
    for (const space of ['\t', '\n', '\u00a0']) {
      expect(classifySensitivity('k', z.object({ [`x ${space}api`]: t, other: t }))).toBe('secret');
      expect(classifySensitivity(`x${space}password`)).toBe('secret');
      // Next to a field of the same shape, in either order.
      const fields = { [`x${space}password`]: z.string(), other: z.string() };
      expect(classifySensitivity('k', z.object(fields))).toBe('secret');
      expect(classifySensitivity('k', z.object(Object.fromEntries(Object.entries(fields).reverse())))).toBe('secret');
    }
  });
});

describe('one bound for the whole search', () => {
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
    'pays for a schema built afresh when it is met, not only when it is read',
    () => {
      // Every object holds 1,000 lazy fields, each making another such object: unread, they filled the heap.
      let built = 0;
      const wide = (): z.ZodType => {
        built++;
        return z.object(Object.fromEntries(names(1000, 'f').map((field) => [field, z.lazy(wide)])));
      };
      expect(classifySensitivity('k', wide())).toBe('secret');
      expect(built).toBeLessThan(200); // about 100; nearly 1,000, and out of memory, when only reading is paid for
    },
    SOON,
  );

  it(
    'counts the names a union repeats',
    () => {
      // 2,000 options of 1,000 names each: millions of names gone through, under the bound on schemas.
      const shared = z.enum(names(1000));
      const key = z.union(Array.from({ length: 2000 }, () => z.union([shared, shared])) as [z.ZodType, z.ZodType]);
      expect(classifySensitivity('k', z.record(key as z.ZodString, z.string()))).toBe('secret');
    },
    SOON,
  );

  it(
    'reads the names of a key schema once for every map that uses it',
    () => {
      // Read once, this key schema costs under a fifth of the bound; read for each of the 50 maps, far over it.
      const shared = z.enum(names(100));
      const key = z.union(Array.from({ length: 400 }, () => z.union([shared, shared])) as [z.ZodType, z.ZodType]);
      const schema = z.object(Object.fromEntries(names(50, 'field').map((field) => [field, z.map(key, z.string())])));
      expect(classifySensitivity('k', schema)).toBe('public');
    },
    SOON,
  );

  it(
    'leaves a large ordinary schema public',
    () => {
      const row = z.object(Object.fromEntries(names(30, 'field').map((field) => [field, z.string().optional()])));
      expect(classifySensitivity('k', z.record(z.enum(names(2000)), row))).toBe('public');
      expect(classifySensitivity('k', z.record(z.enum(names(5000)), z.object({ host: z.string(), port: z.number() })))).toBe('public');
    },
    SOON,
  );
});
