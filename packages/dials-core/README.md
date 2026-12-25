# @zodal/dials-core

Declare an app's settings once, as a Zod schema, and get the value in force for each from layers that override one another (defaults, a profile, the user, a policy), with where it came from.

```bash
npm i @zodal/dials-core @zodal/core zod
```

```ts
import { z } from 'zod';
import { defineDials } from '@zodal/dials-core';

const dials = defineDials(
  z.object({
    'editor.fontSize': z.number().min(6).max(72).default(14),
    'editor.theme': z.enum(['light', 'dark', 'system']).default('system'),
  }),
);

// The later layer wins, key by key; a layer holds only what it sets.
const { effective, provenance } = dials.resolve([
  { scope: 'default', layer: dials.defaults },
  { scope: 'profile', layer: { 'editor.theme': 'dark' } },
  { scope: 'user', layer: { 'editor.fontSize': 16 } },
]);

console.log(effective); // { 'editor.fontSize': 16, 'editor.theme': 'dark' }
console.log(provenance['editor.theme']?.winningScope); // 'profile'
```

It also has constraints between settings, defaults that depend on other settings, masked secrets, merge strategies per key, and patches for undo. To draw a settings panel, add [`@zodal/dials-ui`](https://www.npmjs.com/package/@zodal/dials-ui) and a renderer; to keep a layer in a file, or read one from the environment, a `@zodal/dials-store-*` package.

Part of the [zodal-dials](https://github.com/i2mint/zodal-dials) ecosystem.
