import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { combine, defineDials, makeSecretRef, UNSET } from '@zodal/dials-core';
import { applyConflicts, conflictId, takeAllControl, describeLeaves, describeSettings, takeSide, toConflictList } from '../src/index.js';
import type { ConflictChoices } from '../src/index.js';

const Layout = z.object({ width: z.number().meta({ unit: 'px' }), side: z.enum(['l', 'r']).meta({ title: 'Side', enumLabels: { l: 'Left', r: 'Right' } }) });
const dials = defineDials(
  z.object({
    theme: z.enum(['light', 'dark']).default('light').meta({ title: 'Theme', enumLabels: { light: 'Light', dark: 'Dark' } }),
    layout: Layout.default({ width: 200, side: 'l' }).meta({ title: 'Layout' }),
    apiKey: z.string().optional(),
  }),
);
const fields = [...describeSettings(dials), ...describeLeaves(Layout, { prefix: 'layout' })];
const mine = { theme: 'light', layout: { width: 200, side: 'l' }, apiKey: 'PLAIN-mine', same: 1 };
const shared = { theme: 'dark', layout: { width: 320, side: 'r' }, apiKey: 'PLAIN-shared', same: 1 };
const peers = () => combine(mine, shared, { sources: ['mine', 'shared'], sensitivityFor: dials.sensitivityFor });

