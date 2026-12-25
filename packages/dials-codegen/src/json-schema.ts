/**
 * Emit a JSON Schema for a settings surface — point a settings file's `$schema` at it and any editor
 * gives autocomplete + validation (the VS Code `settings.json` experience). The schema describes the
 * FLAT dotted keyspace; `required` is dropped by default (a settings file is a sparse override, every
 * key optional). Of a secret setting it carries the structure only, at every depth: types, field names, titles and
 * descriptions, and which fields are required. It accepts what the setting accepts, and more. A secret setting with an id
 * of its own (`.meta({ id })`), or one that holds itself, is described as anything. With a secret among the settings, notes
 * on the settings as a whole (`examples`, a keyword of your own) are left out too.
 */

import { z } from 'zod';
import type { DialsDefinition } from '@zodal/dials-core';
import { describeForCodegen } from './introspect.js';

export interface ToJsonSchemaOptions {
  $id?: string;
  title?: string;
  /** Allow keys not in the schema. Default: false (flags typos in a settings file). */
  additionalProperties?: boolean;
  /** Keep `required` (default: false — settings overrides are all optional). */
  keepRequired?: boolean;
}

function fallbackSchema<T extends z.ZodObject<z.ZodRawShape>>(dials: DialsDefinition<T>): Record<string, unknown> {
  const properties: Record<string, Record<string, unknown>> = {};
  for (const field of describeForCodegen(dials)) {
    const prop: Record<string, unknown> = {};
    if (field.type === 'number' || field.type === 'boolean') prop.type = field.type;
    else if (field.type === 'enum') {
      prop.type = 'string';
      if (field.enumValues) prop.enum = field.enumValues;
    } else if (field.type === 'array') prop.type = 'array';
    else if (field.type === 'object') prop.type = 'object';
    else prop.type = 'string';
    if (field.default !== undefined) prop.default = field.default;
    if (field.description) prop.description = field.description;
    properties[field.key] = prop;
  }
  return { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties };
}

type Node = Record<string, unknown>;
const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && !Array.isArray(value);
const mapValues = (node: Node, change: (value: unknown) => unknown): Node =>
  Object.fromEntries(Object.entries(node).map(([key, value]) => [key, change(value)]));

/** The keywords that are copied: none holds a value, or a rule that tells one (`pattern`, `minimum`). */
const PLAIN_KEYWORDS = ['type', 'title', 'description', 'secret', 'sensitivity'];
/** The keywords that hold one schema. */
const NESTED_KEYWORDS = ['items', 'additionalProperties'];
/** The keywords that hold a list of them. */
const LIST_KEYWORDS = ['prefixItems', 'anyOf', 'allOf'];
/** What is copied of the settings as a whole, when one of them is secret. */
const ROOT_KEYWORDS = ['$schema', '$id', '$defs', 'type', 'title', 'description', 'properties', 'required', 'additionalProperties', 'allowComments', 'allowTrailingCommas'];
/** The keywords that hold data: what looks like a `$ref` there is none. */
const DATA_KEYWORDS = ['default', 'const', 'enum', 'examples'];

/**
 * The structure of a schema: what it allows is named here, so a keyword that is not (`default`, `const`, `enum`, `examples`,
 * a note of `.meta()`) is left out. A `$ref` too: that part is then described as anything.
 */
function structureOf(schema: unknown): unknown {
  if (!isNode(schema)) return typeof schema === 'boolean' ? schema : {};
  const out: Node = {};
  for (const key of PLAIN_KEYWORDS) if (key in schema) out[key] = schema[key];
  for (const key of NESTED_KEYWORDS) if (key in schema) out[key] = structureOf(schema[key]);
  for (const key of LIST_KEYWORDS) if (Array.isArray(schema[key])) out[key] = (schema[key] as unknown[]).map(structureOf);
  // Without their values two options may be alike: "exactly one" would refuse what fits both.
  if (Array.isArray(schema.oneOf)) out.anyOf = schema.oneOf.map(structureOf);
  // Its patterns are left out, and what they allow is not to be refused.
  if (isNode(schema.patternProperties)) delete out.additionalProperties;
  const { properties, required } = schema;
  if (isNode(properties)) {
    out.properties = mapValues(properties, structureOf);
    if (Array.isArray(required)) out.required = required.filter((name) => Object.hasOwn(properties, name as string));
  }
  return out;
}

const DEFINITIONS = '#/$defs/';

/** Drop the shared definitions that nothing outside them refers to any more. */
function pruneDefinitions(schema: Node): void {
  const { $defs, ...rest } = schema;
  if (!isNode($defs)) return;
  const used = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!isNode(value)) return;
    const name = typeof value.$ref === 'string' && value.$ref.startsWith(DEFINITIONS) ? value.$ref.slice(DEFINITIONS.length) : undefined;
    if (name !== undefined && !used.has(name)) {
      used.add(name);
      visit($defs[name]);
    }
    for (const [keyword, part] of Object.entries(value)) {
      if (['properties', 'patternProperties'].includes(keyword) && isNode(part)) Object.values(part).forEach(visit); // named as they like, also `default`
      else if (!DATA_KEYWORDS.includes(keyword)) visit(part);
    }
  };
  visit(rest);
  schema.$defs = Object.fromEntries(Object.entries($defs).filter(([name]) => used.has(name)));
  if (used.size === 0) delete schema.$defs;
}

/** Build a JSON Schema describing the settings (for editor autocomplete/validation). */
export function toJsonSchema<T extends z.ZodObject<z.ZodRawShape>>(
  dials: DialsDefinition<T>,
  options: ToJsonSchemaOptions = {},
): Record<string, unknown> {
  let schema: Record<string, unknown>;
  try {
    // z.toJSONSchema throws on unrepresentable types — fall back to a hand-built schema.
    schema = z.toJSONSchema(dials.schema) as Record<string, unknown>;
  } catch {
    schema = fallbackSchema(dials);
  }

  // Settings with an id, derived from (`.describe()`, `.refine()`), are a reference to their definition: put it in place.
  while (!schema.properties && typeof schema.$ref === 'string' && isNode(schema.$defs)) {
    const { $ref, ...rest } = schema;
    schema = { ...(rest.$defs as Record<string, Node>)[($ref as string).slice(DEFINITIONS.length)], ...rest };
  }

  if (!options.keepRequired) delete schema.required;
  schema.additionalProperties = options.additionalProperties ?? false;
  if (options.$id) schema.$id = options.$id;
  if (options.title) schema.title = options.title;

  if (schema.properties) {
    // A copy: a definition may share them.
    const properties = { ...(schema.properties as Record<string, Node>) };
    schema.properties = properties;
    const secrets = Object.keys(properties).filter((key) => dials.sensitivityFor(key) === 'secret');
    for (const key of secrets) properties[key] = structureOf(properties[key]) as Node;
    if (secrets.length > 0) {
      // A note on the settings as a whole (from `.meta()` on the schema) may hold values of all of them.
      if (isNode(schema.patternProperties)) schema.additionalProperties = true;
      for (const keyword of Object.keys(schema)) if (!ROOT_KEYWORDS.includes(keyword)) delete schema[keyword];
      pruneDefinitions(schema);
    }
    // Allow the conventional `"$schema": "…"` pointer the settings file carries, so the schema does
    // not reject the very file it is meant to validate under `additionalProperties: false`.
    if (schema.additionalProperties === false && !properties['$schema']) {
      properties['$schema'] = { type: 'string' };
    }
  }
  return schema;
}
