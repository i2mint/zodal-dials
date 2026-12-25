/**
 * `persist(settings, layerStore)`: the load-then-save-on-change loop every host writes (#35).
 *
 * - Loads the store's layer into the settings store (edits made while it loads are kept, on top), and marks it saved.
 *   Nothing is saved before a load has succeeded: one that fails goes to `onError`, the settings stay as they are, and
 *   the next edit (or push) loads again and is put on top of what that gives.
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
 * - With a watchable layer store (another tab, a server push), external changes are applied, under the edits that are
 *   not saved yet: these stay, and are saved on top. The echo of this store's own save is recognized and ignored. What a push
 *   alone does not tell (one that comes during or first after a save, or that is like an older layer) is read from the store. When two
 *   tabs save the same setting at the same time, both end with the one that the store kept.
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
  /** Resolves when no load or save is in flight or pending. */
  flush(): Promise<void>;
  /** Stop saving and watching. */
  stop(): void;
}

/** How many layers a push is compared with, to tell a late echo from news. */
const MAX_KNOWN = 8;
/** How often in a row an edit is saved again because the store turned out not to have it: some stores never keep a key. */
const MAX_REPEATS = 2;

const holds = (layer: Layer, key: string): boolean => Object.hasOwn(layer, key) && layer[key] !== undefined;

/** Whether two layers agree on a key. `undefined` is no value: a store that writes JSON drops it. */
function sameAt(a: Layer, b: Layer, key: string): boolean {
  if (!holds(a, key) || !holds(b, key)) return holds(a, key) === holds(b, key);
  const [x, y] = [a[key], b[key]];
  return Object.is(x, y) || (x !== UNSET && y !== UNSET && JSON.stringify(x) === JSON.stringify(y));
}

const keysOf = (...layers: Layer[]): string[] => [...new Set(layers.flatMap((layer) => Object.keys(layer)))];
const sameLayer = (a: Layer, b: Layer): boolean => keysOf(a, b).every((key) => sameAt(a, b, key));

