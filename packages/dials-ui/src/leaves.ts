/**
 * Describe the leaves of ONE object-valued setting, by path.
 *
 * `describeSettings` describes the top-level keys of a dials schema; a setting whose value is a
 * whole object comes back as one structured field. A host that owns one such setting per plugin
 * wants a control per leaf instead (a switch, a select, a slider), each knowing which path to
 * write. These three pure functions give that: unwrap the setting's schema to its object, walk it
 * with `describeSettings` and flatten nested objects by path, and read a leaf's value back from the
 * setting's effective object. Arrays and records stay one structured field. Pure, headless.
 */

import { z } from 'zod';
import { classifySensitivity, defineDials, readMeta } from '@zodal/dials-core';
import type { Sensitivity } from '@zodal/dials-core';
import { unwrapZodSchema } from '@zodal/core';
import { describeSettings } from './introspect.js';
import { widgetKindFor } from './widgets.js';
import type { SettingFieldConfig } from './types.js';

/** A leaf of an object-valued setting: its field config, plus where it lives. */
export interface LeafFieldConfig extends SettingFieldConfig {
  /** Dotted path from the setting's root, with the `prefix` first (`gadget.pads.size`). */
  path: string;
  /** The same path as its keys: use this when a key contains a dot. */
  segments: string[];
}

export interface DescribeLeavesOptions {
  /** Path of the setting itself, put in front of every leaf's path (`'gadget'` → `gadget.pads.size`). */
  prefix?: string | string[];
  /** Extra facet membership, as `describeSettings` takes it, keyed by the leaf's dotted path. */
  facets?: Record<string, string[]>;
}

/** Where a path starts or goes on: a dotted string, or the keys themselves. */
export type LeafPath = string | readonly string[];

const toSegments = (path: LeafPath | undefined): string[] =>
  path === undefined || path === '' ? [] : typeof path === 'string' ? path.split('.') : [...path];

/**
 * The object inside the usual wrappers (`.default()`, `.optional()`, `.nullable()`, `.prefault()`,
 * `.catch()`, `.readonly()`, `.pipe()`), or `null` when the schema is not an object.
 */
export function unwrapObjectSchema(schema: z.ZodType): z.ZodObject<z.ZodRawShape> | null {
  const chain = wrapperChain(schema);
  const last = chain[chain.length - 1]!;
  if (last instanceof z.ZodObject) return last as z.ZodObject<z.ZodRawShape>;
  // Not a wrapper this module knows: zodal's unwrap gets one more try.
  const fallback = unwrapZodSchema(last);
  return fallback !== last && fallback instanceof z.ZodObject ? (fallback as z.ZodObject<z.ZodRawShape>) : null;
}

/** The schema and each wrapper layer under it, outermost first, down to the first object or non-wrapper. */
function wrapperChain(schema: z.ZodType): z.ZodType[] {
  const chain: z.ZodType[] = [schema];
  let current: z.ZodType = schema;
  for (let depth = 0; depth < MAX_UNWRAP_DEPTH && !(current instanceof z.ZodObject); depth++) {
    const def = (current as unknown as { _zod?: { def?: { type?: string; innerType?: z.ZodType; in?: z.ZodType; out?: z.ZodType } } })._zod?.def;
    const next = def?.type === 'pipe' ? (def.in ?? def.out) : WRAPPERS.has(def?.type ?? '') ? def?.innerType : undefined;
    if (!next) break;
    chain.push(next);
    current = next;
  }
  return chain;
}

/** Zod wrapper types whose `innerType` is the value a form edits. */
const WRAPPERS = new Set(['optional', 'nullable', 'default', 'prefault', 'catch', 'readonly', 'nonoptional']);
const MAX_UNWRAP_DEPTH = 16;

