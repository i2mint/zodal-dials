/** combine / resolveConflicts: two peer mappings without a precedence, conflicts as part of the result. */
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { combine, combineStrategyFrom, concealSecrets, defineDials, isSecretRef, makeSecretRef, pathKey, resolve, resolveConflicts, UNSET } from '../src/index.js';
import type { Sensitivity } from '../src/index.js';
import { combine as lightCombine } from '../src/cascade-entry.js';

describe('combine: union', () => {
  it('keeps what either side has, and what both agree on', () => {
    const r = combine({ theme: 'dark', size: 12 }, { theme: 'dark', wrap: true });
    expect(r.value).toEqual({ theme: 'dark', size: 12, wrap: true });
    expect(r.conflicts).toEqual([]);
  });

  it('a key set to different values is a conflict, and neither side wins it', () => {
    const r = combine({ theme: 'dark', size: 12 }, { theme: 'light', size: 12 }, { sources: ['mine', 'theirs'] });
    expect(r.value).toEqual({ size: 12 }); // the conflicted key is not decided
    expect(r.conflicts).toEqual([{ path: ['theme'], key: 'theme', a: 'dark', b: 'light', sources: ['mine', 'theirs'], reason: 'different' }]);
    // order of the arguments changes which side is `a`, never what is kept
    expect(combine({ theme: 'light' }, { theme: 'dark' }).conflicts[0]).toMatchObject({ a: 'light', b: 'dark' });
  });

  it('nested objects combine key by key, and a conflict carries its whole path', () => {
    const r = combine({ editor: { font: { size: 12, family: 'mono' }, wrap: true } }, { editor: { font: { size: 14, family: 'mono' }, tabs: 2 } });
    expect(r.value).toEqual({ editor: { font: { family: 'mono' }, wrap: true, tabs: 2 } });
    expect(r.conflicts.map((c) => [c.path, c.key, c.a, c.b])).toEqual([[['editor', 'font', 'size'], 'editor.font.size', 12, 14]]);
  });

  it('an object against a scalar, and null against a value, are conflicts; equal falsy values agree', () => {
    expect(combine({ x: { a: 1 } }, { x: 5 }).conflicts).toHaveLength(1);
    expect(combine({ x: null }, { x: 0 }).conflicts).toHaveLength(1);
    expect(combine({ x: 0, y: false, z: '' }, { x: 0, y: false, z: '' })).toEqual({ value: { x: 0, y: false, z: '' }, conflicts: [] });
  });

  it('a key with the value undefined on one side is a value, not an absence (own keys decide)', () => {
    expect(combine({ a: undefined }, { a: 1 }).conflicts).toHaveLength(1);
  });
});

describe('combine: intersection', () => {
  it('keeps only what both sides hold equal, and a clash is still a conflict', () => {
    const r = combine({ theme: 'dark', size: 12, only: 1 }, { theme: 'light', size: 12, other: 2 }, { mode: 'intersection' });
    expect(r.value).toEqual({ size: 12 });
    expect(r.conflicts.map((c) => c.key)).toEqual(['theme']);
  });

  it('two objects that share nothing keep nothing, not an empty object', () => {
    expect(combine({ g: { a: 1 } }, { g: { b: 2 } }, { mode: 'intersection' }).value).toEqual({});
    expect(combine({ g: {} }, { g: {} }, { mode: 'intersection' }).value).toEqual({ g: {} });
  });
});

