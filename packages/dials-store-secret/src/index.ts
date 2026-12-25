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
 *   `SecretRef` for every secret the backend holds. A value that is in the config store and not in the backend is given
 *   as the config store gives it, also for a secret setting. On `save`, a `SecretRef` means
 *   "as it is": what was loaded can be saved back without the placeholder taking the secret's place. Any other `SecretRef` in a layer
 *   given to `save` is an error.
 *
 * A secret that is replaced or removed is so in both stores: the old value goes from the config store too, where it may have
 * been written by hand, or before the setting was secret. `null` and `''` remove a secret, as `UNSET` does. A value that
 * is given again as it was saved last is not written again: another tab may have replaced or removed the secret since. (To
 * store it all the same, `load` first.)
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

import { UNSET, isSecretRef, isUnset, makeSecretRef, splitBySensitivity } from '@zodal/dials-core';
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
  /** Each secret as this provider wrote it last, since the last `load`. */
  const written = new Map<SettingKey, string>();
  /** Secrets replaced or removed here, whose old value may still be in the config store. */
  const replaced = new Set<SettingKey>();

  let queue: Promise<unknown> = Promise.resolve();
  /**
   * One load or save after the other: each reads and writes two stores, and what is known of them. (So neither of these
   * stores may wait for this provider: it would wait for them.)
   */
  function inTurn<T>(run: () => Promise<T>): Promise<T> {
    const result = queue.then(run, run);
    queue = result.catch(() => {});
    return result;
  }

  /** Store a secret, or take it out. */
  async function saveSecret(key: SettingKey, value: unknown): Promise<void> {
    if (value === undefined) return; // no value, and no removal
    const isRemoval = isUnset(value) || value === null || value === '';
    const text = isRemoval ? undefined : JSON.stringify(value);
    if (text === undefined && !isRemoval) throw new Error(`@zodal/dials-store-secret: '${key}' has a value that JSON cannot hold (${typeof value})`);
    if (text !== undefined && written.get(key) === text) return;
    written.delete(key); // a write that fails may have been done
    if (text === undefined) await secrets.delete(key);
    else {
      await secrets.set(key, text);
      known.add(key);
      written.set(key, text);
    }
    replaced.add(key); // only now: until then the config store may have the only value
  }

  /** To tell whether a value has changed, also one that JSON has no form for: a store in memory may hold those. */
  const asText = (value: unknown): string | undefined =>
    JSON.stringify(value, (_key, held: unknown) => {
      if (held instanceof Set) return { set: [...held] };
      if (held instanceof Map) return { map: [...held] };
      return typeof held === 'bigint' ? { bigint: String(held) } : held;
    });
  /** The settings that the config store keeps unsaid, as the caller has them: as `load` gave them, or as they were saved since. */
  const given = new Map<SettingKey, string | undefined>();
  /** The config store as it was when this provider last looked for itself, with what it wrote since. */
  let looked: Layer | undefined;
  /** Nothing was in it then, and nothing was written since. */
  let isEmptied = false;
  async function look(): Promise<Layer> {
    looked = { ...(await config.load()) };
    isEmptied = Object.keys(looked).length === 0;
    return looked;
  }
  /**
   * What to give a config store that is edited in place. It takes what our look found for known to the caller, who has not
   * seen it: a setting that the caller did not change is given as it was found, not as the caller has it.
   */
  function asFound(part: Layer): Layer {
    const found = looked;
    if (!found || isEmptied) return part; // an emptied store gets everything
    const isNews = ([key, value]: [SettingKey, unknown]) => !given.has(key) || given.get(key) !== asText(value);
    const entries = Object.entries(part).filter((entry) => isNews(entry) || Object.hasOwn(found, entry[0]));
    return Object.fromEntries(entries.map((entry) => (isNews(entry) ? entry : [entry[0], found[entry[0]]])));
  }

  /** The config store as it is, and the replaced secrets whose old value is in it. */
  async function findReplaced(now: Layer): Promise<{ held: Layer; old: SettingKey[] }> {
    if (replaced.size === 0 || !config.save || !config.getCapabilities().readable) return { held: {}, old: [] };
    const held = await look();
    // One that is there as it was just saved was not replaced: it is left where it was found. And what a config store that
    // hides its secrets shows of the new one is no old value.
    const isOld = (key: SettingKey) => JSON.stringify(held[key]) !== JSON.stringify(now[key]) && !(isSecretRef(held[key]) && written.has(key));
    return { held, old: [...replaced].filter((key) => sensitivityFor(key) === 'secret' && Object.hasOwn(held, key) && isOld(key)) };
  }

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
      return { readable: capabilities.readable, writable: capabilities.writable, watchable: false }; // no `subscribe` here
    },
    // A layer without a secret says nothing about it (it may come from an export, which leaves secrets out).
    keepsMissing: (key) => sensitivityFor(key) === 'secret' || known.has(key) || (config.keepsMissing?.(key) ?? false),

    load: () => inTurn(async (): Promise<Layer> => {
      // Copy the config store's returned object — never mutate it (we overlay masked refs onto it).
      const layer: Layer = { ...(await look()) };
      written.clear();
      // Overlay a MASKED SecretRef for every secret the backend holds.
      for (const key of await secrets.list()) {
        // Not over a value the config store holds for a key that is no longer secret: saving back would lose it.
        known.add(key);
        if (Object.hasOwn(layer, key) && sensitivityFor(key) !== 'secret') continue;
        const ref = await secrets.get(key);
        shapeOf(key, ref);
        layer[key] = ref;
      }
      looked = undefined; // the caller has what the config store has
      given.clear();
      for (const [key, value] of Object.entries(layer)) if (config.keepsMissing?.(key)) given.set(key, asText(value));
      return layer;
    }),

    save(asGiven: Layer, saveOptions?: LayerSaveOptions): Promise<void> {
      const layer = { ...asGiven }; // as it is now, not when its turn comes
      return inTurn(() => saveLayer(layer, saveOptions));
    },
  };

  async function saveLayer(layer: Layer, saveOptions?: LayerSaveOptions): Promise<void> {
    // A SecretRef is what `load` put there for a stored secret: it holds no value to store. Any other
    // one (moved, nested, or with a new value merged into it) would lose a secret: refuse the whole
    // save before anything is written.
    const values: Layer = {};
    for (const [key, value] of Object.entries(layer)) {
      if (!holdsRef(value)) values[key] = value;
      else if (!(await isAsLoaded(key, value))) {
        throw new Error(`@zodal/dials-store-secret: '${key}' holds a SecretRef that is not the one load() gave for it: give the setting a new value, or leave the ref as loaded`);
      } else if ((value as SecretRef).isSet && !known.has(key) && !(await secrets.has(key))) {
        throw new Error(`@zodal/dials-store-secret: '${key}' holds a SecretRef of another store, or of a secret that is gone: there is no such secret here. Give its value (revealSetting, where it is stored), or reset the setting`);
      }
    }
    const { config: configPart, secrets: secretPart } = splitBySensitivity(values, sensitivityFor);
    // Without a key of its own, the config store is written only when one that it holds is said to be gone.
    const gone = (saveOptions?.removed ?? []).filter((key) => sensitivityFor(key) !== 'secret' && !config.keepsMissing?.(key));
    const holds = async (keys: string[]) => {
      if (keys.length === 0) return false;
      if (!config.getCapabilities().readable) return config.save !== undefined; // it cannot say: taken at the caller's word
      const held = await look();
      return keys.some((key) => Object.hasOwn(held, key));
    };
    const hasConfigPart = Object.keys(configPart).length > 0 || (await holds(gone));
    if (hasConfigPart && !config.save) {
      throw new Error('@zodal/dials-store-secret: the config store is read-only; cannot persist non-secret settings');
    }
    // Secrets first: a secret-write failure aborts before the visible config part is committed.
    // Values are JSON-encoded so object/array-valued secrets survive losslessly (see revealSetting).
    for (const [key, value] of Object.entries(secretPart)) await saveSecret(key, value);
    // A secret stored before its setting was classed otherwise.
    for (const [key, value] of Object.entries(configPart)) {
      if (!isUnset(value) || !known.has(key)) continue;
      written.delete(key);
      await secrets.delete(key);
    }
    const { held, old } = await findReplaced(secretPart);
    const kept = old.filter((key) => config.keepsMissing?.(key));
    // A store that is written whole gets the rest of what it holds, when the layer says nothing about that.
    const rest = hasConfigPart ? asFound(configPart) : Object.fromEntries(Object.entries(held).filter(([key]) => !old.includes(key) && !config.keepsMissing?.(key)));
    const news = Object.entries(configPart).filter(([key, value]) => value !== undefined && config.keepsMissing?.(key) && !(given.has(key) && given.get(key) === asText(value)));
    for (const [key] of news) given.delete(key); // until it is written: a write that fails may have been done
    if (old.length > 0) {
      await config.save?.({ ...rest, ...Object.fromEntries(kept.map((key) => [key, UNSET])) }, { ...saveOptions, removed: [...(saveOptions?.removed ?? []), ...old] });
    } else if (hasConfigPart) await config.save?.(rest, saveOptions);
    replaced.clear();
    for (const [key, value] of news) given.set(key, asText(value));
    if (Object.values(rest).some((value) => value !== undefined && !isUnset(value))) isEmptied = false;
    if (looked) for (const [key, value] of Object.entries(rest)) if (value !== undefined) isUnset(value) ? delete looked[key] : (looked[key] = value);
    // A setting that is no longer secret: once the config store has its new value, the one in the backend goes.
    const moved = Object.keys(configPart).filter((key) => known.has(key) && configPart[key] !== undefined && !isUnset(configPart[key]));
    const now = moved.length > 0 && config.getCapabilities().readable ? await look() : {};
    for (const key of moved) {
      if (!Object.hasOwn(now, key)) continue; // it did not take it
      written.delete(key);
      await secrets.delete(key);
      known.delete(key);
    }
  }
}
