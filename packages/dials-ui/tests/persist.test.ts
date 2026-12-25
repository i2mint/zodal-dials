import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { defineDials, makeSecretRef, UNSET } from '@zodal/dials-core';
import type { Layer } from '@zodal/dials-core';
import { createSettingsStore, persist } from '../src/index.js';

const dials = defineDials(z.object({ size: z.number().default(1), name: z.string().default('a') }));

function memoryLayerStore(initial: Layer = {}, opts: { echo?: boolean; delay?: number } = {}) {
  let saved: Layer = initial;
  const saves: Layer[] = [];
  const listeners = new Set<(l: Layer) => void>();
  const store = {
    scope: 'user',
    saves,
    fail: false,
    push(l: Layer) { saved = l; listeners.forEach((f) => f(l)); },
    getCapabilities: () => ({ readable: true, writable: true, watchable: true }),
    load: async () => saved,
    save: async (l: Layer) => {
      if (store.fail) throw new Error('quota');
      if (opts.delay) await new Promise((r) => setTimeout(r, opts.delay));
      saved = { ...l };
      saves.push({ ...l });
      if (opts.echo) listeners.forEach((f) => f({ ...l }));
    },
    subscribe: (f: (l: Layer) => void) => { listeners.add(f); return () => listeners.delete(f); },
  };
  return store;
}

describe('persist (#35)', () => {
  it('loads once, saves on change, applies external changes, stops', async () => {
    const settings = createSettingsStore(dials, { layer: {} });
    const layers = memoryLayerStore({ size: 5 });
    const p = persist(settings, layers);
    await p.ready;
    expect(settings.getState().effective.size).toBe(5);
    expect(settings.getState().dirty).toEqual([]);
    expect(layers.saves).toEqual([]);
    settings.set('size', 7);
    await p.flush();
    expect(layers.saves).toEqual([{ size: 7 }]);
    expect(settings.getState().dirty).toEqual([]);
    layers.push({ size: 9 });
    expect(settings.getState().effective.size).toBe(9);
    expect(layers.saves.length).toBe(1);
    p.stop();
    settings.set('size', 11);
    await p.flush();
    expect(layers.saves.length).toBe(1);
  });
  it('a failed save leaves the layer dirty and reports it', async () => {
    const settings = createSettingsStore(dials, { layer: {} });
    const errors: unknown[] = [];
    const layers = memoryLayerStore();
    const p = persist(settings, layers, { onError: (e) => errors.push(e) });
    await p.ready;
    layers.fail = true;
    settings.set('size', 2);
    await p.flush();
    expect(String(errors[0])).toMatch(/quota/);
    expect(settings.getState().dirty).toEqual(['size']);
    layers.fail = false;
    settings.set('name', 'b');
    await p.flush();
    expect(layers.saves.at(-1)).toEqual({ size: 2, name: 'b' });
    expect(settings.getState().dirty).toEqual([]);
  });
  it('coalesces rapid edits and ignores its own echo', async () => {
    const settings = createSettingsStore(dials, { layer: {} });
    const layers = memoryLayerStore({}, { echo: true, delay: 5 });
    const p = persist(settings, layers);
    await p.ready;
    settings.set('size', 2);
    settings.set('size', 3);
    settings.set('size', 4);
    await p.flush();
    expect(layers.saves.at(-1)).toEqual({ size: 4 });
    expect(layers.saves.length).toBeLessThanOrEqual(2);
    expect(settings.getState().effective.size).toBe(4);
  });
  it('keeps edits made while loading, and reports a failed load', async () => {
    const settings = createSettingsStore(dials, { layer: {} });
    const layers = memoryLayerStore({ size: 5, name: 'stored' });
    const p = persist(settings, layers);
    settings.set('size', 8); // before load resolves
    await p.ready;
    await p.flush();
    expect(settings.getState().effective).toMatchObject({ size: 8, name: 'stored' });
    expect(layers.saves.at(-1)).toEqual({ size: 8, name: 'stored' });
    const errors: unknown[] = [];
    const broken = { ...memoryLayerStore(), load: async () => { throw new Error('offline'); } };
    const q = persist(createSettingsStore(dials, { layer: {} }), broken, { onError: (e) => errors.push(e) });
    await q.ready;
    expect(String(errors[0])).toMatch(/offline/);
  });
});

