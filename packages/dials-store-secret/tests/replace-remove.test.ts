/** A secret that is replaced or removed is so in both stores (all values are invented). */
import { describe, expect, it } from 'vitest';
import { UNSET, isSecretRef } from '@zodal/dials-core';
import type { Layer, LayerSaveOptions, LayerStore, Sensitivity } from '@zodal/dials-core';
import { createMemorySecretBackend, createSensitiveSettingsProvider, revealSetting } from '../src/index.js';

const sensitivityFor = (key: string): Sensitivity => (key.endsWith('Key') ? 'secret' : 'public');

/** A config store that is edited in place, as a file, or written whole. */
function configStore(keeps: boolean, initial: Layer = {}, { readable = true, writable = true } = {}) {
  const config = {
    data: { ...initial } as Layer,
    saves: [] as { layer: Layer; options?: LayerSaveOptions }[],
    fail: false,
    store: undefined as unknown as LayerStore,
  };
  config.store = {
    scope: 'user',
    getCapabilities: () => ({ readable, writable, watchable: false }),
    ...(keeps ? { keepsMissing: () => true } : {}),
    load: async () => ({ ...config.data }),
    ...(writable && {
      save: async (layer: Layer, options?: LayerSaveOptions) => {
        if (config.fail) throw new Error('disk full');
        config.saves.push({ layer, options });
        if (!keeps) config.data = {};
        for (const [key, value] of Object.entries(layer)) {
          if (value === UNSET) delete config.data[key];
          else config.data[key] = value;
        }
      },
    }),
  };
  return config;
}
const open = (config: ReturnType<typeof configStore>, secrets = createMemorySecretBackend()) => ({
  secrets,
  store: createSensitiveSettingsProvider({ config: config.store, secrets, sensitivityFor }),
});

for (const keeps of [true, false]) {
  describe(`a secret whose value is in the config store too, one that is ${keeps ? 'edited in place' : 'written whole'}`, () => {
    const HELD = { apiKey: 'OLD', size: 20 };

    it.each([
      ['replaced', { apiKey: 'NEW' }, 'NEW'],
      ['taken out', { apiKey: UNSET }, undefined],
      ['set to nothing', { apiKey: null }, undefined],
      ['emptied', { apiKey: '' }, undefined],
    ])('%s: it goes from there, and the rest stays', async (_, change, now) => {
      for (const rest of [{}, { size: 21 }]) {
        const config = configStore(keeps, HELD);
        const { store, secrets } = open(config);
        await store.save!({ ...change, ...rest });
        expect(config.data).toEqual({ size: 20, ...rest });
        expect(await revealSetting(secrets, 'apiKey')).toBe(now);
        const again = (await open(config, secrets).store.load()).apiKey;
        expect(isSecretRef(again) && again.isSet).toBe(now !== undefined);
      }
    });

    it('goes from there with the next save when that store could not be written', async () => {
      const config = configStore(keeps, HELD);
      const { store, secrets } = open(config);
      config.fail = true;
      await expect(store.save!({ apiKey: 'NEW', size: 20 })).rejects.toThrow('disk full');
      config.fail = false;
      await store.save!({ apiKey: 'NEW', size: 20 });
      expect([config.data, await revealSetting(secrets, 'apiKey')]).toEqual([{ size: 20 }, 'NEW']);
    });

    it.each([['set', 'NEW'], ['delete', UNSET]] as const)('stays there when the backend fails (%s), also with the next save of something else', async (method, value) => {
      const config = configStore(keeps, HELD);
      const secrets = createMemorySecretBackend();
      const { store } = open(config, { ...secrets, [method]: async () => Promise.reject(new Error('locked')) });
      await expect(store.save!({ apiKey: value })).rejects.toThrow('locked');
      await store.save!({});
      expect(config.data).toEqual(HELD);
    });

    it('is left where it was found when it is saved as it is', async () => {
      const config = configStore(keeps, HELD);
      await open(config).store.save!({ apiKey: 'OLD' });
      expect(config.data).toEqual(HELD);
    });

    it('two saves at once: neither is lost', async () => {
      const config = configStore(keeps, HELD);
      const { store, secrets } = open(config);
      await Promise.all([store.save!({ size: 21, theme: 'dark' }), store.save!({ apiKey: 'NEW' }), store.save!({ apiKey: UNSET })]);
      expect([config.data, await secrets.has('apiKey')]).toEqual([{ size: 21, theme: 'dark' }, false]);
      await store.save!({ apiKey: 'NEW' });
      expect(await revealSetting(secrets, 'apiKey')).toBe('NEW');
    });

    it('another secret there is left as it is', async () => {
      const config = configStore(keeps, { ...HELD, otherKey: 'OTHER' });
      await open(config).store.save!({ apiKey: 'NEW' });
      expect(config.data).toEqual({ size: 20, otherKey: 'OTHER' });
    });
  });
}

