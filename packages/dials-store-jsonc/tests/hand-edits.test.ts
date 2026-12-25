/** A settings file that a person edits too: what they wrote stays (#86). */
import { describe, it, expect } from 'vitest';
import { UNSET } from '@zodal/dials-core';
import type { Layer } from '@zodal/dials-core';
import { createJsoncStore } from '../src/index.js';

function open(text?: string) {
  const file = { text, writes: 0, fail: false, failAfter: false };
  const store = createJsoncStore({
    path: 'settings.jsonc',
    fs: {
      read: async () => file.text,
      write: async (_, next) => {
        if (file.fail) throw new Error('disk full');
        file.writes++;
        file.text = next;
        if (file.failAfter) throw new Error('timed out');
      },
    },
  });
  return { file, load: () => store.load(), save: (layer: Layer) => store.save!(layer) };
}

describe('a value changed in the file meanwhile', () => {
  it('stays, when a layer is saved that has another edit', async () => {
    const { file, load, save } = open('{\n  "size": 20, // mine\n  "theme": "light"\n}\n');
    const layer = await load();
    file.text = file.text!.replace('20', '24');
    await save({ ...layer, theme: 'dark' });
    expect(file.text).toBe('{\n  "size": 24, // mine\n  "theme": "dark"\n}\n');
    file.text = file.text!.replace('dark', 'blue'); // also one that this store wrote
    await save({ ...layer, theme: 'dark', lang: 'fr' });
    expect(await load()).toEqual({ size: 24, theme: 'blue', lang: 'fr' });
  });

  it('so does its removal; a value that changes is written, also back to an older one', async () => {
    const { file, load, save } = open('{ "a": 1, "b": 1 }');
    await load();
    file.text = '{ "b": 1 }';
    await save({ a: 1, b: 2 });
    expect(await load()).toEqual({ b: 2 });
    await save({ b: 1 });
    await save({ b: 2 });
    await save({ b: UNSET });
    await save({ b: 2 });
    expect(await load()).toEqual({ b: 2 });
  });

  it('a file that is gone is written whole, and a save that failed is no save', async () => {
    const { file, load, save } = open('{ "a": 1 }');
    await load();
    file.text = undefined;
    await save({ a: 1 });
    expect(await load()).toEqual({ a: 1 });
    file.fail = true;
    await expect(save({ a: 2 })).rejects.toThrow('disk full');
    file.fail = false;
    await save({ a: 2 });
    expect(await load()).toEqual({ a: 2 });
  });

  it.each(['', '[]', '// nothing\n', '\uFEFF'])('a file that lost all settings (now %j) is written whole too', async (now) => {
    const { file, load, save } = open('{ "a": 1, "b": 1 }');
    const layer = await load();
    file.text = now;
    await save({ ...layer, b: 2 });
    expect(await load()).toEqual({ a: 1, b: 2 });
  });

  it('a write that was done and then failed is not taken for undone', async () => {
    const { file, load, save } = open('{ "a": 1 }');
    await load();
    file.failAfter = true;
    await expect(save({ a: 5 })).rejects.toThrow('timed out');
    file.failAfter = false;
    await save({ a: 1 });
    expect(await load()).toEqual({ a: 1 });
  });

  it('a value typed again after it was unset here stays', async () => {
    const { file, load, save } = open('{ "a": 1, "b": 1 }');
    await load();
    await save({ a: UNSET, b: 1 });
    file.text = '{ "a": 7, "b": 1 }';
    await save({ a: UNSET, b: 2 });
    expect(await load()).toEqual({ a: 7, b: 2 });
  });

  it('a load and a save at the same time do not mix up what was read', async () => {
    const file = { text: '{ "a": 1 }' };
    const slow = { ms: 0 };
    const read = async () => {
      const { text } = file;
      await new Promise((resolve) => setTimeout(resolve, slow.ms));
      return text;
    };
    const store = createJsoncStore({ path: 'x', fs: { read, write: async (_, text) => void (file.text = text) } });
    slow.ms = 10;
    const loading = store.load();
    slow.ms = 0;
    await Promise.all([loading, store.save!({ a: 2 })]);
    await store.save!({ a: 1 });
    expect(file.text).toBe('{ "a": 1 }');
  });

  it('a layer is saved as it was when it was given, and a value that JSON cannot hold is refused', async () => {
    const { load, save } = open('{ "a": 1 }');
    const layer: Layer = { a: 2 };
    const saving = save(layer);
    layer.a = 3;
    await saving;
    expect(await load()).toEqual({ a: 2 });
    await expect(save({ b: (() => 1) as never })).rejects.toThrow("'b' has a value that JSON cannot hold (function)");
    expect(await load()).toEqual({ a: 2 });
  });

  it('without a load before, everything is written', async () => {
    const { load, save } = open('{ "a": 1 }');
    await save({ a: 2, b: 3 });
    expect(await load()).toEqual({ a: 2, b: 3 });
  });
});

