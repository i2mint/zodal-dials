/**
 * A resolution plan: what `resolve` needs from a dials definition, as plain JSON, so a cascade
 * can be resolved where zod is not loaded (zodal-dials#44).
 *
 * Classic zod is ~92 kB gzip; an app whose main path must stay light can compute the plan at
 * build time (or on the server) with `toResolvePlan(dials)` and ship only `resolvePlan` from
 * `@zodal/dials-core/cascade`, which imports no zod and no `@zodal/core`. Values are not
 * validated on this path: use it for layers that were validated when written.
 */

import type { EffectiveResult, MergeStrategy, ScopedLayer, Sensitivity, SettingKey } from './model.js';
import { resolve } from './cascade.js';
import { maskEffectiveResult } from './secrets.js';
import { secretByName } from './names.js';

/** What a resolution needs from a dials definition, as JSON. */
export interface ResolvePlan {
  /** The schema defaults (the lowest scope). */
  defaults: Record<SettingKey, unknown>;
  /** Merge strategy per key (absent: `'replace'`). */
  mergeStrategies: Record<SettingKey, MergeStrategy>;
  /** Sensitivity per key, where it is not `'public'` or the name says otherwise (absent: classified by name, as `defineDials` does for ad-hoc keys). */
  sensitivities: Record<SettingKey, Sensitivity>;
}

export interface ResolvePlanOptions {
  /** Prepend the plan's defaults as the lowest scope. Default: true. */
  includeDefaults?: boolean;
  /** Replace secret effective values with a masked `SecretRef`. Default: false. */
  maskSecrets?: boolean;
}

/** What a key that the plan does not list is taken for. */
const sensitivityByName = (key: SettingKey): Sensitivity => (secretByName(key) ? 'secret' : 'public');

/** What a plan says of a key, and nothing for one that has the name of an object's own method (`constructor`). */
const own = <T>(record: Record<SettingKey, T>, key: SettingKey): T | undefined => (Object.hasOwn(record, key) ? record[key] : undefined);

/**
 * Resolve a stack with a plan: the same result as `dials.resolve(stack, options)`, without zod. But for a default that JSON
 * does not hold: a plan has a date as its text, and an infinite number as `null`.
 */
export function resolvePlan(plan: ResolvePlan, stack: ScopedLayer[], options: ResolvePlanOptions = {}): EffectiveResult {
  const full = options.includeDefaults === false ? stack : [{ scope: 'default', layer: plan.defaults }, ...stack];
  const result = resolve(full, { strategyFor: (key) => own(plan.mergeStrategies, key) ?? 'replace' });
  return options.maskSecrets ? maskEffectiveResult(result, (key) => own(plan.sensitivities, key) ?? sensitivityByName(key)) : result;
}

/** The plan of a dials definition (JSON-serializable; compute it where zod is loaded). */
export function toResolvePlan(dials: {
  keys: SettingKey[];
  defaults: Record<SettingKey, unknown>;
  mergeStrategyFor(key: SettingKey): MergeStrategy;
  sensitivityFor(key: SettingKey): Sensitivity;
}): ResolvePlan {
  const mergeStrategies: [SettingKey, MergeStrategy][] = [];
  const sensitivities: [SettingKey, Sensitivity][] = [];
  for (const key of dials.keys) {
    const m = dials.mergeStrategyFor(key);
    if (m !== 'replace') mergeStrategies.push([key, m]);
    const sv = dials.sensitivityFor(key);
    // Also a secret that the name tells: a saved plan may be read by a version with other rules for names.
    if (sv !== 'public' || secretByName(key)) sensitivities.push([key, sv]);
  }
  return {
    defaults: JSON.parse(JSON.stringify(dials.defaults)),
    // From entries: a setting may be named `__proto__`. And with a prototype: a server component hands on only plain objects.
    mergeStrategies: Object.fromEntries(mergeStrategies),
    sensitivities: Object.fromEntries(sensitivities),
  };
}
