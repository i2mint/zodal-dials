# @zodal/dials-ui-vanilla

Draws a settings panel from a Zod schema with no framework: plain DOM elements, from the description that [`@zodal/dials-ui`](https://www.npmjs.com/package/@zodal/dials-ui) makes.

```bash
npm i @zodal/dials-ui-vanilla @zodal/dials-ui @zodal/dials-core @zodal/ui @zodal/core zod
```

```ts
import { z } from 'zod';
import { defineDials, type Layer } from '@zodal/dials-core';
import { toFieldStates, toSettingsForm } from '@zodal/dials-ui';
import { renderSettingsPanel } from '@zodal/dials-ui-vanilla';

const dials = defineDials(
  z.object({
    fontSize: z.number().min(6).max(72).default(14),
    theme: z.enum(['light', 'dark', 'system']).default('system'),
  }),
);
let user: Layer = {}; // what the user has set: save this

function draw() {
  const result = dials.resolve([
    { scope: 'default', layer: dials.defaults },
    { scope: 'user', layer: user },
  ]);
  const form = toSettingsForm(dials, { result });
  const panel = renderSettingsPanel(form, toFieldStates(form.fields, result), {
    onChange: (key, value) => { user = { ...user, [key]: value }; draw(); },
    onReset: (key) => { const { [key]: _, ...rest } = user; user = rest; draw(); },
  });
  const key = document.activeElement?.closest<HTMLElement>('[data-key]')?.dataset.key;
  document.body.replaceChildren(panel);
  // The controls are new ones: the focus goes back to the one of the same setting.
  const row = panel.querySelector(`[data-key="${key}"]`);
  row?.querySelector<HTMLElement>('input:checked, input[type=range]')?.focus();
}
draw();
```

`onChange` is called once per change (on release, for a slider); `onPreview` while a slider or a colour moves. `@zodal/dials-ui-vanilla/styles.css` is an optional stylesheet with touch-sized controls. To draw a widget your way, register a renderer of higher priority on `createVanillaSettingsRegistry()` and pass it as `registry`.

Part of the [zodal-dials](https://github.com/i2mint/zodal-dials) ecosystem.