describe('toConflictList', () => {
  it('has a row per conflict, named and written as the settings form does', () => {
    const list = toConflictList(peers(), {}, { fields });
    expect(list.rows.map((r) => [r.label, r.a.text, r.b.text])).toEqual([
      ['Theme', 'Light', 'Dark'],
      ['Layout › Width', '200px', '320px'],
      ['Layout › Side', 'Left', 'Right'],
      ['Api Key', makeSecretRef('apiKey', true).masked, makeSecretRef('apiKey', true).masked],
    ]);
    expect(list.rows[0]!.a.source).toBe('mine');
    expect(list.groups.map((g) => [g.key, g.label, g.rows.length])).toEqual([['theme', 'Theme', 1], ['layout', 'Layout', 2], ['apiKey', 'Api Key', 1]]);
    expect([list.open, list.canApply]).toEqual([4, false]);
    expect(JSON.stringify(list)).not.toContain('PLAIN');
  });

  it('keeps none / some / all per side, for the list and for each group', () => {
    const result = peers();
    const [theme, width] = result.conflicts;
    const list = toConflictList(result, { [conflictId(theme!)]: 'mine', [conflictId(width!)]: { value: 250 } }, { fields });
    expect(list.state).toEqual({ a: 'some', b: 'none' });
    expect(list.groups[0]!.state).toEqual({ a: 'all', b: 'none' });
    expect(list.groups[1]!).toMatchObject({ state: { a: 'none', b: 'none' }, open: 1 });
    expect(list.rows.map((r) => [r.choice, r.chosen])).toEqual([['a', 'Light'], ['value', '250px'], [undefined, undefined], [undefined, undefined]]);
  });

  it('a side that resets the setting reads as not set', () => {
    const result = combine({ theme: UNSET }, { theme: 'dark' });
    expect(toConflictList(result).rows.map((r) => [r.a.text, r.b.text])).toEqual([['not set', 'dark']]);
    expect(toConflictList(result, {}, { notSet: 'inherited' }).rows[0]!.a.text).toBe('inherited');
  });

  it('keys side by side whose names read the same are labelled as they are', () => {
    const at = (v: number) => ({ servers: { 'eu-1': { port: v }, eu_1: { port: v }, us_1: { port: v } }, 'my-size': v, my_size: v });
    const list = toConflictList(combine(at(1), at(2)));
    expect(list.rows.map((r) => r.label)).toEqual(['Servers › eu-1 › Port', 'Servers › eu_1 › Port', 'Servers › Us 1 › Port', 'my-size', 'my_size']);
    expect(list.groups.map((g) => g.label)).toEqual(['Servers', 'my-size', 'my_size']);
    const named = [{ key: 'my_size', label: 'Mine' }] as unknown as typeof fields;
    expect(toConflictList(combine(at(1), at(2)), {}, { fields: named }).groups.map((g) => g.label)).toEqual(['Servers', 'My Size', 'Mine']);
    // Two that the app itself has named alike, and two of the same name in different places.
    const alike = ['my_size', 'my-size'].map((key) => ({ key, label: 'Size' })) as unknown as typeof fields;
    expect(toConflictList(combine(at(1), at(2)), {}, { fields: alike }).groups.map((g) => g.label)).toEqual(['Servers', 'Size', 'Size']);
    const apart = (v: number) => ({ one: { 'my-size': v }, two: { my_size: v } });
    expect(toConflictList(combine(apart(1), apart(2))).rows.map((row) => row.label)).toEqual(['One › My Size', 'Two › My Size']);
  });

  it('nothing to settle is ready to apply', () => {
    const result = combine({ x: 1 }, { x: 1 });
    expect(toConflictList(result)).toEqual({ rows: [], groups: [], state: { a: 'none', b: 'none' }, open: 0, canApply: true });
    expect(applyConflicts(result, {})).toEqual({ x: 1 });
  });

  it('leaves the row open, and says why, for an answer that applying would refuse', () => {
    const result = peers();
    const secret = result.conflicts[3]!;
    for (const answer of ['theirs', { value: secret.a }]) {
      const choices = { [conflictId(secret)]: answer };
      const row = toConflictList(result, choices).rows[3]!;
      expect(row.choice).toBeUndefined();
      expect(row.refused).toMatch(/resolveConflicts/);
      expect(() => applyConflicts(result, choices)).toThrow(/resolveConflicts/);
    }
  });

  it('never reads out a secret just typed, nor hands it to format', () => {
    const seen: unknown[] = [];
    const format = (value: unknown, conflict: unknown) => void seen.push(value, conflict);
    const id = '["apiKey"]';
    const chosen = (result: ReturnType<typeof combine>, choices: ConflictChoices, options: object) => toConflictList(result, choices, { ...options, format }).rows.map((r) => r.chosen).join();
    // masked by combine; known only from the field configs; inside an object, and inside a list
    expect(chosen(peers(), { [id]: { value: 'PLAIN-new' } }, {})).toContain(makeSecretRef('apiKey', true).masked);
    expect(chosen(combine(mine, shared), { [id]: { value: 'PLAIN-new' } }, { fields })).toContain(makeSecretRef('apiKey', true).masked);
    const Llm = z.object({ host: z.string(), apiKey: z.string().optional(), keys: z.array(z.string()).optional().meta({ sensitivity: 'secret' }) });
    const nested = { fields: describeLeaves(Llm, { prefix: 'llm' }) };
    const whole = combine({ llm: { host: 'h' } }, { llm: { host: 'k' } }, { strategyFor: () => 'conflict' });
    const text = chosen(whole, { '["llm"]': { value: { host: 'new', apiKey: 'PLAIN-new', keys: ['PLAIN-1'] } } }, nested);
    expect(text).toContain('"host":"new"');
    expect(text).toContain(makeSecretRef('x', true).masked);
    expect(text + JSON.stringify(seen)).not.toContain('PLAIN');
    const opaque = chosen(whole, { '["llm"]': { value: new Map([['apiKey', 'PLAIN-new']]) } }, nested);
    expect(opaque).toBe(makeSecretRef('llm', true).masked);
    expect(chosen(peers(), { [id]: { value: undefined } }, {})).toContain(makeSecretRef('apiKey', false).masked);
    // a flat dotted key over nested data, a list on the way, a SecretRef that carries more than it should
    const dotted = { fields: [{ ...fields[0]!, key: 'network.apiKey', sensitivity: 'secret' as const, enumLabels: undefined }] };
    const net = combine({ network: { host: 'h' } }, { network: { host: 'k', apiKey: 'PLAIN' } }, { strategyFor: () => 'conflict' });
    for (const value of [{ host: 'n', apiKey: 'PLAIN' }, [{ apiKey: 'PLAIN' }], [new Map([['apiKey', 'PLAIN']])], { ...makeSecretRef('x', true), masked: 'PLAIN' }, { ...makeSecretRef('x', true), note: 'PLAIN' }]) {
      const list = toConflictList(net, { '["network"]': { value } }, { ...dotted, format });
      expect([list.rows[0]!.a.text, list.rows[0]!.b.text, list.rows[0]!.chosen].join()).not.toContain('PLAIN');
    }
    expect(JSON.stringify(seen)).not.toContain('PLAIN');
  });

  it('hides a value typed where both sides are a SecretRef already', () => {
    const refs = combine({ apiKey: makeSecretRef('apiKey', true) }, { apiKey: makeSecretRef('apiKey', false) }, { strategyFor: () => 'conflict', sensitivityFor: dials.sensitivityFor });
    expect(refs.conflicts[0]!.masked).toBeUndefined();
    expect(toConflictList(refs, { '["apiKey"]': { value: 'PLAIN' } }).rows[0]!.chosen).toBe(makeSecretRef('apiKey', true).masked);
  });

  it('masks what the field configs call secret also when combine was not told', () => {
    const list = toConflictList(combine(mine, shared), {}, { fields });
    expect(list.rows.find((r) => r.id === '["apiKey"]')).toMatchObject({ a: { text: makeSecretRef('apiKey', true).masked }, b: { text: makeSecretRef('apiKey', true).masked } });
  });

  it('masks by name what no field config names, when given sensitivityFor', () => {
    const loose = defineDials(z.object({ extra: z.any(), size: z.number() }));
    const options = { fields: describeSettings(loose), sensitivityFor: loose.sensitivityFor };
    const a = { extra: { host: 'h1', apiKey: 'PLAIN-a' }, size: 1 };
    const b = { extra: { host: 'h2', apiKey: 'PLAIN-b' }, size: 2 };
    const whole = { strategyFor: () => 'conflict' as const };
    const typed = { '["extra"]': { value: { host: 'h3', apiKey: 'PLAIN-new' } }, '["extra","apiKey"]': { value: 'PLAIN-new' } };
    for (const result of [combine(a, b), combine(a, b, whole), combine(a, b, { ...whole, sensitivityFor: loose.sensitivityFor })]) {
      const seen: unknown[] = [];
      const list = toConflictList(result, typed, { ...options, format: (value, conflict) => void seen.push(value, conflict) });
      const texts = list.rows.map((r) => [r.a.text, r.b.text, r.chosen].join()).join();
      expect(texts + JSON.stringify(seen)).not.toContain('PLAIN');
      expect(texts).toContain(makeSecretRef('x', true).masked);
      expect(texts).toContain('h1');
    }
    // either one is enough: a field config the function calls public, and the function with no field configs
    const only = toConflictList(combine(mine, shared), {}, { fields, sensitivityFor: () => 'public' });
    expect(only.rows.at(-1)!.a.text).toBe(makeSecretRef('apiKey', true).masked);
    expect(toConflictList(combine(mine, shared), {}, { sensitivityFor: dials.sensitivityFor }).rows.at(-1)!.a.text).toBe(makeSecretRef('apiKey', true).masked);
  });

  it('masks what cannot be read, or is no plain data, when told what is secret', () => {
    const seen: unknown[] = [];
    const format = (value: unknown, conflict: unknown) => void seen.push(value, conflict);
    const throws = { get x() { throw new Error('PLAIN'); } };
    const secretive = Object.assign(() => 'PLAIN', { apiKey: 'PLAIN' });
    for (const a of [throws, secretive, Symbol('PLAIN'), new Map([['apiKey', 'PLAIN']])]) {
      const row = toConflictList({ conflicts: [{ path: ['v'], key: 'v', a, b: 1, sources: ['a', 'b'], reason: 'different' }] }, {}, { sensitivityFor: () => 'public', format }).rows[0]!;
      expect([row.a.text, row.b.text]).toEqual([makeSecretRef('v', true).masked, '1']);
    }
    // nor does the reason a value is refused repeat what it says
    const conflicts = [{ path: ['v'], key: 'v', a: throws, b: 1, sources: ['a', 'b'] as const, reason: 'different' as const }];
    for (const answer of ['a', { value: throws }] as const) {
      const { conflict: _given, ...row } = toConflictList({ conflicts }, { '["v"]': answer }, { sensitivityFor: () => 'secret' }).rows[0]!;
      expect(row).toMatchObject({ choice: undefined, refused: 'this value cannot be read', a: { refused: 'this value cannot be read' } });
      expect(JSON.stringify(row)).not.toContain('PLAIN');
    }
    expect(seen.some((value) => typeof value === 'function' || typeof value === 'symbol')).toBe(false);
    expect(JSON.stringify(seen)).not.toContain('PLAIN');
  });

  it('says before the click that a copied secret conflict cannot be settled by a side', () => {
    const copy = structuredClone(peers());
    const list = toConflictList(copy);
    expect(list.rows.map((r) => r.a.refused !== undefined)).toEqual([false, false, false, true]);
    const choices = takeSide({}, list.rows, 'a');
    expect(toConflictList(copy, choices)).toMatchObject({ open: 1, canApply: false, state: { a: 'some' } });
    const typed = { ...choices, [list.rows[3]!.id]: { value: 'a new key' } };
    expect(applyConflicts(copy, typed)).toMatchObject({ apiKey: 'a new key', theme: 'light' });
  });

  it('tells apart two values that read the same, and shows one that is missing', () => {
    const texts = (a: unknown, b: unknown, options = {}) => {
      const row = toConflictList(combine({ v: a }, { v: b }), {}, options).rows[0]!;
      return [row.a.text, row.b.text];
    };
    expect(texts(1, '1')).toEqual(['1', '"1"']);
    expect(texts(undefined, null)).toEqual(['not set', 'null']);
    expect(texts('', 'x')).toEqual(['""', 'x']);
    expect(texts(['a'], { k: 1n })).toEqual(['["a"]', '{"k":1n}']);
    expect(texts('not set', undefined)).toEqual(['"not set"', 'not set']);
    const day = new Date(0);
    const pairs = [[NaN, null], [Infinity, -Infinity], [[undefined], [null]], [{ x: 1, y: undefined }, { x: 1 }], [{ k: 1n }, { k: '1n' }], [day, day.toISOString()], [/a/, /b/], [new Set([1]), new Set([2])],
      [new File(['x'], 'a.txt'), new File(['x'], 'b.txt')], [new File(['x'], 'a.txt', { lastModified: 1 }), new File(['x'], 'a.txt', { lastModified: 2 })], [new Blob(['x']), new Blob(['xy'])],
      [Object.assign(new File(['x'], 'a', { lastModified: 1 }), { path: 'x/a' }), Object.assign(new File(['x'], 'a', { lastModified: 1 }), { path: 'y/a' })],
      [new Uint8Array([1, 2]), new Uint16Array([1, 2])], [new Uint8Array([1]).buffer, new Uint8Array([2]).buffer], [new DataView(new Uint8Array([1, 2]).buffer, 1), new DataView(new Uint8Array([1, 3]).buffer, 1)]];
    for (const [a, b] of pairs) {
      const [x, y] = [a, b].map((v) => texts(v, 'another')[0]);
      const list = toConflictList({ conflicts: [{ path: ['v'], key: 'v', a, b, sources: ['a', 'b'], reason: 'different' }] });
      expect(list.rows[0]!.a.text, `${x} and ${y}`).not.toBe(list.rows[0]!.b.text);
    }
    const typed = (a: unknown, value: unknown, options = {}) => {
      const row = toConflictList(combine({ v: a }, { v: 2 }), { '["v"]': { value } }, options).rows[0]!;
      return [row.a.text, row.chosen];
    };
    expect(typed('1', 1)).toEqual(['"1"', '1']);
    const stepped = { fields: [{ ...fields[0]!, key: 'v', enumLabels: undefined, step: 0.1 }] };
    expect(texts(0.11, 0.12, stepped)).toEqual(['0.11', '0.12']);
    expect(typed(1, 1.04, stepped)).toEqual(['1', '1.04']);
    expect(typed(1.04, 1, stepped)).toEqual(['1.04', '1']);
    expect(texts(1, 2, { format: (v: unknown) => (v === 1 ? 'one' : undefined) })).toEqual(['one', '2']);
  });

  it('shows a value of any kind without failing: one that holds itself, a URL, a getter that throws', () => {
    class Node { constructor(public parent?: Node, public kids: Node[] = []) {} }
    const parent = new Node();
    parent.kids.push(new Node(parent));
    const map = new Map<string, unknown>();
    map.set('me', map);
    const bad = new (class Bad { get x() { return 1; } toString(): string { throw new Error('no'); } })();
    const text = (v: unknown) => toConflictList({ conflicts: [{ path: ['v'], key: 'v', a: v, b: 1, sources: ['a', 'b'], reason: 'different' }] }).rows[0]!.a.text;
    expect(text(parent)).toBe('Node {"parent":undefined,"kids":[Node {"parent":…,"kids":[]}]}');
    expect(text(map)).toBe('Map {"me" => …}');
    expect([text(new URL('https://a.example/')), text(new URL('https://b.example/'))]).toEqual(['https://a.example/', 'https://b.example/']);
    expect(text(bad)).toBe('unreadable value');
    expect(text(Object.assign(() => 1, { toString() { throw new Error('no'); } }))).toBe('unreadable value');
    expect([text(new Uint8Array([1, 2])), text(new Uint8Array([1, 2]).buffer)]).toEqual(['Uint8Array [1,2]', 'ArrayBuffer [1,2]']);
    expect(text(new File(['x'], 'a.txt', { type: 'text/plain', lastModified: 5 }))).toBe('File {"name":"a.txt","size":1,"type":"text/plain","lastModified":5}');
  });

  it('keeps apart keys with a dot, and a key named __proto__', () => {
    const data = (v: number) => JSON.parse(`{"a.b": ${v}, "a": {"b": ${v}}, "__proto__": ${v}}`) as Record<string, unknown>;
    const result = combine(data(1), data(2));
    const list = toConflictList(result);
    expect(new Set(list.rows.map((r) => r.id)).size).toBe(3);
    const value = applyConflicts(result, { ...takeSide({}, list.rows, 'a'), [conflictId({ path: ['a', 'b'] })]: 'b' });
    expect(Object.entries(value).sort()).toEqual([['__proto__', 1], ['a', { b: 2 }], ['a.b', 1]]);
  });
});