/** The value at `path` in a setting's effective object, or `undefined` when any step is missing. */
export function valueAtPath(effective: unknown, path: LeafPath): unknown {
  let current: unknown = effective;
  for (const key of toSegments(path)) {
    if (current === null || typeof current !== 'object' || Array.isArray(current)) return undefined;
    if (!Object.hasOwn(current, key)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/** What a leaf takes from the groups above it (and from the setting itself). */
interface Inherited {
  sensitivity: Sensitivity;
  readOnly: boolean;
  advanced: boolean;
  /** The group or the setting may be absent, so a leaf under it is not required. */
  optional: boolean;
  facets: string[];
}

const RANK: Record<Sensitivity, number> = { public: 0, sensitive: 1, secret: 2 };
const stricter = (a: Sensitivity, b: Sensitivity): Sensitivity => (RANK[a] >= RANK[b] ? a : b);

/**
 * Every layer a `.meta()` could sit on: the wrappers, BOTH sides of a pipe (`.pipe()`, `z.preprocess`) and
 * what a `z.lazy` returns. Fail-safe for secrecy, so a secret meta on the output side is seen too.
 */
function metaLayers(schema: z.ZodType): z.ZodType[] {
  const seen = new Set<z.ZodType>();
  const visit = (node: z.ZodType | undefined, depth: number): void => {
    if (!node || seen.has(node) || depth > MAX_UNWRAP_DEPTH) return;
    seen.add(node);
    const def = (node as unknown as { _zod?: { def?: { type?: string; innerType?: z.ZodType; in?: z.ZodType; out?: z.ZodType; getter?: () => z.ZodType } } })._zod?.def;
    if (!def) return;
    if (def.type === 'pipe') {
      visit(def.in, depth + 1);
      visit(def.out, depth + 1);
    } else if (def.type === 'lazy' && typeof def.getter === 'function') {
      visit(def.getter(), depth + 1);
    } else if (WRAPPERS.has(def.type ?? '')) visit(def.innerType, depth + 1);
  };
  visit(schema, 0);
  return [...seen];
}

/** A node's own sensitivity: the strictest `.meta()` override on any wrapper layer (`.readonly()`, `.catch()`,
 *  `.pipe()` ... hide an inner meta from `readMeta`), else its name (`key` is the whole dotted path, so
 *  `api` > `key` is `api.key`, as the host judges a flat key). Not by what it holds: a `host` next to an
 *  `apiKey` stays public, the leaf is classified on its own. */
function ownSensitivity(key: string, schema: z.ZodType): Sensitivity {
  let explicit: Sensitivity | undefined;
  for (const layer of metaLayers(schema)) {
    const meta = readMeta(layer);
    const here: Sensitivity | undefined =
      meta.secret === true || meta.sensitivity === 'secret' ? 'secret' : meta.sensitivity === 'sensitive' ? 'sensitive' : meta.sensitivity === 'public' ? 'public' : undefined;
    if (here !== undefined) explicit = explicit === undefined ? here : stricter(explicit, here);
  }
  return explicit ?? classifySensitivity(key);
}

const metaFacets = (meta: Record<string, unknown>): string[] => (Array.isArray(meta.facets) ? meta.facets.map((f) => String(f)) : []);
const unique = (values: string[]): string[] => [...new Set(values)];

/**
 * `describeSettings` walked to the leaves of one object-valued setting. Nested objects are
 * flattened by path; arrays, records and anything else stay one field (`isStructured`), and so does
 * an object that contains itself. A hidden leaf, or a hidden group with everything in it, is left
 * out; a leaf is read-only, advanced, secret, not required and in the facets of the groups and the
 * setting above it. Returns `[]` when the schema is not an object (render it as one field). A leaf's
 * default is the one the setting declares for it (`.default({ pads: { size: 3 } })` on the object)
 * when the leaf accepts it, else the leaf's own.
 *
 * Paths are dotted: a key that contains a dot is ambiguous in `path`, so use `segments`. A secret
 * is judged by what the host would judge: the whole dotted `prefix` as a key, and each group's name
 * and `.meta()` (inside a setting, `dials-core` lets a secret-looking name beat a `public` meta; here
 * the meta wins, as it does for a top-level setting).
 */
export function describeLeaves(schema: z.ZodType, options: DescribeLeavesOptions = {}): LeafFieldConfig[] {
  const root = unwrapObjectSchema(schema);
  if (!root) return [];
  const base = toSegments(options.prefix);
  const meta = readMeta(schema);
  if (meta.hidden === true) return [];
  const declared = schema.safeParse(undefined);
  const inherited: Inherited = {
    // the whole dotted key, as the host classifies it (`secrets.gadget`, `api.key`)
    sensitivity: ownSensitivity(base.join('.'), schema),
    readOnly: meta.readOnly === true || meta.editable === false,
    advanced: meta.advanced === true || metaFacets(meta).includes('advanced'),
    optional: declared.success,
    facets: unique([...metaFacets(meta), ...(options.facets && Object.hasOwn(options.facets, base.join('.')) ? options.facets[base.join('.')]! : [])]),
  };
  return walk(root, base, declared.success ? declared.data : undefined, options.facets, inherited, new Set(), { depth: base.length, groups: 0 });
}

function walk(
  object: z.ZodObject<z.ZodRawShape>,
  base: string[],
  declared: unknown,
  facets: Record<string, string[]> | undefined,
  inherited: Inherited,
  path: Set<z.ZodObject<z.ZodRawShape>>,
  budget: { depth: number; groups: number },
): LeafFieldConfig[] {
  const dials = defineDials(object);
  const shape = (object as unknown as { _zod: { def: { shape: Record<string, z.ZodType> } } })._zod.def.shape;
  const facetsAt = (segments: string[]): string[] => {
    const key = segments.join('.');
    return facets && Object.hasOwn(facets, key) ? facets[key]! : [];
  };
  const level = describeSettings(dials, {
    facets: facets && Object.fromEntries(Object.keys(shape).map((key) => [key, facetsAt([...base, key])])),
  });
  const here = new Set(path).add(object);
  const leaves: LeafFieldConfig[] = [];
  for (const field of level) {
    if (field.hidden) continue;
    const segments = [...base, field.key];
    const own = shape[field.key]!;
    const nested = unwrapObjectSchema(own);
    const declaredHere = Object.hasOwn(Object(declared), field.key) ? valueAtPath(declared, [field.key]) : undefined;
    const group: Inherited = {
      sensitivity: stricter(inherited.sensitivity, ownSensitivity(segments.join('.'), own)),
      readOnly: inherited.readOnly || field.readOnly,
      advanced: inherited.advanced || field.advanced,
      optional: inherited.optional || own.safeParse(undefined).success,
      facets: unique([...inherited.facets, ...field.facets]),
    };
    if (nested && !here.has(nested) && segments.length - budget.depth < MAX_DEPTH && budget.groups < MAX_GROUPS) {
      budget.groups++;
      const own0 = own.safeParse(undefined);
      leaves.push(...walk(nested, segments, declaredHere ?? (own0.success ? own0.data : undefined), facets, group, here, budget));
      continue;
    }
    // a leaf: it takes the stricter sensitivity, and the groups' read-only, advanced, facets and optionality
    const sensitivity = stricter(stricter(field.sensitivity, inherited.sensitivity), ownSensitivity(segments.join('.'), own));
    const accepted = declaredHere !== undefined && own.safeParse(declaredHere).success;
    let leaf: SettingFieldConfig = {
      ...field,
      sensitivity,
      readOnly: field.readOnly || inherited.readOnly,
      advanced: field.advanced || inherited.advanced,
      facets: unique([...inherited.facets, ...field.facets]),
      required: field.required && !inherited.optional && !accepted,
      ...(accepted ? { defaultValue: declaredHere } : {}),
    };
    if (sensitivity !== field.sensitivity && sensitivity === 'secret') {
      leaf = { ...leaf, widget: 'secret', defaultValue: undefined };
    } else if (sensitivity !== field.sensitivity) {
      leaf = { ...leaf, widget: widgetKindFor({ zodType: field.zodType, sensitivity, bounds: field.bounds, enumValues: field.enumValues, metaWidget: readMeta(own).editWidget }) };
    }
    // a group cut off by the budget stays one structured field: its default may hold a secret nested inside, so drop it
    if (nested) leaf = { ...leaf, defaultValue: undefined };
    if (sensitivity === 'secret') leaf = { ...leaf, defaultValue: undefined }; // never a secret's plaintext
    leaves.push({ ...leaf, path: segments.join('.'), segments });
  }
  return leaves;
}

/** Groups nested deeper than this, or more groups walked than this, stop as one structured field (a schema built afresh on every access). */
const MAX_DEPTH = 16;
const MAX_GROUPS = 32;