describe('a config store that leaves alone what is given as it was read last, as a JSONC file does', () => {
  /** What was read or written last is known: given again, it is no change. */
  function fileStore(initial: Layer, secrets = createMemorySecretBackend()) {
    const file = { data: { ...initial }, isFailing: false };
    let known: Layer = {};
    const store: LayerStore = {
      ...configStore(true).store,
      load: async () => ({ ...(known = { ...file.data }) }),
      save: async (layer) => {
        if (Object.keys(file.data).length === 0) known = {};
        for (const [key, value] of Object.entries(layer)) {
          if (Object.hasOwn(known, key) && known[key] === value) continue;
          if (value === UNSET) delete file.data[key];
          else file.data[key] = value;
          known[key] = value;
        }
        if (file.isFailing) throw new Error('written, and then failed');
      },
    };
    return { file, store: createSensitiveSettingsProvider({ config: store, secrets, sensitivityFor }) };
  }

  it('a value changed or taken out there by hand stays so when a secret is saved, alone or with the rest', async () => {
    for (const isAlone of [true, false]) {
      const { file, store } = fileStore({ size: 20, theme: 'light', lang: 'en' });
      const layer = await store.load();
      file.data = { size: 24, lang: 'en' };
      if (isAlone) await store.save!({ apiKey: 'NEW' });
      await store.save!({ ...layer, apiKey: 'NEW' });
      expect(file.data).toEqual({ size: 24, lang: 'en' });
      await store.save!({ ...layer, apiKey: 'NEW', lang: 'fr' });
      expect(file.data).toEqual({ size: 24, lang: 'fr' });
      await store.save!({ ...layer, apiKey: 'NEW', lang: 'fr', size: 21 });
      expect(file.data).toEqual({ size: 21, lang: 'fr' });
    }
  });

  it('also a value that was saved here, or read again, since', async () => {
    const { file, store } = fileStore({ size: 20 });
    await store.load();
    await store.save!({ size: 21, apiKey: 'A' });
    file.data = { size: 24 };
    await store.save!({ size: 21, apiKey: 'B' });
    expect(file.data).toEqual({ size: 24 });
    file.data = { size: 25 };
    await store.load();
    await store.save!({ size: 25, apiKey: 'B' });
    expect(file.data).toEqual({ size: 25 });
  });

  it('also when a load failed at the backend', async () => {
    const secrets = createMemorySecretBackend();
    const { file, store } = fileStore({ size: 20 }, secrets);
    await store.load();
    file.data = { size: 24 };
    const { list } = secrets;
    secrets.list = async () => { throw new Error('locked'); };
    await expect(store.load()).rejects.toThrow('locked');
    secrets.list = list;
    await store.save!({ size: 20, theme: 'dark' });
    expect(file.data).toEqual({ size: 24, theme: 'dark' });
  });

  it('a setting taken out there by hand stays out when the last other one is reset here', async () => {
    const { file, store } = fileStore({ size: 20, theme: 'light' });
    await store.load();
    file.data = { theme: 'light' };
    await store.save!({ size: 20, theme: UNSET, apiKey: 'A' });
    await store.save!({ size: 20, theme: UNSET, apiKey: 'A' });
    expect(file.data).toEqual({});
  });

  it('an edit is taken back after a save that was done and then failed', async () => {
    const { file, store } = fileStore({ size: 20 });
    await store.load();
    file.isFailing = true;
    await expect(store.save!({ size: 21, apiKey: 'A' })).rejects.toThrow('written');
    file.isFailing = false;
    await store.save!({ size: 20, apiKey: 'A' });
    expect(file.data).toEqual({ size: 20 });
  });

  it('a setting that was never read is reset', async () => {
    const { file, store } = fileStore({ size: 20, theme: 'light' });
    await store.save!({ size: UNSET, apiKey: 'A' });
    expect(file.data).toEqual({ theme: 'light' });
  });

  it('one that was emptied gets everything also after a save that only resets', async () => {
    const { file, store } = fileStore({ size: 20, theme: 'light' });
    await store.load();
    file.data = {};
    await store.save!({ size: UNSET, apiKey: 'A' });
    await store.save!({ size: UNSET, theme: 'light', apiKey: 'A' });
    expect(file.data).toEqual({ theme: 'light' });
  });

  it('one that was emptied gets everything', async () => {
    const { file, store } = fileStore({ size: 20 });
    const layer = await store.load();
    file.data = {};
    await store.save!({ ...layer, apiKey: 'NEW' });
    expect(file.data).toEqual({ size: 20 });
  });
});

