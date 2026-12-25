# @zodal/dials-ui

The settings panel of [`@zodal/dials-core`](https://www.npmjs.com/package/@zodal/dials-core) as plain objects: which widget each setting gets, its group, its value and where that came from. It draws nothing itself; a renderer does ([vanilla](https://www.npmjs.com/package/@zodal/dials-ui-vanilla), [React](https://www.npmjs.com/package/@zodal/dials-ui-shadcn), or yours).

```bash
npm i @zodal/dials-ui @zodal/dials-core @zodal/ui @zodal/core zod
```

```ts
import { z } from 'zod';
import { defineDials } from '@zodal/dials-core';
import { toFieldStates, toSettingsForm } from '@zodal/dials-ui';

const dials = defineDials(
  z.object({
    fontSize: z.number().min(6).max(72).default(14),
    theme: z.enum(['light', 'dark', 'system']).default('system'),
  }),
);
const result = dials.resolve([
  { scope: 'default', layer: dials.defaults },
  { scope: 'user', layer: { theme: 'dark' } },
]);

const form = toSettingsForm(dials, { result }); // the fields, in order, and their groups
const states = toFieldStates(form.fields, result); // by key: the value, its source, whether it changed

for (const field of form.fields) {
  console.log(field.label, field.widget, states[field.key]?.value, states[field.key]?.source);
}
```

It also has the search over settings, the list of conflicts between two peers, and the helpers for reset and undo.

Part of the [zodal-dials](https://github.com/i2mint/zodal-dials) ecosystem.
