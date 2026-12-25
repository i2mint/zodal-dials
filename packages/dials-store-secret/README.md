# @zodal/dials-store-secret

The secret side of [zodal-dials](https://github.com/i2mint/zodal-dials)' content/metadata **bifurcation** — route secret values to a separate backend, never the config store.

```bash
npm i @zodal/dials-store-secret @zodal/dials-core
```

```ts
import { createMemorySecretBackend, createSensitiveSettingsProvider, revealSetting } from '@zodal/dials-store-secret';
import { createJsoncStore } from '@zodal/dials-store-jsonc';

const secrets = createMemorySecretBackend();          // or an OS-keychain / Vault backend
const provider = createSensitiveSettingsProvider({
  config: createJsoncStore({ path: 'settings.jsonc' }),
  secrets,
  sensitivityFor: dials.sensitivityFor,
});

await provider.save?.(layer); // non-secret -> config file; secret -> backend (JSON-encoded)
await provider.load();        // config values + a masked SecretRef per secret the backend holds
await revealSetting(secrets, 'network.apiKey'); // explicit, decoded reveal
```

- **`createMemorySecretBackend()`** — a reference `SecretBackend` (in-memory; dev/test). Real backends (keychain, Vault, encrypted file) implement the same interface.
- **`createSensitiveSettingsProvider`** — a bifurcated `LayerStore`: splits the layer on save (secrets → backend, JSON-encoded so object-valued secrets survive; config → config store), gives a masked `SecretRef` on load for each secret that the backend holds. A value that is in the config store and not in the backend is loaded as the config store gives it, also for a secret setting. Secrets-first writes; throws (not silently drops) on a read-only config; `UNSET`, `null` and `''` delete a secret. A secret that is replaced or removed goes from the config store too, if that can be read and written and gives the value when it is loaded. A value given again as this provider saved it last is not written again, so a layer that is saved whole does not bring back a secret that another tab removed; to store it all the same, `load` first. A loaded `SecretRef` given back to `save` means "as it is"; a ref that was moved to another key, nested inside a value, or given a new `masked` or field is refused and nothing is written. So is a ref that says a secret is set when this store has never had one: it came from another store. When both stores have a secret under that key, the refs look the same and yours is kept, unsaid: to join the settings of two stores, use `combine` with `separateStores: true`. Change a secret by giving the setting a new value, never by editing its ref. A layer that lacks a secret leaves it stored (`keepsMissing`); `persist` of `@zodal/dials-ui` gives `UNSET` for one that `reset` took out. A layer of secrets only leaves the config store as it is too, unless `save(layer, { removed: ['theme'] })` names a key of it that is gone (`persist` does). If a backend's `masked` text depends on the value (`…1234`), a ref loaded before the secret changed is refused by a provider instance that did not load it: load again.

Part of the [zodal-dials](https://github.com/i2mint/zodal-dials) ecosystem.