describe('combine: per-key strategies', () => {
  it("'set': two lists are sets, never a conflict (union: either; intersection: both)", () => {
    const strategyFor = (p: readonly string[]) => (p[0] === 'tags' ? ('set' as const) : undefined);
    expect(combine({ tags: ['a', 'b'] }, { tags: ['b', 'c'] }, { strategyFor }).value).toEqual({ tags: ['a', 'b', 'c'] });
    expect(combine({ tags: ['a', 'b'] }, { tags: ['b', 'c'] }, { strategyFor, mode: 'intersection' }).value).toEqual({ tags: ['b'] });
    expect(combine({ tags: [{ k: 1, j: 2 }] }, { tags: [{ j: 2, k: 1 }] }, { strategyFor }).value).toEqual({ tags: [{ k: 1, j: 2 }] }); // structural
  });

  it("'ordered': shared items must be in the same order, else it is a conflict about the order", () => {
    const strategyFor = () => 'ordered' as const;
    const ok = combine({ cols: ['a', 'b', 'c'] }, { cols: ['a', 'c', 'd'] }, { strategyFor });
    expect(ok.value).toEqual({ cols: ['a', 'b', 'c', 'd'] });
    const clash = combine({ cols: ['a', 'b'] }, { cols: ['b', 'a'] }, { strategyFor });
    expect(clash.value).toEqual({});
    expect(clash.conflicts).toMatchObject([{ key: 'cols', reason: 'order' }]);
  });

  it("'conflict' makes a whole object clash instead of merging it; a function is the value's own algebra", () => {
    expect(combine({ o: { a: 1 } }, { o: { a: 1, b: 2 } }, { strategyFor: () => 'conflict' }).conflicts).toHaveLength(1);
    // a filter: OR for a union, AND for an intersection
    const filters = (p: readonly string[]) =>
      p[0] === 'filter'
        ? (a: unknown, b: unknown, mode: 'union' | 'intersection') => ({ value: { [mode === 'union' ? 'or' : 'and']: [a, b] } })
        : undefined;
    expect(combine({ filter: { x: 1 } }, { filter: { y: 2 } }, { strategyFor: filters }).value).toEqual({ filter: { or: [{ x: 1 }, { y: 2 }] } });
    expect(combine({ filter: { x: 1 } }, { filter: { y: 2 } }, { strategyFor: filters, mode: 'intersection' }).value).toEqual({ filter: { and: [{ x: 1 }, { y: 2 }] } });
    expect(combine({ f: 1 }, { f: 2 }, { strategyFor: () => () => ({ conflict: true as const }) }).conflicts).toHaveLength(1);
  });

  it("from a dials definition: deep-merge merges, append is a set, replace clashes", () => {
    const dials = defineDials(
      z.object({
        ui: z.object({ a: z.number().optional(), b: z.number().optional() }).meta({ mergeStrategy: 'deep-merge' }),
        tags: z.array(z.string()).default([]).meta({ mergeStrategy: 'append' }),
        theme: z.string().default('light'),
      }),
    );
    const r = combine({ ui: { a: 1 }, tags: ['x'], theme: 'dark' }, { ui: { b: 2 }, tags: ['y', 'x'], theme: 'light' }, { strategyFor: combineStrategyFrom(dials.mergeStrategyFor) });
    expect(r.value).toEqual({ ui: { a: 1, b: 2 }, tags: ['x', 'y'] });
    expect(r.conflicts.map((c) => c.key)).toEqual(['theme']);
  });
});

describe('combine: safety', () => {
  it('never changes its inputs, and returns copies', () => {
    const a = { o: { list: [1] }, k: 1 };
    const b = { o: { list: [2] }, m: { n: 1 } };
    const snapshot = JSON.stringify([a, b]);
    const r = combine(a, b, { strategyFor: (p) => (p.join('.') === 'o.list' ? 'set' : undefined) });
    expect(JSON.stringify([a, b])).toBe(snapshot);
    (r.value.m as { n: number }).n = 99;
    expect(b.m.n).toBe(1);
  });

  it('a literal __proto__ key is a plain key, and pollutes nothing', () => {
    const a = JSON.parse('{"__proto__": {"polluted": 1}, "x": 1}');
    const b = JSON.parse('{"__proto__": {"polluted": 2}, "y": 2}');
    const r = combine(a, b);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(r.conflicts.map((c) => c.path)).toEqual([['__proto__', 'polluted']]);
    expect(Object.keys(r.value).sort()).toEqual(['__proto__', 'x', 'y']);
    expect(Object.getPrototypeOf(r.value)).toBe(Object.prototype);
  });

  it('is also in the zod-free cascade entry', () => {
    expect(lightCombine({ a: 1 }, { a: 1 }).conflicts).toEqual([]);
    expect(pathKey(['a', 'b'])).toBe('a.b');
  });
});

describe('resolveConflicts', () => {
  const result = () => combine({ theme: 'dark', editor: { size: 12 } }, { theme: 'light', editor: { size: 14 }, wrap: true });

  it('settles each conflict by a side or a value, and says what is left open', () => {
    const r = resolveConflicts(result(), (c) => (c.key === 'theme' ? 'b' : undefined));
    expect(r.value).toEqual({ theme: 'light', editor: {}, wrap: true });
    expect(r.conflicts.map((c) => c.key)).toEqual(['editor.size']);
    const done = resolveConflicts(result(), { theme: 'a', 'editor.size': { value: 13 } });
    expect(done).toEqual({ value: { theme: 'dark', editor: { size: 13 }, wrap: true }, conflicts: [] });
  });

  it('a side that has no value there leaves the key out; the result is not changed in place', () => {
    const r = combine({ x: 1 }, {});
    expect(r.conflicts).toEqual([]);
    const c = combine({ x: { y: 1 } }, { x: 5 });
    const before = JSON.stringify(c);
    resolveConflicts(c, () => 'b');
    expect(JSON.stringify(c)).toBe(before);
  });
});

