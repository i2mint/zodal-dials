/**
 * Zod v4 introspection helpers for settings schemas: reading the object shape, per-field `.meta()`
 * (unwrapping wrappers so wrapped metadata survives), extracting declared defaults (robustly, by
 * parsing `undefined` — no reliance on private internals), the type-directed merge strategy, and the
 * sensitivity classification (name heuristics + `.meta()` override). Uses `@zodal/core` helpers
 * where they apply and stable `instanceof` checks for base typing.
 */

import { z } from 'zod';
import { unwrapZodSchema } from '@zodal/core';
import type { MergeStrategy, Sensitivity } from './model.js';
import { normalizeKey, secretByName, secretPrefix } from './names.js';

/** Get the field map of a Zod object schema. Prefers `_zod.def.shape` (the workspace Zod-v4 rule),
 *  falling back to the public `.shape`. Zod copies an object on the first read of its shape and keeps
 *  the copy, so while a field is not there yet (a getter that answers `undefined`) the read is undone:
 *  the next one asks the object again. Not undone: the copy Zod takes of a parent's shape when an
 *  object derived from it (`.extend()`, `.pick()`, `.partial()`…) is read. */
export function getObjectShape(schema: z.ZodObject<z.ZodRawShape>): Record<string, z.ZodType> {
  const anySchema = schema as unknown as {
    shape?: Record<string, z.ZodType>;
    _zod?: { def?: { shape?: Record<string, z.ZodType> } };
  };
  const def = anySchema._zod?.def;
  const unread = def && Object.getOwnPropertyDescriptor(def, 'shape');
  const shape = def?.shape;
  if (shape && unread?.get && !Object.values(shape).every(isSchema)) Object.defineProperty(def, 'shape', unread);
  return shape ?? anySchema.shape ?? {};
}

/** Read a field's `.meta()` metadata, unwrapping wrappers so metadata on the inner schema is found. */
export function readMeta(schema: z.ZodType): Record<string, unknown> {
  const tryMeta = (s: z.ZodType): Record<string, unknown> | undefined => {
    const m = (s as unknown as { meta?: () => unknown }).meta?.();
    return m && typeof m === 'object' ? (m as Record<string, unknown>) : undefined;
  };
  return tryMeta(schema) ?? tryMeta(unwrapZodSchema(schema)) ?? {};
}

/** The stable base type of a field (after unwrapping optional/default/nullable). */
export function baseType(field: z.ZodType): string {
  const s = unwrapZodSchema(field);
  if (s instanceof z.ZodObject) return 'object';
  if (s instanceof z.ZodRecord) return 'object';
  if (s instanceof z.ZodArray) return 'array';
  if (s instanceof z.ZodNumber) return 'number';
  if (s instanceof z.ZodBoolean) return 'boolean';
  if (s instanceof z.ZodString) return 'string';
  if (s instanceof z.ZodEnum) return 'enum';
  return 'unknown';
}

/** Extract the per-key default values declared in the schema (the lowest cascade layer). */
export function extractDefaults(schema: z.ZodObject<z.ZodRawShape>): Record<string, unknown> {
  const defaults: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(getObjectShape(schema))) {
    const r = field.safeParse(undefined);
    if (r.success && r.data !== undefined) defaults[key] = r.data;
  }
  return defaults;
}

/** The type-directed default merge strategy for a field, overridable via `.meta({ mergeStrategy })`. */
export function keyMergeStrategy(field: z.ZodType): MergeStrategy {
  const override = readMeta(field).mergeStrategy;
  if (override === 'replace' || override === 'deep-merge' || override === 'append') return override;
  return baseType(field) === 'object' ? 'deep-merge' : 'replace';
}

/** Zod wrapper types whose `innerType` is the value the setting holds. */
const WRAPPERS = new Set(['optional', 'nullable', 'default', 'prefault', 'catch', 'readonly', 'nonoptional', 'promise']);
/** Wrapper layers read before giving up (a `z.lazy` that returns a new `z.lazy` each time). */
const MAX_LAYERS = 256;

const defOf = (schema: z.ZodType): Record<string, unknown> => (schema as unknown as { _zod?: { def?: Record<string, unknown> } })._zod?.def ?? {};
const isSchema = (x: unknown): x is z.ZodType => typeof x === 'object' && x !== null && '_zod' in x;

/** The `z.lazy` schemas whose getter is known to answer. */
const answering = new WeakSet<z.ZodType>();

