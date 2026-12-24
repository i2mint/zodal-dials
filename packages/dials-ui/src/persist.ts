/**
 * `persist(settings, layerStore)`: the load-then-save-on-change loop every host writes (#35).
 *
 * - Loads the store's layer into the settings store (edits made while it loads are kept, on top),
 *   and marks it saved. A failed load goes to `onError` and saving still works.
 * - Saves the editable layer when it becomes dirty. Saves are coalesced (one in flight; the next
 *   writes the latest layer), and the layer is marked saved only once a save of exactly that layer
 *   has succeeded, so a failed save leaves it dirty (shown as unsaved; the next change retries).
 * - A key taken out by `reset` is given as `UNSET` to a store that keeps what a layer lacks (`keepsMissing`: a
 *   secret, a file edited in place), which would bring it back at the next load. Only a reset made since `persist`
 *   was called: one before it was meant for what was shown then, maybe of another store.
 * - Any other key that is gone is named to the store (`removed`): one that splits a layer cannot tell otherwise that
 *   its part is empty now.
 * - A `SecretRef` the settings store was made with (a layer shown before the load) is left out when the store has no
 *   such secret any more.
 * - With a watchable layer store (another tab, a server push), external changes are applied; the
 *   echo of this store's own save is recognized and ignored, so it never undoes a later edit.
 */

import { UNSET, isSecretRef } from '@zodal/dials-core';
import type { Layer, LayerStore } from '@zodal/dials-core';
import type { SettingsStore } from './store.js';

export interface PersistOptions {
  /** Called when a load or save fails. Default: `console.error` (with no layer contents). */
  onError?: (error: unknown) => void;
}

export interface Persistence {
  /** Resolves once the initial load is applied (or has failed and been reported). */
  ready: Promise<void>;
  /** Resolves when no save is in flight or pending. */
  flush(): Promise<void>;
  /** Stop saving and watching. */
  stop(): void;
}

function sameLayer(a: Layer, b: Layer): boolean {
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => k in b && (Object.is(a[k], b[k]) || JSON.stringify(a[k]) === JSON.stringify(b[k])));
}

/** Keep a settings store's editable layer in a writable `LayerStore`. */
export function persist(
  settings: Pick<SettingsStore, 'getState' | 'subscribe' | 'setLayer' | 'markSaved'>,
  layers: LayerStore & Required<Pick<LayerStore, 'save'>>,
  options: PersistOptions = {},
): Persistence {
  const { onError = (e: unknown) => console.error('persist: failed', e instanceof Error ? e.message : e) } = options;
  let stopped = false;
  let loaded = false;
  let applying = false;
  let editedDuringLoad = false;
  /**
   * Layers this store recently saved (or loaded). A watchable store echoes them back, possibly
   * before the save resolves, and possibly without the keys it strips (secrets): an incoming
   * layer whose every key matches one of these is our own echo and is ignored.
   */
  const own: Layer[] = [];
  const remember = (layer: Layer) => {
    own.push(layer);
    if (own.length > 8) own.shift();
  };
  const isOwnEcho = (incoming: Layer) =>
    own.some((mine) => Object.keys(incoming).every((k) => k in mine && sameLayer({ [k]: incoming[k] }, { [k]: mine[k] })));
  let saving: Promise<void> | undefined;
  let again = false;
  /** Reset before this began, and not set or saved since. */
  const resetBefore = new Set(settings.getState().removed);
  const removedHere = (): string[] => settings.getState().removed.filter((key) => !resetBefore.has(key) && layers.keepsMissing?.(key));
  /** The keys that may be stored: those loaded or pushed, and those given to a save, until one without them succeeds. */
  let stored = new Set<string>();
  /** The keys of the save under way. */
  let underWay: string[] = [];
  /**
   * Those the layer lacks: for a store where that removes them. Not a key that was reset and never seen stored: a store
   * told that it is gone may write its part anew, over what another tab has put there.
   */
  const missingFrom = (layer: Layer): string[] => [...stored].filter((key) => !Object.hasOwn(layer, key) && !layers.keepsMissing?.(key));
  const unsubs: (() => void)[] = [];

  const apply = (layer: Layer) => {
    applying = true;
    try {
      settings.setLayer(layer);
      settings.markSaved();
    } finally {
      applying = false;
    }
  };

  const saveLatest = (): Promise<void> => {
    if (saving) {
      again = true;
      return saving;
    }
    saving = (async () => {
      do {
        again = false;
        const { layer: snapshot } = settings.getState();
        const given: Layer = { ...snapshot };
        const gone = removedHere();
        const removed = missingFrom(snapshot);
        for (const key of gone) given[key] = UNSET;
        remember(given);
        // Before the save, not after: what is pushed meanwhile may have such a key again.
        for (const key of [...removed, ...gone]) stored.delete(key);
        underWay = Object.keys(snapshot);
        for (const key of underWay) stored.add(key);
        try {
          await layers.save(given, { removed });
          // Only a save of exactly the current layer makes it "saved", with every key that was reset.
          if (!stopped && sameLayer(settings.getState().layer, snapshot) && removedHere().every((key) => gone.includes(key))) {
            applying = true;
            try {
              settings.markSaved();
            } finally {
              applying = false;
            }
          }
        } catch (err) {
          for (const key of [...removed, ...gone]) stored.add(key);
          onError(err);
          break; // left dirty; the next change tries again
        }
      } while (again && !stopped);
    })().finally(() => {
      saving = undefined;
      underWay = [];
    });
    return saving;
  };

  unsubs.push(
    settings.subscribe(() => {
      const { removed } = settings.getState();
      for (const key of resetBefore) if (!removed.includes(key)) resetBefore.delete(key);
      if (applying || stopped) return;
      if (!loaded) {
        editedDuringLoad = true;
        return;
      }
      // Also when it is back to what was saved last: the save under way writes something else.
      // And when a key is reset to what was saved last, which lacks it: a save that failed may have stored it.
      if (saving || settings.getState().dirty.length || removedHere().length || missingFrom(settings.getState().layer).length) void saveLatest();
    }),
  );

  const ready = (async () => {
    let base: Layer = {};
    let isRead = false;
    try {
      base = await layers.load();
      isRead = true;
    } catch (err) {
      onError(err);
    }
    if (stopped) return;
    remember(base);
    for (const key of Object.keys(base)) stored.add(key);
    const { layer: shown, removed } = settings.getState();
    const isStale = (key: string, value: unknown) => isRead && isSecretRef(value) && !Object.hasOwn(base, key);
    const edits = Object.fromEntries(Object.entries(shown).filter(([key, value]) => !isStale(key, value)));
    loaded = true;
    if (editedDuringLoad) {
      // Keep what the user did while the layer loaded, on top of what was stored.
      applying = true;
      try {
        settings.setLayer({ ...Object.fromEntries(Object.entries(base).filter(([key]) => resetBefore.has(key) || !removed.includes(key))), ...edits });
      } finally {
        applying = false;
      }
      void saveLatest();
    } else {
      apply(base);
    }
    if (layers.subscribe) {
      unsubs.push(
        layers.subscribe((layer) => {
          if (stopped) return;
          if (isOwnEcho(layer)) return; // our own save, echoed back
          remember(layer);
          stored = new Set([...Object.keys(layer), ...underWay]);
          apply(layer);
        }),
      );
    }
  })();

  return {
    ready,
    flush: async () => {
      await ready;
      while (saving) await saving;
    },
    stop() {
      stopped = true;
      for (const u of unsubs.splice(0)) u();
    },
  };
}
