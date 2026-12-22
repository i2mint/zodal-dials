import { defineConfig } from 'tsup';

export default defineConfig({
  entry: { index: 'src/index.ts', cascade: 'src/cascade-entry.ts' },
  format: ['cjs', 'esm'],
  // one copy of each module for both entries, in CJS too: `combine` keeps state that both must see
  splitting: true,
  dts: true,
  clean: true,
  sourcemap: true,
});