/** The schema a `z.lazy` returns, or `undefined` while its getter throws (it names a schema not made yet). */
function lazyInner(schema: z.ZodType): unknown {
  if (!answering.has(schema)) {
    try {
      // Zod reads the getter once and keeps what it got, even nothing: ask first, or a throw here would break the schema.
      (defOf(schema).getter as () => unknown)();
    } catch {
      return undefined;
    }
    answering.add(schema);
  }
  return (schema as unknown as { _zod: { innerType?: unknown } })._zod.innerType;
}

/** The schemas one wrapper layer holds: both sides of a pipe (`.pipe()`, `z.preprocess`), else at most one. */
function wrappedBy(schema: z.ZodType): unknown[] {
  const def = defOf(schema);
  if (def.type === 'pipe') return [def.in, def.out];
  if (def.type === 'lazy') return [lazyInner(schema)];
  return WRAPPERS.has(String(def.type)) ? [def.innerType] : [];
}

/** Every layer a `.meta()` could sit on, outermost first; `undefined` when they cannot all be read. */
function metaLayers(schema: z.ZodType): z.ZodType[] | undefined {
  const layers = new Set<z.ZodType>([schema]);
  for (const layer of layers) {
    for (const inner of wrappedBy(layer)) {
      if (!isSchema(inner) || layers.size >= MAX_LAYERS) return undefined;
      layers.add(inner); // the loop goes on to it
    }
  }
  return [...layers];
}

const STRICTNESS: Record<Sensitivity, number> = { public: 0, sensitive: 1, secret: 2 };

/** The stricter of two sensitivities. */
export const stricterSensitivity = (a: Sensitivity, b: Sensitivity): Sensitivity => (STRICTNESS[a] >= STRICTNESS[b] ? a : b);

/**
 * The sensitivity a schema's own `.meta()` declares (`{ secret: true }` or `{ sensitivity }`), the
 * strictest over every layer it could sit on, or `undefined` when none says. A meta under
 * `.readonly()`, `.catch()`, a pipe or the middle of a chain counts like one on the outside. A
 * schema whose layers cannot be read (a `z.lazy` whose getter throws) is `secret`.
 */
export function declaredSensitivity(field: z.ZodType): Sensitivity | undefined {
  const layers = metaLayers(field);
  if (!layers) return 'secret';
  let strictest: Sensitivity | undefined;
  for (const layer of layers) {
    const meta = readMeta(layer);
    const here = meta.secret === true ? 'secret' : meta.sensitivity;
    if (here === 'secret' || here === 'sensitive' || here === 'public') strictest = stricterSensitivity(here, strictest ?? here);
  }
  return strictest;
}

/** Different containers nested in one another before calling the setting secret (a schema that builds itself afresh at every turn has no bottom). */
const MAX_NESTING = 500;

/** Different schemas looked at before calling the setting secret (one that builds itself afresh and branches has too many to visit). */
const MAX_SCHEMAS = 20_000;

/**
 * What one search may do before calling the setting secret, in schemas read and names handled. The
 * bounds above are per chain, per schema and per key schema: records built afresh at every turn need
 * one that covers the whole search.
 */
const MAX_WORK = 1_000_000;
/** What reading one schema takes of it: a schema built for the occasion stays in memory, far larger than a name. */
const SCHEMA_WORK = 20;

/** What a key can be besides the names found: nothing, any text, or what a function makes of fixed names (not known without running it). */
type OtherKeys = 'none' | 'any' | 'computed';
interface KeyNames {
  names: ReadonlySet<string>;
  others: OtherKeys;
}

const OTHERS: readonly OtherKeys[] = ['none', 'any', 'computed'];
const moreOthers = (a: OtherKeys, b: OtherKeys): OtherKeys => (OTHERS.indexOf(a) >= OTHERS.indexOf(b) ? a : b);
/** Keys after a function: what it makes of free text alone is free text, what it makes of fixed names is not known. */
const rewritten = ({ names, others }: KeyNames): KeyNames => ({ names, others: others === 'any' && names.size === 0 ? 'any' : 'computed' });
/** Whether a schema may change the value it is given: a transform, a check that does (`.overwrite()`, `.toLowerCase()`), or one that can (`.check()`, `.superRefine()`; not `.refine()`). */
const rewrites = (def: Record<string, unknown>): boolean =>
  def.type === 'transform' ||
  ((def.checks ?? []) as { _zod?: { def?: { check?: string; type?: string } } }[]).some(({ _zod }) => _zod?.def?.check === 'overwrite' || (_zod?.def?.check === 'custom' && _zod.def.type !== 'custom'));