describe('a config store that holds values JSON has no form for', () => {
  it('loads and saves them', async () => {
    const config = configStore(false);
    const store = createSensitiveSettingsProvider({ config: config.store, secrets: createMemorySecretBackend(), sensitivityFor });
    await store.save!({ big: 1n as never, apiKey: 'A' });
    expect((await store.load()).big).toBe(1n);
  });

  it('an edit of one is saved in a store that is edited in place', async () => {
    const config = configStore(true, { big: 1n as never, picked: new Set(['a']) as never });
    const provider = createSensitiveSettingsProvider({ config: config.store, secrets: createMemorySecretBackend(), sensitivityFor });
    await provider.load();
    await provider.save!({ big: 2n as never, picked: new Set(['a', 'b']) as never, apiKey: 'A' });
    expect(config.data).toEqual({ big: 2n, picked: new Set(['a', 'b']) });
    await provider.save!({ big: '2n', picked: ['a', 'b'], apiKey: 'B' });
    expect(config.data).toEqual({ big: '2n', picked: ['a', 'b'] });
  });
});

describe('a config store that hides the secrets of the same backend', () => {
  it('what it shows of the new secret is not taken for an old one', async () => {
    const secrets = createMemorySecretBackend();
    const inner = createSensitiveSettingsProvider({ config: configStore(true).store, secrets, sensitivityFor });
    const store = createSensitiveSettingsProvider({ config: inner, secrets, sensitivityFor });
    await store.save!({ apiKey: 'NEW' });
    expect(await revealSetting(secrets, 'apiKey')).toBe('NEW');
    await store.save!({ apiKey: UNSET });
    expect(await secrets.has('apiKey')).toBe(false);
  });
});

describe('a config store that keeps some keys in place, and writes the others whole', () => {
  it('loses nothing but the old value', async () => {
    let data: Layer = { apiKey: 'OLD', theme: 'dark', size: 20 };
    const keepsMissing = (key: string) => key === 'apiKey';
    const store: LayerStore = {
      ...configStore(false).store,
      keepsMissing,
      load: async () => ({ ...data }),
      save: async (layer) => {
        const kept = Object.entries(data).filter(([key]) => keepsMissing(key));
        data = Object.fromEntries([...kept.filter(([key]) => !Object.hasOwn(layer, key)), ...Object.entries(layer).filter(([, value]) => value !== UNSET)]);
      },
    };
    await createSensitiveSettingsProvider({ config: store, secrets: createMemorySecretBackend(), sensitivityFor }).save!({ apiKey: 'NEW' });
    expect(data).toEqual({ theme: 'dark', size: 20 });
  });
});

describe('the config store is not written for a secret that it does not hold', () => {
  it('a new one, a removal, and one it cannot take out', async () => {
    const config = configStore(true, { size: 20 });
    const { store } = open(config);
    await store.save!({ apiKey: 'NEW' });
    await store.save!({ apiKey: UNSET });
    expect(config.saves).toEqual([]);
    const { store: over, secrets } = open(configStore(false, { apiKey: 'FIXED' }, { writable: false }));
    await over.save!({ apiKey: 'NEW' });
    expect(await revealSetting(secrets, 'apiKey')).toBe('NEW');
  });
});

