import { describe, expect, it } from 'vitest';
import { combine, resolveConflicts, UNSET } from '@zodal/dials-core';
import type { Layer, LayerStore, SecretBackend, Sensitivity } from '@zodal/dials-core';
import { createMemorySecretBackend, createSensitiveSettingsProvider, revealSetting } from '../src/index.js';

const sensitivityFor = (key: string): Sensitivity => (key === 'apiKey' ? 'secret' : 'public');

function configStore() {
  let kept: Layer = {};
  const store: LayerStore = {
    scope: 'user',
    getCapabilities: () => ({ readable: true, writable: true, watchable: false }),
    load: async () => kept,
    save: async (layer) => void (kept = layer),
  };
  return { store, kept: () => kept };
}

async function saved() {
  const config = configStore();
  const secrets = createMemorySecretBackend();
  const store = createSensitiveSettingsProvider({ config: config.store, secrets, sensitivityFor });
  await store.save!({ apiKey: 'REAL', theme: 'light' });
  return { store, secrets, config };
}

describe('saving back what was loaded', () => {
  it('leaves a stored secret as it is', async () => {
    const { store, secrets, config } = await saved();
    await store.save!(await store.load());
    expect(await revealSetting(secrets, 'apiKey')).toBe('REAL');
    expect(config.kept()).toEqual({ theme: 'light' });
  });

  it('leaves it as it is after conflicts are settled', async () => {
    const { store, secrets, config } = await saved();
    const both = combine(await store.load(), { theme: 'dark' }, { sensitivityFor });
    await store.save!(resolveConflicts(both, () => 'b').value as Layer);
    expect(await revealSetting(secrets, 'apiKey')).toBe('REAL');
    expect(config.kept()).toEqual({ theme: 'dark' });
  });

  it('still stores a new value', async () => {
    const { store, secrets } = await saved();
    await store.save!({ ...(await store.load()), apiKey: 'NEW' });
    expect(await revealSetting(secrets, 'apiKey')).toBe('NEW');
  });

  it('writes no placeholder to the config store when a held key is classified public', async () => {
    const { secrets, config } = await saved();
    const later = createSensitiveSettingsProvider({ config: config.store, secrets, sensitivityFor: () => 'public' });
    await later.save!({ ...(await later.load()), theme: 'x' });
    expect(config.kept()).toEqual({ theme: 'x' });
    expect(await revealSetting(secrets, 'apiKey')).toBe('REAL');
  });

  it('refuses a ref with a new value merged into it, moved, or nested, and writes nothing', async () => {
    const { store, secrets, config } = await saved();
    const loaded = await store.load();
    const ref = loaded.apiKey as object;
    const bad: Layer[] = [
      { apiKey: { ...ref, token: 'NEW' } as never }, // takes the good secret's place
      { other: ref as never },
      { theme: 'z', nested: { token: ref } as never },
    ];
    for (const layer of bad) {
      // a good new secret goes first: it must not be written either
      await expect(store.save!({ theme: 'changed', apiKey: 'NEW', ...layer })).rejects.toThrow('SecretRef');
    }
    expect(await revealSetting(secrets, 'apiKey')).toBe('REAL');
    expect(config.kept()).toEqual({ theme: 'light' });
  });

  it('keeps a config value of a key that stopped being secret', async () => {
    const { secrets, config } = await saved();
    await config.store.save!({ apiKey: 'PUB', theme: 'light' });
    const later = createSensitiveSettingsProvider({ config: config.store, secrets, sensitivityFor: () => 'public' });
    const loaded = await later.load();
    expect(loaded).toEqual({ apiKey: 'PUB', theme: 'light' });
    await later.save!(loaded);
    expect(config.kept()).toEqual({ apiKey: 'PUB', theme: 'light' });
  });
});

/** A backend whose refs carry a field only while the secret is set, and that can be locked. */
function fieldedBackend() {
  const inner = createMemorySecretBackend();
  const state = { version: 1, locked: false };
  const get: SecretBackend['get'] = async (key) => {
    if (state.locked) throw new Error('locked');
    const ref = await inner.get(key);
    return ref.isSet ? { ...ref, version: state.version } : ref;
  };
  return { backend: { ...inner, get }, state };
}

