/** What the command line helper gives to a store, and says of a secret (#86; all values are invented). */
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { UNSET, defineDials } from '@zodal/dials-core';
import { runCli } from '../src/index.js';

const dials = defineDials(
  z.object({
    size: z.number().default(14),
    pin: z.number().optional().meta({ secret: true }),
    login: z.object({ user: z.string(), password: z.string() }).optional(),
    apiToken: z.enum(['one', 'two']).optional(),
  }),
);

describe('unset', () => {
  it('says to the store that the key goes, and the setting has its default again', () => {
    const before = { size: 20, pin: 1 };
    const { output, layer } = runCli(['unset', 'size'], { dials, layer: before });
    expect([output, layer]).toEqual(['unset size', { size: UNSET, pin: 1 }]);
    expect(before.size).toBe(20);
    expect(runCli(['get', 'size'], { dials, layer }).output).toBe('size = 14\t(default)');
    const team = { scope: 'team', layer: { size: 'UNSET' as never } }; // a value that reads so is one
    expect(runCli(['get', 'size'], { dials, stack: [team], layer: { size: 20 } }).output).toBe('size = 20\t(user) [shadows team, default]');
    expect(runCli(['list', '--modified'], { dials, layer }).output).not.toContain('size');
  });
});

describe('a refused set', () => {
  it('of a secret names the key only', () => {
    const refused: [string, string][] = [['pin', '12a4'], ['login', 'hunter2'], ['login', '{"user":"u","password":"hunter2"'], ['login', '{"user":"hunter2"}'], ['apiToken', 'three']];
    for (const [key, value] of refused) {
      const layer = {};
      const result = runCli(['set', key, value], { dials, layer });
      expect(result).toEqual({ output: `invalid value for ${key}`, layer });
      expect(result.layer).toBe(layer);
    }
  });
  it('of another says why', () => {
    expect(runCli(['set', 'size', 'big'], { dials, layer: {} }).output).toBe('invalid value for size: "big" is not a number');
  });
});