describe('values that JSON has no form for', () => {
  it('a bigint, and another Set, are saved', async () => {
    const odd = defineDials(z.object({ big: z.bigint().default(0n), picked: z.set(z.string()).default(new Set()) }));
    const settings = createSettingsStore(odd, { layer: {} });
    const layers = memoryLayerStore({ big: 1n, picked: new Set(['a']) }, { echo: true });
    const p = persist(settings, layers);
    await p.ready;
    settings.set('big', 2n);
    await p.flush();
    settings.set('picked', new Set(['a', 'b']));
    await p.flush();
    expect(layers.saves).toEqual([{ big: 2n, picked: new Set(['a']) }, { big: 2n, picked: new Set(['a', 'b']) }]);
    expect(settings.getState().dirty).toEqual([]);
  });

  const odd = defineDials(z.object({ v: z.any(), other: z.number().default(0) }));
  const cases: [string, unknown[]][] = [
    ['sets', [new Set(['a']), new Set(['a', 'b']), new Set(['a', 'b', 'c'])]],
    ['maps', [new Map([['a', 1]]), new Map([['a', 2]]), new Map([['a', 3]])]],
    ['bigints', [1n, 2n, 3n]],
  ];
  it.each(cases)('%s: one that is edited while another is saved is saved too', async (_, [first, second, third]) => {
    const settings = createSettingsStore(odd, { layer: {} });
    const layers = memoryLayerStore({ v: first }, { delay: 5 });
    const p = persist(settings, layers);
    await p.ready;
    settings.set('v', second);
    await new Promise((resolve) => setTimeout(resolve, 1));
    settings.set('v', third);
    await p.flush();
    expect(layers.saves).toEqual([{ v: second }, { v: third }]);
  });

  it.each(cases)('%s: one of another tab is taken in', async (_, [first, second]) => {
    const settings = createSettingsStore(odd, { layer: {} });
    const layers = memoryLayerStore({ v: first });
    const p = persist(settings, layers);
    await p.ready;
    layers.push({ v: second });
    await p.flush();
    settings.set('other', 1);
    await p.flush();
    expect(layers.saves).toEqual([{ v: second, other: 1 }]);
  });

  it.each(cases)('%s: one that is edited during the first load stays', async (_, [first, second]) => {
    const settings = createSettingsStore(odd, { layer: { v: first } });
    const layers = memoryLayerStore({ v: first });
    const p = persist(settings, layers);
    settings.set('v', second);
    await p.flush();
    expect([settings.getState().layer, layers.saves]).toEqual([{ v: second }, [{ v: second }]]);
  });

  it('a store that writes JSON gives a set back as something else: it is not saved again and again', async () => {
    const settings = createSettingsStore(odd, { layer: {} });
    const layers = memoryLayerStore({}, { echo: false });
    const { save } = layers;
    layers.save = async (layer) => {
      await save(layer);
      layers.push(JSON.parse(JSON.stringify(layer)) as Layer);
    };
    const p = persist(settings, layers);
    await p.ready;
    settings.set('v', new Set(['a']));
    await p.flush();
    expect([layers.saves.length, settings.getState().dirty, settings.getState().layer]).toEqual([1, [], { v: new Set(['a']) }]);
  });
});