async function fielded() {
  const { backend, state } = fieldedBackend();
  const config = configStore();
  const store = createSensitiveSettingsProvider({ config: config.store, secrets: backend, sensitivityFor });
  await store.save!({ apiKey: 'REAL', theme: 'light' });
  return { store, backend, state, config };
}

describe('a backend with its own ref fields', () => {
  it('saves a loaded layer after another writer deleted or changed the secret', async () => {
    const { store, backend, state, config } = await fielded();
    const loaded = await store.load();
    state.version = 2;
    await store.save!({ ...loaded, theme: 'a' });
    await backend.delete('apiKey');
    await store.save!({ ...(JSON.parse(JSON.stringify(loaded)) as Layer), theme: 'b' });
    expect(config.kept()).toEqual({ theme: 'b' });
    expect(await backend.reveal('apiKey')).toBeUndefined();
  });

  it('saves an older ref after a later load, and from a new provider', async () => {
    const { store, backend, state, config } = await fielded();
    const first = await store.load();
    state.version = 2;
    await store.load();
    await store.save!({ ...first, theme: 'a' });
    const fresh = createSensitiveSettingsProvider({ config: config.store, secrets: backend, sensitivityFor });
    await fresh.save!({ ...first, theme: 'b' });
    expect(config.kept()).toEqual({ theme: 'b' });
    expect(await revealSetting(backend, 'apiKey')).toBe('REAL');
  });

  it('saves a ref whose own mask the secret has since changed', async () => {
    const inner = createMemorySecretBackend();
    const get: SecretBackend['get'] = async (key) => ({ ...(await inner.get(key)), masked: `…${(await inner.reveal(key))?.slice(1, -1)}` });
    const config = configStore();
    const store = createSensitiveSettingsProvider({ config: config.store, secrets: { ...inner, get }, sensitivityFor });
    await store.save!({ apiKey: 'OLD' });
    const first = await store.load();
    await inner.set('apiKey', JSON.stringify('ROTATED'));
    await store.load();
    await store.save!({ ...first, theme: 'a' });
    expect(await revealSetting(inner, 'apiKey')).toBe('ROTATED');
  });

  it('saves a theme while the backend is locked', async () => {
    const { store, state, config } = await fielded();
    const loaded = await store.load();
    state.locked = true;
    await store.save!({ ...loaded, theme: 'dark' });
    expect(config.kept()).toEqual({ theme: 'dark' });
  });

  it.each([{ masked: 'NEW' }, { token: 'NEW' }])('refuses a ref changed in %o', async (change) => {
    const { store, backend } = await fielded();
    const loaded = await store.load();
    await expect(store.save!({ apiKey: { ...(loaded.apiKey as object), ...change } as never })).rejects.toThrow('SecretRef');
    expect(await revealSetting(backend, 'apiKey')).toBe('REAL');
  });
});

describe('a SecretRef of another store (#78)', () => {
  const apart = (initial: Record<string, string>) => {
    const secrets = createMemorySecretBackend(initial);
    let data: Layer = {};
    const config: LayerStore = {
      scope: 'user',
      getCapabilities: () => ({ readable: true, writable: true, watchable: false }),
      load: async () => ({ ...data }),
      save: async (layer) => void (data = { ...layer }),
    };
    return { secrets, provider: createSensitiveSettingsProvider({ config, secrets, sensitivityFor: (key) => (key === 'apiKey' ? 'secret' : 'public') }), stored: () => data };
  };

  it('is refused, before anything is written, where there is no such secret', async () => {
    const [mine, shared] = [apart({}), apart({ apiKey: '"THEIRS"' })];
    await expect(mine.provider.save!({ theme: 'dark', ...(await shared.provider.load()) })).rejects.toThrow(/'apiKey' holds a SecretRef of another store/);
    expect([mine.stored(), await mine.secrets.list()]).toEqual([{}, []]);
  });

  it('one of its own is taken as it is, also when the secret has gone since', async () => {
    const mine = apart({ apiKey: '"MINE"' });
    const loaded = await mine.provider.load();
    await mine.secrets.delete('apiKey'); // by another tab
    await mine.provider.save!({ ...loaded, theme: 'dark' });
    expect(mine.stored()).toEqual({ theme: 'dark' });
  });

  it('a secret whose setting is not classed secret any more can be removed', async () => {
    const mine = apart({ theme: '"OLD"' });
    await mine.provider.load();
    expect(mine.provider.keepsMissing!('theme')).toBe(true);
    await mine.provider.save!({ theme: UNSET });
    expect(await mine.secrets.list()).toEqual([]);
    // Also when the config store has a value for it by now.
    const both = apart({ theme: '"OLD"' });
    await both.provider.save!({ theme: 'dark' });
    expect(await both.provider.load()).toEqual({ theme: 'dark' });
    await both.provider.save!({ theme: UNSET });
    expect(await both.secrets.list()).toEqual([]);
  });

  it('says which keys it keeps when a layer lacks them', () => {
    const { provider } = apart({});
    expect([provider.keepsMissing!('apiKey'), provider.keepsMissing!('theme')]).toEqual([true, false]);
  });
});