/** One search of a setting's schema: the work it has left, and the key schemas it has read. */
interface Search {
  work: number;
  keys: Map<z.ZodType, ReturnType<typeof readKeyNames>>;
}

/** Take `work` from what the search has left; `false` once it is all spent. */
const spend = (search: Search, work: number): boolean => (search.work -= work) >= 0;

/** {@link readKeyNames}, read once per search however many records and maps share the key schema. */
function keyNames(keyType: z.ZodType, search: Search): ReturnType<typeof readKeyNames> {
  if (!search.keys.has(keyType)) search.keys.set(keyType, readKeyNames(keyType, search));
  return search.keys.get(keyType);
}

/**
 * The names the key schema of a record or a map allows, as written in the data or as parsed, or
 * `undefined` when there is no end to them. A schema that cannot be read counts as free text here:
 * the search looks at the key schema too, and calls it secret. `listed`: the names are written out in
 * the schema (enums, literals, unions of them), not put together from its parts.
 */
function readKeyNames(keyType: z.ZodType, search: Search): (KeyNames & { listed: boolean }) | undefined {
  const done = new Map<z.ZodType, Partial<Record<OtherKeys, KeyNames>>>();
  let counted = 0; // schemas, and the names their definitions fix
  let endless = false;
  let listed = true;

  /** {@link walk}, paid for: whoever asked goes through the names, also those of a schema met before. */
  const visit = (schema: unknown, given: OtherKeys, depth: number): KeyNames => {
    const found = walk(schema, given, depth);
    if (spend(search, found.names.size + 1)) return found;
    endless = true;
    return { names: new Set(), others: 'computed' };
  };

  /** The keys `schema` lets through when `given` is what may reach it. */
  const walk = (schema: unknown, given: OtherKeys, depth: number): KeyNames => {
    if (!isSchema(schema)) return { names: new Set(), others: given };
    const known = done.get(schema) ?? {};
    if (known[given]) return known[given];
    if (endless || depth > MAX_NESTING || ++counted > MAX_SCHEMAS || !spend(search, SCHEMA_WORK)) {
      endless = true;
      return { names: new Set(), others: 'computed' };
    }
    done.set(schema, known);
    known[given] = { names: new Set(), others: 'computed' }; // for a schema met again inside itself
    const def = defOf(schema);
    if (COMPOSED.has(String(def.type))) listed = false;
    const keys = readKeys(schema, given, (inner, from = given) => visit(inner, from, depth + 1), search);
    if (!keys || keys.names.size > MAX_SCHEMAS) endless = true;
    if (!keys) return known[given];
    if (def.entries || def.values) counted += keys.names.size;
    const found = rewrites(def) ? rewritten(keys) : keys;
    return (known[given] = found);
  };

  const found = visit(keyType, 'any', 0);
  return endless ? undefined : { ...found, listed };
}

/** Key schemas whose names are put together, or belong to a part of the key only (a map's key can be a list or an object). */
const COMPOSED = new Set(['intersection', 'template_literal', 'boolean', 'success', 'void', 'nan', 'object', 'record', 'map', 'array', 'tuple', 'set']);

