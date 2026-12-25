/** `persist` over a store that others write too, that is not always there, and under undo (#86). All settings are invented. */
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { UNSET, defineDials, isSecretRef, makeSecretRef } from '@zodal/dials-core';
import type { Layer } from '@zodal/dials-core';
import { applyLayerPatch, createSettingsStore, persist, recordLayerChange } from '../src/index.js';

const dials = defineDials(
  z.object({
    theme: z.string().default('light'),
    size: z.number().default(14),
    lang: z.string().default('en'),
    apiKey: z.string().optional().meta({ secret: true }),
  }),
);

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** One layer on a server that several tabs write whole, and that tells them all of each write. */
function server(initial: Layer = {}) {
  const listeners = new Set<(layer: Layer) => void>();
  const s = {
    layer: { ...initial } as Layer,
    writes: 0,
    loads: 0,
    down: false,
    /** Whether the answer to a write gets lost: it is done, and fails. */
    losesAnswer: false,
    /** The keys that it keeps when a layer lacks them: only `UNSET` removes one. */
    keepsMissing: (_key: string): boolean => false,
    /** Whether a tab hears of its own writes: a `storage` event does not tell the tab that wrote. */
    echoes: true,
    /** Resolves when every write so far was told. */
    told: Promise.resolve() as Promise<unknown>,
    /** What the server makes of a layer that it is given. */
    keep: (layer: Layer): Layer => ({ ...layer }),
    /** How long a write takes to get there, its answer to get back, and a push to arrive. */
    wait: { write: 0, answer: 0, push: 0 } as { write: number; answer: number; push: number; load?: number },
    /** What a tab is shown of the layer, when it loads and when it is told. */
    show: (layer: Layer): Layer => ({ ...layer }),
    /** Tell of a layer, whatever is stored. */
    tell(layer: Layer) {
      for (const f of [...listeners]) f({ ...layer });
    },
    /** What each write gave. */
    given: [] as Layer[],
    /** Write as another tab does, one that hears nothing. */
    put(layer: Layer) {
      s.layer = { ...layer };
      s.tell(s.show(s.layer));
    },
    store() {
      let mine: ((layer: Layer) => void) | undefined;
      return {
        scope: 'user',
        getCapabilities: () => ({ readable: true, writable: true, watchable: true }),
        keepsMissing: (key: string) => s.keepsMissing(key),
        load: async () => {
          s.loads++;
          if (s.wait.load) await tick(s.wait.load);
          if (s.down) throw new Error('offline');
          return s.show(s.layer);
        },
        save: async (layer: Layer) => {
          s.given.push(layer);
          const { write, answer, push } = s.wait;
          if (write) await tick(write);
          if (s.down) throw new Error('offline');
          const kept = Object.entries(s.layer).filter(([key]) => s.keepsMissing(key) && !Object.hasOwn(layer, key));
          s.layer = s.keep(Object.fromEntries([...kept, ...Object.entries(layer).filter(([, value]) => value !== UNSET)]));
          s.writes++;
          const told = s.show(s.layer);
          const tell = () => {
            for (const f of [...listeners]) if (s.echoes || f !== mine) f({ ...told });
          };
          s.told = Promise.all([s.told, push ? tick(push) : undefined]).then(tell); // in the order of the writes
          if (answer) await tick(answer);
          if (s.losesAnswer) throw new Error('timed out');
        },
        subscribe: (f: (layer: Layer) => void) => {
          mine = f;
          listeners.add(f);
          return () => void listeners.delete(f);
        },
      };
    },
  };
  return s;
}

async function tab(s: ReturnType<typeof server>, layer: Layer = {}) {
  const settings = createSettingsStore(dials, { layer });
  const errors: string[] = [];
  const p = persist(settings, s.store(), { onError: (e) => errors.push((e as Error).message) });
  await p.ready;
  return { settings, p, errors, layer: () => settings.getState().layer, dirty: () => settings.getState().dirty };
}
/** Until nothing is under way in any of them. */
const settle = async (...tabs: { p: { flush(): Promise<void> } }[]) => {
  for (let i = 0; i < 4; i++) {
    for (const t of tabs) await t.p.flush();
    await tick(2);
  }
};

