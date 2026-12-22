import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const dist = (file: string) => resolve(__dirname, '../dist', file);
const load = createRequire(import.meta.url);

// The built CJS entries are separate files: what one keeps about a result, the other must find.
// Runs where the package is built (turbo builds before it tests).
describe.skipIf(!existsSync(dist('cascade.cjs')))('the built CommonJS entries', () => {
  it('settle a secret conflict made through one entry with the functions of the other', () => {
    const { combine } = load(dist('cascade.cjs'));
    const { resolveConflicts } = load(dist('index.cjs'));
    const both = combine({ apiKey: 'A' }, { apiKey: 'B' }, { sensitivityFor: () => 'secret' });
    expect(resolveConflicts(both, () => 'b').value).toEqual({ apiKey: 'B' });
  });
});
