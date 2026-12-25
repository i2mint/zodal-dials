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
    await store.save!({ apiKey: UNSET });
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