describe('a first load that fails', () => {
  const STORED = { theme: 'dark', size: 20, lang: 'fr' };

  it('then an edit: it is put on top of what is stored', async () => {
    const s = server(STORED);
    s.down = true;
    const a = await tab(s);
    s.down = false;
    a.settings.set('size', 21);
    await settle(a);
    expect(s.layer).toEqual({ ...STORED, size: 21 });
    expect([a.layer(), a.dirty(), a.errors]).toEqual([{ ...STORED, size: 21 }, [], ['offline']]);
  });

  it('nothing is written while no load succeeds, and the edits stay unsaved', async () => {
    const s = server(STORED);
    s.down = true;
    const a = await tab(s);
    a.settings.set('size', 21);
    await settle(a);
    a.settings.set('theme', 'blue');
    await settle(a);
    expect([s.writes, a.errors.length, a.dirty().sort()]).toEqual([0, 3, ['size', 'theme']]);
    s.down = false;
    a.settings.set('size', 22);
    await settle(a);
    expect([s.layer, a.dirty()]).toEqual([{ theme: 'blue', size: 22, lang: 'fr' }, []]);
  });

  it('a reset made meanwhile is stored too', async () => {
    const s = server(STORED);
    s.down = true;
    const a = await tab(s);
    a.settings.set('size', 21);
    await settle(a);
    s.down = false;
    a.settings.reset('theme');
    await settle(a);
    expect(s.layer).toEqual({ size: 21, lang: 'fr' });
  });

  it('a layer that was shown before the load does not replace what is stored', async () => {
    const s = server(STORED);
    s.down = true;
    const a = await tab(s, { theme: 'shown first', size: 1 });
    expect(a.layer()).toEqual({ theme: 'shown first', size: 1 });
    s.down = false;
    a.settings.set('size', 21);
    await settle(a);
    expect(s.layer).toEqual({ ...STORED, size: 21 });
  });

  it('nor when the first load succeeds after an edit; one put back to what was shown is an edit', async () => {
    const s = server(STORED);
    const settings = createSettingsStore(dials, { layer: { theme: 'shown first', lang: 'en' } });
    const p = persist(settings, s.store());
    settings.set('lang', 'de');
    settings.set('lang', 'en');
    await settle({ p });
    expect(s.layer).toEqual({ theme: 'dark', size: 20, lang: 'en' });
  });

  it('a push shows that the store is back: it is loaded, without an edit', async () => {
    const s = server(STORED);
    s.down = true;
    const a = await tab(s);
    s.down = false;
    s.put({ ...STORED, theme: 'blue' });
    await settle(a);
    expect([a.layer(), s.writes]).toEqual([{ ...STORED, theme: 'blue' }, 0]);
  });

  it('a store that throws at once is one that fails', async () => {
    const s = server(STORED);
    const store = s.store();
    const { load } = store;
    let fails = true;
    store.load = () => {
      if (fails) throw new Error('locked');
      return load();
    };
    const settings = createSettingsStore(dials, {});
    const errors: unknown[] = [];
    const p = persist(settings, store, { onError: (e) => errors.push(e) });
    await p.ready;
    settings.set('size', 1);
    await settle({ p });
    fails = false;
    settings.set('size', 21);
    await settle({ p });
    expect([s.layer, errors.length]).toEqual([{ ...STORED, size: 21 }, 2]);
  });

  it('an edit made while it is failing is loaded for once more, and stored', async () => {
    const s = server(STORED);
    s.wait.load = 3;
    s.down = true;
    const settings = createSettingsStore(dials, {});
    const store = s.store();
    const p = persist(settings, { ...store, load: () => store.load().finally(() => (s.down = false)) }, { onError: () => {} });
    settings.set('size', 21);
    await settle({ p });
    expect([s.layer, settings.getState().dirty]).toEqual([{ ...STORED, size: 21 }, []]);
  });

  it('answered with an edit by the host, each time, is not tried for ever', async () => {
    const s = server(STORED);
    s.down = true;
    const settings = createSettingsStore(dials, {});
    const p = persist(settings, s.store(), { onError: () => void (s.loads < 50 && settings.set('size', s.loads)) });
    await settle({ p });
    expect(s.loads).toBeLessThan(4);
  });

  it('stopped by a listener while it is taken in: `flush` still ends', async () => {
    const s = server(STORED);
    const settings = createSettingsStore(dials, {});
    const p = persist(settings, s.store());
    settings.set('size', 21);
    settings.subscribe(() => void (settings.getState().layer.theme === 'dark' && p.stop()));
    let isDone = false;
    void p.flush().then(() => (isDone = true));
    for (let turn = 0; turn < 200 && !isDone; turn++) await null; // no timer: a loop of promises would never let one run
    if (!isDone) process.kill(process.pid, 'SIGKILL'); // the loop would hang the tests for ever
    expect(s.writes).toBe(0);
  });

  it('after `stop`, an edit loads nothing', async () => {
    const s = server(STORED);
    s.down = true;
    const a = await tab(s);
    a.p.stop();
    a.settings.set('size', 21);
    await settle(a);
    expect([s.loads, s.writes]).toEqual([1, 0]);
  });
});