/** One step of {@link readKeyNames} (`undefined`: too many to list); `visit` reads an inner schema, given the same unless told otherwise. */
function readKeys(schema: z.ZodType, given: OtherKeys, visit: (inner: unknown, given?: OtherKeys) => KeyNames, search: Search): KeyNames | undefined {
  const def = defOf(schema);
  switch (def.type) {
    case 'union': {
      const options = (def.options as unknown[]).map((option) => visit(option));
      return { names: new Set(options.flatMap(({ names }) => [...names])), others: options.map(({ others }) => others).reduce(moreOthers, 'none') };
    }
    case 'intersection': {
      const [left, right] = [visit(def.left), visit(def.right)];
      const names = [...left.names, ...right.names].filter((name) => (left.names.has(name) || left.others !== 'none') && (right.names.has(name) || right.others !== 'none'));
      return { names: new Set(names), others: left.others === 'none' || right.others === 'none' ? 'none' : moreOthers(left.others, right.others) };
    }
    case 'pipe': {
      const before = visit(def.in);
      const { names, others } = def.transform ? rewritten(before) : before; // a codec has its function in between
      const after = visit(def.out, others);
      const fromNames = names.size > 0 && others === 'any' ? visit(def.out, 'none') : after; // free text hides what is made of the names next to it
      return { names: new Set([...names, ...after.names]), others: moreOthers(after.others, fromNames.others) };
    }
    case 'template_literal':
      return templateKeys(def.parts as unknown[], given, visit, search);
    case 'transform':
      return { names: new Set(), others: given };
    case 'boolean': // from here on, only a map has such keys
    case 'success':
      return { names: new Set(['true', 'false']), others: 'none' };
    case 'void':
    case 'nan':
      return { names: new Set([def.type === 'nan' ? 'NaN' : 'undefined']), others: 'none' };
    case 'object':
    case 'record':
    case 'map':
    case 'array':
    case 'tuple':
    case 'set': {
      const fields = schema instanceof z.ZodObject ? fieldsOf(schema as z.ZodObject<z.ZodRawShape>).map(([, field]) => field) : [];
      const parts = [...fields, def.catchall, def.element, def.items, def.rest, def.keyType, def.valueType].flat().filter(isSchema).map((part) => visit(part));
      return { names: new Set(parts.flatMap(({ names }) => [...names])), others: parts.map(({ others }) => others).reduce(moreOthers, 'none') };
    }
    case 'lazy':
      return visit(lazyInner(schema));
  }
  if (WRAPPERS.has(String(def.type))) {
    const inner = withFallback(def, visit(def.innerType));
    // a prefault goes through the inner schema: a function there is given a fixed value
    return def.type === 'prefault' ? { names: inner.names, others: moreOthers(inner.others, visit(def.innerType, 'none').others) } : inner;
  }
  const values = valuesOf(schema);
  return values ? { names: new Set(values.map(String)), others: 'none' } : { names: new Set(), others: given };
}

/** The keys of a wrapped schema, and the value a `.default()`, `.prefault()` or `.catch()` puts in place of one (a `.catch()` that looks at what it caught is a function of it). */
function withFallback(def: Record<string, unknown>, inner: KeyNames): KeyNames {
  if (def.type !== 'default' && def.type !== 'prefault' && def.type !== 'catch') return inner;
  const caught = def.catchValue as (() => unknown) | undefined;
  if (caught && caught.length > 0) return rewritten(inner);
  try {
    const value = caught ? caught() : def.defaultValue;
    return { names: new Set([...inner.names, String(value)]), others: inner.others };
  } catch {
    return rewritten(inner);
  }
}

/** Every text a template of fixed parts can be, or `undefined` when they are too many. A part that is free text is left out of it: `token_${string}` is judged as `token_`. */
function templateKeys(parts: unknown[], given: OtherKeys, visit: (part: unknown, given: OtherKeys) => KeyNames, search: Search): KeyNames | undefined {
  let texts = new Set(['']);
  let fixed = true;
  for (const part of parts) {
    let own = [String(part)];
    if (isSchema(part)) {
      const { names, others } = visit(part, 'any');
      const { pattern } = (part as unknown as { _zod: { pattern?: RegExp } })._zod;
      const empty = others !== 'none' || (pattern !== undefined && new RegExp(pattern).test('')); // `.optional()`
      own = [...new Set([...names, ...(empty ? [''] : [])])];
      if (others !== 'none') fixed = false;
    }
    if (texts.size * own.length > MAX_SCHEMAS || !spend(search, texts.size * own.length)) return undefined;
    texts = new Set([...texts].flatMap((text) => own.map((end) => text + end)));
  }
  return { names: texts, others: fixed ? 'none' : given };
}

/** The values a schema's own definition fixes, or `undefined`. */
function valuesOf(schema: z.ZodType): unknown[] | undefined {
  // `z.partialRecord` empties `_zod.values`: read the definition then
  const { entries, values } = defOf(schema) as { entries?: Record<string, unknown>; values?: Iterable<unknown> };
  const found = (schema as unknown as { _zod: { values?: Iterable<unknown> } })._zod.values ?? (entries ? Object.values(entries) : values);
  return found && [...found];
}

/** An object's fields. One that cannot be read (its getter names a schema not made yet) is `undefined`, and so is a shape that cannot. */
function fieldsOf(object: z.ZodObject<z.ZodRawShape>): [string | undefined, unknown][] {
  const attempt = <T>(read: () => T): T | undefined => {
    try {
      return read();
    } catch {
      return undefined;
    }
  };
  const shape = attempt(() => getObjectShape(object));
  return shape ? Object.keys(shape).map((key) => [key, attempt(() => shape[key])]) : [[undefined, undefined]];
}

/** Stands for a key that cannot be told: it is judged as a secret name. */
const UNTOLD_KEY = 'secret';