describe('secrets in conflicts (#57)', () => {
  const dials = defineDials(z.object({ theme: z.string(), apiKey: z.string(), llm: z.object({ model: z.string(), apiKey: z.string() }).optional() }));
  const { sensitivityFor } = dials;
  const [mine, theirs] = ['PLAIN-mine', 'PLAIN-theirs'];

  it('shows a SecretRef for each side, and settles with the real value', () => {
    const r = combine({ theme: 'dark', apiKey: mine }, { theme: 'light', apiKey: theirs }, { sensitivityFor });
    const [theme, key] = [r.conflicts[0]!, r.conflicts[1]!];
    expect(theme).toMatchObject({ a: 'dark', b: 'light' });
    expect('masked' in theme).toBe(false);
    expect(key).toMatchObject({ key: 'apiKey', a: { _tag: 'SecretRef', isSet: true }, b: { _tag: 'SecretRef', isSet: true }, masked: true });
    expect(JSON.stringify(r)).not.toContain('PLAIN');
    expect(JSON.stringify(structuredClone(r))).not.toContain('PLAIN');
    const half = resolveConflicts(r, { theme: 'a' });
    expect(JSON.stringify(half)).not.toContain('PLAIN');
    expect(resolveConflicts(half, { apiKey: 'b' })).toEqual({ value: { theme: 'dark', apiKey: theirs }, conflicts: [] });
    expect(resolveConflicts(r, { apiKey: { value: 'new' } }).value).toEqual({ apiKey: 'new' });
  });

  it('a side with an empty secret says it is not set', () => {
    expect(combine({ apiKey: '' }, { apiKey: mine }, { sensitivityFor }).conflicts[0]).toMatchObject({ a: { isSet: false }, b: { isSet: true } });
  });

  it('masks a secret inside an object or a list that conflicts as a whole, and one under a secret container', () => {
    const byName = (key: string) => (/apiKey$|^vault$/.test(key) ? 'secret' : 'public') as 'secret' | 'public';
    const strategyFor = () => undefined;
    const asWhole = combine({ llm: { model: 'm1', apiKey: mine } }, { llm: { model: 'm2', apiKey: theirs } }, { sensitivityFor: byName, strategyFor: (path) => (path[0] === 'llm' ? 'conflict' : undefined) });
    expect(asWhole.conflicts[0]).toMatchObject({ a: { model: 'm1', apiKey: { _tag: 'SecretRef', key: 'llm.apiKey' } }, b: { model: 'm2' }, masked: true });
    expect(resolveConflicts(asWhole, { llm: 'a' }).value).toEqual({ llm: { model: 'm1', apiKey: mine } });
    const list = combine({ servers: [{ host: 'h', apiKey: mine }] }, { servers: 'none' }, { sensitivityFor: byName, strategyFor });
    expect(list.conflicts[0]).toMatchObject({ a: [{ host: 'h', apiKey: { _tag: 'SecretRef' } }], b: 'none' });
    const under = combine({ vault: { entry: mine } }, { vault: { entry: theirs } }, { sensitivityFor: byName });
    expect(under.conflicts[0]).toMatchObject({ key: 'vault.entry', a: { _tag: 'SecretRef' }, b: { _tag: 'SecretRef' } });
    expect(JSON.stringify([asWhole, list, under])).not.toContain('PLAIN');
  });

  it('a copy of a masked conflict is refused, not settled with its SecretRef', () => {
    const r = combine({ apiKey: mine }, { apiKey: theirs }, { sensitivityFor });
    expect(() => resolveConflicts(structuredClone(r), { apiKey: 'a' })).toThrow(/not the conflict object combine\(\) returned/);
    expect(() => resolveConflicts({ ...r, conflicts: [new Proxy(r.conflicts[0]!, {})] }, { apiKey: 'a' })).toThrow(/not the conflict object/);
    expect(resolveConflicts(structuredClone(r), { apiKey: { value: 'typed' } }).value).toEqual({ apiKey: 'typed' });
  });

  it('the SecretRef that was shown is never written over the secret', () => {
    const r = combine({ apiKey: mine }, { apiKey: theirs }, { sensitivityFor });
    expect(() => resolveConflicts(r, (c) => ({ value: c.a }))).toThrow(/would overwrite the secret/);
    expect(() => resolveConflicts(r, (c) => ({ value: { deep: [c.b] } }))).toThrow(/would overwrite the secret/);
    const ref = makeSecretRef('apiKey', true); // a side that was one already may be kept
    const stored = combine({ apiKey: ref }, { apiKey: '' }, { sensitivityFor });
    expect(resolveConflicts(stored, (c) => ({ value: c.a })).value).toEqual({ apiKey: ref });
    const own = makeSecretRef('vault/new', true);
    expect(resolveConflicts(r, { apiKey: { value: own } }).value).toEqual({ apiKey: own });
  });

  it('a secret shown as the very SecretRef the other side holds is still not overwritten', () => {
    const byName = (key: string) => (/apiKey$/.test(key) ? 'secret' : 'public') as 'secret' | 'public';
    const ref = makeSecretRef('llm.apiKey', true);
    const r = combine({ llm: { model: 'm1', apiKey: mine } }, { llm: { model: 'm2', apiKey: ref } }, { sensitivityFor: byName, strategyFor: (path) => (path[0] === 'llm' ? 'conflict' : undefined) });
    expect(() => resolveConflicts(r, (c) => ({ value: { ...(c.a as object), model: 'edited' } }))).toThrow(/would overwrite the secret/);
    expect(resolveConflicts(r, { llm: 'a' }).value).toEqual({ llm: { model: 'm1', apiKey: mine } });
    expect(resolveConflicts(r, { llm: 'b' }).value).toEqual({ llm: { model: 'm2', apiKey: ref } });
  });

  it('a real definition: an object with a secret field is hidden whole, its public fields too', () => {
    const r = combine({ llm: { model: 'm1', apiKey: mine } }, { llm: { model: 'm2', apiKey: mine } }, { sensitivityFor });
    expect(r.conflicts).toMatchObject([{ key: 'llm.model', a: { _tag: 'SecretRef' }, b: { _tag: 'SecretRef' }, masked: true }]);
    expect(resolveConflicts(r, { 'llm.model': 'b' }).value).toEqual({ llm: { model: 'm2', apiKey: mine } });
  });

  it('hides what it cannot look into, what a SecretRef should not carry, and a key judged without its list index', () => {
    class Account { apiKey = mine; }
    const sides: [unknown, unknown][] = [
      [new Account(), 1],
      [[new Account()], 1],
      [new Map([['apiKey', mine]]), 1],
      [{ _tag: 'SecretRef', key: 'x', isSet: true, value: mine }, 1],
      [[{ key: mine }], 1],
      [{ 0: { key: mine } }, 1],
      [Object.assign(new Date(0), { apiKey: mine }), 1],
    ];
    for (const [a, b] of sides) {
      const r = combine({ api: a }, { api: b }, { sensitivityFor });
      expect(r.conflicts[0]!.masked).toBe(true);
      expect(JSON.stringify(r) + String((r.conflicts[0]!.a as { apiKey?: string }).apiKey)).not.toContain('PLAIN');
      expect(resolveConflicts(r, { api: 'a' }).value).toEqual({ api: a });
    }
    const day = new Date(0);
    expect(combine({ day }, { day: 1 }, { sensitivityFor }).conflicts[0]).toMatchObject({ a: day, b: 1 });
  });

  it('a number in the path is asked about with it and without it, in a list or a record', () => {
    const only = (secret: string) => ({ sensitivityFor: (key: string) => (key === secret ? 'secret' : 'public') as 'secret' | 'public' });
    const accounts = { 12: { servers: [{ key: mine }] } };
    for (const secret of ['accounts.12.servers.0.key', 'accounts.12.servers.key', 'accounts.servers.key']) {
      expect(JSON.stringify(combine({ accounts }, { accounts: 1 }, only(secret))), secret).not.toContain('PLAIN');
    }
    const merged = combine({ api: { 0: { key: mine } } }, { api: { 0: { key: theirs } } }, only('api.key'));
    expect(JSON.stringify(merged)).not.toContain('PLAIN');
  });

  it('a shown SecretRef is no value for another conflict either, nor when its text is changed', () => {
    const r = combine({ apiKey: mine, token: mine, theme: 1 }, { apiKey: theirs, token: theirs, theme: 2 }, { sensitivityFor });
    const shown = r.conflicts[0]!.a as object;
    expect(() => resolveConflicts(r, { token: { value: shown } })).toThrow(/would overwrite the secret/);
    expect(() => resolveConflicts(r, { apiKey: { value: { ...shown, masked: 'set' } } })).toThrow(/would overwrite the secret/);
    expect(resolveConflicts(r, { theme: { value: 3 } }).value).toEqual({ theme: 3 });
  });

  it('asks sensitivityFor as a method of the options, and hides what is under a secret setting next to a number key', () => {
    const options = { secretKey: 'apiKey', sensitivityFor(key: string) { return key === this.secretKey ? ('secret' as const) : ('public' as const); } };
    expect(JSON.stringify(combine({ apiKey: mine }, { apiKey: theirs }, options).conflicts)).not.toContain('PLAIN');
    expect(JSON.stringify(combine({ 1: { apiKey: { 1: mine } } }, { 1: { apiKey: { 1: theirs } } }, options).conflicts)).not.toContain('PLAIN');
  });

  it('masks a conflict about order, and one a function answers', () => {
    const [one, two] = [{ apiKey: mine }, { apiKey: theirs }];
    const order = combine({ servers: [one, two] }, { servers: [two, one] }, { sensitivityFor, strategyFor: () => 'ordered' });
    expect(order.conflicts[0]).toMatchObject({ reason: 'order', masked: true });
    const answered = combine({ apiKey: mine }, { apiKey: theirs }, { sensitivityFor, strategyFor: () => () => ({ conflict: true }) });
    expect(answered.conflicts[0]).toMatchObject({ masked: true });
    expect(JSON.stringify([order, answered])).not.toContain('PLAIN');
  });

  it('concealSecrets hides a value met again inside itself, and only there', () => {
    const loop: Record<string, unknown> = { name: 'n', apiKey: mine };
    loop.self = loop;
    loop.list = [loop, 1];
    const hidden = (key: string) => makeSecretRef(key, true);
    expect(concealSecrets(loop, sensitivityFor)).toEqual({ name: 'n', apiKey: hidden('apiKey'), self: hidden('self'), list: [hidden('list.0'), 1] });
    const list: unknown[] = ['x'];
    list.push(list);
    expect(concealSecrets(list, () => 'public', { path: ['v'] })).toEqual(['x', hidden('v.1')]);
    // every node linked to every other: each is written out once, not once per way to reach it
    const nodes = Array.from({ length: 40 }, (_, i): Record<string, unknown> => ({ i, apiKey: mine }));
    for (const node of nodes) node.links = nodes;
    let refs = 0;
    const shown = concealSecrets(nodes[0], sensitivityFor, { onStandIn: () => void refs++ });
    expect(refs).toBeLessThan(5_000);
    expect(JSON.stringify(shown)).not.toContain('PLAIN');
    expect(concealSecrets(UNSET, () => 'public')).toBe(UNSET);
    const twice = { x: 1 };
    const beside = { a: twice, b: [twice, twice] };
    expect(concealSecrets(beside, () => 'public')).toBe(beside); // shared, not inside itself
  });

  it('NaN is a value like another: not masked, with the option or without', () => {
    for (const options of [{}, { sensitivityFor }]) {
      for (const x of [NaN, [NaN]]) expect('masked' in combine({ x }, { x: 1 }, options).conflicts[0]!).toBe(false);
    }
  });

  it('nothing is masked without sensitivityFor, nor a side that is already a SecretRef', () => {
    expect(combine({ apiKey: mine }, { apiKey: theirs }).conflicts[0]).toEqual({ path: ['apiKey'], key: 'apiKey', a: mine, b: theirs, sources: ['a', 'b'], reason: 'different' });
    const ref = makeSecretRef('apiKey', true);
    const r = combine({ apiKey: ref }, { apiKey: theirs }, { sensitivityFor });
    expect(r.conflicts[0]!.a).toEqual(ref);
    expect(resolveConflicts(r, { apiKey: 'a' }).value).toEqual({ apiKey: ref });
  });
});