for (const echoes of [true, false]) {
  describe(`two tabs, ${echoes ? 'each told of its own writes too' : 'each told of the writes of the other only'}`, () => {
    const two = async (initial: Layer = {}) => {
      const s = server(initial);
      s.echoes = echoes;
      return { s, a: await tab(s), b: await tab(s) };
    };

    it('a reset in one is a reset in the other', async () => {
      const { s, a, b } = await two();
      a.settings.set('theme', 'dark');
      a.settings.set('size', 20);
      await settle(a, b);
      b.settings.reset('theme');
      await settle(b, a);
      expect(a.layer()).toEqual({ size: 20 });
      a.settings.set('lang', 'fr');
      await settle(a, b);
      expect(s.layer).toEqual({ size: 20, lang: 'fr' });
    });

    it('so is the reset of the last setting, and a record that is removed', async () => {
      const { a, b, s } = await two();
      a.settings.set('theme', 'dark');
      await settle(a, b);
      b.settings.reset('theme');
      await settle(b, a);
      expect(a.layer()).toEqual({});
      a.settings.set('theme', 'dark');
      await settle(a, b);
      s.put({});
      await settle(a, b);
      expect(a.layer()).toEqual({});
    });

    it('a value that one puts back to an earlier one is taken by the other', async () => {
      const { s, a, b } = await two();
      a.settings.set('theme', 'dark');
      await settle(a, b);
      a.settings.set('theme', 'blue');
      await settle(a, b);
      b.settings.set('theme', 'dark');
      await settle(b, a);
      expect(a.layer()).toEqual({ theme: 'dark' });
      a.settings.set('lang', 'fr');
      await settle(a, b);
      expect(s.layer).toEqual({ theme: 'dark', lang: 'fr' });
    });

    it('an edit whose save is under way when the other writes: both are kept, and shown in both', async () => {
      const { s, a, b } = await two();
      s.wait.write = 10;
      a.settings.set('theme', 'dark');
      s.wait.write = 0;
      b.settings.set('size', 20);
      await settle(a, b);
      const both = { theme: 'dark', size: 20 };
      expect([s.layer, a.layer(), b.layer(), a.dirty(), b.dirty()]).toEqual([both, both, both, [], []]);
    });

    it.each([false, true])('so are two settings that were stored before (only `UNSET` removes one: %s)', async (keeps) => {
      const { s, a, b } = await two({ theme: 'light', size: 1, lang: 'en' });
      s.keepsMissing = () => keeps;
      s.wait.write = 10;
      a.settings.set('theme', 'dark');
      s.wait.write = 0;
      b.settings.set('size', 20);
      await settle(a, b);
      const both = { theme: 'dark', size: 20, lang: 'en' };
      expect([s.layer, a.layer(), b.layer(), a.dirty(), b.dirty()]).toEqual([both, both, both, [], []]);
    });

    it('an edit whose save failed stays, unsaved, under a push, and is stored with the next', async () => {
      const { s, a, b } = await two();
      s.down = true;
      a.settings.set('theme', 'dark');
      await settle(a);
      s.down = false;
      b.settings.set('size', 20);
      await settle(b, a);
      expect([a.layer(), a.dirty()]).toEqual([{ size: 20, theme: 'dark' }, ['theme']]);
      a.settings.set('lang', 'fr');
      await settle(a, b);
      expect([s.layer, a.dirty()]).toEqual([{ size: 20, theme: 'dark', lang: 'fr' }, []]);
    });

    it('a reset whose save failed stays a reset', async () => {
      const { s, a, b } = await two({ theme: 'dark', size: 1 });
      s.down = true;
      a.settings.reset('theme');
      await settle(a);
      s.down = false;
      b.settings.set('size', 20);
      await settle(b, a);
      expect([a.layer(), a.dirty()]).toEqual([{ size: 20 }, ['theme']]);
      a.settings.set('lang', 'fr');
      await settle(a, b);
      expect(s.layer).toEqual({ size: 20, lang: 'fr' });
    });

    it('the same setting saved in both at once: both end with what is stored, and stop', async () => {
      const { s, a, b } = await two();
      s.wait = { write: 2, answer: 6, push: 1 };
      a.settings.set('theme', 'dark');
      b.settings.set('theme', 'blue');
      await settle(a, b);
      await tick(40);
      expect([a.layer(), b.layer()]).toEqual([s.layer, s.layer]);
      expect(s.writes).toBeLessThan(5);
    });

    it('any edits, at any pace: the tabs and the store agree in the end', async () => {
      const wrong: string[] = [];
      const run = async (seed: number) => {
        let x = seed;
        const r = (n: number) => (x = (x * 1103515245 + 12345) & 0x7fffffff) % n;
        const { s, a, b } = await two();
        const log: string[] = [];
        for (let i = 0; i < 6; i++) {
          s.wait = { write: r(3), answer: r(3), push: r(3) };
          const [name, t] = r(2) ? (['a', a] as const) : (['b', b] as const);
          const key = ['theme', 'size', 'lang'][r(3)]!;
          if (r(3)) {
            const value = key === 'size' ? r(4) : ['x', 'y', 'z'][r(3)]!;
            log.push(`${name} ${key}=${value}`);
            t.settings.set(key, value);
          } else {
            log.push(`${name} reset ${key}`);
            t.settings.reset(key);
          }
          if (r(2)) await tick(r(4));
        }
        for (let i = 0; i < 3; i++) await settle(a, b);
        // One that several writes in a row undid may be left unsaved, and says so: the next edit saves it.
        for (const t of [a, b]) {
          if (t.dirty().length === 0) continue;
          s.wait = { write: 0, answer: 0, push: 0 };
          t.settings.set('size', 99);
          await settle(a, b);
        }
        const [want, ...got] = [s.layer, a.layer(), b.layer()].map((l) => JSON.stringify(Object.entries(l).sort()));
        if (got.some((g) => g !== want) || a.dirty().length || b.dirty().length || s.writes > 30) {
          wrong.push(`seed ${seed}: stored ${want}, shown ${got.join(' and ')}, unsaved ${a.dirty()} / ${b.dirty()}, ${s.writes} writes: ${log.join('; ')}`);
        }
      };
      await Promise.all(Array.from({ length: 300 }, (_, i) => run(i + 1)));
      expect(wrong).toEqual([]);
    });
  });
}