/** What a container holds: `[key, schema]` for an object's fields and the named keys of a record or a map, `[undefined, schema]` for the rest (elements, values, tuple items, options, both sides of an intersection, a catchall, a template's parts). */
function childrenOf(container: z.ZodType, search: Search): [string | undefined, unknown][] {
  const def = defOf(container);
  const keys = isSchema(def.keyType) ? keyNames(def.keyType, search) : { names: [], others: 'any' as const, listed: false };
  if (!keys) return [[undefined, undefined]]; // not to be read
  const names = [...keys.names, ...(keys.others === 'computed' ? [UNTOLD_KEY] : [])];
  const named = container instanceof z.ZodObject ? fieldsOf(container as z.ZodObject<z.ZodRawShape>) : names.map((key): [string, unknown] => [key, def.valueType]);
  // Under its listed names only; under any other kind of key also as if it had none, on the safe side.
  const anyKey = def.type === 'map' || !keys.listed || keys.others === 'any' || names.length === 0;
  const unnamed = [def.element, def.keyType, anyKey ? def.valueType : undefined, def.items, def.rest, def.options, def.left, def.right, def.catchall, def.parts].flat().filter(isSchema);
  return [...named, ...unnamed.map((child): [undefined, unknown] => [undefined, child])];
}

/** The last word of a dotted path. */
const lastWord = (path: string): string => normalizeKey(path).trim().split(' ').pop()!;

/**
 * Whether a (possibly nested) schema holds a secret: a declared one, or, with `byName`, a field with
 * a secret name. A nested name is judged by its dotted path from `path`, so `api` > `key` is what the
 * flat key `api.key` would be; a field that declares itself `public` is not judged by name, nor is
 * what it holds. What cannot be read counts as secret. The fail-safe basis for masking the whole value.
 */
function containsSecret(field: z.ZodType, path: string, byName: boolean): boolean {
  // Depth first, so a schema without a bottom is found out early, however wide it is. A secret name
  // spans two words at most and few words can begin one ({@link secretPrefix}), so a schema met again
  // under the same one holds nothing new, however many names lead to it. Only the first meeting counts
  // as nesting: a schema that refers to itself under many names is not a deep one.
  const stack: { node: unknown; at: string; byName: boolean; nesting: number }[] = [{ node: field, at: path, byName, nesting: 0 }];
  const seen = new Map<z.ZodType, Set<string>>();
  const search: Search = { work: MAX_WORK, keys: new Map() };
  // Schemas paid for when pushed: one built for the occasion is in memory from then on, read or not.
  const paid = new Set<unknown>();
  for (let next = stack.pop(); next; next = stack.pop()) {
    const { node, at, nesting } = next;
    if (!isSchema(node) || nesting > MAX_NESTING || seen.size > MAX_SCHEMAS) return true;
    const declared = declaredSensitivity(node);
    const judged = next.byName && declared !== 'public';
    if (declared === 'secret' || (judged && secretByName(at))) return true;
    const above = lastWord(at);
    const as = `${judged} ${secretPrefix(above)}`;
    for (const layer of metaLayers(node) ?? []) {
      const known = seen.get(layer);
      if (!spend(search, known || paid.has(layer) ? 1 : SCHEMA_WORK)) return true;
      const met = known ?? new Set<string>();
      if (met.has(as)) continue;
      seen.set(layer, met.add(as));
      const children = childrenOf(layer, search);
      for (const [key, child] of children) {
        const fresh = isSchema(child) && !seen.has(child) && !paid.has(child);
        if (!spend(search, fresh ? SCHEMA_WORK : 1)) return true;
        if (fresh) paid.add(child);
        stack.push({ node: child, at: key === undefined ? at : `${above}.${key}`, byName: judged, nesting: nesting + (met.size === 1 ? 1 : 0) });
      }
    }
  }
  return false;
}

/**
 * Classify a setting's sensitivity: what its `.meta()` declares ({@link declaredSensitivity}), else
 * its name. A container-valued setting that holds a secret is `secret` as a WHOLE, so
 * masking/redaction protects the nested value (an irreducible nested value cannot be masked
 * field-by-field): a declared secret inside always counts, a secret name inside only when the
 * setting declares nothing. `field` is optional so out-of-schema (ad-hoc) layer keys are still
 * name-classified rather than defaulting to `public`.
 */
export function classifySensitivity(key: string, field?: z.ZodType): Sensitivity {
  const declared = field && declaredSensitivity(field);
  if (declared === 'secret' || (!declared && secretByName(key))) return 'secret';
  if (field && containsSecret(field, key, !declared)) return 'secret';
  return declared ?? 'public';
}