describe('a file that is no object any more', () => {
  it.each([
    ['its first brace is lost', '// my settings\n  "size": 7,\n  "theme": "dark"\n}\n', 2],
    ['only a word is left', 'size', 1],
  ])('%s: neither read nor written, and the error says where', async (_, text, line) => {
    const { file, load, save } = open(text);
    const says = new RegExp(`settings\\.jsonc.*line ${line}\\b`);
    await expect(load()).rejects.toThrow(says);
    await expect(save({ lang: 'fr' })).rejects.toThrow(says);
    expect([file.text, file.writes]).toEqual([text, 0]);
  });

  it.each([
    ['a lost last brace', '{ "a": 1, "b": 2', { a: 1, b: 2 }],
    ['a lost comma', '{ "a": 1 "b": 2 }', { a: 1, b: 2 }],
    ['a quote too many', '{ "a": ""1", "b": 2 }', undefined],
    ['a lost brace inside', '{ "box": { "w": 1,\n  "size": 20\n}', { box: { w: 1, size: 20 } }],
  ])('%s: it is read as far as it can be, not written, and the edit is stored once it is repaired', async (_, text, read) => {
    const { file, load, save } = open('{ "a": 1 }');
    await load();
    file.text = text;
    if (read) expect(await load()).toEqual(read);
    for (const layer of [{ c: 3 }, { box: { w: 2 } }, { b: UNSET }]) await expect(save(layer)).rejects.toThrow(/settings\.jsonc has a syntax error \(line \d/);
    expect([file.text, file.writes]).toEqual([text, 0]);
    file.text = '{ "a": 5, "b": 2 }';
    await save({ c: 3 });
    expect(await load()).toEqual({ a: 5, b: 2, c: 3 });
  });

  it.each(['{ "a": 1, "b": 2, }', '\uFEFF{ "a": 1, "b": 2 }', '// mine\n{ "a": 1, /* and */ "b": 2 }'])('no error: %j', async (text) => {
    const { load, save } = open(text);
    expect(await load()).toEqual({ a: 1, b: 2 });
    await save({ a: 1, b: 2, c: 3 });
    expect(await load()).toEqual({ a: 1, b: 2, c: 3 });
  });

  it.each(['{ "a": 1, }', '{\n  "a": 1, // mine, too\n}', '{ "a": 1 /* one, */ , }', '{ "a": 1, "a": 2, }'])('the only setting is taken out, with the comma after it: %j', async (text) => {
    const { file, load, save } = open(text);
    await load();
    await save({ a: UNSET });
    expect(file.text.replace(/\/\*.*?\*\/|\/\/.*/g, '')).not.toContain(',');
    await save({ b: 2 });
    expect(await load()).toEqual({ b: 2 });
  });

  it('one of comments only keeps them', async () => {
    const { file, load, save } = open('// my settings\n/* none yet */\n');
    expect(await load()).toEqual({});
    await save({ a: 1 });
    expect(await load()).toEqual({ a: 1 });
    expect(file.text).toContain('// my settings\n/* none yet */\n');
  });
});

describe('a setting that is in the file more than once', () => {
  const TEXT = '{\n  "size": 7,\n  "theme": "dark", // mine\n  "size": 8,\n  "size": 9\n}\n';

  it('the last counts, and is the one that an edit changes', async () => {
    const { file, load, save } = open(TEXT);
    expect(await load()).toEqual({ size: 9, theme: 'dark' });
    await save({ size: 10, theme: 'dark' });
    expect(file.text).toBe(TEXT.replace('9', '10'));
    expect(await load()).toEqual({ size: 10, theme: 'dark' });
  });

  it('a reset takes all of them out; an edit of another leaves them', async () => {
    const { file, load, save } = open(TEXT);
    await load();
    await save({ size: 9, theme: 'blue' });
    expect(file.text!.match(/"size"/g)).toHaveLength(3);
    await save({ size: UNSET });
    expect(await load()).toEqual({ theme: 'blue' });
  });
});