describe('a push during a save', () => {
  /** Save a theme, and let that take a while: `meanwhile` comes before it is done. */
  const during = async (s: ReturnType<typeof server>, meanwhile: (a: Awaited<ReturnType<typeof tab>>) => void) => {
    const a = await tab(s);
    s.wait.write = 5;
    a.settings.set('theme', 'dark');
    await tick(1);
    meanwhile(a);
    s.wait.write = 0;
    await settle(a);
    return a;
  };

  it('does not undo an edit made here after it', async () => {
    const s = server({ size: 1 });
    const a = await during(s, ({ settings }) => {
      s.put({ size: 2 });
      settings.set('size', 3);
    });
    expect([s.layer, a.layer(), a.dirty()]).toEqual([{ theme: 'dark', size: 3 }, { theme: 'dark', size: 3 }, []]);
  });

  it('does not undo what was stored after it', async () => {
    const s = server({ size: 1 });
    s.wait.answer = 5;
    const a = await during(s, () => {
      s.put({ size: 2 });
      setTimeout(() => (s.layer = { ...s.layer, size: 3 }), 7);
    });
    expect([s.layer, a.layer()]).toEqual([{ theme: 'dark', size: 3 }, { theme: 'dark', size: 3 }]);
  });

  it('that is the late echo of an older one of ours does not bring that back', async () => {
    const s = server();
    s.echoes = false;
    const a = await tab(s);
    for (const theme of ['dark', 'blue']) {
      a.settings.set('theme', theme);
      await settle(a);
    }
    s.wait.answer = 5;
    a.settings.set('size', 2);
    await tick(1);
    s.tell({ theme: 'dark' });
    await settle(a);
    expect([s.layer, a.layer(), s.writes]).toEqual([{ theme: 'blue', size: 2 }, { theme: 'blue', size: 2 }, 3]);
  });

  it('that lacks a setting which only `UNSET` removes, or a secret, does not remove it', async () => {
    const s = server({ size: 1 });
    s.keepsMissing = () => true;
    await during(s, () => s.tell({}));
    expect(s.layer).toEqual({ theme: 'dark', size: 1 });
    const t = server({ apiKey: makeSecretRef('apiKey', true) });
    await during(t, () => t.tell({}));
    expect(Object.keys(t.layer).sort()).toEqual(['apiKey', 'theme']);
  });

  it('that tells of a secret which is gone since: its placeholder is not given to the store', async () => {
    const s = server();
    await during(s, () => s.tell({ apiKey: makeSecretRef('apiKey', true) }));
    expect(s.given.some((layer) => 'apiKey' in layer)).toBe(false);
  });

  it('of the same secret: what was saved here is not saved again and again', async () => {
    const s = server({ apiKey: 'invented' });
    s.show = (layer) => ({ ...layer, ...('apiKey' in layer ? { apiKey: makeSecretRef('apiKey', true) } : {}) });
    const a = await tab(s);
    s.wait.write = 5;
    a.settings.set('apiKey', 'invented 2');
    await tick(1);
    s.tell({ size: 2 });
    await settle(a);
    expect([s.writes, s.layer.apiKey, a.dirty(), isSecretRef(a.layer().apiKey)]).toEqual([1, 'invented 2', [], true]);
  });
});

