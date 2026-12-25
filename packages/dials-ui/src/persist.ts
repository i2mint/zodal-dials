/**
 * `persist(settings, layerStore)`: the load-then-save-on-change loop every host writes (#35).
 *
 * - Loads the store's layer into the settings store (edits made while it loads are kept, on top), and marks it saved.
 *   Nothing is saved before a load has succeeded: one that fails goes to `onError`, the settings stay as they are, and
 *   the next edit (or push) loads again and is put on top of what that gives.
 * - Saves the editable layer when it becomes dirty. Saves are coalesced (one in flight; the next
 *   writes the latest layer), and the layer is marked saved only once a save of exactly that layer
 *   has succeeded, so a failed save leaves it dirty (shown as unsaved; the next change retries). A save that failed may
 *   have been done: the next change is saved also when it puts back what was there before.
 * - A key taken out by `reset` is given as `UNSET` to a store that keeps what a layer lacks (`keepsMissing`: a
 *   secret, a file edited in place), which would bring it back at the next load. Only a reset made since `persist`
 *   was called: one before it was meant for what was shown then, maybe of another store.
 * - Any other key that is gone is named to the store (`removed`): one that splits a layer cannot tell otherwise that
 *   its part is empty now.
 * - A `SecretRef` the settings store was made with (a layer shown before the load) is left out when the store has no
 *   such secret any more.
 * - With a watchable layer store (another tab, a server push), external changes are applied, under the edits that are
 *   not saved yet: these stay, and are saved on top (an edit whose save failed: with the next change). The echo of this
 *   store's own save is recognized and ignored. What a push alone does not tell (one that comes during or after a save, before
 *   its echo, or that is like an older layer) is read from the store. When two tabs save at the same time, both end with what the store kept:
 *   a layer is written whole, so one that writes over a change it was told of only during its save puts that back; one
 *   that it is never told of is lost.
 * - This asks of a watchable store that its pushes come in the order of the writes, and that `load` gives nothing older
 *   than the last save or push: an old value looks like one that was put back.
 */

import { UNSET, isSecretRef } from '@zodal/dials-core';
import type { Layer, LayerStore } from '@zodal/dials-core';
import { isSameValue } from './lifecycle.js';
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

/** As a store that writes JSON gives it back: a date is its text there. A bigint, for which JSON has no form, is written out. */
const asStored = (value: unknown): string | undefined => JSON.stringify(value, (_key, held: unknown) => (typeof held === 'bigint' ? `${held}n` : held));