describe('the view-overlay use case: a saved view is a sparse layer over the default view', () => {
  it("two peer views combine (conflicts shown), and the settled result is one more layer over the default, resolved with provenance", () => {
    const defaults = { sort: 'name', columns: ['name', 'size'], density: 'comfortable' };
    const mine = { sort: 'size', density: 'compact' }; // a sparse view: only what it changes
    const shared = { sort: 'date', density: 'compact' };
    const both = combine(mine, shared, { sources: ['mine', 'shared'] });
    expect(both.conflicts.map((c) => [c.key, c.a, c.b])).toEqual([['sort', 'size', 'date']]);
    expect(both.value).toEqual({ density: 'compact' }); // what the two peers agree on, not what either overrides
    const settled = resolveConflicts(both, { sort: 'a' });
    expect(settled.conflicts).toEqual([]);
    const resolved = resolve(
      [
        { scope: 'default', layer: defaults },
        { scope: 'view', layer: settled.value },
      ],
      {},
    );
    expect(resolved.effective).toEqual({ sort: 'size', columns: ['name', 'size'], density: 'compact' });
    expect(resolved.provenance.density!.winningScope).toBe('view');
    expect(resolved.provenance.columns!.winningScope).toBe('default');
  });
});

describe('review round 1 (#52): choices, ordered lists, safety', () => {
  it('resolveConflicts takes a side by letter or by its source name, and throws on anything else', () => {
    const r = combine({ sort: 'size' }, { sort: 'date' }, { sources: ['mine', 'shared'] });
    expect(resolveConflicts(r, { sort: 'mine' }).value).toEqual({ sort: 'size' });
    expect(resolveConflicts(r, { sort: 'shared' }).value).toEqual({ sort: 'date' });
    expect(() => resolveConflicts(r, { sort: 'A' as never })).toThrow(/unknown choice/);
    expect(() => resolveConflicts(r, { sort: null as never })).toThrow(/unknown choice/);
    expect(() => resolveConflicts(r, { sort: {} as never })).toThrow(/unknown choice/);
  });

  it('{ value: undefined } deletes the key; a record only answers its own keys (constructor, toString are not choices)', () => {
    const r = combine({ x: 1, constructor: 'a' }, { x: 2, constructor: 'b' });
    const del = resolveConflicts(r, { x: { value: undefined }, constructor: 'b' });
    expect(Object.keys(del.value)).toEqual(['constructor']);
    expect(del.conflicts).toEqual([]);
    const open = resolveConflicts(combine({ toString: 1 }, { toString: 2 }), {});
    expect(open.conflicts.map((c) => c.key)).toEqual(['toString']);
    const open2 = resolveConflicts(combine({ constructor: 1 }, { constructor: 2 }), {});
    expect(open2.conflicts).toHaveLength(1);
  });

  it('a record refuses two conflicts that share a dotted key', () => {
    const r = combine({ 'a.b': 1, a: { b: 1 } }, { 'a.b': 2, a: { b: 2 } });
    expect(r.conflicts).toHaveLength(2);
    expect(() => resolveConflicts(r, { 'a.b': 'a' })).toThrow(/share the key/);
    expect(resolveConflicts(r, (c) => (c.path.length === 1 ? 'a' : 'b')).conflicts).toEqual([]);
  });

  it("'ordered': items only the second list has go after their predecessor in it; duplicates do not conflict", () => {
    const strategyFor = () => 'ordered' as const;
    expect(combine({ c: ['name', 'size'] }, { c: ['name', 'date', 'size'] }, { strategyFor }).value).toEqual({ c: ['name', 'date', 'size'] });
    expect(combine({ c: ['name', 'date', 'size'] }, { c: ['name', 'size'] }, { strategyFor }).value).toEqual({ c: ['name', 'date', 'size'] });
    expect(combine({ c: ['a', 'a', 'b'] }, { c: ['a', 'b'] }, { strategyFor }).conflicts).toEqual([]);
    expect(combine({ c: ['x'] }, { c: ['y', 'x'] }, { strategyFor }).value).toEqual({ c: ['y', 'x'] });
  });

  it("'ordered' keeps a run of new items in their order, and puts the first list's items first in a shared gap; an agreed list keeps no duplicates", () => {
    const strategyFor = () => 'ordered' as const;
    expect(combine({ c: ['x'] }, { c: ['x', 'n', 'm'] }, { strategyFor }).value).toEqual({ c: ['x', 'n', 'm'] });
    expect(combine({ c: ['x', 'p'] }, { c: ['x', 'n'] }, { strategyFor }).value).toEqual({ c: ['x', 'p', 'n'] });
    expect(combine({ c: ['a', 'a'] }, { c: ['a', 'a'] }, { strategyFor }).value).toEqual({ c: ['a'] });
  });

  it('the two sources must be told apart from each other and from the letters', () => {
    expect(() => combine({}, {}, { sources: ['x', 'x'] })).toThrow(/different names/);
    expect(() => combine({}, {}, { sources: ['b', 'a'] })).toThrow(/different names/);
    const names = ['mine', 'theirs'] as [string, string];
    const r = combine({ k: 1 }, { k: 2 }, { sources: names });
    names[0] = 'changed';
    expect(r.conflicts[0]!.sources).toEqual(['mine', 'theirs']);
  });

  it("'set' and 'merge' on values of the wrong kind fall through to equal-or-conflict; they never merge a scalar", () => {
    expect(combine({ k: 1 }, { k: 1 }, { strategyFor: () => 'set' }).conflicts).toEqual([]);
    expect(combine({ k: 1 }, { k: 2 }, { strategyFor: () => 'set' }).conflicts).toHaveLength(1);
    expect(combine({ k: [1] }, { k: 2 }, { strategyFor: () => 'merge' }).conflicts).toHaveLength(1);
  });

  it('a function strategy gets copies, must answer an object, and what it returns is copied', () => {
    const a = { f: { n: 1 } };
    const b = { f: { n: 2 } };
    const held = { n: 7 };
    const r = combine(a, b, {
      strategyFor: () => (x: unknown) => {
        (x as { n: number }).n = 99; // a strategy that mutates its argument must not reach the caller's data
        return { value: held };
      },
    });
    expect(a.f.n).toBe(1);
    (r.value.f as { n: number }).n = 5;
    expect(held.n).toBe(7); // what the strategy answered is copied
    expect(() => combine({ f: 1 }, { f: 2 }, { strategyFor: () => (() => undefined) as never })).toThrow(/must answer/);
    expect(() => combine({ f: 1 }, { f: 2 }, { strategyFor: () => () => ({ conflict: false }) as never })).toThrow(/must answer/);
  });

  it("a conflict's values do not share structure with the inputs; an empty set intersection is [] (a real value)", () => {
    const a = { o: { n: [1] } };
    const r = combine(a, { o: 5 });
    (r.conflicts[0]!.a as { n: number[] }).n.push(2);
    expect(a.o.n).toEqual([1]);
    expect(combine({ t: ['a'] }, { t: ['b'] }, { mode: 'intersection', strategyFor: () => 'set' }).value).toEqual({ t: [] });
  });
});