describe('what a push does not say', () => {
  it('a secret that the store does not show is saved, also when another tab writes meanwhile', async () => {
    const s = server();
    s.show = ({ apiKey: _key, ...rest }) => rest;
    const a = await tab(s);
    a.settings.set('apiKey', 'invented');
    await settle(a);
    s.wait.answer = 5;
    a.settings.set('apiKey', 'invented 2');
    await tick(2);
    s.put({ ...s.layer, size: 2 });
    await settle(a);
    expect([a.layer(), a.dirty(), s.writes]).toEqual([{ apiKey: 'invented 2', size: 2 }, [], 2]);
  });

  it('nor that such a secret was removed here: that is stored with the next change', async () => {
    const s = server();
    s.keepsMissing = (key) => key === 'apiKey';
    s.show = ({ apiKey: _key, ...rest }) => rest;
    const a = await tab(s);
    a.settings.set('apiKey', 'invented');
    await settle(a);
    s.down = true;
    a.settings.reset('apiKey');
    await settle(a);
    s.down = false;
    s.put({ ...s.layer, size: 2 });
    await settle(a);
    a.settings.set('theme', 'dark');
    await settle(a);
    expect(s.layer).toEqual({ size: 2, theme: 'dark' });
  });

  it('once our own save was echoed, a push is all there is to know: nothing is read', async () => {
    const s = server();
    const a = await tab(s);
    a.settings.set('theme', 'dark');
    await settle(a);
    s.put({ theme: 'blue' });
    expect(a.layer()).toEqual({ theme: 'blue' }); // at once
    await settle(a);
    expect(s.loads).toBe(1);
  });

  it('a store that never keeps a setting is not written for ever', async () => {
    const s = server();
    s.keep = ({ size: _size, ...rest }) => rest;
    s.wait.answer = 3; // told of its write before that ends
    const a = await tab(s);
    a.settings.set('size', 20);
    await settle(a);
    await tick(30);
    expect(s.writes).toBeLessThan(5);
  });

  it('a store that changes a value it is given is not written for ever, and what it made of it is shown', async () => {
    const s = server();
    s.keep = (layer) => ('theme' in layer ? { ...layer, theme: String(layer.theme).trim() } : layer);
    s.wait.answer = 3;
    const a = await tab(s);
    a.settings.set('theme', 'dark ');
    await settle(a);
    expect([a.layer(), a.dirty(), s.writes]).toEqual([{ theme: 'dark' }, [], 1]);
  });

  it('a secret that a store strips is not said to be gone by the echo', async () => {
    const s = server();
    s.keep = ({ apiKey: _key, ...rest }) => rest;
    for (const answer of [0, 3]) {
      s.wait.answer = answer;
      const a = await tab(s);
      a.settings.set('apiKey', 'invented');
      a.settings.set('theme', 'dark');
      await settle(a);
      expect([a.layer(), a.dirty()]).toEqual([{ apiKey: 'invented', theme: 'dark' }, []]);
      a.p.stop();
    }
  });

  it('a late echo of an older save does not undo a newer one', async () => {
    const s = server();
    const a = await tab(s);
    s.wait.push = 15;
    a.settings.set('theme', 'dark');
    await a.p.flush();
    a.settings.set('theme', 'blue');
    await a.p.flush();
    a.settings.set('theme', 'green');
    await a.p.flush();
    for (let i = 0; i < 8; i++) {
      await tick(4);
      expect(a.layer()).toEqual({ theme: 'green' });
    }
    expect(s.writes).toBe(3);
  });

  it('nor when the store cannot be read just then: nothing is saved before it can', async () => {
    const s = server({ theme: 'light' });
    const a = await tab(s);
    s.wait.push = 5;
    a.settings.set('theme', 'dark');
    await a.p.flush();
    a.settings.set('theme', 'blue');
    await a.p.flush();
    s.down = true;
    await tick(8);
    await settle(a);
    expect([a.layer(), a.dirty()]).toEqual([{ theme: 'blue' }, []]);
    s.down = false;
    a.settings.set('size', 20);
    await settle(a);
    expect([s.layer, a.layer(), a.dirty()]).toEqual([{ theme: 'blue', size: 20 }, { theme: 'blue', size: 20 }, []]);
  });

  it('an older value that another tab put back is taken in, once the store can be read', async () => {
    const s = server({ theme: 'light' });
    const a = await tab(s);
    a.settings.set('theme', 'dark');
    await settle(a);
    a.settings.set('theme', 'blue');
    await settle(a);
    s.down = true;
    s.put({ theme: 'dark' });
    await settle(a);
    s.down = false;
    a.settings.set('size', 20);
    await settle(a);
    expect([s.layer, a.layer()]).toEqual([{ theme: 'dark', size: 20 }, { theme: 'dark', size: 20 }]);
  });

  it.each<[string, (settings: ReturnType<typeof createSettingsStore>, n: number) => void]>([
    ['another scope', (settings) => settings.setScopes([{ scope: 'offline', layer: {} }])],
    ['an edit', (settings, n) => settings.set('size', n)],
    ['a save by hand', (settings) => settings.markSaved()],
  ])('a failed save that is answered with %s is not tried for ever', async (_, answer) => {
    const s = server();
    const settings = createSettingsStore(dials, {});
    let failed = 0;
    const p = persist(settings, s.store(), { onError: () => void (++failed < 50 && answer(settings, failed)) });
    await p.ready;
    s.down = true;
    settings.set('theme', 'dark');
    await settle({ p });
    expect(failed).toBeLessThan(3);
  });

  it('one settings store kept in two places: each is written, and that ends', async () => {
    const settings = createSettingsStore(dials, {});
    const both = [server(), server()];
    for (const s of both) await persist(settings, { ...s.store(), save: async (layer: Layer) => void (s.writes++ < 50 && (s.layer = layer)) }).ready;
    settings.set('theme', 'dark');
    await tick(5);
    for (const s of both) {
      expect(s.layer).toEqual({ theme: 'dark' });
      expect(s.writes).toBeLessThan(5);
    }
  });

  it('a value put back after a save that failed, and was done all the same, is stored', async () => {
    const s = server({ theme: 'light' });
    s.echoes = false;
    const a = await tab(s);
    s.losesAnswer = true;
    a.settings.set('theme', 'dark');
    await settle(a);
    s.losesAnswer = false;
    a.settings.set('theme', 'light');
    await settle(a);
    expect([s.layer, a.dirty()]).toEqual([{ theme: 'light' }, []]);
  });

  it('what a listener sets in answer to a push is stored', async () => {
    const s = server();
    const a = await tab(s);
    a.settings.subscribe(() => void (a.layer().theme === 'dark' && a.layer().size !== 20 && a.settings.set('size', 20)));
    s.put({ theme: 'dark' });
    await settle(a);
    expect([s.layer, a.dirty()]).toEqual([{ theme: 'dark', size: 20 }, []]);
  });

  it('an edit made while a failing save runs is tried', async () => {
    const s = server();
    const a = await tab(s);
    s.wait.write = 5;
    s.down = true;
    a.settings.set('theme', 'dark');
    await tick(1);
    a.settings.set('size', 20);
    await tick(6);
    s.down = false;
    await settle(a);
    expect([s.layer, a.dirty()]).toEqual([{ theme: 'dark', size: 20 }, []]);
  });
});

