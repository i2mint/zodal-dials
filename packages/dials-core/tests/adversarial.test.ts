/**
 * Adversarial regression suite — the vectors found by the checkpoint critics. Each case would have
 * been RED before the hardening fixes and is GREEN after: prototype-pollution safety, RFC 6902
 * strictness (MUST-error cases), copy-invert undo, secret masking across provenance/conflicts/
 * explain/nested/out-of-schema, the broadened secret heuristic, honest mergedFrom, and the
 * documented UNSET-abstains-under-deep-merge behavior.
 */
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { applyJsonPatch, applyMergePatch, invertJsonPatch } from '../src/patch.js';
import { deepClone } from '../src/util.js';
import { resolve } from '../src/cascade.js';
import { defineDials } from '../src/define-dials.js';
import { classifySensitivity } from '../src/schema.js';
import { UNSET, isSecretRef } from '../src/model.js';
import type { JsonPatchOp, MergeStrategy, ScopedLayer } from '../src/model.js';

const SECRET = 'super-secret-token-DO-NOT-LEAK';
const deepMerge = (): MergeStrategy => 'deep-merge';

function leaks(value: unknown, needle: string): boolean {
  if (typeof value === 'string') return value.includes(needle);
  if (Array.isArray(value)) return value.some((v) => leaks(v, needle));
  if (value && typeof value === 'object') return Object.values(value).some((v) => leaks(v, needle));
  return false;
}