describe('peers that hold themselves (#67)', () => {
  type Loop = { n: number; me?: unknown; list?: unknown[] };
  const loop = (n: number): Loop => {
    const l: Loop = { n };
    l.me = l;
    l.list = [l];
    return l;
  };
  /** `count` objects that each lead to every one of them. */
  const mesh = (count: number, n = 0) => {
    const nodes: Record<string, unknown>[] = Array.from({ length: count }, () => ({ n }));
    for (const node of nodes) nodes.forEach((other, i) => (node[`to${i}`] = other));
    return nodes[0]!;
  };

  it('are one value: they agree, or they are one conflict', () => {
    const agreed = combine({ v: loop(1), other: 1 }, { v: loop(1), other: 2 });
    expect(agreed.conflicts.map((c) => c.key)).toEqual(['other']);
    const copy = agreed.value.v as Loop;
    expect([copy.me === copy, copy.list![0] === copy]).toEqual([true, true]);

    const [a, b] = [loop(1), loop(2)];
    const { value, conflicts } = combine({ v: { l: a, x: 1 } }, { v: { l: b, y: 2 } });
    expect(value).toEqual({ v: { x: 1, y: 2 } }); // what is around them still combines key by key
    expect(conflicts.map((c) => c.key)).toEqual(['v.l']);
    const settled = resolveConflicts({ value, conflicts }, { 'v.l': 'b' }).value as { v: { l: Loop } };
    expect(settled.v.l).not.toBe(b);
    expect([settled.v.l.n, settled.v.l.me === settled.v.l]).toEqual([2, true]);
  });

  it('end whatever the strategy, and when many lead to each other', () => {
    for (const strategy of ['merge', 'conflict', 'set', 'ordered'] as const) {
      for (const make of [loop, (n: number) => [loop(n), n], (n: number) => mesh(30, n)]) {
        const strategyFor = () => strategy;
        expect(combine({ v: make(1) }, { v: make(1) }, { strategyFor }).conflicts, strategy).toEqual([]);
        expect(() => combine({ v: make(1) }, { v: make(2) }, { strategyFor, sensitivityFor: () => 'public' })).not.toThrow();
      }
    }
    const whole = loop(1) as unknown as Record<string, unknown>;
    expect(combine(whole, whole).conflicts).toEqual([]);
    expect(combine(whole, loop(2) as unknown as Record<string, unknown>).conflicts.map((c) => c.key)).toEqual(['n', 'me', 'list']);
  });

  it('one that holds itself beside one that does not combines key by key', () => {
    const { value, conflicts } = combine({ v: loop(1) }, { v: { n: 1, extra: 2 } });
    expect(conflicts).toEqual([]);
    expect(value.v).toMatchObject({ n: 1, extra: 2 });
    expect(combine({ v: { n: 2 } }, { v: loop(1) }).conflicts.map((c) => c.key)).toEqual(['v.n']);
  });

  it('one that is there twice, and leads nowhere back, is still copied twice', () => {
    const shared = { n: 1 };
    const { value } = combine({ v: { x: shared, y: shared } }, {}) as { value: { v: { x: { n: number }; y: { n: number } } } };
    value.v.x.n = 2;
    expect(value.v.y.n).toBe(1);
  });

  it('a value given for a masked conflict may hold itself too', () => {
    const { value, conflicts } = combine({ apiKey: 'PLAIN' }, { apiKey: 'other' }, { sensitivityFor: () => 'secret' });
    expect((resolveConflicts({ value, conflicts }, () => ({ value: loop(3) as never })).value.apiKey as Loop).n).toBe(3);
  });
});

