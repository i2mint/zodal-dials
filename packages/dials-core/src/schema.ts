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
import { secretByName } from './names.js';

/** Get the field map of a Zod object schema. Prefers `_zod.def.shape` (the workspace Zod-v4 rule),
 *  falling back to the public `.shape`. */
export function getObjectShape(schema: z.ZodObject<z.ZodRawShape>): Record<string, z.ZodType> {
  const anySchema = schema as unknown as {
    shape?: Record<string, z.ZodType>;
    _zod?: { def?: { shape?: Record<string, z.ZodType> } };
  };
  return anySchema._zod?.def?.shape ?? anySchema.shape ?? {};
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
const MAX_WRAPPER_DEPTH = 16;

const defOf = (schema: z.ZodType): Record<string, unknown> => (schema as unknown as { _zod?: { def?: Record<string, unknown> } })._zod?.def ?? {};
const isSchema = (x: unknown): x is z.ZodType => typeof x === 'object' && x !== null && '_zod' in x;

/**
 * Every layer a `.meta()` could sit on, outermost first: the schema, each wrapper under it, BOTH
 * sides of a pipe (`.pipe()`, `z.preprocess`) and what a `z.lazy` returns.
 */
function metaLayers(schema: z.ZodType): z.ZodType[] {
  const seen = new Set<z.ZodType>();
  const visit = (node: unknown, depth: number): void => {
    if (!isSchema(node) || seen.has(node) || depth > MAX_WRAPPER_DEPTH) return;
    seen.add(node);
    const def = defOf(node);
    if (def.type === 'pipe') {
      visit(def.in, depth + 1);
      visit(def.out, depth + 1);
    } else if (def.type === 'lazy') {
      visit((node as unknown as { _zod: { innerType?: unknown } })._zod.innerType, depth + 1); // the getter's schema, cached by zod
    } else if (WRAPPERS.has(String(def.type))) visit(def.innerType, depth + 1);
  };
  visit(schema, 0);
  return [...seen];
}

const STRICTNESS: Record<Sensitivity, number> = { public: 0, sensitive: 1, secret: 2 };

/**
 * The sensitivity a schema's own `.meta()` declares (`{ secret: true }` or `{ sensitivity }`), the
 * strictest over every layer it could sit on, or `undefined` when none says. A meta under
 * `.readonly()`, `.catch()`, a pipe or the middle of a chain counts like one on the outside.
 */
export function declaredSensitivity(field: z.ZodType): Sensitivity | undefined {
  let strictest: Sensitivity | undefined;
  for (const layer of metaLayers(field)) {
    const meta = readMeta(layer);
    const here = meta.secret === true ? 'secret' : meta.sensitivity;
    if (here !== 'secret' && here !== 'sensitive' && here !== 'public') continue;
    if (strictest === undefined || STRICTNESS[here] > STRICTNESS[strictest]) strictest = here;
  }
  return strictest;
}

/** Maximum nesting depth searched for a nested secret (settings schemas are rarely deeper). */
const MAX_SECRET_DEPTH = 8;
/** Schemas looked at before giving up and calling the setting secret (a `z.lazy` that builds a new schema each time). */
const MAX_SECRET_VISITS = 4_000;

/** The schemas directly inside a container (array, set, map, record, tuple, union, intersection), an
 *  object's catchall included. An object's fields are handled separately: their KEY names count. */
function childSchemas(container: z.ZodType): z.ZodType[] {
  const def = defOf(container);
  return [def.element, def.keyType, def.valueType, def.items, def.rest, def.options, def.left, def.right, def.catchall].flat().filter(isSchema);
}

/**
 * True if a (possibly nested) schema declares a secret: by `.meta`, by a secret name, or recursively
 * inside an object/array/record/tuple/union/intersection. `path` is the dotted name so far, so a
 * name split over two levels (`api` > `key`) is judged as the flat key `api.key` would be.
 * Fail-safe basis for whole-value masking.
 */
function containsSecret(field: z.ZodType, path: string): boolean {
  // A schema met again under the same last key can hold nothing new (a secret name spans two words at most).
  const seen = new Map<z.ZodType, Set<string>>();
  let visits = 0;
  const search = (node: z.ZodType, at: string, depth: number): boolean => {
    if (depth > MAX_SECRET_DEPTH) return false;
    if (++visits > MAX_SECRET_VISITS) return true;
    if (declaredSensitivity(node) === 'secret') return true;
    for (const layer of metaLayers(node)) {
      const last = at.slice(at.lastIndexOf('.') + 1);
      const names = seen.get(layer) ?? new Set();
      if (names.has(last)) continue;
      seen.set(layer, names.add(last));
      if (layer instanceof z.ZodObject) {
        for (const [key, sub] of Object.entries(getObjectShape(layer))) {
          const name = `${at}.${key}`;
          if (secretByName(name) || search(sub, name, depth + 1)) return true;
        }
      }
      if (childSchemas(layer).some((child) => search(child, at, depth + 1))) return true;
    }
    return false;
  };
  return search(field, path, 0);
}

/**
 * Classify a setting's sensitivity: what its `.meta()` declares first ({@link declaredSensitivity}),
 * then field-name heuristics, then — for a container-valued setting — a fail-safe recursion: if any
 * nested field is secret, the WHOLE setting is classified `secret`, so masking/redaction protects
 * the nested value (an irreducible nested value cannot be masked field-by-field). `field` is optional
 * so out-of-schema (ad-hoc) layer keys are still name-classified rather than defaulting to `public`.
 */
export function classifySensitivity(key: string, field?: z.ZodType): Sensitivity {
  const declared = field && declaredSensitivity(field);
  if (declared) return declared;
  if (secretByName(key)) return 'secret';
  return field && containsSecret(field, key) ? 'secret' : 'public';
}