describe('reset under a store that keeps what a layer lacks (#78)', () => {
  /** As a file edited in place, or a store of secrets: only `UNSET` removes. */
  function keepingStore(initial: Layer = {}) {
    const data: Layer = { ...initial };
    const store = {
      scope: 'user',
      data,
      given: [] as Layer[],
      fail: false,
      hold: undefined as Promise<void> | undefined,
      getCapabilities: () => ({ readable: true, writable: true, watchable: false }),
      keepsMissing: (key: string) => key !== 'size',
      load: async () => ({ ...data }),
      save: async (layer: Layer) => {
        store.given.push({ ...layer });
        await store.hold;
        if (store.fail) throw new Error('quota');
        for (const [key, value] of Object.entries(layer)) {
          if (value === UNSET) delete data[key];
          else data[key] = value;
        }
      },
    };
    return store;
  }
  const start = async (initial: Layer) => {
    const settings = createSettingsStore(dials, { layer: {} });
    const layers = keepingStore(initial);
    const p = persist(settings, layers, { onError: () => {} });
    await p.ready;
    return { settings, layers, p };
  };

  it('removes the key there, once', async () => {
    const { settings, layers, p } = await start({ size: 5, name: 'b' });
    settings.reset('name');
    settings.reset('size');
    await p.flush();
    expect(layers.data).toEqual({ size: 5 }); // it says it does not keep `size`: that one is told by its absence
    expect(settings.getState()).toMatchObject({ dirty: [], removed: [] });
    settings.set('size', 6);
    await p.flush();
    expect(layers.given.at(-1)).toEqual({ size: 6 });
  });

  it('after a failed save, and not when it is set again', async () => {
    const { settings, layers, p } = await start({ name: 'b' });
    layers.fail = true;
    settings.reset('name');
    await p.flush();
    expect(layers.data).toEqual({ name: 'b' });
    layers.fail = false;
    settings.set('size', 2);
    await p.flush();
    expect(layers.data).toEqual({ size: 2 });
    settings.set('name', 'c');
    await p.flush();
    settings.reset('name');
    settings.set('name', 'd');
    await p.flush();
    expect(layers.data).toEqual({ size: 2, name: 'd' });
  });

  it('while the save that stores it is under way', async () => {
    const { settings, layers, p } = await start({});
    let release = () => {};
    layers.hold = new Promise((resolve) => (release = resolve));
    settings.set('name', 'b');
    settings.reset('name');
    release();
    await p.flush();
    expect(layers.data).toEqual({});
  });

  it('also when the last save stored it and then failed', async () => {
    const { settings, layers, p } = await start({});
    layers.save = async (layer) => {
      layers.given.push(layer);
      for (const [key, value] of Object.entries(layer)) value === UNSET ? delete layers.data[key] : (layers.data[key] = value);
      if (layers.fail) throw new Error('half done');
    };
    layers.fail = true;
    settings.set('name', 'typed');
    await p.flush();
    layers.fail = false;
    settings.reset('name');
    await p.flush();
    expect([layers.data, settings.getState().removed]).toEqual([{}, []]);
  });

  it('does not reach another store that the settings are kept in next', async () => {
    const { settings, layers, p } = await start({ name: 'b' });
    layers.fail = true;
    settings.reset('name');
    await p.flush();
    p.stop();
    const other = keepingStore({ name: 'of the other', size: 1 });
    const next = persist(settings, other);
    settings.set('size', 2);
    await next.flush();
    expect(other.data).toEqual({ name: 'of the other', size: 2 });
    settings.reset('name');
    await next.flush();
    expect(other.data).toEqual({ size: 2 });
  });

  it('a secret shown before the load that is stored no more does not come back, nor stop the saves', async () => {
    const settings = createSettingsStore(dials, { layer: { name: makeSecretRef('name', true) } });
    const layers = keepingStore({});
    const p = persist(settings, layers);
    settings.set('size', 3);
    await p.flush();
    expect(layers.given).toEqual([{ size: 3 }]);
  });

  it('of a key the layer lacks, while another save is under way', async () => {
    const { settings, layers, p } = await start({ name: 'b', size: 5 });
    let release = () => {};
    layers.hold = new Promise((resolve) => (release = resolve));
    settings.setLayer({ size: 7 });
    settings.reset('name');
    release();
    await p.flush();
    expect([layers.data, settings.getState().removed]).toEqual([{ size: 7 }, []]);
  });

  it('while the layer loads, shown or not', async () => {
    const settings = createSettingsStore(dials, { layer: {} });
    const layers = keepingStore({ name: 'b', size: 5 });
    const p = persist(settings, layers);
    settings.reset('name');
    await p.flush();
    expect(layers.data).toEqual({ size: 5 });
  });

  it('while the layer loads', async () => {
    const settings = createSettingsStore(dials, { layer: { name: 'shown at once' } });
    const layers = keepingStore({ name: 'b', size: 5 });
    const p = persist(settings, layers);
    settings.reset('name');
    await p.flush();
    expect([layers.data, settings.getState().layer]).toEqual([{ size: 5 }, { size: 5 }]);
  });

  it('a layer put in whole removes nothing there: what it lacks may have been left out of an export', async () => {
    const { settings, layers, p } = await start({ name: 'b', size: 5 });
    settings.setLayer({ size: 7 });
    await p.flush();
    expect(layers.data).toEqual({ name: 'b', size: 7 });
  });
});