describe('concealSecrets: what Object.keys does not name, and many objects that lead to each other (#67)', () => {
  const byName = (key: string) => (key.endsWith('apiKey') ? 'secret' : 'public') as Sensitivity;

  it('gives a copy without a hidden property, or one under a symbol', () => {
    const hidden = Object.defineProperty({ x: 1 }, 'apiKey', { value: 'PLAIN' });
    const symbol = { x: 1, [Symbol('apiKey')]: 'PLAIN' };
    const list = Object.defineProperty([1], 'apiKey', { value: 'PLAIN' });
    for (const [value, shown] of [[hidden, { x: 1 }], [symbol, { x: 1 }], [list, [1]], [{ deep: hidden }, { deep: { x: 1 } }]] as const) {
      const got = concealSecrets(value as never, byName);
      expect(got).toEqual(shown);
      expect(Reflect.ownKeys(got as object)).toEqual(Reflect.ownKeys(shown));
    }
    for (const key of ['apiKey', Symbol('apiKey')]) {
      const ref = Object.defineProperty({ ...makeSecretRef('k', true) }, key, { value: 'PLAIN' });
      const got = concealSecrets(ref as never, byName);
      expect(got).toEqual(makeSecretRef('k', true));
      expect(Reflect.ownKeys(got as object)).not.toContain(key);
    }
    const date = Object.defineProperty(new Date(0), 'apiKey', { value: 'PLAIN' });
    expect(isSecretRef(concealSecrets(date as never, byName))).toBe(true);
    const plain = { x: [1, { y: new Date(0) }] };
    expect(concealSecrets(plain as never, byName)).toBe(plain);
  });

  it('300 objects that all lead to each other: they are copied once, not for each key that one side has', () => {
    const nodes: Record<string, unknown>[] = Array.from({ length: 300 }, () => ({}));
    for (const node of nodes) nodes.forEach((other, i) => (node[`to${i}`] = other));
    const tree = (depth: number): Record<string, unknown> => (depth ? { to1: tree(depth - 1), to2: tree(depth - 1), to3: 0 } : {});
    const from = performance.now();
    const { value } = combine({ v: nodes[0]! } as never, { v: {} });
    const { conflicts } = combine({ v: nodes[0]! } as never, { v: tree(6) } as never);
    expect(performance.now() - from).toBeLessThan(4000);
    const copy = (value.v as Record<string, Record<string, unknown>>).to1!;
    // `===`: a matcher that is given two of them compares all they lead to.
    expect([copy === nodes[1], copy.to1 === copy, (value.v as Record<string, unknown>).to2 === copy.to2]).toEqual([false, true, true]);
    expect(conflicts.length).toBe(63);
  });

  it('300 objects that all lead to each other: a name that leads to one met before is not judged', () => {
    const count = 300;
    const nodes: Record<string, unknown>[] = Array.from({ length: count }, () => ({ apiKey: 'PLAIN' }));
    for (const node of nodes) nodes.forEach((other, i) => (node[`to${i}`] = other));
    let judged = 0;
    const shown = concealSecrets(nodes[0] as never, (key) => (judged++, byName(key)));
    expect((shown as Record<string, unknown>).apiKey).toMatchObject({ isSet: true });
    expect(judged).toBeLessThan(3 * count); // there are `count` times as many names
  });
});