describe('prototype-pollution hardening', () => {
  it('applyJsonPatch refuses to write through __proto__ and does not pollute', () => {
    expect(() => applyJsonPatch({}, [{ op: 'add', path: '/__proto__/polluted', value: true }])).toThrow();
    expect((({}) as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('applyMergePatch skips __proto__ keys', () => {
    const out = applyMergePatch({ a: 1 }, JSON.parse('{"__proto__":{"polluted":true},"b":2}'));
    expect(out).toEqual({ a: 1, b: 2 });
    expect((({}) as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('deepClone preserves a literal __proto__ own key without corrupting the prototype', () => {
    const src = JSON.parse('{"__proto__":{"x":1},"safe":2}');
    const clone = deepClone(src);
    expect(Object.getPrototypeOf(clone)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(clone, '__proto__')).toBe(true);
    expect((clone as { safe: number }).safe).toBe(2);
    expect((({}) as Record<string, unknown>).x).toBeUndefined();
  });
});

describe('RFC 6902 strictness — MUST-error cases', () => {
  it.each<[string, JsonPatchOp[]]>([
    ['add out of range', [{ op: 'add', path: '/a/5', value: 9 }]],
    ['add leading zero', [{ op: 'add', path: '/a/01', value: 9 }]],
    ['add negative', [{ op: 'add', path: '/a/-1', value: 9 }]],
    ['replace empty token', [{ op: 'replace', path: '/a/', value: 9 }]],
  ])('%s throws', (_label, ops) => {
    expect(() => applyJsonPatch({ a: [1] }, ops)).toThrow();
  });

  it('test against a non-existent member fails (not undefined === undefined)', () => {
    expect(() => applyJsonPatch({ a: [1] }, [{ op: 'test', path: '/a/5', value: undefined }])).toThrow();
  });

  it('add with "-" still appends to the array', () => {
    expect(applyJsonPatch({ a: [1] }, [{ op: 'add', path: '/a/-', value: 2 }])).toEqual({ a: [1, 2] });
  });

  it('invertJsonPatch undoes a copy that overwrote an existing member', () => {
    const before = { a: 1, b: 2 };
    const ops: JsonPatchOp[] = [{ op: 'copy', from: '/a', path: '/b' }];
    const after = applyJsonPatch(before, ops);
    expect(after).toEqual({ a: 1, b: 1 });
    expect(applyJsonPatch(after, invertJsonPatch(ops, before))).toEqual(before);
  });
});

describe('secret masking covers every result surface', () => {
  const dials = defineDials(z.object({ 'network.apiKey': z.string().optional() }));
  const stack: ScopedLayer[] = [
    { scope: 'workspace', layer: { 'network.apiKey': `OLD-${SECRET}` } },
    { scope: 'user', layer: { 'network.apiKey': SECRET } },
  ];

  it('conflicts never carry plaintext under maskSecrets', () => {
    expect(leaks(dials.resolve(stack, { maskSecrets: true }).conflicts, SECRET)).toBe(false);
  });

  it('provenance and explain() never carry plaintext under maskSecrets', () => {
    const masked = dials.resolve(stack, { maskSecrets: true });
    expect(leaks(masked.provenance, SECRET)).toBe(false);
    const prov = dials.explain('network.apiKey', stack, { maskSecrets: true });
    expect(leaks(prov, SECRET)).toBe(false);
    expect(isSecretRef(prov?.value)).toBe(true);
  });

  it('a secret nested in an object-valued setting is classified secret and masked whole', () => {
    const d = defineDials(z.object({ network: z.object({ host: z.string(), apiKey: z.string() }).optional() }));
    expect(d.sensitivityFor('network')).toBe('secret');
    const masked = d.resolve([{ scope: 'user', layer: { network: { host: 'h', apiKey: SECRET } } }], { maskSecrets: true });
    expect(leaks(masked.effective, SECRET)).toBe(false);
    expect(isSecretRef(masked.effective.network)).toBe(true);
  });

  it('an out-of-schema secret-named key is classified secret (fail-safe), not public', () => {
    const d = defineDials(z.object({ 'editor.theme': z.string().default('dark') }));
    expect(d.sensitivityFor('adhoc.api_key')).toBe('secret');
    const masked = d.resolve([{ scope: 'user', layer: { 'adhoc.api_key': SECRET } }], { maskSecrets: true });
    expect(leaks(masked.effective, SECRET)).toBe(false);
  });
});

describe('broadened secret name heuristic', () => {
  it.each([
    ['service.apiKeys', 'secret'],
    ['service.api_keys', 'secret'],
    ['db.passwordHash', 'secret'],
    ['oauth.refreshToken', 'secret'],
    ['ssh.privateKeyPath', 'secret'],
    ['vault.secretId', 'secret'],
    ['ui.keyboard', 'public'],
    ['text.tokenize', 'public'],
    ['org.secretary', 'public'],
  ])('classifySensitivity(%s) === %s', (key, expected) => {
    expect(classifySensitivity(key)).toBe(expected);
  });
});

describe('provenance honesty + UNSET under deep-merge', () => {
  it('mergedFrom excludes a fully-shadowed lower object', () => {
    const r = resolve(
      [
        { scope: 'low', layer: { o: { k: 'low' } } },
        { scope: 'high', layer: { o: { k: 'high' } } },
      ],
      { strategyFor: deepMerge },
    );
    expect(r.effective.o).toEqual({ k: 'high' });
    expect(r.provenance.o.mergedFrom).toBeUndefined(); // 'low' contributed no surviving leaf
  });

  it('mergedFrom lists both scopes when each owns a surviving leaf', () => {
    const r = resolve(
      [
        { scope: 'low', layer: { o: { a: 1 } } },
        { scope: 'high', layer: { o: { b: 2 } } },
      ],
      { strategyFor: deepMerge },
    );
    expect(r.effective.o).toEqual({ a: 1, b: 2 });
    expect(r.provenance.o.mergedFrom).toEqual(['low', 'high']);
  });

  it('UNSET abstains from a deep-merge (does not sever lower contributors) — documented', () => {
    const r = resolve(
      [
        { scope: 'low', layer: { o: { fromLow: 1 } } },
        { scope: 'mid', layer: { o: UNSET } },
        { scope: 'high', layer: { o: { fromHigh: 2 } } },
      ],
      { strategyFor: deepMerge },
    );
    expect(r.effective.o).toEqual({ fromLow: 1, fromHigh: 2 });
  });

  it('mergedFrom attributes by surviving-leaf origin, not naive leave-one-out (identical leaves)', () => {
    const r = resolve(
      [
        { scope: 's1', layer: { o: { a: 1 } } },
        { scope: 's2', layer: { o: { a: 1 } } }, // identical leaf, redundant with s1
        { scope: 's3', layer: { o: { b: 2 } } },
      ],
      { strategyFor: deepMerge },
    );
    expect(r.effective.o).toEqual({ a: 1, b: 2 });
    // genuinely a merge of two distinct origins — must NOT collapse to undefined/single-scope
    expect(r.provenance.o.mergedFrom).toEqual(['s2', 's3']);
  });
});

describe('secrets nested in containers (array / record / tuple / union / deep) are classified secret', () => {
  const cases: Array<[string, z.ZodType]> = [
    ['array of objects', z.array(z.object({ apiKey: z.string() }))],
    ['record of objects', z.record(z.string(), z.object({ password: z.string() }))],
    ['tuple with secret object', z.tuple([z.string(), z.object({ token: z.string() })])],
    ['union with secret object', z.union([z.string(), z.object({ secret: z.string() })])],
    ['3-level nested object', z.object({ a: z.object({ b: z.object({ accessToken: z.string() }) }) })],
  ];
  it.each(cases)('%s -> secret + masked whole', (_label, field) => {
    const d = defineDials(z.object({ box: field.optional() }));
    expect(d.sensitivityFor('box')).toBe('secret');
    // the offending value, however nested, must not leak under maskSecrets
    const payload =
      _label === 'array of objects'
        ? [{ apiKey: SECRET }]
        : _label === 'record of objects'
          ? { k: { password: SECRET } }
          : _label === 'tuple with secret object'
            ? ['x', { token: SECRET }]
            : _label === 'union with secret object'
              ? { secret: SECRET }
              : { a: { b: { accessToken: SECRET } } };
    const masked = d.resolve([{ scope: 'user', layer: { box: payload } }], { maskSecrets: true });
    expect(leaks(masked.effective, SECRET)).toBe(false);
    expect(isSecretRef(masked.effective.box)).toBe(true);
  });

  it('a non-secret container stays public', () => {
    const d = defineDials(z.object({ rows: z.array(z.object({ name: z.string(), count: z.number() })).optional() }));
    expect(d.sensitivityFor('rows')).toBe('public');
  });
});

describe('a declared secret is found under every wrapper, and its default stays masked (#55)', () => {
  const secret = z.string().meta({ secret: true });
  const wrapped: Record<string, z.ZodType> = {
    optional: secret.optional(),
    nullable: secret.nullable().default(SECRET),
    default: secret.default(SECRET),
    prefault: secret.prefault(SECRET),
    catch: secret.catch(SECRET),
    readonly: secret.default(SECRET).readonly(),
    nonoptional: secret.optional().nonoptional(),
    'pipe, input side': secret.pipe(z.string()).default(SECRET),
    'pipe, output side': z.string().pipe(secret).default(SECRET),
    transform: secret.transform((v) => v).prefault(SECRET),
    preprocess: z.preprocess((v) => v, secret).default(SECRET),
    lazy: z.lazy(() => secret).default(SECRET),
    'middle of a chain': z.string().optional().meta({ secret: true }).default(SECRET),
    'sensitivity spelling, deep': z.string().meta({ sensitivity: 'secret' }).catch('').readonly().default(SECRET),
  };
  it.each(Object.entries(wrapped))('%s', (_label, field) => {
    const inside: Record<string, z.ZodType> = { plain: field, nested: z.object({ value: field }), list: z.array(field) };
    for (const [key, schema] of Object.entries(inside)) {
      const d = defineDials(z.object({ [key]: schema }));
      expect(d.sensitivityFor(key)).toBe('secret');
      expect(leaks(d.resolve([], { maskSecrets: true }), SECRET)).toBe(false);
    }
  });

  it('the strictest layer wins: an outer `public` does not undo an inner secret', () => {
    expect(classifySensitivity('a.b', secret.readonly().meta({ sensitivity: 'public' }))).toBe('secret');
    expect(classifySensitivity('a.b', z.string().meta({ sensitivity: 'sensitive' }).catch('').meta({ sensitivity: 'public' }))).toBe('sensitive');
  });

  it('`public` still overrides a secret-looking name, under a wrapper too', () => {
    expect(classifySensitivity('llm.maxTokens', z.number().meta({ sensitivity: 'public' }).catch(1).readonly())).toBe('public');
  });
});

describe('a secret name split over two levels (#55)', () => {
  const split = z.object({ key: z.string() }).default({ key: SECRET });
  it.each([
    ['in one setting', 'openai', z.object({ api: split })],
    ['across the setting boundary', 'api', split],
    ['through a list', 'api', z.array(z.object({ key: z.string() }))],
    ['through a record and a union', 'openai', z.object({ api: z.record(z.string(), z.union([z.string(), z.object({ key: z.string() })])) })],
    ['under a wrapper unwrap does not know', 'openai', z.object({ api: split.readonly() }).catch({ api: { key: SECRET } })],
  ] as Array<[string, string, z.ZodType]>)('%s, like the flat key would be', (_label, key, field) => {
    expect(classifySensitivity(`${key}.api.key`)).toBe('secret');
    expect(classifySensitivity(key, field)).toBe('secret');
  });

  it('a nested field that declares itself public is not judged by its name', () => {
    const shown = z.string().meta({ sensitivity: 'public' });
    expect(classifySensitivity('api', z.object({ key: shown, url: z.string() }))).toBe('public');
    expect(classifySensitivity('llm', z.object({ maxTokens: z.number().meta({ sensitivity: 'public' }) }))).toBe('public');
    expect(classifySensitivity('api', z.object({ key: shown, token: z.string() }))).toBe('secret');
    // the same schema, met first where names do not count
    const pair = z.object({ apiKey: z.string() });
    expect(classifySensitivity('x', z.object({ a: pair.meta({ sensitivity: 'public' }), b: z.object({ a: pair }) }))).toBe('secret');
  });

  it('a `key` under another name stays public', () => {
    expect(classifySensitivity('shortcut', z.object({ save: z.object({ key: z.string() }) }))).toBe('public');
  });
});

describe('the search for a nested secret reaches every container and always ends (#55)', () => {
  it.each([
    ['record with fixed key names', z.record(z.enum(['apiKey', 'host']), z.string())],
    ['record key that completes a name', z.object({ api: z.record(z.enum(['key', 'host']), z.string()) })],
    ['template literal', z.templateLiteral(['Bearer ', z.string().meta({ secret: true })])],
    ['promise', z.promise(z.object({ password: z.string() }))],
    ['codec', z.codec(z.string(), z.object({ password: z.string() }), { decode: (v) => ({ password: v }), encode: (v) => v.password })],
    ['intersection', z.object({ a: z.string() }).and(z.object({ password: z.string() }))],
    ['tuple rest', z.tuple([z.string()]).rest(z.object({ password: z.string() }))],
    ['catchall', z.object({ a: z.string() }).catchall(z.string().meta({ secret: true }))],
    ['map', z.map(z.string(), z.object({ password: z.string() }))],
    ['set', z.set(z.object({ password: z.string() }))],
  ] as Array<[string, z.ZodType]>)('%s', (_label, field) => {
    expect(classifySensitivity('box', field)).toBe('secret');
  });

  it('depth and field order do not matter', () => {
    const shared = z.object({ inner: z.object({ v: z.string().meta({ secret: true }) }) });
    let deep: z.ZodType = shared;
    for (let i = 0; i < 12; i++) deep = z.object({ [`l${i}`]: deep });
    expect(classifySensitivity('box', deep)).toBe('secret');
    expect(classifySensitivity('box', z.object({ deep, shared }))).toBe('secret');
    expect(classifySensitivity('box', z.object({ shared, deep }))).toBe('secret');
    let wrapped: z.ZodType = z.string().meta({ secret: true });
    for (let i = 0; i < 20; i++) wrapped = wrapped.transform((v) => v);
    expect(classifySensitivity('box', wrapped)).toBe('secret');
  });

  it('a declared secret inside beats what the container declares; a secret name inside does not', () => {
    const holder = z.object({ v: z.string().meta({ secret: true }) });
    const named = z.object({ apiKey: z.string() });
    for (const sensitivity of ['public', 'sensitive'] as const) {
      expect(classifySensitivity('box', holder.meta({ sensitivity }))).toBe('secret');
      expect(classifySensitivity('box', named.meta({ sensitivity }))).toBe(sensitivity);
    }
  });

  it('a large ordinary schema stays public', () => {
    const literals = Array.from({ length: 5_000 }, (_, i) => z.literal(`v${i}`));
    expect(classifySensitivity('box', z.union(literals))).toBe('public');
    expect(classifySensitivity('box', z.object(Object.fromEntries(literals.map((l, i) => [`f${i}`, l]))))).toBe('public');
    const many = (n: number, make: () => z.ZodType) => z.object(Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}`, make()])));
    expect(classifySensitivity('box', many(1_000, () => z.array(z.string())))).toBe('public');
    expect(classifySensitivity('box', many(1_000, () => z.object({ fg: z.string(), bg: z.array(z.object({ x: z.number() })) })))).toBe('public');
  });

  it('a schema shared by two keys is judged under both, whatever separators the keys hold', () => {
    const shared = z.object({ key: z.string() });
    for (const inner of ['_', '', '-', 'a.'] as const) {
      const last = inner === 'a.' ? 'api.' : inner;
      const box = z.object({ x: z.object({ [inner]: shared }), api: z.object({ [last]: shared }) });
      expect(classifySensitivity('box', box)).toBe('secret');
    }
  });

  it("a record's fixed keys are names, partial and lazy ones too, and its value is judged under them only", () => {
    const keys = z.enum(['apiKey', 'host']);
    expect(classifySensitivity('box', z.partialRecord(keys, z.string()))).toBe('secret');
    expect(classifySensitivity('box', z.partialRecord(z.literal('password'), z.string()))).toBe('secret');
    expect(classifySensitivity('box', z.record(z.lazy(() => keys) as never, z.string()))).toBe('secret');
    expect(classifySensitivity('box', z.partialRecord(z.enum(['host', 'port']), z.string()))).toBe('public');
    const github = z.object({ key: z.string() });
    expect(classifySensitivity('api', z.record(z.enum(['github']), github))).toBe(classifySensitivity('api', z.object({ github })));
  });

  it('a record whose keys are a union names the keys of every option, and is open only through an option that is', () => {
    const ends = [z.record, z.partialRecord] as const;
    const [secretKeys, plainKeys, more] = [z.enum(['apiKey', 'host']), z.enum(['host', 'port']), z.literal('x')];
    for (const record of ends) {
      const box = (...keys: z.ZodType[]) => classifySensitivity('box', record(z.union(keys as [z.ZodType]) as never, z.string()));
      expect(box(secretKeys, more)).toBe('secret');
      expect(box(more, z.union([plainKeys, secretKeys]))).toBe('secret');
      expect(box(secretKeys, z.string())).toBe('secret'); // named, next to any other key
      expect(box(plainKeys, more)).toBe('public');
      expect(box(plainKeys, z.string())).toBe('public');
    }
    // under named keys only, `key` is `github.key`; under any key at all it stays `api.key`
    const github = z.object({ key: z.string() });
    expect(classifySensitivity('api', z.partialRecord(z.union([z.enum(['github']), z.literal('gitlab')]), github))).toBe('public');
    expect(classifySensitivity('api', z.partialRecord(z.union([z.enum(['github']), z.string()]), github))).toBe('secret');
  });

  describe('every form of key schema that can be a secret name is judged by it (#64)', () => {
    const [secretKeys, plainKeys] = [z.enum(['apiKey', 'host']), z.enum(['host', 'port'])];
    const toSecret = (): string => 'apiKey';
    const forms: Array<[string, z.ZodType, 'secret' | 'public']> = [
      ['an enum', secretKeys, 'secret'],
      ['a plain enum', plainKeys, 'public'],
      ['any text', z.string(), 'public'],
      ['any text, changed', z.string().trim().transform((v) => v.toLowerCase()), 'public'],
      ['a one-part template', z.templateLiteral([secretKeys]), 'secret'],
      ['a plain one-part template', z.templateLiteral([plainKeys]), 'public'],
      ['a name put together by a template', z.templateLiteral(['api', z.enum(['Key', 'Host'])]), 'secret'],
      ['a plain name put together by a template', z.templateLiteral(['api', z.enum(['Url', 'Host'])]), 'public'],
      ['a template with free text at the end', z.templateLiteral(['token_', z.string()]), 'secret'],
      ['a template with free text at the start', z.templateLiteral([z.number(), '_password']), 'secret'],
      ['a template with a part that may be left out', z.templateLiteral(['api', z.literal('X').optional(), 'Key']), 'secret'],
      ['an intersection of enums', z.intersection(secretKeys, z.enum(['apiKey', 'port'])), 'secret'],
      ['an intersection with free text', z.intersection(z.string(), secretKeys), 'secret'],
      ['an intersection that leaves the secret name out', z.intersection(secretKeys, plainKeys), 'public'],
      ['an intersection of unions', z.intersection(z.union([plainKeys, z.literal('token')]), z.union([z.literal('token'), z.literal('x')])), 'secret'],
      ['fixed names changed by a function', z.enum(['k']).transform(toSecret), 'secret'],
      ['fixed names changed by a check', z.enum(['k']).overwrite(toSecret as never), 'secret'],
      ['fixed names changed by a custom check', z.enum(['k']).check((ctx) => void (ctx.value = 'apiKey' as never)), 'secret'],
      ['fixed names with a refinement', z.enum(['k']).refine(() => true), 'public'],
      ['fixed names next to free text, changed', z.union([z.enum(['k']), z.string()]).transform(toSecret), 'secret'],
      ['fixed names changed one step later', z.enum(['k']).pipe(z.string()).transform(toSecret), 'secret'],
      ['fixed names changed by one option', z.enum(['k']).pipe(z.union([z.literal('k'), z.transform(toSecret)]) as never), 'secret'],
      ['a codec that names a secret', z.codec(z.string(), secretKeys, { decode: toSecret as never, encode: (v) => v }), 'secret'],
      ['a codec from fixed names to text', z.codec(z.enum(['k']), z.string(), { decode: toSecret, encode: () => 'k' as const }), 'secret'],
      ['a codec between plain names', z.codec(z.enum(['k']), plainKeys, { decode: () => 'host' as const, encode: () => 'k' as const }), 'public'],
      ['free text made into fixed names', z.preprocess((v) => String(v).trim(), plainKeys), 'public'],
      ['free text made into fixed names, one secret', z.preprocess((v) => String(v).trim(), secretKeys), 'secret'],
      ['a fallback', plainKeys.catch('apiKey' as never), 'secret'],
      ['a fallback made from what it caught', plainKeys.catch((ctx) => (ctx.value === 'x' ? 'apiKey' : 'host') as never), 'secret'],
      ['a plain fallback', plainKeys.catch('host'), 'public'],
      ['a lazy one', z.lazy(() => z.templateLiteral([secretKeys])), 'secret'],
    ];
    it.each(forms)('%s', (_label, key, expected) => {
      expect(classifySensitivity('box', z.record(key as never, z.string()))).toBe(expected);
      expect(classifySensitivity('box', z.partialRecord(key as never, z.string()))).toBe(expected);
      expect(classifySensitivity('box', z.map(key, z.string()))).toBe(expected);
      expect(classifySensitivity('box', z.object({ in: z.array(z.map(z.union([z.literal('x'), key]), z.string())) }))).toBe(expected);
    });

    it('names in a map are judged with the name above them, and a public value is not judged by name', () => {
      expect(classifySensitivity('box', z.object({ api: z.map(z.enum(['key', 'host']), z.string()) }))).toBe('secret');
      // the value is also judged without its key, except under the listed names of a record
      const github = z.object({ key: z.string() });
      expect(classifySensitivity('api', z.map(z.enum(['github']), github))).toBe('secret');
      expect(classifySensitivity('api', z.record(z.templateLiteral(['git', z.enum(['hub'])]), github))).toBe('secret');
      expect(classifySensitivity('api', z.record(z.nan() as never, github))).toBe('secret');
      expect(classifySensitivity('api', z.record(z.intersection(z.enum(['github']), z.string()), github))).toBe('secret');
      expect(classifySensitivity('api', z.record(z.enum(['github']), github))).toBe('public');
      const shown = z.string().meta({ sensitivity: 'public' });
      expect(classifySensitivity('box', z.map(z.enum(['k']).transform(toSecret), shown))).toBe('public');
      expect(classifySensitivity('box', z.map(secretKeys, z.string()).meta({ sensitivity: 'public' }))).toBe('public');
    });

    it('a value that declares itself secret is, whatever its keys are', () => {
      const hidden = z.string().meta({ secret: true });
      expect(classifySensitivity('box', z.map(z.intersection(z.enum(['a']).nullable(), z.enum(['b']).nullable()), hidden))).toBe('secret');
      expect(classifySensitivity('box', z.map(z.boolean(), hidden))).toBe('secret');
      expect(classifySensitivity('box', z.map(z.boolean().transform(toSecret), z.string()))).toBe('secret');
    });

    it('a function over fixed names inside a list or an object key is not told either', () => {
      const name = z.enum(['k']);
      const keys = [z.tuple([name]).transform(([v]) => v), z.array(name).transform(([v]) => v), z.object({ name }).transform((v) => v.name), z.object({}).catchall(name.transform(toSecret)), z.set(name).transform((v) => [...v][0]), z.string().transform(toSecret).prefault('k')];
      for (const key of keys) expect(classifySensitivity('box', z.map(key as z.ZodType, z.string()))).toBe('secret');
      const plain = [z.tuple([z.number(), z.number()]), z.object({ x: z.number(), kind: name }), z.array(z.string()).transform((v) => v.join()), z.date()];
      for (const key of plain) expect(classifySensitivity('box', z.map(key as z.ZodType, z.string()))).toBe('public');
    });

    it('a bound on the names is no way past them, and a shared enum counts once', () => {
      const gaps = (n: number) => Array.from({ length: n }, () => z.literal('_').optional());
      for (const n of [5, 14, 15, 30]) expect(classifySensitivity('box', z.record(z.templateLiteral([secretKeys, ...gaps(n)]), z.string()))).toBe('secret');
      const thousand = z.enum(Array.from({ length: 1000 }, (_, i) => `n${i}`) as [string]);
      expect(classifySensitivity('box', z.record(z.union(Array.from({ length: 25 }, () => z.union([thousand])) as never), z.string()))).toBe('public');
    });

    it('keys that refer to themselves, or are too many to list, end on the safe side', () => {
      const loop: z.ZodType = z.lazy(() => z.union([z.literal('a'), loop]));
      expect(classifySensitivity('box', z.map(z.intersection(loop, loop), z.string()))).toBe('secret');
      const ten = z.enum(Array.from({ length: 10 }, (_, i) => `v${i}`) as [string]);
      expect(classifySensitivity('box', z.record(z.templateLiteral([ten, ten, ten]), z.string()))).toBe('public');
      expect(classifySensitivity('box', z.record(z.templateLiteral(Array.from({ length: 12 }, () => ten)), z.string()))).toBe('secret');
    });
  });

  it('an object getter that names a schema not made yet is secret, and still works once it is made', () => {
    let later: z.ZodType | undefined;
    const field = z.object({
      get b() {
        if (!later) throw new ReferenceError('not made yet');
        return later;
      },
    });
    expect(classifySensitivity('box', field)).toBe('secret');
    expect(classifySensitivity('box', z.array(field).optional())).toBe('secret');
    later = z.string();
    expect(classifySensitivity('box', field)).toBe('public');
    expect(field.parse({ b: 'v' })).toEqual({ b: 'v' });
  });

  it('a record whose union of keys is built afresh at every turn ends, on the safe side', () => {
    const keys = (): z.ZodType => z.lazy(() => z.union([z.enum(['a']), keys()]));
    expect(classifySensitivity('box', z.record(keys() as never, z.string()))).toBe('secret');
    // one record in another, each with such keys: the first that is met settles it
    const nested = (depth: number): z.ZodType => z.record(keys() as never, depth === 0 ? z.string() : nested(depth - 1));
    expect(classifySensitivity('box', nested(30))).toBe('secret');
    const endless = (): z.ZodType => z.record(keys() as never, z.lazy(endless));
    expect(classifySensitivity('box', endless())).toBe('secret');
    // and one that brings a thousand new names at every turn
    let turn = 0;
    const naming = (): z.ZodType => z.lazy(() => z.union([z.enum(Array.from({ length: 1000 }, (_, i) => `n${turn}_${i}`) as [string]), (turn++, naming())]));
    expect(classifySensitivity('box', z.record(naming() as never, z.string()))).toBe('secret');
  }, 60_000);

  it('a schema built afresh that branches ends, on the safe side, before it has been built out', () => {
    let made = 0;
    const branch = (depth: number): z.ZodType => z.lazy(() => (made++, depth === 0 ? z.string() : z.object({ l: branch(depth - 1), r: branch(depth - 1) })));
    expect(classifySensitivity('tree', branch(40))).toBe('secret');
    expect(made).toBeLessThan(25_000);
    const wide = z.object(Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`f_${i}`, z.object({ v: z.string() })])));
    expect(classifySensitivity('tree', wide)).toBe('public');
  }, 20_000);

  it('a field that is no schema yet is secret, not a crash', () => {
    let later: z.ZodType | undefined;
    expect(classifySensitivity('box', z.lazy(() => z.object({ a: later as z.ZodType })))).toBe('secret');
  });

  it('a z.lazy that cannot be read yet is secret, and still works once it can', () => {
    let later: z.ZodType | undefined;
    const field = z.lazy(() => {
      if (!later) throw new Error('not made yet');
      return later;
    });
    expect(classifySensitivity('box', field)).toBe('secret');
    later = z.string();
    expect(classifySensitivity('box', field)).toBe('public');
    expect(field.parse('v')).toBe('v');
    const endless = (): z.ZodType => z.lazy(endless);
    expect(classifySensitivity('box', endless())).toBe('secret');
  });

  type Tree = { name: string; kids: Tree[] };
  it('a schema that contains itself is public, or secret by what it holds', () => {
    const tree: z.ZodType<Tree> = z.lazy(() => z.object({ name: z.string(), kids: z.array(tree) }));
    expect(classifySensitivity('tree', tree)).toBe('public');
    const holder: z.ZodType = z.lazy(() => z.object({ kids: z.array(holder), password: z.string() }));
    expect(classifySensitivity('tree', holder)).toBe('secret');
    // `key` is only a secret name under `api`, one turn of the loop further
    const loop: z.ZodType = z.lazy(() => z.object({ key: z.string(), api: loop.optional() }));
    expect(classifySensitivity('tree', loop)).toBe('secret');
  });

  it('a wide schema that refers to itself under many names is not a deep one', () => {
    const expr: z.ZodType = z.lazy(() => union);
    const kinds = Array.from({ length: 60 }, (_, i) => z.object({ [`left_${i}`]: expr, [`right_${i}`]: expr, [`body_${i}`]: z.array(expr), [`cond_${i}`]: expr }));
    const union = z.union(kinds as unknown as [z.ZodType, z.ZodType]);
    expect(classifySensitivity('formula', expr)).toBe('public');
    const node: z.ZodType = z.lazy(() => z.object(Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`f_${i}`, node.optional()]))));
    expect(classifySensitivity('tree', node)).toBe('public');
  });

  it('a space around a key does not hide a secret name split over two levels', () => {
    const shared = z.object({ key: z.string() });
    expect(classifySensitivity('box', z.object({ api: shared, 'api ': shared }))).toBe('secret');
    expect(classifySensitivity('box', z.object({ 'api ': shared }))).toBe('secret');
  });

  it('a schema built afresh at every turn ends, on the safe side', () => {
    const fresh = (): z.ZodType => z.lazy(() => z.object(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`k${i}`, fresh()]))));
    expect(classifySensitivity('tree', fresh())).toBe('secret');
  });
});
