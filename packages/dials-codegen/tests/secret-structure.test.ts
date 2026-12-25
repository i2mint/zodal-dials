/** The JSON schema describes a secret setting by its structure only, at every depth (all values here are invented). */
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { defineDials } from '@zodal/dials-core';
import { toJsonSchema, toPrompt } from '../src/index.js';

const VALUE = 'INVENTED-VALUE';
const secret = () => z.string().meta({ secret: true });

type Tree = { v: string; kids?: Tree[] };
const tree = (): z.ZodType<Tree> => {
  const node: z.ZodType<Tree> = z.lazy(() => z.object({ v: secret().default(VALUE), kids: z.array(node).optional() })) as never;
  return node;
};
const shared = (id: string) => z.object({ api: z.object({ key: z.string().default(VALUE) }) }).meta({ id });

const shapes: Record<string, () => z.ZodType> = {
  'a text': () => secret().default(VALUE),
  'a wrapped text': () => secret().default(VALUE).readonly().describe('x'),
  'a preprocessed text': () => z.preprocess((x) => x, secret().default(VALUE)),
  'a codec': () => z.codec(z.string(), secret(), { decode: (x) => x, encode: (x) => x }).default(VALUE),
  'a list in an object': () => z.object({ a: z.array(secret()).default([VALUE]) }).default({ a: [VALUE] }),
  'a name split over two levels': () => z.object({ api: z.object({ key: z.string().default(VALUE) }) }).prefault({ api: {} }),
  'a schema that refers to itself': tree,
  'one that refers to itself, with a default': () => tree().default({ v: VALUE }),
  'a schema with an id': () => shared('One'),
  'a list of one with an id': () => z.array(shared('Two')).default([{ api: { key: VALUE } }]),
  'a literal in an object': () => z.object({ token: z.literal(VALUE) }),
  'a literal or nothing': () => z.object({ token: z.union([z.literal(VALUE), z.null()]).default(null) }),
  'choices in a record': () => z.record(z.string(), z.object({ password: z.enum([VALUE, 'other']) })),
  'a record with fixed keys': () => z.record(z.enum([VALUE, 'other']), z.string()).meta({ secret: true }),
  'a tuple': () => z.tuple([z.object({ token: z.literal(VALUE) }), z.number()]),
  'either of two objects': () =>
    z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('a'), token: z.literal(VALUE) }),
      z.object({ kind: z.literal('b'), password: z.string().default(VALUE) }),
    ]),
  'both of two objects': () => z.intersection(z.object({ token: z.literal(VALUE) }), z.object({ a: z.number() })),
  'a pattern': () => secret().regex(new RegExp(`^${VALUE}$`)),
  'a start': () => secret().startsWith(VALUE),
  'examples and other notes': () => z.string().meta({ secret: true, examples: [VALUE], example: VALUE, placeholder: VALUE }),
  'notes named as keywords': () => z.string().meta({ secret: true, items: [VALUE], anyOf: VALUE, properties: { a: VALUE } }),
  'a field named as a keyword': () => z.object({ default: secret().default(VALUE), enum: secret().default(VALUE) }),
  'one that JSON schema cannot tell': () => z.object({ token: z.literal(VALUE), when: z.date() }).default({ token: VALUE, when: new Date(0) }),
};