describe('takeSide and applyConflicts', () => {
  it('answers for a group or for everything, opens again, and changes no input', () => {
    const result = peers();
    const none: ConflictChoices = Object.freeze({});
    const list = toConflictList(result, none, { fields });
    const all = Object.freeze(takeSide(none, list.rows, 'a'));
    const mixed = takeSide(all, list.groups[1]!.rows, 'b');
    expect(toConflictList(result, all)).toMatchObject({ state: { a: 'all', b: 'none' }, canApply: true });
    expect(applyConflicts(result, mixed)).toEqual({ theme: 'light', layout: { width: 320, side: 'r' }, apiKey: 'PLAIN-mine', same: 1 });
    expect(toConflictList(result, takeSide(mixed, list.groups[1]!.rows, undefined)).open).toBe(2);
  });

  it('throws while a conflict is open, naming it, and ignores answers to anything else', () => {
    const result = peers();
    const choices = { ...takeSide({}, toConflictList(result).rows.slice(0, 3), 'b'), '["gone"]': 'a' };
    expect(toConflictList(result, choices).open).toBe(1);
    expect(() => applyConflicts(result, choices)).toThrow("still open: 'apiKey'");
  });

  it('canApply and applyConflicts always agree', () => {
    const result = peers();
    const answers = [undefined, 'a', 'shared', 'nobody', { value: 1 }, { value: undefined }, { value: result.conflicts[3]!.a }];
    for (const x of answers) {
      for (const y of answers) {
        const choices = { ...takeSide({}, toConflictList(result).rows, 'a'), [conflictId(result.conflicts[0]!)]: x, [conflictId(result.conflicts[3]!)]: y };
        let applied = true;
        try {
          applyConflicts(result, choices);
        } catch {
          applied = false;
        }
        expect(toConflictList(result, choices).canApply).toBe(applied);
      }
    }
  });
});

