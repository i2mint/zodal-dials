import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname, resolve as resolvePath } from 'node:path';
import { z } from 'zod';
import { defineDials, toResolvePlan, resolvePlan, UNSET } from '../src/index.js';

const dials = defineDials(
  z.object({
    size: z.number().default(10),
    tags: z.array(z.string()).default(['a']).meta({ mergeStrategy: 'append' }),
    theme: z.object({ fg: z.string(), bg: z.string() }).default({ fg: 'k', bg: 'w' }),
    apiKey: z.string().default(''),
  }),
);

const stack = [
  { scope: 'project', layer: { size: 20, tags: ['b'], theme: { fg: 'r' } } },
  { scope: 'user', layer: { size: UNSET, apiKey: 'sk-1', service_token: 't' } },
];

describe('resolvePlan (zodal-dials#44)', () => {
  it('matches dials.resolve, with and without masking', () => {
    const plan = JSON.parse(JSON.stringify(toResolvePlan(dials)));
    expect(resolvePlan(plan, stack as any)).toEqual(dials.resolve(stack as any));
    expect(resolvePlan(plan, stack as any, { maskSecrets: true })).toEqual(dials.resolve(stack as any, { maskSecrets: true }));
    expect(resolvePlan(plan, stack as any, { includeDefaults: false })).toEqual(dials.resolve(stack as any, { includeDefaults: false }));
  });
  it('gives the value of a setting that is declared public under a name that says otherwise', () => {
    const named = defineDials(
      z.object({
        maxTokens: z.number().default(4096).meta({ sensitivity: 'public' }),
        apiKey: z.string().default(''),
        size: z.number().default(1),
        note: z.string().default('').meta({ secret: true }),
      }),
    );
    const plan = JSON.parse(JSON.stringify(toResolvePlan(named)));
    expect(plan.sensitivities).toEqual({ maxTokens: 'public', apiKey: 'secret', note: 'secret' });
    const layers = [{ scope: 'user', layer: { maxTokens: 512, apiKey: 'k', note: 'n' } }];
    const result = resolvePlan(plan, layers, { maskSecrets: true });
    expect(result.effective.maxTokens).toBe(512);
    expect(result).toEqual(named.resolve(layers, { maskSecrets: true }));
  });
  it('takes a key named as a method of every object for one that it does not list', () => {
    const plan = JSON.parse(JSON.stringify(toResolvePlan(dials)));
    const layers = [{ scope: 'user', layer: { constructor: 1, toString: 'x', valueOf: ['a'] } }] as never;
    const result = resolvePlan(plan, layers, { maskSecrets: true });
    expect(result.effective.toString).toBe('x');
    expect(result).toEqual(dials.resolve(layers, { maskSecrets: true }));
  });
  it('masks a secret setting whatever its name is', () => {
    const odd = defineDials(z.object({ ['__proto__']: z.string().optional().meta({ secret: true }) }));
    const plan = toResolvePlan(odd);
    for (const part of Object.values(plan)) expect(Object.getPrototypeOf(part)).toBe(Object.prototype);
    const layers = ['invented 1', 'invented 2'].map((value, i) => ({ scope: `s${i}`, layer: JSON.parse(`{ "__proto__": "${value}" }`) }));
    expect(JSON.stringify(resolvePlan(JSON.parse(JSON.stringify(plan)), layers, { maskSecrets: true }))).not.toContain('invented');
    expect(JSON.stringify(resolvePlan(plan, layers, { maskSecrets: true }))).not.toContain('invented');
  });
  it('the cascade entry imports neither zod nor @zodal/core', () => {
    const seen = new Set<string>();
    const walk = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const src = readFileSync(file, 'utf8');
      for (const m of src.matchAll(/^(?:import|export)\s(?!type\b)[^'"]*from\s+['"]([^'"]+)['"]/gm)) {
        const spec = m[1]!;
        expect(spec, `${file} imports ${spec}`).toMatch(/^\./);
        walk(resolvePath(dirname(file), spec.replace(/\.js$/, '.ts')));
      }
    };
    walk(join(__dirname, '../src/cascade-entry.ts'));
    expect(seen.size).toBeGreaterThan(3);
  });
});