describe('two sides loaded from different stores (#78)', () => {
  const ref = (key: string) => makeSecretRef(key, true);
  const sources = ['mine', 'shared'] as const;

  it('a SecretRef of the second side is a conflict, also when the first has an equal one', () => {
    const mine = { apiKey: ref('apiKey'), theme: 'dark', token: ref('token') };
    const shared = { apiKey: ref('apiKey'), theme: 'dark', password: ref('password'), net: { proxy: { pin: ref('net.proxy.pin') } }, list: [ref('list.0')] };
    const { value, conflicts } = combine(mine, shared, { separateStores: true, sources });
    expect(value).toEqual({ theme: 'dark', token: ref('token') });
    expect(conflicts.map((c) => [c.key, c.reason, c.a])).toEqual([
      ['apiKey', 'secret', ref('apiKey')],
      ['password', 'secret', undefined],
      ['net', 'secret', undefined],
      ['list', 'secret', undefined],
    ]);
    // Within one store nothing changes, and what only one side has is in no intersection.
    expect(combine(mine, shared, { sources }).conflicts).toEqual([]);
    expect(combine(mine, { password: ref('password') }, { separateStores: true, mode: 'intersection' })).toEqual({ value: {}, conflicts: [] });
  });

  it('is settled with the first side or with the secret itself, not with the ref', () => {
    const result = combine({ apiKey: ref('apiKey') }, { apiKey: ref('apiKey') }, { separateStores: true, sources });
    expect(resolveConflicts(result, { apiKey: 'mine' }).value).toEqual({ apiKey: ref('apiKey') });
    expect(resolveConflicts(result, { apiKey: { value: 'theirs' } }).value).toEqual({ apiKey: 'theirs' });
    for (const side of ['b', 'shared']) expect(() => resolveConflicts(result, { apiKey: side })).toThrow(/of shared is a SecretRef/);
  });

  it('nor with the ref given as a value; one that says there is no secret is no conflict', () => {
    const result = combine({}, { apiKey: ref('apiKey') }, { separateStores: true, sources });
    expect(() => resolveConflicts(result, { apiKey: { value: result.conflicts[0]!.b } })).toThrow(/holds the SecretRef of shared/);
    expect(combine({}, { apiKey: makeSecretRef('apiKey', false) }, { separateStores: true }).conflicts).toEqual([]);
  });

  it('objects of both sides still combine key by key', () => {
    const { value, conflicts } = combine({ net: { host: 'a', pin: 'typed' } }, { net: { port: 1, pin: ref('net.pin') } }, { separateStores: true });
    expect(value).toEqual({ net: { host: 'a', port: 1 } });
    expect(conflicts.map((c) => [c.key, c.reason])).toEqual([['net.pin', 'secret']]);
  });
});

describe('values that `===` or `every` misjudge (#83)', () => {
  it('NaN on both sides is one value', () => {
    expect(combine({ v: NaN, l: [NaN], o: { n: NaN } }, { v: NaN, l: [NaN], o: { n: NaN } })).toEqual({ value: { v: NaN, l: [NaN], o: { n: NaN } }, conflicts: [] });
    expect(combine({ v: NaN }, { v: 0 }).conflicts).toHaveLength(1);
    expect(combine({ v: 0 }, { v: -0 }).conflicts).toEqual([]);
  });

  it('a hole in a list is not equal to a value, on either side', () => {
    const holed = [, 1]; // eslint-disable-line no-sparse-arrays
    for (const [a, b] of [[holed, [5, 1]], [[5, 1], holed]]) expect(combine({ v: a }, { v: b }).conflicts).toMatchObject([{ key: 'v', a, b }]);
    expect(combine({ v: holed }, { v: [, 1] }).conflicts).toEqual([]); // eslint-disable-line no-sparse-arrays
  });
});
