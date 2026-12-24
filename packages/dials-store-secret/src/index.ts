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
 *
 * A layer of secrets only leaves the config store as it is: it may say nothing about the rest. When the last
 * non-secret key was taken out, name it in `save(layer, { removed: [key] })` (`persist` does), and the config store is emptied:
 * also of a key that another writer put there meanwhile, as with every save of a whole layer. One that is not
 * `readable` is emptied without a look at what it holds.
 */

import { isSecretRef, isUnset, makeSecretRef, splitBySensitivity } from '@zodal/dials-core';
import type { Layer, LayerSaveOptions, LayerStore, LayerStoreCapabilities, SecretBackend, SecretRef, Sensitivity, SettingKey } from '@zodal/dials-core';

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

/** What the refs of one key have looked like: the fields they carry and the masks they showed. */
interface RefShape {
  fields: Set<string>;
  masks: Set<unknown>;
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
  /** For each key, the shape of every ref seen for it: the standard one's, then the backend's. */
  const shapes = new Map<SettingKey, RefShape>();
  /** The secrets this provider has seen in the backend, or put there. */
  const known = new Set<SettingKey>();

  function shapeOf(key: SettingKey, ref?: SecretRef): RefShape {
    let shape = shapes.get(key);
    if (!shape) {
      const standard = [makeSecretRef(key, true), makeSecretRef(key, false)];
      shape = { fields: new Set(Object.keys(standard[0]!)), masks: new Set(standard.map((r) => r.masked)) };
      shapes.set(key, shape);
    }
    if (ref) {
      for (const field of Object.keys(ref)) shape.fields.add(field);
      shape.masks.add(ref.masked);
    }
    return shape;
  }

  /**
   * Whether a ref in a layer to save holds no new value: it is the ref of this key, with a mask the
   * key has shown and no field its refs lack. What a backend's own fields hold is not compared, as
   * it changes when the secret does. The backend is asked only if what was seen is not enough.
   */
  async function isAsLoaded(key: SettingKey, value: unknown): Promise<boolean> {
    if (!isSecretRef(value) || value.key !== key) return false;
    const fits = ({ fields, masks }: RefShape): boolean =>
      masks.has(value.masked) && Object.keys(value).every((field) => fields.has(field));
    return fits(shapeOf(key)) || fits(shapeOf(key, await secrets.get(key)));
  }
  return {
    scope,
    getCapabilities: (): LayerStoreCapabilities => {
      // The config store gates a FULL write (the non-secret part needs it); mirror it conservatively.
      const capabilities = config.getCapabilities();
      return { readable: capabilities.readable, writable: capabilities.writable, watchable: capabilities.watchable };
    },
    // A layer without a secret says nothing about it (it may come from an export, which leaves secrets out).
    keepsMissing: (key) => sensitivityFor(key) === 'secret' || known.has(key) || (config.keepsMissing?.(key) ?? false),

    async load(): Promise<Layer> {
      // Copy the config store's returned object — never mutate it (we overlay masked refs onto it).
      const layer: Layer = { ...(await config.load()) };
      // Overlay a MASKED SecretRef for every secret the backend holds (never plaintext).
      for (const key of await secrets.list()) {
        // Not over a value the config store holds for a key that is no longer secret: saving back would lose it.
        known.add(key);
        if (Object.hasOwn(layer, key) && sensitivityFor(key) !== 'secret') continue;
        const ref = await secrets.get(key);
        shapeOf(key, ref);
        layer[key] = ref;
      }
      return layer;
    },

    async save(layer: Layer, saveOptions?: LayerSaveOptions): Promise<void> {
      // A SecretRef is what `load` put there for a stored secret: it holds no value to store. Any other
      // one (moved, nested, or with a new value merged into it) would lose a secret: refuse the whole
      // save before anything is written.
      const given: Layer = {};
      for (const [key, value] of Object.entries(layer)) {
        if (!holdsRef(value)) given[key] = value;
        else if (!(await isAsLoaded(key, value))) {
          throw new Error(`@zodal/dials-store-secret: '${key}' holds a SecretRef that is not the one load() gave for it: give the setting a new value, or leave the ref as loaded`);
        } else if ((value as SecretRef).isSet && !known.has(key) && !(await secrets.has(key))) {
          throw new Error(`@zodal/dials-store-secret: '${key}' holds a SecretRef of another store, or of a secret that is gone: there is no such secret here. Give its value (revealSetting, where it is stored), or reset the setting`);
        }
      }
      const { config: configPart, secrets: secretPart } = splitBySensitivity(given, sensitivityFor);
      // Without a key of its own, the config store is written only when one that it holds is said to be gone.
      const gone = (saveOptions?.removed ?? []).filter((key) => sensitivityFor(key) !== 'secret' && !config.keepsMissing?.(key));
      const holds = async (keys: string[]) => {
        if (keys.length === 0) return false;
        if (!config.getCapabilities().readable) return config.save !== undefined; // it cannot say: taken at the caller's word
        const held = await config.load();
        return keys.some((key) => Object.hasOwn(held, key));
      };
      const hasConfigPart = Object.keys(configPart).length > 0 || (await holds(gone));
      if (hasConfigPart && !config.save) {
        throw new Error('@zodal/dials-store-secret: the config store is read-only; cannot persist non-secret settings');
      }
      // Secrets first: a secret-write failure aborts before the visible config part is committed.
      // Values are JSON-encoded so object/array-valued secrets survive losslessly (see revealSetting).
      for (const [key, value] of Object.entries(secretPart)) {
        if (isUnset(value)) await secrets.delete(key);
        else if (value !== undefined && value !== null) {
          await secrets.set(key, JSON.stringify(value));
          known.add(key);
        }
      }
      // A secret stored before its setting was classed otherwise.
      for (const [key, value] of Object.entries(configPart)) if (isUnset(value) && known.has(key)) await secrets.delete(key);
      if (hasConfigPart) await config.save?.(configPart, saveOptions);
    },
  };
}
