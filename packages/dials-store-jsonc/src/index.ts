/**
 * @zodal/dials-store-jsonc — a JSONC-file `LayerStore` for zodal-dials. **Node-only** (it owns a file).
 *
 * The file is a FLAT map of dotted setting keys -> values (the VS Code `settings.json` convention),
 * with `//` and block comments allowed. Reads parse it to a layer; writes are FORMAT-PRESERVING —
 * comments, key order, and whitespace are kept — by applying targeted `jsonc-parser` edits rather
 * than re-stringifying. The UNSET sentinel removes a key; a plain `undefined` is skipped (it is NOT
 * a delete). File IO is injectable (defaults to Node fs, which mkdir's the parent and writes
 * atomically via temp-file + rename). Saves on one store are serialized to avoid lost updates.
 *
 * The file may be edited by hand while the app runs: `save` leaves a key alone whose value is the one this store read
 * or wrote last, so a value changed in the file meanwhile stays. Of a key that is there more than once, the last counts
 * and is the one that is changed; a removal takes out all. A file with a syntax error that leaves no object to read (a
 * lost brace), or that keeps a value from being changed, is not taken for an empty one: it stays as it is, and `save`
 * throws (`load` too, in the first case).
 *
 * SECURITY: a settings file is plaintext. Pass `sensitivityFor` to REDACT secret keys on save (they
 * are never written to disk); otherwise the caller MUST split secrets out (e.g. dials-core's
 * `splitBySensitivity`) before calling `save`. See the README.
 */

import { applyEdits, modify, parse, parseTree, printParseErrorCode } from 'jsonc-parser';
import type { ParseError } from 'jsonc-parser';
import { isUnset } from '@zodal/dials-core';
import type { Layer, LayerStore, LayerStoreCapabilities, Sensitivity } from '@zodal/dials-core';

/** Minimal file IO contract (injectable for tests / non-Node hosts). `read` returns undefined when
 *  the file is absent. */
export interface FileIO {
  read(path: string): Promise<string | undefined>;
  write(path: string, text: string): Promise<void>;
}

export interface JsoncStoreOptions {
  /** Scope id. Default: 'file'. */
  scope?: string;
  /** Path to the JSONC file. */
  path: string;
  /** File IO. Default: Node fs (mkdir parent + atomic temp-then-rename; read returns undefined on ENOENT). */
  fs?: FileIO;
  /** Classify a setting's sensitivity. When provided, `secret` keys are REDACTED on save (never
   *  written to disk) — fail-closed. Without it, the caller is responsible for excluding secrets. */
  sensitivityFor?: (key: string) => Sensitivity;
}

function isPlainObject(value: unknown): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Set a key, or take it out. `modify` finds the first of several: the last counts, so that one is changed, and all are taken out. */
function edit(text: string, key: string, value: unknown): string {
  const formattingOptions = { tabSize: 2, insertSpaces: true, eol: '\n' };
  const found = parseTree(text)?.children?.filter((property) => property.children?.[0]?.value === key) ?? [];
  const last = found.at(-1)?.children?.[1];
  if (value !== undefined && found.length > 1 && last) {
    return applyEdits(text, [{ offset: last.offset, length: last.length, content: JSON.stringify(value) }]);
  }
  const times = value === undefined ? found.length : 1;
  for (let i = 0; i < times; i++) text = applyEdits(text, modify(text, [key], value, { formattingOptions }));
  return text;
}

let tmpCounter = 0;

function nodeFileIO(): FileIO {
  return {
    async read(path: string): Promise<string | undefined> {
      try {
        const fs = await import('node:fs/promises');
        return await fs.readFile(path, 'utf8');
      } catch (error) {
        if ((error as { code?: string }).code === 'ENOENT') return undefined;
        throw error;
      }
    },
    async write(path: string, text: string): Promise<void> {
      const fs = await import('node:fs/promises');
      const nodePath = await import('node:path');
      await fs.mkdir(nodePath.dirname(path), { recursive: true });
      // Atomic-ish: write a temp sibling then rename over the target so a crash can't truncate it.
      const pid = (globalThis as { process?: { pid?: number } }).process?.pid ?? 0;
      const tmp = `${path}.tmp-${pid}-${(tmpCounter += 1)}`;
      await fs.writeFile(tmp, text, 'utf8');
      await fs.rename(tmp, path);
    },
  };
}