describe('the store is told which keys are gone (#82)', () => {
  /** As a store of secrets: `name` goes elsewhere, and `size` is written only when the layer has it, or it is said to be gone. */
  function splittingStore(initial: Layer = {}) {
    const store = {
      scope: 'user',
      size: { ...initial } as Layer,
      removed: [] as (readonly string[] | undefined)[],
      fail: false,
      /** A save waits for this. */
      hold: undefined as Promise<void> | undefined,
      listener: undefined as ((layer: Layer) => void) | undefined,
      getCapabilities: () => ({ readable: true, writable: true, watchable: true }),
      keepsMissing: (key: string) => key === 'name',
      load: async () => ({ ...store.size }),
      save: async (layer: Layer, options?: { removed?: readonly string[] }) => {
        store.removed.push(options?.removed);
        if ('size' in layer) store.size = { size: layer.size };
        else if (options?.removed?.includes('size')) store.size = {};
        await store.hold;
        if (store.fail) throw new Error('quota');
      },
      subscribe: (f: (layer: Layer) => void) => {
        store.listener = f;
        return () => {};
      },
    };
    return store;
  }
  const start = async (initial: Layer) => {
    const settings = createSettingsStore(dials, { layer: {} });
    const layers = splittingStore(initial);
    const p = persist(settings, layers, { onError: () => {} });
    await p.ready;
    return { settings, layers, p };
  };

  it('a reset of the only one it keeps is stored, and named once', async () => {
    const { settings, layers, p } = await start({ size: 5 });
    settings.reset('size');
    await p.flush();
    expect(await layers.load()).toEqual({});
    settings.set('name', 'b');
    await p.flush();
    expect(layers.removed).toEqual([['size'], []]);
  });

  it('so is one that a new layer lacks, or that came from another tab', async () => {
    const { settings, layers, p } = await start({ size: 5 });
    settings.setLayer({ name: 'b' });
    await p.flush();
    expect(layers.size).toEqual({});
    layers.size = { size: 7 };
    layers.listener!({ size: 7 });
    settings.setLayer({});
    await p.flush();
    expect(layers.size).toEqual({});
  });

  it('one that a failed save may have stored is named until a save succeeds', async () => {
    const { settings, layers, p } = await start({});
    layers.fail = true;
    settings.set('size', 2);
    await p.flush();
    layers.fail = false;
    settings.reset('size'); // back to what was saved last, and written all the same
    await p.flush();
    expect(layers.size).toEqual({});
    expect(layers.removed).toEqual([[], ['size']]);
  });

  it('one that was never seen stored is not named: the store may have been written by another tab', async () => {
    const { settings, layers, p } = await start({});
    settings.reset('size');
    layers.size = { size: 7 };
    settings.set('name', 'b');
    await p.flush();
    expect([layers.size, layers.removed]).toEqual([{ size: 7 }, [[]]]);
  });

  it('one whose reset could not be saved is named again', async () => {
    const { settings, layers, p } = await start({ size: 5 });
    layers.fail = true;
    settings.reset('size');
    await p.flush();
    layers.fail = false;
    settings.set('name', 'b');
    await p.flush();
    expect(layers.removed).toEqual([['size'], ['size']]);
  });

  it('one that a push no longer has is not named', async () => {
    const { settings, layers, p } = await start({ size: 5 });
    layers.size = {};
    layers.listener!({ name: 'a' });
    settings.set('name', 'b');
    await p.flush();
    expect(layers.removed).toEqual([[]]);
  });

  /** Start a save by `edit`, and end it after `meanwhile`. */
  const during = async (layers: ReturnType<typeof splittingStore>, p: { flush(): Promise<void> }, edit: () => void, meanwhile: () => void) => {
    let release = () => {};
    layers.hold = new Promise((done) => { release = done; });
    const before = layers.removed.length;
    edit();
    expect(layers.removed).toHaveLength(before + 1); // the save is under way
    meanwhile();
    layers.hold = undefined;
    release();
    await p.flush();
  };

  it('one that is pushed during the save that takes it out is named by the next save without it', async () => {
    const { settings, layers, p } = await start({ size: 5 });
    await during(layers, p, () => settings.reset('size'), () => layers.listener!({ size: 6 }));
    settings.setLayer({ name: 'c' });
    await p.flush();
    expect(layers.removed.at(-1)).toEqual(['size']);
  });

  it('one that a save under way stores is known, also after a push that lacks it', async () => {
    const { settings, layers, p } = await start({});
    await during(layers, p, () => settings.set('size', 2), () => {
      layers.listener!({ name: 'a' });
      settings.reset('size');
    });
    expect(layers.removed.at(-1)).toEqual(['size']);
    expect(layers.size).toEqual({});
  });
});