describe('takeAllControl', () => {
  it('judges a side by the rows that can take it, and opens only those again', () => {
    const rows = toConflictList(combine({ one: 1, two: 2 }, { one: 3, two: 4 })).rows;
    const mixed = [rows[0]!, { ...rows[1]!, a: { ...rows[1]!.a, refused: 'no' } }];
    expect(takeAllControl(mixed, 'a')).toEqual({ state: 'none', disabled: false, rows: mixed, side: 'a' });
    const taken = [{ ...mixed[0]!, choice: 'a' as const }, mixed[1]!];
    expect(takeAllControl(taken, 'a')).toEqual({ state: 'all', disabled: false, rows: [taken[0]], side: undefined });
    expect(takeAllControl([mixed[1]!], 'a')).toMatchObject({ state: 'none', disabled: true });
  });
});

describe('rare values (#67)', () => {
  const rowOf = (a: unknown, options = {}, b: unknown = 1) => toConflictList({ conflicts: [{ path: ['v'], key: 'v', a, b, sources: ['a', 'b'], reason: 'different' }] }, {}, options).rows[0]!;

  it('writes the start, the length and a checksum of a large buffer', () => {
    const big = new Uint8Array(3_000_000);
    const other = big.slice();
    other[2_999_999] = 1;
    const { a, b } = rowOf(big, {}, other);
    expect(a.text).toMatch(/^Uint8Array \[0,0,.*… 3000000 in all, checksum [0-9a-f]{8}\]$/);
    expect(a.text.length).toBeLessThan(120);
    expect(b.text).not.toBe(a.text);
    expect(rowOf(new Float64Array(2000).fill(0.5)).a.text).toContain('0.5,0.5');
    expect(rowOf(big.buffer).a.text).toContain('ArrayBuffer [0,0,');
    expect(rowOf(new Uint8Array(1000)).a.text).not.toContain('checksum');
  });

  it('writes objects that all lead to each other once each', () => {
    const nodes: Record<string, unknown>[] = Array.from({ length: 40 }, () => ({}));
    for (const node of nodes) nodes.forEach((other, i) => (node[`to${i}`] = other));
    expect(rowOf(nodes[0]).a.text.match(/"to0":/g)).toHaveLength(40);
  });

  it('two values that lead back to another place in them read differently', () => {
    const [outer, near] = [{ x: {} as Record<string, unknown> }, { x: {} as Record<string, unknown> }];
    outer.x.y = outer;
    near.x.y = near.x;
    const { a, b } = rowOf(outer, {}, near);
    expect([a.text, b.text]).toEqual(['{"x":{"y":…}}', '{"x":{"y":…2}}']);
  });

  it('`format` is not given a hidden property', () => {
    const seen: unknown[] = [];
    const value = Object.defineProperty({ x: 1 }, 'apiKey', { value: 'PLAIN' });
    rowOf(value, { sensitivityFor: dials.sensitivityFor, format: (v: unknown, conflict: { a: unknown }) => void seen.push(v, conflict.a) });
    expect(seen.some((v) => typeof v === 'object' && v !== null && 'apiKey' in v)).toBe(false);
  });

  it('an error whose message is no text, or cannot be read, is not taken for an answer', () => {
    const odd = Object.assign(new Error(), { message: 5 });
    const worse = Object.defineProperty(new Error(), 'message', { get() { throw new Error('PLAIN'); } });
    for (const error of [odd, worse, null]) {
      const { a } = rowOf({ get x() { throw error; } });
      expect(a.refused === undefined || a.refused === 'this value cannot be read').toBe(true);
      const answered = toConflictList({ conflicts: [{ path: ['v'], key: 'v', a: 1, b: 2, sources: ['a', 'b'], reason: 'different' }] }, { [conflictId({ path: ['v'] })]: { value: { get x() { throw error; } } as never } });
      expect(answered.rows[0]).toMatchObject({ choice: undefined, refused: 'this value cannot be read' });
    }
  });

  it('an error of `sensitivityFor` is let through; one from inside the value is not', () => {
    const own = new Error('no such setting');
    expect(() => rowOf(1, { sensitivityFor: () => { throw own; } })).toThrow(own);
    expect(rowOf({ get x() { throw own; } }, { sensitivityFor: () => 'public' }).a.text).toBe(makeSecretRef('v', true).masked);
  });
});
