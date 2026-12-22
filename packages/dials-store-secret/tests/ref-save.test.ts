import { describe, expect, it } from 'vitest';
import { combine, resolveConflicts } from '@zodal/dials-core';
import type { Layer, LayerStore, Sensitivity } from '@zodal/dials-core';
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
