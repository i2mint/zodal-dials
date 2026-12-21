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

  describe('what a leaf takes from the groups and the setting above it', () => {
    const leafOf = (schema: z.ZodType, path: string, options = {}) => describeLeaves(schema, options).find((l) => l.path === path)!;

    it('a secret-named group makes its leaves secret, with no plaintext default', () => {
      const l = leafOf(z.object({ password: z.object({ value: z.string().default('pw') }) }), 'password.value');
      expect(l.sensitivity).toBe('secret');
      expect(l.widget).toBe('secret');
      expect(l.defaultValue).toBeUndefined();
    });

    it('a group, the setting or the prefix marked secret (meta or name) does the same', () => {
      const inner = z.object({ value: z.string().default('sk-live') });
      const cases: [z.ZodType, object][] = [
        [z.object({ creds: inner.meta({ secret: true }) }), {}],
        [z.object({ creds: inner }).meta({ secret: true }), {}],
        [z.object({ creds: inner }), { prefix: 'apiKey' }],
        [z.object({ creds: inner.meta({ sensitivity: 'secret' }) }), {}],
      ];
      for (const [schema, options] of cases) {
        const l = describeLeaves(schema, options)[0];
        expect(l.sensitivity).toBe('secret');
        expect(l.defaultValue).toBeUndefined();
      }
      expect(leafOf(z.object({ g: z.object({ v: z.string().default('x') }).meta({ sensitivity: 'sensitive' }) }), 'g.v').sensitivity).toBe('sensitive');
    });

    it("a leaf next to a secret one stays public: only the group's own meta and name count, not what it holds", () => {
      const s = describeLeaves(z.object({ auth: z.object({ host: z.string().default('h'), apiKey: z.string().optional() }) }));
      expect(s.find((l) => l.path === 'auth.host')).toMatchObject({ sensitivity: 'public', defaultValue: 'h' });
      expect(s.find((l) => l.path === 'auth.apiKey')?.sensitivity).toBe('secret');
    });

    it('read-only, advanced, facets and optionality come down from groups and the setting', () => {
      const g = z.object({ n: z.number() }).meta({ readOnly: true, facets: ['layout', 'advanced'] });
      const l = leafOf(z.object({ g }), 'g.n');
      expect(l).toMatchObject({ readOnly: true, advanced: true });
      expect(l.facets).toEqual(expect.arrayContaining(['layout', 'advanced']));
      expect(leafOf(z.object({ g: z.object({ n: z.number() }) }).meta({ readOnly: true }), 'g.n').readOnly).toBe(true);
      expect(leafOf(z.object({ g: z.object({ n: z.number() }) }), 'g.n').required).toBe(true);
      expect(leafOf(z.object({ g: z.object({ n: z.number() }).optional() }), 'g.n').required).toBe(false);
      expect(describeLeaves(z.object({ n: z.number() }).meta({ hidden: true }))).toEqual([]);
    });

    it('a schema that contains itself stops there as one structured field instead of overflowing', () => {
      const Node: z.ZodObject<z.ZodRawShape> = z.object({
        label: z.string().default('x'),
        get child() {
          return Node.optional();
        },
      } as never);
      const leaves = describeLeaves(Node);
      expect(leaves.map((l) => l.path)).toEqual(['label', 'child']);
      expect(leaves.find((l) => l.path === 'child')?.isStructured).toBe(true);
    });

    it('a declared default the leaf rejects is not reported as its default', () => {
      const s = z.object({ n: z.number().min(1).max(10).default(4) }).default({ n: 99 });
      expect(describeLeaves(s)[0].defaultValue).toBe(4);
    });

    it('a facets map with a key like toString does not break the lookup', () => {
      expect(() => describeLeaves(z.object({ toString: z.string().optional() }), { facets: {} })).not.toThrow();
    });

    it('the whole dotted prefix is judged as the host judges its key (secrets.gadget, api.key)', () => {
      const inner = z.object({ host: z.string().default('h'), port: z.number().default(3) });
      for (const prefix of ['secrets.gadget', ['secrets', 'gadget'], 'api.key', ['api', 'key']]) {
        for (const l of describeLeaves(inner, { prefix })) {
          expect(l.sensitivity).toBe('secret');
          expect(l.defaultValue).toBeUndefined();
        }
      }
      expect(describeLeaves(inner, { prefix: 'gadget.host' })[0].sensitivity).toBe('public');
    });

    it('a secret leaf under a plain group under a secret setting is secret too', () => {
      const l = describeLeaves(z.object({ g: z.object({ v: z.string().default('x') }) }).meta({ secret: true }))[0];
      expect(l).toMatchObject({ sensitivity: 'secret', widget: 'secret', defaultValue: undefined });
    });

    it('two objects that refer to each other stop at the repeat; one object reused in two places is walked in both', () => {
      const A: z.ZodObject<z.ZodRawShape> = z.object({ n: z.number().default(1), get b() { return B.optional(); } } as never);
      const B: z.ZodObject<z.ZodRawShape> = z.object({ m: z.number().default(2), get a() { return A.optional(); } } as never);
      expect(describeLeaves(A).map((l) => l.path)).toEqual(['n', 'b.m', 'b.a']);
      const shared = z.object({ v: z.number().default(1) });
      expect(describeLeaves(z.object({ left: shared, right: shared })).map((l) => l.path)).toEqual(['left.v', 'right.v']);
    });

    it('a schema rebuilt on every access cannot grow without bound', () => {
      const mk = (): z.ZodObject<z.ZodRawShape> => z.object({ get l() { return mk().optional(); }, get r() { return mk().optional(); } } as never);
      expect(describeLeaves(mk()).length).toBeLessThan(1000);
    }, 30_000);

    it('facets keyed by the prefix itself apply to every leaf, and editable:false or advanced meta on a group comes down', () => {
      const l = describeLeaves(z.object({ g: z.object({ n: z.number().optional() }).meta({ editable: false, advanced: true }) }), { prefix: 'gadget', facets: { gadget: ['plugins'] } })[0];
      expect(l).toMatchObject({ readOnly: true, advanced: true });
      expect(l.facets).toContain('plugins');
    });

    it('a secret name split across a group boundary (api > key, private > key) is judged as the dotted key', () => {
      const leaf = (schema: z.ZodType, prefix?: string) => describeLeaves(schema, { prefix });
      const a = leaf(z.object({ key: z.string().default('sk-1') }), 'api')[0];
      expect(a).toMatchObject({ path: 'api.key', sensitivity: 'secret', defaultValue: undefined });
      const b = leaf(z.object({ api: z.object({ key: z.string().default('sk-2') }) }), 'openai')[0];
      expect(b).toMatchObject({ path: 'openai.api.key', sensitivity: 'secret', defaultValue: undefined });
      const c = leaf(z.object({ private: z.object({ key: z.string().default('PEM') }) }))[0];
      expect(c).toMatchObject({ path: 'private.key', sensitivity: 'secret', defaultValue: undefined });
      // an unrelated pair stays public
      expect(leaf(z.object({ editor: z.object({ size: z.number().default(3) }) }))[0].sensitivity).toBe('public');
    });

    it('a secret meta survives .readonly(), .catch(), .prefault(), .pipe() and sitting in the middle of the chain', () => {
      const inner = z.object({ value: z.string().default('hunter2') });
      const wrapped: Record<string, z.ZodType> = {
        readonly: inner.meta({ secret: true }).readonly(),
        catch: inner.meta({ secret: true }).catch({ value: 'c' }),
        prefault: inner.meta({ secret: true }).prefault({}),
        pipe: inner.meta({ secret: true }).pipe(z.object({ value: z.string() })),
        middle: inner.optional().meta({ secret: true }).default({ value: 'x' }),
      };
      for (const [name, schema] of Object.entries(wrapped)) {
        const l = describeLeaves(z.object({ g: schema }))[0];
        expect(l, name).toMatchObject({ sensitivity: 'secret', defaultValue: undefined });
        const top = describeLeaves(schema)[0];
        expect(top, `${name} (the setting itself)`).toMatchObject({ sensitivity: 'secret', defaultValue: undefined });
      }
    });

    it('a secret meta on the output side of a pipe, in z.preprocess or inside z.lazy is seen too', () => {
      const secret = z.string().meta({ secret: true });
      const cases: Record<string, z.ZodType> = {
        pipeOut: z.string().pipe(secret).default('pw'),
        preprocess: z.preprocess((v) => v, secret).default('pw'),
        lazy: z.lazy(() => secret).default('pw'),
      };
      for (const [name, v] of Object.entries(cases)) {
        expect(describeLeaves(z.object({ v }))[0], name).toMatchObject({ sensitivity: 'secret', defaultValue: undefined });
      }
    });

    it('a leaf wrapper read and a group-level dotted judgement each matter on their own', () => {
      expect(describeLeaves(z.object({ v: z.string().meta({ secret: true }).readonly().default('pw') }))[0]).toMatchObject({ sensitivity: 'secret', defaultValue: undefined });
      // the leaf says public, the dotted group path `api.key` still makes it secret (a leaf inherits from its group)
      const l = describeLeaves(z.object({ api: z.object({ key: z.object({ value: z.string().meta({ sensitivity: 'public' }).default('v') }) }) }))[0];
      expect(l).toMatchObject({ path: 'api.key.value', sensitivity: 'secret', defaultValue: undefined });
    });

    it('a group cut off by the budget keeps no default (it may hold a secret nested inside)', () => {
      const mk = (): z.ZodObject<z.ZodRawShape> => z.object({ get l() { return mk().optional(); }, get r() { return mk().optional(); } } as never);
      const deep = describeLeaves(mk()).filter((l) => l.defaultValue !== undefined);
      expect(deep).toEqual([]);
    });
  });
});