/** Keep a settings store's editable layer in a writable `LayerStore`. */
export function persist(
  settings: Pick<SettingsStore, 'getState' | 'subscribe' | 'setLayer' | 'markSaved'>,
  layers: LayerStore & Required<Pick<LayerStore, 'save'>>,
  options: PersistOptions = {},
): Persistence {
  const { onError = (e: unknown) => console.error('persist: failed', e instanceof Error ? e.message : e) } = options;
  let stopped = false;
  let applying = false;
  const unsubs: (() => void)[] = [];
  /** `async`: a store that throws, rather than rejects, is a failed load like another. */
  const read = async (): Promise<Layer> => layers.load();
  const keeps = (key: string): boolean => layers.keepsMissing?.(key) ?? false;

  // --- What the store holds, as far as is known here.

  /** What was read, pushed or saved last; nothing before a load has succeeded. */
  let base: Layer | undefined;
  /** The layers it held or was given before, with the keys that an echo may lack. */
  const known: { layer: Layer; optional: Set<string> }[] = [];
  /** The keys that may be stored: those loaded or pushed, and those given to a save, until one without them succeeds. */
  let stored = new Set<string>();

  /** A secret that a layer lacks: a store that strips it says nothing about it. */
  const isLeftOut = (layer: Layer, key: string): boolean => !Object.hasOwn(layer, key) && isSecretRef(settings.getState().effective[key]);
  const remember = (layer: Layer) => {
    known.push({ layer, optional: new Set(Object.keys(layer).filter((key) => layer[key] === UNSET || isLeftOut({}, key))) });
    if (known.length > MAX_KNOWN) known.shift();
  };
  const isEchoOf = (pushed: Layer, { layer, optional }: (typeof known)[number]): boolean =>
    keysOf(pushed, layer).every((key) => sameAt(pushed, layer, key) || (!Object.hasOwn(pushed, key) && optional.has(key)));

  // --- What was taken out here.

  /** Reset before this began, and not set or saved since. */
  const resetBefore = new Set(settings.getState().removed);
  const resetHere = (): string[] => settings.getState().removed.filter((key) => !resetBefore.has(key));
  /** Those that only `UNSET` removes. */
  const removedHere = (): string[] => resetHere().filter(keeps);
  /**
   * Those the layer lacks: for a store where that removes them. Not a key that was reset and never seen stored: a store
   * told that it is gone may write its part anew, over what another tab has put there.
   */
  const missingFrom = (layer: Layer): string[] => [...stored].filter((key) => !Object.hasOwn(layer, key) && !keeps(key));

  /**
   * Take in what the store holds (`found`), under what is not stored yet. `sent` is the layer that was saved last, `before` what
   * the store held before that (the same, when nothing was saved since), `done` the resets that were saved with it, and `news` a
   * layer of another tab that was pushed during that save. Returns whether something of ours is missing there.
   */
  const takeIn = (found: Layer, sent: Layer, before: Layer, { done = [], news }: { done?: string[]; news?: Layer } = {}): boolean => {
    const { layer: shown, dirty, removed } = settings.getState();
    // The reset of a key that was not there is no edit, but for a store that keeps it unsaid.
    const resets = new Set(resetHere().filter((key) => !done.includes(key) && (keeps(key) || Object.hasOwn(sent, key))));
    // A store that `UNSET` removes a key from says so by lacking it.
    const unset = Object.keys(sent).filter((key) => sent[key] === UNSET && keeps(key) && !Object.hasOwn(found, key));
    const theirs: Layer = { ...found, ...Object.fromEntries(unset.map((key) => [key, UNSET])) };
    // A key that only `UNSET` removes, and that a new layer lacks, is still stored: it was not reset.
    const ours = (key: string): Layer => (!Object.hasOwn(shown, key) && keeps(key) && !resetHere().includes(key) ? theirs : shown);
    const choose = (key: string): Layer => {
      if (holds(shown, key) && sameAt(shown, theirs, key)) return shown;
      if (resets.has(key) || !sameAt(shown, sent, key)) return ours(key); // edited since
      if (isSecretRef(theirs[key])) return theirs; // kept apart from the rest
      if (sameAt(sent, before, key)) {
        // Not edited here. Changed by the other tab, and written over by our save, which had not seen it?
        const isLost = news && !keeps(key) && !isLeftOut(news, key) && sameAt(theirs, sent, key) && !sameAt(news, before, key);
        return isLost ? news : theirs;
      }
      // Saved here, and the store has it, or has what it had before (it was written over by a tab that had not seen it), or has news.
      return sameAt(theirs, before, key) || isLeftOut(theirs, key) ? ours(key) : theirs;
    };
    const pick = (keys: string[], from: (key: string) => Layer): Layer =>
      Object.fromEntries(keys.flatMap((key) => (Object.hasOwn(from(key), key) ? [[key, from(key)[key]]] : [])));
    const merged = pick(keysOf(theirs, shown, news ?? {}), choose);
    /** Saved all the same, though what was read lacks it. */
    const apart = Object.keys(merged).filter((key) => isLeftOut(theirs, key) && sameAt(merged, sent, key));
    base = { ...theirs, ...pick(apart, () => merged) };
    remember(base);
    for (const key of Object.keys(found)) stored.add(key);
    const pending = [...resets, ...done].filter((key) => !Object.hasOwn(merged, key) && (Object.hasOwn(theirs, key) || (resets.has(key) && keeps(key))));
    const isBehind = pending.length > 0 || !sameLayer(merged, base);
    if (!isBehind && sameLayer(merged, shown) && dirty.length === 0 && removed.length === 0) return false;
    applying = true;
    try {
      if (isBehind) {
        // First what is stored, so that `dirty` and `removed` tell what is not.
        settings.setLayer({ ...base, ...Object.fromEntries(pending.map((key) => [key, UNSET])) });
        settings.markSaved();
        settings.setLayer(merged, { resetsMissing: true });
      } else {
        settings.setLayer(merged);
        settings.markSaved();
      }
    } finally {
      applying = false;
    }
    return isBehind;
  };

  // --- Saving, and reading again: one at a time.

  let working: Promise<void> | undefined;
  let wantsSave = false;
  /** Pushed, and to be compared with what the store holds. */
  let pushed: Layer | undefined;
  /** Saved here, and no push since was like what the store holds: the next one may be of a write before that save. */
  let isAhead = false;
  /** The save under way. */
  let sending: Layer | undefined;

  /** Save the latest layer. Returns what was sent, and nothing when that failed. */
  const saveLatest = async (): Promise<{ sent: Layer; done: string[] } | undefined> => {
    const { layer: sent } = settings.getState();
    const done = removedHere();
    const removed = missingFrom(sent);
    const given: Layer = { ...sent, ...Object.fromEntries(done.map((key) => [key, UNSET])) };
    remember(given);
    // Before the save, not after: what is pushed meanwhile may have such a key again.
    for (const key of [...removed, ...done]) stored.delete(key);
    for (const key of Object.keys(sent)) stored.add(key);
    sending = sent;
    try {
      await layers.save(given, { removed });
    } catch (err) {
      for (const key of [...removed, ...done]) stored.add(key);
      onError(err);
      return undefined; // left dirty; the next change tries again
    } finally {
      sending = undefined;
    }
    base = sent;
    isAhead = true;
    // Only a save of exactly the current layer makes it "saved", with every key that was reset.
    if (!stopped && !pushed && sameLayer(settings.getState().layer, sent) && removedHere().every((key) => done.includes(key))) {
      applying = true;
      try {
        settings.markSaved();
      } finally {
        applying = false;
      }
    }
    return { sent, done };
  };

  const work = async (): Promise<void> => {
    let repeats = 0;
    try {
      while (!stopped && (wantsSave || pushed)) {
        const before = base ?? {};
        const isSave = wantsSave;
        wantsSave = false;
        const saved = isSave ? await saveLatest() : undefined;
        if (!pushed) {
          repeats = 0;
          continue;
        }
        if (stopped) return;
        const told = pushed;
        pushed = undefined;
        const isOld = known.some((one) => isEchoOf(told, one));
        let found = told;
        let isRead = false;
        try {
          found = await read();
          isRead = true;
        } catch (err) {
          onError(err);
        }
        if (stopped) return;
        const isBehind = takeIn(found, saved?.sent ?? before, before, { done: saved?.done, news: isRead && saved && !isOld ? told : undefined });
        const last = known.at(-1)!;
        if (isRead && [told, pushed].some((layer) => layer && isEchoOf(layer, last))) isAhead = false;
        if (pushed && isRead && isEchoOf(pushed, last)) pushed = undefined; // it was read already
        if (isBehind && isRead && saved && repeats++ < MAX_REPEATS) wantsSave = true;
      }
    } finally {
      working = undefined;
    }
  };
  const start = () => {
    working ??= work();
  };

  // --- The first load, tried until one succeeds.

  let loading: Promise<void> | undefined;
  /** Edited before a load has succeeded, and which keys. */
  let isEdited = false;
  const edited = new Set<string>();
  let lastShown = settings.getState().layer;

  const load = async (): Promise<void> => {
    try {
      const found = await read();
      if (stopped) return;
      // On top of what was read: the keys edited since, and those it lacks (but no `SecretRef`, whose secret is gone).
      const { layer: shown } = settings.getState();
      const isOurs = (key: string) => edited.has(key) || !(Object.hasOwn(found, key) || isSecretRef(shown[key]));
      const seen: Layer = isEdited ? Object.fromEntries(Object.entries(shown).filter(([key]) => !isOurs(key))) : shown;
      if (isEdited) for (const key of resetHere()) seen[key] = UNSET; // seen as something else than what it is now: an edit
      if (takeIn(found, seen, seen)) wantsSave = true;
      if (pushed && isEchoOf(pushed, known.at(-1)!)) pushed = undefined;
      if (wantsSave || pushed) start();
    } catch (err) {
      pushed = undefined;
      onError(err);
    } finally {
      loading = undefined;
    }
  };
  const loadAgain = () => {
    loading ??= load();
  };

  unsubs.push(
    settings.subscribe(() => {
      const { removed, layer, dirty } = settings.getState();
      for (const key of resetBefore) if (!removed.includes(key)) resetBefore.delete(key);
      if (applying || stopped) return;
      if (!base) {
        isEdited = true;
        for (const key of keysOf(layer, lastShown)) if (!sameAt(layer, lastShown, key)) edited.add(key);
        lastShown = layer;
        loadAgain();
        return;
      }
      // Also when it is back to what was saved last: the save under way writes something else.
      // And when a key is reset to what was saved last, which lacks it: a save that failed may have stored it.
      if (working || dirty.length || removedHere().length || missingFrom(layer).length) {
        wantsSave = true;
        start();
      }
    }),
  );

  const onPush = (layer: Layer) => {
    if (stopped) return;
    if (!base) {
      pushed = layer;
      loadAgain(); // the store can be reached again
      return;
    }
    const last = known.at(-1)!;
    if (isEchoOf(layer, last)) {
      isAhead &&= sending !== undefined;
      return; // our own save, echoed back, or what is known already
    }
    stored = new Set([...Object.keys(layer), ...Object.keys(sending ?? {})]);
    if (working || known.some((one) => isEchoOf(layer, one))) {
      pushed = layer;
      start();
    } else {
      takeIn(layer, base, base); // an edit whose save failed stays unsaved: the next change tries again, not each push
      if (!isAhead) return;
      pushed = layer;
      start();
    }
  };

  const ready = (async () => {
    loadAgain();
    await loading;
    if (!stopped && layers.subscribe) unsubs.push(layers.subscribe(onPush));
  })();

  return {
    ready,
    flush: async () => {
      await ready;
      while (loading || working) await (loading ?? working);
    },
    stop() {
      stopped = true;
      for (const u of unsubs.splice(0)) u();
    },
  };
}