describe('undo and redo over a store that keeps what a layer lacks', () => {
  /** As a file edited in place, or a store of secrets: only `UNSET` removes. */
  const keeping = (initial: Layer = {}) => {
    const data: Layer = { ...initial };
    return {
      data,
      scope: 'user',
      getCapabilities: () => ({ readable: true, writable: true, watchable: false }),
      keepsMissing: () => true,
      load: async (): Promise<Layer> => Object.fromEntries(Object.entries(data).map(([k, v]) => [k, k === 'apiKey' ? makeSecretRef(k, true) : v])),
      save: async (layer: Layer) => {
        for (const [key, value] of Object.entries(layer)) {
          if (value === UNSET) delete data[key];
          else if (!isSecretRef(value)) data[key] = value;
        }
      },
    };
  };
  const start = async (initial: Layer) => {
    const store = keeping(initial);
    const settings = createSettingsStore(dials, {});
    const p = persist(settings, store);
    await p.ready;
    /** Edit, and return how to undo and redo it. */
    const edit = async (change: () => void) => {
      const before = settings.getState().layer;
      change();
      const record = recordLayerChange(before, settings.getState().layer);
      await p.flush();
      const give = async (ops: typeof record.forward) => {
        settings.setLayer(applyLayerPatch(settings.getState().layer, ops), { resetsMissing: true });
        await p.flush();
      };
      return { undo: () => give(record.inverseStored), redo: () => give(record.forward) };
    };
    return { store, settings, edit };
  };

  for (const [key, value] of [['theme', 'dark'], ['apiKey', 'invented']] as const) {
    it(`the undo of a first edit is stored (${key})`, async () => {
      const { store, settings, edit } = await start({ size: 20 });
      const { undo, redo } = await edit(() => settings.set(key, value));
      expect(store.data).toEqual({ size: 20, [key]: value });
      await undo();
      expect([store.data, settings.getState().dirty, settings.getState().removed]).toEqual([{ size: 20 }, [], []]);
      await redo();
      expect(store.data).toEqual({ size: 20, [key]: value });
    });
  }

  it('the redo of a reset is stored', async () => {
    const { store, settings, edit } = await start({ size: 20, theme: 'dark' });
    const { undo, redo } = await edit(() => settings.reset('theme'));
    await undo();
    expect(store.data).toEqual({ size: 20, theme: 'dark' });
    await redo();
    expect(store.data).toEqual({ size: 20 });
  });

  it('without `resetsMissing`, what a layer lacks stays stored', async () => {
    const { store, settings } = await start({ size: 20, theme: 'dark' });
    settings.setLayer({ size: 21 });
    await tick();
    expect(store.data).toEqual({ size: 21, theme: 'dark' });
  });
});

