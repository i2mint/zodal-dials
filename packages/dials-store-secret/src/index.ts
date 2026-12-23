/**
 * @zodal/dials-store-secret — the secret side of zodal-dials' content/metadata bifurcation.
 *
 * - `createMemorySecretBackend()` — a reference `SecretBackend` (in-memory; dev/test). A real backend
 *   (OS keychain, Vault, encrypted file) implements the same interface. A backend stores opaque
 *   string blobs; it is encoding-agnostic.
 * - `createSensitiveSettingsProvider({ config, secrets, sensitivityFor })` — composes a config
 *   `LayerStore` + a `SecretBackend` into ONE `LayerStore` that routes secret values to the backend
 *   (never to the config store). The provider stores each secret value JSON-ENCODED (so an object/
 *   array-valued secret — which the container fail-safe classification produces — survives losslessly);
 *   use `revealSetting` to decode it back. On `load`, config values come back plus a MASKED
 *   `SecretRef` for every secret the backend holds — never plaintext. On `save`, a `SecretRef` means
 *   "as it is": what was loaded can be saved back without the placeholder taking the secret's place. Any other `SecretRef` in a layer
 *   given to `save` is an error.
 *
 * Cross-store `save` is best-effort, not atomic: secrets are written first, so a secret-write failure
 * aborts before the visible config part is committed. A read-only config store causes `save` to throw
 * (rather than silently drop) when there is a non-secret part to persist.
 */

import { isSecretRef, isUnset, makeSecretRef, splitBySensitivity } from '@zodal/dials-core';
import type { Layer, LayerStore, LayerStoreCapabilities, SecretBackend, SecretRef, Sensitivity, SettingKey } from '@zodal/dials-core';

/** An in-memory `SecretBackend` (reference implementation; dev/test). Holds string blobs in a Map. */
export function createMemorySecretBackend(initial: Record<SettingKey, string> = {}): SecretBackend {
  const store = new Map<SettingKey, string>(Object.entries(initial));
  return {
    has: (key) => Promise.resolve(store.has(key)),
    get: (key) => Promise.resolve(makeSecretRef(key, store.has(key))),
    reveal: (key) => Promise.resolve(store.get(key)),
    set: (key, value) => {
      store.set(key, value);
      return Promise.resolve(makeSecretRef(key, true));
    },
    delete: (key) => {
      store.delete(key);
      return Promise.resolve();
    },
    list: () => Promise.resolve([...store.keys()]),
  };
}

/**
 * Reveal a secret's ORIGINAL value (the inverse of how `createSensitiveSettingsProvider` stores it:
 * JSON-encoded). Returns undefined if the key is unset. Falls back to the raw string if it is not
 * valid JSON (tolerating values written outside the provider).
 */
export async function revealSetting(secrets: SecretBackend, key: SettingKey): Promise<unknown> {
  const raw = await secrets.reveal(key);
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** Whether a value is, or holds somewhere inside, a `SecretRef`. */
function holdsRef(value: unknown, seen = new Set<object>()): boolean {
  if (isSecretRef(value)) return true;
  if (typeof value !== 'object' || value === null || seen.has(value)) return false;
  seen.add(value);
  return Object.values(value).some((inner) => holdsRef(inner, seen));
}

/**
 * Whether `value` is `ref` as it stands: the ref of `key`, with no field `ref` lacks and none changed
 * (a new `masked`, or a value merged into it, is not noticed otherwise and would be dropped).
 */
function isRefOf(key: SettingKey, value: unknown, ref: SecretRef): boolean {
  if (!isSecretRef(value) || value.key !== key) return false;
  const held = ref as unknown as Record<string, unknown>;
  // Compared as JSON, so that a ref that went through JSON (a `Date` field) is still itself.
  return Object.entries(value).every(([field, v]) => field in held && JSON.stringify(v) === JSON.stringify(held[field]));
}

export interface SensitiveSettingsProviderOptions {
  /** The config `LayerStore` for non-secret values. */
  config: LayerStore;
  /** The `SecretBackend` for secret values. */
  secrets: SecretBackend;
  /** Classify a setting's sensitivity (e.g. `dials.sensitivityFor`). */
  sensitivityFor: (key: SettingKey) => Sensitivity;
  /** Scope id. Default: the config store's scope. */
  scope?: string;
}

/** Compose a config `LayerStore` + a `SecretBackend` into one bifurcated `LayerStore`. */
export function createSensitiveSettingsProvider(options: SensitiveSettingsProviderOptions): LayerStore {
  const { config, secrets, sensitivityFor } = options;
  const scope = options.scope ?? config.scope;
  /** The ref `load` last gave for each key. */
  const loaded = new Map<SettingKey, SecretRef>();

  /** Whether a ref in a layer to save is one that holds no new value, asking the backend only if need be. */
  async function isAsLoaded(key: SettingKey, value: unknown): Promise<boolean> {
    const given = loaded.get(key);
    const known = [makeSecretRef(key, true), makeSecretRef(key, false), ...(given ? [given] : [])];
    if (known.some((ref) => isRefOf(key, value, ref))) return true;
    return isSecretRef(value) && isRefOf(key, value, await secrets.get(key));
  }

  return {
    scope,
    getCapabilities: (): LayerStoreCapabilities => {
      // The config store gates a FULL write (the non-secret part needs it); mirror it conservatively.
      const capabilities = config.getCapabilities();
      return { readable: capabilities.readable, writable: capabilities.writable, watchable: capabilities.watchable };
    },

    async load(): Promise<Layer> {
      // Copy the config store's returned object — never mutate it (we overlay masked refs onto it).
      const layer: Layer = { ...(await config.load()) };
      // Overlay a MASKED SecretRef for every secret the backend holds (never plaintext).
      for (const key of await secrets.list()) {
        // Not over a value the config store holds for a key that is no longer secret: saving back would lose it.
        if (Object.hasOwn(layer, key) && sensitivityFor(key) !== 'secret') continue;
        const ref = await secrets.get(key);
        loaded.set(key, { ...ref });
        layer[key] = ref;
      }
      return layer;
    },

    async save(layer: Layer): Promise<void> {
      // A SecretRef is what `load` put there for a stored secret: it holds no value to store. Any other
      // one (moved, nested, or with a new value merged into it) would lose a secret: refuse the whole
      // save before anything is written.
      const given: Layer = {};
      for (const [key, value] of Object.entries(layer)) {
        if (!holdsRef(value)) given[key] = value;
        else if (!(await isAsLoaded(key, value))) {
          throw new Error(`@zodal/dials-store-secret: '${key}' holds a SecretRef that is not the one load() gave for it: give the setting a new value, or leave the ref as loaded`);
        }
      }
      const { config: configPart, secrets: secretPart } = splitBySensitivity(given, sensitivityFor);
      const hasConfigPart = Object.keys(configPart).length > 0;
      if (hasConfigPart && !config.save) {
        throw new Error('@zodal/dials-store-secret: the config store is read-only; cannot persist non-secret settings');
      }
      // Secrets first: a secret-write failure aborts before the visible config part is committed.
      // Values are JSON-encoded so object/array-valued secrets survive losslessly (see revealSetting).
      for (const [key, value] of Object.entries(secretPart)) {
        if (isUnset(value)) await secrets.delete(key);
        else if (value !== undefined && value !== null) await secrets.set(key, JSON.stringify(value));
      }
      if (hasConfigPart) await config.save?.(configPart);
    },
  };
}