/** Whether two layers agree on a key. `undefined` is no value: a store that writes JSON drops it. */
function sameAt(a: Layer, b: Layer, key: string): boolean {
  if (!holds(a, key) || !holds(b, key)) return holds(a, key) === holds(b, key);
  const [x, y] = [a[key], b[key]];
  if (isSameValue(x, y)) return true;
  if (x === UNSET || y === UNSET) return false;
  const text = asStored(x);
  // Two sets have one JSON form, and are the same only if one of them is that form: what the store made of the other.
  return text !== undefined && text === asStored(y) && [x, y].some((value) => isSameValue(value, JSON.parse(text)));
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
  /**
   * Tell of a failure, and give the host the time to answer. What it changes in the settings in answer, at once or a moment
   * later, is no reason to try again at once: with a store that fails at once that would never end.
   */
  const report = async (err: unknown): Promise<void> => {
    onError(err);
    await new Promise((resolve) => setTimeout(resolve)); // under fake timers, `flush` waits for these too
  };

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

  /** Show `shown` over what is `stored`, so that `dirty` and `removed` tell what is not. */
  const showOver = (stored: Layer, shown: Layer) => {
    settings.setLayer({ ...stored });
    settings.markSaved();
    settings.setLayer(shown, { resetsMissing: true });
  };

  /**
   * Take in what the store holds (`theirs`), under what is not stored yet. `sent` is the layer that was saved last, `before` what
   * the store held before that (the same, when nothing was saved since), `done` the resets that were saved with it, and `news` a
   * layer of another tab that was pushed during that save. Returns whether something of ours is missing there.
   */
  const takeIn = (theirs: Layer, sent: Layer, before: Layer, { done = [], news }: { done?: string[]; news?: Layer } = {}): boolean => {
    const { layer: shown, dirty, removed } = settings.getState();
    // The reset of a key that was not there is no edit, but for a store that keeps it unsaid.
    const resets = new Set(resetHere().filter((key) => !done.includes(key) && (keeps(key) || Object.hasOwn(sent, key))));
    // A key that only `UNSET` removes, and that a new layer lacks, is still stored: it was not reset.
    const ours = (key: string): Layer => (!Object.hasOwn(shown, key) && keeps(key) && !resetHere().includes(key) ? theirs : shown);
    const choose = (key: string): Layer => {
      // Not edited here, changed by the other tab, and written over by our save, which had not seen it.
      const isLost = news && sameAt(shown, sent, key) && sameAt(sent, before, key) && sameAt(theirs, sent, key) && !sameAt(news, before, key);
      // That a store which needs `UNSET`, or a secret, is left out of a layer says nothing.
      if (isLost && (Object.hasOwn(news, key) ? !isSecretRef(news[key]) : !keeps(key) && !isLeftOut(news, key))) return news;
      if (holds(shown, key) && sameAt(shown, theirs, key)) return shown;
      if (resets.has(key) || !sameAt(shown, sent, key)) return ours(key); // edited since
      if (isSecretRef(theirs[key])) return theirs; // kept apart from the rest
      if (sameAt(sent, before, key)) return theirs; // not edited here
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
    for (const key of Object.keys(theirs)) stored.add(key);
    /** To be told to a store that keeps them unsaid, also where it does not show them. */
    const pending = [...resets].filter((key) => keeps(key) && !Object.hasOwn(merged, key));
    const isBehind = pending.length > 0 || !sameLayer(merged, base);
    if (!isBehind && sameLayer(merged, shown) && dirty.length === 0 && removed.length === 0) return false;
    applying = true;
    try {
      if (isBehind) showOver({ ...base, ...Object.fromEntries(pending.map((key) => [key, UNSET])) }, merged);
      else {
        settings.setLayer(merged);
        if (sameLayer(settings.getState().layer, merged)) settings.markSaved();
        else wantsSave = true; // edited by a listener, in answer
      }
    } finally {
      applying = false;
    }
    if (wantsSave) start();
    return isBehind;
  };

  // --- Saving, and reading again: one at a time.

  let working: Promise<void> | undefined;
  let wantsSave = false;
  /** Pushed, and to be compared with what the store holds. */
  let pushed: Layer | undefined;
  /** Saved here, and its echo has not come (some stores send none): a push may be of a write before that save. */
  let isAhead = false;
  /** The save under way, and the resets it gives. */
  let sending: { layer: Layer; done: string[] } | undefined;
  /** A read is under way: its answer may be older than what is pushed now. */
  let isReading = false;
  /** The last save failed, and may have been done all the same. */
  let isUnsure = false;
  /** What the store holds is to be read before the next save: a push told something that only reading can settle. */
  let mustRead = false;
  /** What that read is to be compared with (`takeIn`), until one succeeds. */
  let unread: { sent: Layer; before: Layer; isSaved: boolean; done?: string[]; news?: Layer } | undefined;

  /** Some stores tell of what they load: read again for that, it would never end. */
  const forgetIfRead = (found: Layer) => {
    if (pushed && sameLayer(pushed, found)) pushed = undefined;
  };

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
    sending = { layer: sent, done };
    try {
      await layers.save(given, { removed });
    } catch (err) {
      for (const key of [...removed, ...done]) stored.add(key);
      isUnsure = true;
      const wants = wantsSave;
      await report(err);
      wantsSave = wants;
      return undefined; // left dirty; the next change tries again
    } finally {
      sending = undefined;
    }
    isUnsure = false;
    base = sent;
    isAhead = true;
    // Only a save of exactly the current layer makes it "saved", with every key that was reset.
    const { layer: shown, dirty } = settings.getState();
    const later = removedHere().filter((key) => !done.includes(key));
    const isSaved = sameLayer(shown, sent) && later.length === 0;
    // Put back while this was saved: shown as saved, and something else is stored.
    const isUntold = keysOf(shown, sent).some((key) => !sameAt(shown, sent, key) && !dirty.includes(key));
    if (!stopped && (isSaved || isUntold)) {
      applying = true;
      try {
        if (isSaved) settings.markSaved();
        else {
          // A key that only `UNSET` removes, and that a new layer lacks, was not reset.
          const told = Object.entries(sent).filter(([key]) => Object.hasOwn(shown, key) || !keeps(key));
          showOver(Object.fromEntries([...told, ...later.map((key) => [key, UNSET] as const)]), shown);
        }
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
        const isSave = wantsSave && !pushed; // first what is told
        if (isSave) wantsSave = false;
        const saved = isSave ? await saveLatest() : undefined;
        if (!pushed) {
          repeats = 0;
          continue;
        }
        if (stopped) return;
        const told = pushed;
        pushed = undefined;
        const isOld = known.some((one) => isEchoOf(told, one));
        unread ??= { sent: saved?.sent ?? before, before, isSaved: saved !== undefined, done: saved?.done, news: saved && !isOld ? told : undefined };
        let found: Layer;
        try {
          isReading = true;
          found = await read().finally(() => (isReading = false));
          mustRead = false;
          forgetIfRead(found);
        } catch (err) {
          // The next change (or push) reads again, before anything is saved.
          pushed ??= told;
          mustRead = true;
          await report(err);
          wantsSave = false;
          return;
        }
        if (stopped) return;
        const { sent, before: held, isSaved, ...more } = unread;
        unread = undefined;
        const isBehind = takeIn(found, sent, held, more);
        if (isBehind && isSaved && repeats++ < MAX_REPEATS) wantsSave = true;
      }
    } finally {
      working = undefined;
    }
  };
  const start = () => {
    if (!stopped) working ??= work();
  };

  // --- The first load, tried until one succeeds.

  let loading: Promise<void> | undefined;
  /** Edited while a load is under way: if that fails, it is tried once more. */
  let isEditedMeanwhile = false;
  /** Edited before a load has succeeded, and which keys. */
  let isEdited = false;
  const edited = new Set<string>();
  let lastShown = settings.getState().layer;

  const load = async (): Promise<void> => {
    try {
      const found = await read();
      if (stopped) return;
      forgetIfRead(found);
      // On top of what was read: the keys edited since, and those it lacks (but no `SecretRef`, whose secret is gone).
      const { layer: shown } = settings.getState();
      const isOurs = (key: string) => edited.has(key) || !(Object.hasOwn(found, key) || isSecretRef(shown[key]));
      const seen: Layer = isEdited ? Object.fromEntries(Object.entries(shown).filter(([key]) => !isOurs(key))) : shown;
      // Reset, or set to nothing: seen as something else than what it is now, it is an edit.
      const emptied = [...edited].filter((key) => Object.hasOwn(shown, key) && shown[key] === undefined);
      if (isEdited) for (const key of [...resetHere(), ...emptied]) seen[key] = UNSET;
      if (takeIn(found, seen, seen)) wantsSave = true;
      if (wantsSave || pushed) start();
    } catch (err) {
      pushed = undefined;
      const wants = isEditedMeanwhile;
      await report(err);
      isEditedMeanwhile = wants;
    } finally {
      loading = undefined;
    }
    if ((isEditedMeanwhile || pushed) && !base && !stopped) loadAgain();
  };
  const loadAgain = () => {
    if (loading) return;
    isEditedMeanwhile = false;
    loading = load();
  };

  unsubs.push(
    settings.subscribe(() => {
      const { removed, layer, dirty } = settings.getState();
      for (const key of resetBefore) if (!removed.includes(key)) resetBefore.delete(key);
      if (applying || stopped) return;
      if (!base) {
        isEdited = true;
        isEditedMeanwhile = true;
        for (const key of keysOf(layer, lastShown)) if (!sameAt(layer, lastShown, key) || Object.hasOwn(layer, key) !== Object.hasOwn(lastShown, key)) edited.add(key);
        lastShown = layer;
        loadAgain();
        return;
      }
      const isNews = sending
        ? !sameLayer(layer, sending.layer) || removedHere().some((key) => !sending!.done.includes(key))
        : isUnsure || dirty.length > 0 || removedHere().length > 0;
      if (isNews) {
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
    if (isEchoOf(layer, known.at(-1)!)) {
      isAhead = false;
      if (isReading) pushed = layer; // read again: the answer may be older
      return; // our own save, echoed back, or what is known already
    }
    stored = new Set([...Object.keys(layer), ...Object.keys(sending?.layer ?? {})]);
    const isOld = known.some((one) => isEchoOf(layer, one));
    // Shown at once. An edit whose save failed stays unsaved: the next change tries again, not each push.
    if (!working && !isOld && !mustRead) takeIn(layer, base, base);
    if (!working && !mustRead && !isOld && !isAhead) return;
    pushed = layer;
    start();
  };

  const ready = (async () => {
    loadAgain();
    // Not after the load: what another tab writes in between would never be seen.
    if (layers.subscribe) unsubs.push(layers.subscribe(onPush));
    await loading;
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