/** Create a JSONC-file LayerStore with format-preserving, secret-aware, serialized writes. */
export function createJsoncStore(options: JsoncStoreOptions): LayerStore {
  const scope = options.scope ?? 'file';
  const io = options.fs ?? nodeFileIO();
  const sensitivityFor = options.sensitivityFor;
  let queue: Promise<unknown> = Promise.resolve();
  /** One read or write after the other, so concurrent calls can't lose updates (read-modify-write). */
  function inTurn<T>(run: () => Promise<T>): Promise<T> {
    const result = queue.then(run, run);
    queue = result.catch(() => {});
    return result;
  }
  /** Each value as this store read or wrote it last. */
  let known = new Map<string, string | undefined>();

  /** The settings in a file, and nothing for one with another root (a list, a number) or without any value. */
  function settingsIn(text: string): Layer | undefined {
    const errors: ParseError[] = [];
    const parsed = parse(text, errors, { allowEmptyContent: true, allowTrailingComma: true }) as unknown;
    if (isPlainObject(parsed)) return parsed as Layer;
    if (text.trim() === '') return undefined; // also only a byte order mark
    if (errors.length === 0) return undefined;
    const line = text.slice(0, errors[0]!.offset).split('\n').length;
    throw new Error(`@zodal/dials-store-jsonc: ${options.path} is no JSONC object (line ${line}: ${printParseErrorCode(errors[0]!.error)}). It was left as it is`);
  }

  return {
    scope,
    getCapabilities: (): LayerStoreCapabilities => ({ readable: true, writable: true, watchable: false }),
    keepsMissing: () => true,

    load(): Promise<Layer> {
      return inTurn(async () => {
        const text = await io.read(options.path);
        const layer = (text === undefined ? undefined : settingsIn(text)) ?? {};
        known = new Map(Object.entries(layer).map(([key, value]) => [key, JSON.stringify(value)]));
        return layer;
      });
    },

    save(layer: Layer): Promise<void> {
      return inTurn(async () => {
        let text = (await io.read(options.path)) ?? '';
        // Reset a non-object root (array/scalar/null/empty) to an empty object so edits never throw.
        const held = settingsIn(text);
        if (!held) known.clear(); // nothing is left of what was read or written: everything is written
        if (!held) text = parse(text) === undefined && text.trim() !== '' ? `${text.trimEnd()}\n{}\n` : '{}';
        const next = new Map(known);
        const changed: string[] = [];
        for (const [key, value] of Object.entries(layer)) {
          if (sensitivityFor && sensitivityFor(key) === 'secret' && !isUnset(value)) continue; // never persist secrets; one written by hand can be removed
          let newValue: unknown;
          if (isUnset(value)) {
            newValue = undefined; // jsonc modify with undefined deletes the property
          } else if (value === undefined) {
            continue; // a plain `undefined` is NOT a delete (distinct from the UNSET sentinel) — skip
          } else {
            newValue = value;
          }
          const now = JSON.stringify(newValue);
          if (known.has(key) && known.get(key) === now) continue; // no edit: what is in the file may be newer
          next.set(key, now);
          known.delete(key); // until it is written: a write that fails may have been done
          changed.push(key);
          text = edit(text, key, newValue);
        }
        // A file with a mistake in it may still be read in part, and an edit then end up in the wrong place.
        const back = settingsIn(text) ?? {};
        const lost = changed.find((key) => JSON.stringify(back[key]) !== next.get(key));
        if (lost !== undefined) throw new Error(`@zodal/dials-store-jsonc: ${options.path} has a syntax error, and '${lost}' cannot be changed in it. It was left as it is`);
        await io.write(options.path, text);
        known = next;
      });
    },
  };
}
