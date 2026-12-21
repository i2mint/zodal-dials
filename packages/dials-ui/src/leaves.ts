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
import { defineDials } from '@zodal/dials-core';
import { unwrapZodSchema } from '@zodal/core';
import { describeSettings } from './introspect.js';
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
  let current: z.ZodType = schema;
  for (let depth = 0; depth < MAX_UNWRAP_DEPTH; depth++) {
    if (current instanceof z.ZodObject) return current as z.ZodObject<z.ZodRawShape>;
    const def = (current as unknown as { _zod?: { def?: { type?: string; innerType?: z.ZodType; in?: z.ZodType; out?: z.ZodType } } })._zod?.def;
    const next = def?.type === 'pipe' ? (def.in ?? def.out) : WRAPPERS.has(def?.type ?? '') ? def?.innerType : undefined;
    if (!next) {
      // Not a wrapper this module knows: let zodal's unwrap try (a union with one real member, say).
      const fallback = unwrapZodSchema(current);
      return fallback !== current && fallback instanceof z.ZodObject ? (fallback as z.ZodObject<z.ZodRawShape>) : null;
    }
    current = next;
  }
  return null;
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

/**
 * `describeSettings` walked to the leaves of one object-valued setting. Nested objects are
 * flattened by path; arrays, records and anything else stay one field (`isStructured`). A hidden
 * leaf, or a hidden group with everything in it, is left out. Returns `[]` when the schema is not
 * an object. A leaf's default is the one the setting declares for it (`.default({ pads: { size: 3 } })`
 * on the object), else the leaf's own.
 */
export function describeLeaves(schema: z.ZodType, options: DescribeLeavesOptions = {}): LeafFieldConfig[] {
  const root = unwrapObjectSchema(schema);
  if (!root) return [];
  const declared = schema.safeParse(undefined);
  return walk(root, toSegments(options.prefix), declared.success ? declared.data : undefined, options.facets);
}

function walk(
  object: z.ZodObject<z.ZodRawShape>,
  base: string[],
  declared: unknown,
  facets: Record<string, string[]> | undefined,
): LeafFieldConfig[] {
  const dials = defineDials(object);
  const shape = (object as unknown as { _zod: { def: { shape: Record<string, z.ZodType> } } })._zod.def.shape;
  const level = describeSettings(dials, {
    facets: facets && Object.fromEntries(Object.keys(shape).map((key) => [key, facets[[...base, key].join('.')] ?? []])),
  });
  const leaves: LeafFieldConfig[] = [];
  for (const field of level) {
    if (field.hidden) continue;
    const segments = [...base, field.key];
    const own = shape[field.key];
    const nested = own ? unwrapObjectSchema(own) : null;
    const declaredHere = valueAtPath(declared, [field.key]);
    if (nested) {
      const here = own!.safeParse(undefined);
      leaves.push(...walk(nested, segments, declaredHere ?? (here.success ? here.data : undefined), facets));
      continue;
    }
    const withDefault = field.sensitivity === 'secret' || declaredHere === undefined ? field : { ...field, defaultValue: declaredHere, required: false };
    leaves.push({ ...withDefault, path: segments.join('.'), segments });
  }
  return leaves;
}