describe('the last public setting is taken out (#82)', () => {
  const start = async (config = configStore()) => {
    const secrets = createMemorySecretBackend();
    const store = createSensitiveSettingsProvider({ config: config.store, secrets, sensitivityFor });
    await store.save!({ apiKey: 'REAL', theme: 'dark' });
    return { store, secrets, config };
  };

  it('is removed from the config store when `removed` names it, and the secret stays', async () => {
    const { store, secrets, config } = await start();
    const { apiKey } = await store.load();
    await store.save!({ apiKey: apiKey! }, { removed: ['theme'] });
    expect(config.kept()).toEqual({});
    expect(await revealSetting(secrets, 'apiKey')).toBe('REAL');
  });

  it('stays when a layer of secrets only says nothing about it, or names a secret', async () => {
    const { store, config } = await start();
    await store.save!({ apiKey: 'NEW' });
    await store.save!({}, { removed: ['apiKey'] });
    expect(config.kept()).toEqual({ theme: 'dark' });
  });

  it('tells a config store that splits its layer too, and leaves alone one that keeps what is missing', async () => {
    const config = configStore();
    const given: unknown[] = [];
    const { save } = config.store;
    config.store.save = async (layer, options) => {
      given.push([layer, options]);
      await save!(layer);
    };
    const { store } = await start(config);
    await store.save!({}, { removed: ['theme'] });
    expect(given.at(-1)).toEqual([{}, { removed: ['theme'] }]);
    config.store.keepsMissing = () => true;
    await store.save!({}, { removed: ['theme'] });
    expect(given).toHaveLength(2);
  });

  it('leaves the config store alone when it does not hold what is named, so a read-only one still takes secrets', async () => {
    const { store, secrets, config } = await start();
    await store.save!({ apiKey: 'TWO' }, { removed: ['lang'] });
    expect(config.kept()).toEqual({ theme: 'dark' });
    delete config.store.save;
    await store.save!({ apiKey: 'THREE' }, { removed: ['lang'] });
    expect(await revealSetting(secrets, 'apiKey')).toBe('THREE');
  });

  it('is removed also from a config store that cannot say what it holds', async () => {
    const { store, config } = await start();
    config.store.getCapabilities = () => ({ readable: false, writable: true, watchable: false });
    config.store.load = async () => ({});
    await store.save!({}, { removed: ['theme'] });
    expect(config.kept()).toEqual({});
  });

  it('one that can be neither read nor written holds nothing of this, and secrets are still stored', async () => {
    const { store, secrets, config } = await start();
    config.store.getCapabilities = () => ({ readable: false, writable: false, watchable: false });
    delete config.store.save;
    await store.save!({ apiKey: 'TWO' }, { removed: ['theme'] });
    expect(await revealSetting(secrets, 'apiKey')).toBe('TWO');
  });

  it('a config store that cannot be written refuses it', async () => {
    const { store, config } = await start();
    delete config.store.save;
    await expect(store.save!({}, { removed: ['theme'] })).rejects.toThrow('read-only');
  });
});
