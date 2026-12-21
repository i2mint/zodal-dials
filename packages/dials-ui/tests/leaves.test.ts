/** describeLeaves / unwrapObjectSchema / valueAtPath: one object-valued setting described by its leaves. */
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { describeLeaves, unwrapObjectSchema, valueAtPath } from '../src/leaves.js';

const gadget = z
  .object({
    enabled: z.boolean().default(true).meta({ title: 'Enabled' }),
    mode: z.enum(['fast', 'slow']).default('fast'),
    pads: z.object({
      size: z.number().min(1).max(10).default(4),
      color: z.string().meta({ editWidget: 'color' }).optional(),
    }),
    tags: z.array(z.string()).default([]),
    limits: z.record(z.string(), z.number()).optional(),
    token: z.string().optional(),
    internal: z.object({ debug: z.boolean().default(false) }).meta({ hidden: true }),
    note: z.string().meta({ hidden: true }).optional(),
  })
  .default({ enabled: false, mode: 'slow', pads: { size: 3 }, tags: ['a'], internal: { debug: false } });

describe('unwrapObjectSchema', () => {
  it('finds the object through the usual wrappers', () => {
    const o = z.object({ a: z.string() });
    for (const wrapped of [o, o.optional(), o.nullable(), o.readonly(), o.default({ a: 'x' }), o.optional().default({ a: 'x' }), o.catch({ a: 'x' }), o.prefault({ a: 'x' })]) {
      expect(unwrapObjectSchema(wrapped)).not.toBeNull();
    }
  });
  it('is null for anything that is not an object', () => {
    for (const s of [z.string(), z.array(z.string()), z.record(z.string(), z.number()), z.string().optional()]) {
      expect(unwrapObjectSchema(s)).toBeNull();
    }
  });
});

describe('valueAtPath', () => {
  const effective = { pads: { size: 3 }, list: [1], flag: false, nothing: null };
  it('reads nested values by dotted path or by keys', () => {
    expect(valueAtPath(effective, 'pads.size')).toBe(3);
    expect(valueAtPath(effective, ['pads', 'size'])).toBe(3);
    expect(valueAtPath(effective, 'flag')).toBe(false);
    expect(valueAtPath(effective, 'nothing')).toBeNull();
  });
  it('is undefined when a step is missing or not an object, and never reads inherited keys', () => {
    expect(valueAtPath(effective, 'pads.color')).toBeUndefined();
    expect(valueAtPath(effective, 'flag.deeper')).toBeUndefined();
    expect(valueAtPath(effective, 'list.0')).toBeUndefined();
    expect(valueAtPath(effective, 'constructor')).toBeUndefined();
    expect(valueAtPath(effective, '__proto__.x')).toBeUndefined();
    expect(valueAtPath(undefined, 'a')).toBeUndefined();
    expect(valueAtPath(effective, '')).toBe(effective);
  });
});

describe('describeLeaves', () => {
  const leaves = describeLeaves(gadget, { prefix: 'gadget' });
  const byPath = Object.fromEntries(leaves.map((l) => [l.path, l]));

  it('flattens nested objects by path, prefix first, and keeps the leaf key', () => {
    expect(leaves.map((l) => l.path)).toEqual(['gadget.enabled', 'gadget.mode', 'gadget.pads.size', 'gadget.pads.color', 'gadget.tags', 'gadget.limits', 'gadget.token']);
    expect(byPath['gadget.pads.size'].segments).toEqual(['gadget', 'pads', 'size']);
    expect(byPath['gadget.pads.size'].key).toBe('size');
  });

  it('picks a widget per leaf, like a flat panel', () => {
    expect(byPath['gadget.enabled'].widget).toBe('switch');
    expect(byPath['gadget.mode'].widget).toBe('radio');
    expect(byPath['gadget.pads.size'].widget).toBe('slider');
    expect(byPath['gadget.pads.color'].widget).toBe('color');
    expect(byPath['gadget.token'].widget).toBe('secret');
    expect(byPath['gadget.enabled'].label).toBe('Enabled');
  });

  it('leaves arrays and records as one structured field', () => {
    expect(byPath['gadget.tags'].isStructured).toBe(true);
    expect(byPath['gadget.limits'].isStructured).toBe(true);
  });

  it('leaves out hidden leaves and hidden groups, with everything in them', () => {
    expect(leaves.some((l) => l.path.includes('internal') || l.path.endsWith('note'))).toBe(false);
  });

  it('takes defaults from the setting\'s own default first, then from the leaf', () => {
    expect(byPath['gadget.enabled'].defaultValue).toBe(false);
    expect(byPath['gadget.mode'].defaultValue).toBe('slow');
    expect(byPath['gadget.pads.size'].defaultValue).toBe(3);
    expect(byPath['gadget.tags'].defaultValue).toEqual(['a']);
    const flat = describeLeaves(z.object({ a: z.object({ n: z.number().default(7) }) }));
    expect(flat[0].defaultValue).toBe(7);
  });

  it('a leaf is read back with valueAtPath on the effective object', () => {
    const effective = { enabled: true, pads: { size: 8 } };
    const sizes = leaves.filter((l) => l.path.endsWith('pads.size'));
    expect(sizes.map((l) => valueAtPath(effective, l.segments.slice(1)))).toEqual([8]);
  });

  it('works with no prefix, and is empty for a schema that is not an object', () => {
    expect(describeLeaves(gadget)[0].path).toBe('enabled');
    expect(describeLeaves(z.string())).toEqual([]);
    expect(describeLeaves(z.array(z.object({ a: z.string() })))).toEqual([]);
  });

  it('merges facet assignments keyed by leaf path', () => {
    const f = describeLeaves(gadget, { prefix: 'gadget', facets: { 'gadget.pads.size': ['layout'] } });
    expect(f.find((l) => l.path === 'gadget.pads.size')?.facets).toEqual(['layout']);
    expect(f.find((l) => l.path === 'gadget.mode')?.facets).toEqual([]);
  });

  it('never carries a secret leaf\'s default', () => {
    const s = describeLeaves(z.object({ auth: z.object({ apiKey: z.string().default('hunter2') }) }).default({ auth: { apiKey: 'hunter2' } }));
    expect(s[0].sensitivity).toBe('secret');
    expect(s[0].defaultValue).toBeUndefined();
  });
});