describe('a store that fails at the wrong moment', () => {
  it('a push during a read that fails, then an edit: the edit waits for a read, and is stored on top', async () => {
    const s = server({ theme: 'light' });
    const a = await tab(s);
    s.echoes = false;
    for (const theme of ['dark', 'blue']) {
      a.settings.set('theme', theme);
      await a.p.flush();
    }
    s.down = true;
    s.wait.load = 5;
    s.tell({ theme: 'dark' }); // a late echo: read
    await tick(1);
    s.layer = { theme: 'blue', size: 2 };
    s.tell(s.layer); // another tab, while that read runs
    await a.p.flush();
    a.settings.set('lang', 'fr');
    await a.p.flush();
    expect([a.dirty(), s.layer]).toEqual([['lang'], { theme: 'blue', size: 2 }]);
    s.down = false;
    a.settings.set('lang', 'de');
    await settle(a);
    expect([a.layer(), a.dirty(), s.layer]).toEqual([s.layer, [], { theme: 'blue', size: 2, lang: 'de' }]);
  });

  it('a push during a save, and the read after it fails: nothing is taken for saved that is not', async () => {
    const s = server({ theme: 'light' });
    s.echoes = false;
    const a = await tab(s);
    s.wait.write = 5;
    a.settings.set('theme', 'dark');
    await tick(1);
    s.tell({ theme: 'blue' });
    await tick(5);
    s.down = true;
    await a.p.flush();
    expect(a.layer()).toEqual(s.layer);
  });

  it.each(['load', 'save', 'read'])('an answer to a failed %s, a moment later, does not make it try for ever', async (what) => {
    const s = server({ theme: 'light' });
    s.down = what === 'load';
    const settings = createSettingsStore(dials, {});
    let failures = 0;
    const p = persist(settings, s.store(), {
      onError: async () => {
        if (++failures > 50) return;
        for (let i = 0; i < 5; i++) await null;
        settings.set('size', failures);
      },
    });
    await p.ready;
    if (what === 'read') {
      for (const theme of ['dark', 'blue']) {
        settings.set('theme', theme);
        await p.flush();
      }
      s.down = true;
      s.tell({ theme: 'dark' });
    } else {
      s.down = true;
      settings.set('lang', 'fr');
    }
    await p.flush();
    await tick(5);
    await p.flush();
    expect(failures).toBeGreaterThan(0);
    expect(failures).toBeLessThan(5);
  });

  it('a store that is down is not loaded for ever after a push', async () => {
    const s = server({ theme: 'light' });
    s.down = true;
    const a = await tab(s);
    s.tell({ theme: 'dark' });
    await a.p.flush();
    await tick(20);
    expect(s.loads).toBeLessThan(4);
  });

  it('a change of another tab that our save wrote over is put back, also when the first read after it fails', async () => {
    const s = server({ size: 1 });
    s.echoes = false;
    const a = await tab(s);
    s.wait = { write: 5, answer: 5, push: 0 };
    a.settings.set('theme', 'dark');
    await tick(1);
    s.put({ size: 2 });
    await tick(6);
    expect(s.layer).toEqual({ size: 1, theme: 'dark' });
    s.down = true;
    await a.p.flush();
    s.down = false;
    a.settings.set('lang', 'fr');
    await settle(a);
    expect([s.layer, a.layer(), a.dirty()]).toEqual([{ size: 2, theme: 'dark', lang: 'fr' }, s.layer, []]);
  });

  it('put back by an import while it is saved: a secret that the import lacks stays stored', async () => {
    const s = server({ theme: 'light', apiKey: 'invented' });
    s.keepsMissing = (key) => key === 'apiKey';
    const a = await tab(s);
    s.wait.answer = 5;
    a.settings.set('theme', 'dark');
    await tick(1);
    a.settings.setLayer({ theme: 'light' });
    await settle(a);
    expect(s.layer).toEqual({ theme: 'light', apiKey: 'invented' });
  });

  it('a listener sees no older value while a setting is changed again and again', async () => {
    const s = server({ size: 0 });
    const a = await tab(s);
    s.wait = { write: 1, answer: 1, push: 1 };
    const seen: number[] = [];
    a.settings.subscribe(() => seen.push(a.layer().size as number));
    for (let size = 1; size <= 30; size++) {
      a.settings.set('size', size);
      await tick(size % 3);
    }
    await settle(a);
    expect(seen).toEqual([...seen].sort((x, y) => x - y));
    expect(s.layer).toEqual({ size: 30 });
  });

  it('put back while it is saved, and the next save fails: shown as not saved', async () => {
    const s = server({ theme: 'light', lang: 'en' });
    s.keepsMissing = () => true;
    const a = await tab(s);
    s.wait.answer = 5;
    a.settings.set('theme', 'dark');
    await tick(1);
    a.settings.set('theme', 'light');
    a.settings.reset('lang');
    s.down = true;
    await a.p.flush();
    expect([s.layer.theme, a.layer().theme, a.dirty().sort()]).toEqual(['dark', 'light', ['lang', 'theme']]);
    s.down = false;
    a.settings.set('size', 3);
    await settle(a);
    expect([s.layer, a.dirty()]).toEqual([{ theme: 'light', size: 3 }, []]);
  });
});