describe('a secret setting in the JSON schema', () => {
  for (const [name, make] of Object.entries(shapes)) {
    it(`carries no value of it: ${name}`, () => {
      const dials = defineDials(z.object({ box: make(), size: z.number().default(3) }));
      expect(dials.sensitivityFor('box')).toBe('secret');
      const schema = toJsonSchema(dials);
      expect(JSON.stringify(schema)).not.toContain(VALUE);
      expect((schema.properties as Record<string, unknown>).size).toMatchObject({ type: 'number', default: 3 });
    });
  }

  it('nor does what is said of the settings as a whole', () => {
    const said = { apiKey: VALUE };
    const dials = defineDials(z.object({ apiKey: z.string().optional() }).meta({ examples: [said], default: said, example: said, title: 'All' }));
    const schema = toJsonSchema(dials);
    expect(JSON.stringify(schema)).not.toContain(VALUE);
    expect(schema.title).toBe('All');
  });

  it('nor does the prompt', () => {
    const dials = defineDials(z.object({ apiKey: z.enum([VALUE, 'other']), theme: z.enum(['light', 'dark']) }));
    expect(toPrompt(dials)).not.toContain(VALUE);
    expect(toPrompt(dials)).toContain('light | dark');
  });

  it.each([
    ['described', (all: z.ZodObject) => all.describe('All of them')],
    ['checked', (all: z.ZodObject) => all.refine(() => true)],
    ['both', (all: z.ZodObject) => all.refine(() => true).meta({ id: 'Second' }).describe('All of them')],
  ])('settings that have an id, and are then %s, are written as any others', (_, derive) => {
    const all = z.object({ apiKey: z.string().default(VALUE), size: z.number() });
    const schema = toJsonSchema(defineDials(derive(all.meta({ id: 'Settings' })) as typeof all));
    expect(schema).toMatchObject({ type: 'object', properties: { apiKey: { type: 'string' }, size: { type: 'number' } }, additionalProperties: false });
    expect(JSON.stringify(schema)).not.toContain(VALUE);
    for (const gone of ['required', '$ref', '$defs']) expect(schema).not.toHaveProperty(gone);
  });

  it('accepts each of several options, also where only a value told them apart', () => {
    const option = (kind: string) => z.object({ kind: z.literal(kind), token: z.string() });
    const auth = toJsonSchema(defineDials(z.object({ auth: z.discriminatedUnion('kind', [option('basic'), option('bearer')]) })));
    const { auth: given } = auth.properties as Record<string, Record<string, unknown>>;
    expect(given).not.toHaveProperty('oneOf'); // "exactly one" refuses a value that fits both
    expect(given!.anyOf).toHaveLength(2);
  });

  it('keeps its structure: types, field names, descriptions, what is required', () => {
    const dials = defineDials(
      z.object({
        llm: z
          .object({ model: z.string().describe('Which one').default('small'), apiKey: z.string(), tags: z.array(z.string()).optional() })
          .describe('The model to ask'),
      }),
    );
    expect((toJsonSchema(dials).properties as Record<string, unknown>).llm).toEqual({
      type: 'object',
      description: 'The model to ask',
      properties: {
        model: { type: 'string', description: 'Which one' },
        apiKey: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['model', 'apiKey'],
      additionalProperties: false,
    });
  });

  it('keeps its lists and choices, and with `keepRequired` what the settings require', () => {
    const dials = defineDials(
      z.object({
        login: z.object({ password: z.string(), pair: z.tuple([z.string(), z.number()]), either: z.union([z.string(), z.number()]) }).and(z.object({ user: z.string() })),
        size: z.number(),
      }),
    );
    const schema = toJsonSchema(dials, { keepRequired: true, title: 'Mine', $id: 'x' });
    expect(schema).toMatchObject({ title: 'Mine', $id: 'x', $schema: expect.any(String), required: ['login', 'size'] });
    const [first, second] = (schema.properties as { login: { allOf: { properties: object }[] } }).login.allOf;
    expect(first!.properties).toEqual({
      password: { type: 'string' },
      pair: { type: 'array', prefixItems: [{ type: 'string' }, { type: 'number' }] },
      either: { anyOf: [{ type: 'string' }, { type: 'number' }] },
    });
    expect(second!.properties).toEqual({ user: { type: 'string' } });
  });

  it('refuses no key that only a pattern allows, of the secret or of the settings', () => {
    const patternProperties = { '^x-': {} };
    const dials = defineDials(z.object({ box: z.object({ token: z.string() }).meta({ patternProperties }) }).meta({ patternProperties }));
    const schema = toJsonSchema(dials) as { additionalProperties: unknown; properties: { box: object } };
    expect(schema.additionalProperties).toBe(true);
    expect(schema.properties.box).not.toHaveProperty('additionalProperties');
  });

  it('data of another setting that looks like a reference keeps no definition', () => {
    const like = { $ref: '#/$defs/Login' };
    const inner = z.object({ y: z.number() }).meta({ id: 'Inner' });
    const outer = z.object({ default: inner }).meta({ id: 'Outer' });
    const byPattern = z.looseRecord(z.string().regex(/default/), z.object({ z: z.number() }).meta({ id: 'Point' }));
    const schema = toJsonSchema(defineDials(z.object({ login: shared('Login'), note: z.any().default(like), outer, byPattern }))) as { $defs: object };
    expect(Object.keys(schema.$defs).sort()).toEqual(['Inner', 'Outer', 'Point']);
    expect(JSON.stringify(schema)).not.toContain(VALUE);
  });

  it('leaves the shared definitions of the other settings', () => {
    const point = z.object({ x: z.number().default(1), get next() { return point.optional(); } }).meta({ id: 'Point' });
    const dials = defineDials(z.object({ from: point, to: point, login: shared('Login') }));
    const schema = toJsonSchema(dials) as { $defs: object; properties: Record<string, unknown> };
    expect(Object.keys(schema.$defs)).toEqual(['Point']);
    expect(schema.properties.from).toEqual({ $ref: '#/$defs/Point' });
  });
});