describe('a layer that is saved again and again', () => {
  const two = () => {
    const config = configStore(false);
    const secrets = createMemorySecretBackend();
    return { config, secrets, here: open(config, secrets).store, there: open(config, secrets).store };
  };

  it('does not bring back a secret that was removed elsewhere, nor an older value', async () => {
    const { config, secrets, here, there } = two();
    await here.save!({ apiKey: 'TYPED' });
    await there.save!({ apiKey: UNSET });
    await here.save!({ apiKey: 'TYPED', theme: 'dark' });
    expect([await secrets.has('apiKey'), config.data]).toEqual([false, { theme: 'dark' }]);
    await there.save!({ apiKey: 'NEWER' });
    await here.save!({ apiKey: 'TYPED', theme: 'light' });
    expect(await revealSetting(secrets, 'apiKey')).toBe('NEWER');
  });

  it('stores another value, the same one after a removal, and after a load', async () => {
    const { secrets, here, there } = two();
    for (const value of ['A', 'B', UNSET, 'B', null, 'B']) await here.save!({ apiKey: value });
    expect(await revealSetting(secrets, 'apiKey')).toBe('B');
    await there.save!({ apiKey: UNSET });
    await here.load();
    await here.save!({ apiKey: 'B' });
    expect(await revealSetting(secrets, 'apiKey')).toBe('B');
  });

  it('writes a value again when the write before it failed, whichever of the two was stored', async () => {
    const secrets = createMemorySecretBackend();
    let fail = false;
    const flaky = {
      ...secrets,
      set: async (key: string, value: string) => {
        const ref = await secrets.set(key, value);
        if (fail) throw new Error('timed out');
        return ref;
      },
    };
    const { store } = open(configStore(false), flaky);
    await store.save!({ apiKey: 'A' });
    fail = true;
    await expect(store.save!({ apiKey: 'B' })).rejects.toThrow('timed out');
    fail = false;
    await store.save!({ apiKey: 'A' });
    expect(await revealSetting(secrets, 'apiKey')).toBe('A');
  });

  it('a layer is saved as it was when it was given', async () => {
    const { secrets, here } = two();
    const layer: Layer = { apiKey: 'A' };
    const saving = here.save!(layer);
    layer.apiKey = '';
    await saving;
    expect(await revealSetting(secrets, 'apiKey')).toBe('A');
  });

  it('a value that JSON cannot hold is refused, and removes nothing', async () => {
    const { secrets, here } = two();
    await here.save!({ apiKey: 'A' });
    await expect(here.save!({ apiKey: (() => 1) as never })).rejects.toThrow("'apiKey' has a value that JSON cannot hold (function)");
    expect(await revealSetting(secrets, 'apiKey')).toBe('A');
  });

  it('a load and a save at the same time do not mix up what was saved', async () => {
    const { config, here, secrets } = two();
    const { load } = config.store;
    config.store.load = async () => (await new Promise((resolve) => setTimeout(resolve, 5)), load());
    await here.save!({ apiKey: 'A' });
    await Promise.all([here.load(), here.save!({ apiKey: 'B' })]);
    await secrets.delete('apiKey'); // elsewhere
    await here.save!({ apiKey: 'B' });
    expect(await secrets.has('apiKey')).toBe(false);
  });

  it('an undefined value is no removal', async () => {
    const { secrets, here } = two();
    await here.save!({ apiKey: 'A' });
    await here.save!({ apiKey: undefined });
    expect(await revealSetting(secrets, 'apiKey')).toBe('A');
  });
});

describe('a setting that is no longer secret', () => {
  const later = (config: ReturnType<typeof configStore>, secrets: ReturnType<typeof createMemorySecretBackend>) =>
    createSensitiveSettingsProvider({ config: config.store, secrets, sensitivityFor: () => 'public' });

  it('given a new value, it goes from the backend', async () => {
    const config = configStore(false);
    const { store, secrets } = open(config);
    await store.save!({ apiKey: 'OLD' });
    const now = later(config, secrets);
    await now.save!({ ...(await now.load()), theme: 'dark' });
    expect(await revealSetting(secrets, 'apiKey')).toBe('OLD'); // as it was loaded: not replaced
    config.fail = true;
    await expect(now.save!({ apiKey: 'NEW' })).rejects.toThrow('disk full');
    expect(await revealSetting(secrets, 'apiKey')).toBe('OLD'); // the new value is nowhere yet
    config.fail = false;
    await now.save!({ apiKey: 'NEW' });
    expect([config.data, await secrets.has('apiKey')]).toEqual([{ apiKey: 'NEW' }, false]);
  });

  it('it stays in the backend when the config store does not take the new value', async () => {
    const config = configStore(false);
    const { store, secrets } = open(config);
    await store.save!({ apiKey: 'OLD' });
    const { save } = config.store;
    config.store.save = ({ apiKey: _, ...rest }, options) => save!(rest, options);
    const now = later(config, secrets);
    await now.load();
    await now.save!({ apiKey: 'NEW' });
    expect(await revealSetting(secrets, 'apiKey')).toBe('OLD');
  });

  it('nor is a value given that it had before the config store took one', async () => {
    let isPublic = false;
    const config = configStore(true, { apiKey: 'OLD' });
    const secrets = createMemorySecretBackend();
    const store = createSensitiveSettingsProvider({ config: config.store, secrets, sensitivityFor: () => (isPublic ? 'public' : 'secret') });
    config.fail = true;
    await expect(store.save!({ apiKey: 'A' })).rejects.toThrow('disk full');
    config.fail = false;
    isPublic = true;
    await store.save!({ apiKey: 'PUB' });
    expect(config.data).toEqual({ apiKey: 'PUB' });
    isPublic = false;
    await store.save!({ apiKey: 'A' });
    isPublic = true;
    await store.save!({ apiKey: UNSET });
    expect(await secrets.has('apiKey')).toBe(false);
    isPublic = false;
    await store.save!({ apiKey: 'A' });
    expect(await revealSetting(secrets, 'apiKey')).toBe('A');
  });
});

it('does not say that it can be watched: it has no `subscribe`, also over a store that has', () => {
  const watched: LayerStore = { ...configStore(false).store, getCapabilities: () => ({ readable: true, writable: true, watchable: true }), subscribe: () => () => {} };
  const store = createSensitiveSettingsProvider({ config: watched, secrets: createMemorySecretBackend(), sensitivityFor });
  expect([store.getCapabilities().watchable, store.subscribe]).toEqual([false, undefined]);
});