describe('what is written while it is read', () => {
  /** A store whose reads are answered by hand, with what was stored when they began. */
  function slowReads(s: ReturnType<typeof server>) {
    const reads = { isSlow: false, answer: () => {} };
    const load = async () => {
      const layer = { ...s.layer };
      if (reads.isSlow) await new Promise<void>((resolve) => (reads.answer = resolve));
      return layer;
    };
    return { reads, store: { ...s.store(), load } };
  }

  it('a write of another tab during the first load is seen', async () => {
    const s = server({ theme: 'light' });
    const { reads, store } = slowReads(s);
    reads.isSlow = true;
    const settings = createSettingsStore(dials, {});
    const p = persist(settings, store);
    await tick();
    s.put({ theme: 'dark' });
    reads.isSlow = false;
    reads.answer();
    await settle({ p });
    settings.set('size', 2);
    await settle({ p });
    expect([settings.getState().layer, s.layer]).toEqual([s.layer, { theme: 'dark', size: 2 }]);
  });

  it('a store that tells of what it loads is not read for ever', async () => {
    const s = server({ theme: 'light' });
    const inner = s.store();
    const store = {
      ...inner,
      load: async () => {
        const layer = await inner.load();
        if (s.loads < 50) s.tell(layer);
        return layer;
      },
    };
    const settings = createSettingsStore(dials, {});
    const p = persist(settings, store);
    await settle({ p });
    s.put({ theme: 'dark' });
    await settle({ p });
    settings.set('size', 2);
    await settle({ p });
    expect([s.loads < 10, s.layer, settings.getState().layer]).toEqual([true, { theme: 'dark', size: 2 }, s.layer]);
  });

  it('what is told during a slow read is read before an edit is saved', async () => {
    const s = server({ theme: 'light' });
    s.echoes = false;
    const { reads, store } = slowReads(s);
    const settings = createSettingsStore(dials, {});
    const p = persist(settings, store);
    await p.ready;
    settings.set('theme', 'dark');
    await p.flush();
    reads.isSlow = true;
    s.put({ theme: 'light' }); // the old value, put back by another tab: read
    await tick();
    settings.set('size', 2);
    s.put({ theme: 'dark' }); // and taken away again
    reads.isSlow = false;
    reads.answer();
    await settle({ p });
    expect([s.layer, settings.getState().layer]).toEqual([{ theme: 'dark', size: 2 }, s.layer]);
  });

  it('a push that is like what was known, during an older read, is read again', async () => {
    const s = server({ theme: 'light' });
    s.echoes = false;
    const { reads, store } = slowReads(s);
    const settings = createSettingsStore(dials, {});
    const p = persist(settings, store);
    await p.ready;
    settings.set('size', 2);
    await p.flush();
    settings.set('theme', 'dark');
    await p.flush();
    reads.isSlow = true;
    s.put({ theme: 'light', size: 2 }); // another tab puts the old value back: read
    await tick();
    s.put({ theme: 'dark', size: 2 }); // and takes the new one again
    reads.isSlow = false;
    reads.answer();
    await settle({ p });
    expect(settings.getState().layer).toEqual({ theme: 'dark', size: 2 });
  });

  it.each([true, false])('a setting set to nothing before a load has succeeded stays so (after one that failed: %s)', async (isDown) => {
    const s = server({ theme: 'light', size: 1 });
    s.down = isDown;
    const settings = createSettingsStore(dials, {});
    const p = persist(settings, s.store(), { onError: () => {} });
    if (isDown) await p.ready;
    s.down = false;
    settings.set('theme', undefined);
    await settle({ p });
    expect([settings.getState().layer.theme, s.layer.theme, s.layer.size]).toEqual([undefined, undefined, 1]);
  });
});
