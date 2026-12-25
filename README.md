# zodal-dials

**Schema-driven settings, configuration & preferences for the [zodal](https://github.com/i2mint/zodal) ecosystem.** Declare your parameters once as a Zod v4 schema; get a typed cascade (defaults → presets → profiles → workspace → user → policy) that resolves an **effective value with provenance**, plus headless UI configuration that any renderer (vanilla, shadcn, …) turns into a settings panel.

> A *setting* is a **dial**: a typed, named parameter you surface and tune. `zodal-dials` is the layer that models a system's dials, merges them across sources, validates the combinations, and renders the panel.

```ts
import { z } from 'zod';
import { defineDials } from '@zodal/dials-core';

const dials = defineDials(
  z.object({
    'editor.fontSize': z.number().min(6).max(72).default(14),
    'editor.theme': z.enum(['light', 'dark', 'system']).default('system'),
    'network.apiKey': z.string().meta({ secret: true }).optional(),
  }),
);

// Resolve across an ordered stack of (possibly partial) layers:
const { effective, provenance } = dials.resolve([
  { scope: 'default', layer: dials.defaults },
  { scope: 'profile', layer: { 'editor.theme': 'dark' } },
  { scope: 'user', layer: { 'editor.fontSize': 16 } },
]);
// effective['editor.theme'] === 'dark'   (provenance: set by 'profile')
// effective['editor.fontSize'] === 16     (provenance: set by 'user', shadows default)
// network.apiKey → masked SecretRef, never plaintext in the queryable store
```

## Why

As an app pushes more parameters to the surface, ad-hoc settings screens collapse under their own weight — inconsistent presentation, no reuse of tuned bundles, no cross-field validation, no way to tell *where a value came from*. `zodal-dials` is the disciplined answer, built on the zodal thesis (**declare once, render anywhere**):

- **Separation of concerns** — the Zod schema is the single source of truth for *what* a setting is; organization (facets/groups) and presentation (widgets) are separate layers, never baked into the schema.
- **The cascade** — an ordered list of named **scopes**, each holding a (possibly partial) **layer**, merged into an **effective value** paired with **provenance** (which scope won, what it shadowed). Reusable bundles are **profiles** and **presets**; partial bundles compose with declared merge strategies.
- **Linked validation & smart defaults** — hard cross-field **constraints** and soft **dependent defaults** as one model of relations over fields, evaluated to *validate* or to *suggest*.
- **Faceted organization & search** — settings carry multiple facet tags (multi-membership); a tree is just one projection. Scoped keyword search (and optional semantic search) over a declared, indexable metadata surface.
- **Secrets** — a `sensitivity` field role routes secret values to a separate secret backend, returning a masked reference, never plaintext.

It **wraps, it doesn't rebuild**: a settings document is modeled as a degenerate one-item zodal collection, reusing zodal's affordance inference, renderer registry, codecs, `explain()`, and content/metadata bifurcation.

## Packages (monorepo → tree-shakeable `@zodal/dials-*`)

| Package | Role |
|---|---|
| `@zodal/dials-core` | The settings model + **cascade engine**: `defineDials`, `resolve()`/provenance, type-directed merge, layers (RFC 7386) + history (RFC 6902), constraints + dependent defaults, lifecycle/migration, `SecretRef`, codecs, `explain()`. |
| `@zodal/dials-ui` | Headless UI layer: `toSettingsForm()`, a capability-ranked settings renderer registry, facet→group projection, the indexable-search surface + pluggable `SearchProvider`, provenance/dirty/save events. |
| `@zodal/dials-store-*` | Persistence/secret adapters (`-env`, `-toml`, `-yaml`, `-jsonc`, `-keychain`, …) as `DataProvider` + codec compositions. |
| `@zodal/dials-ui-vanilla` · `@zodal/dials-ui-shadcn` · … | Concrete renderers (vanilla reference + shadcn + 1–2 more). |

See [`docs/dev-plan.md`](docs/dev-plan.md) for the phased, horizon-graded plan and [`docs/zodal-dials-concept.md`](docs/zodal-dials-concept.md) for the design intent.

## A ladder: layers chosen per item, and what the user may change (`defineLadder`)

When the stack depends on what is resolved (a preset for the item's type, the policy rule that matches it, the end user's settings), declare it once so resolve, explain, the panel and checks agree:

```ts
import { defineDials, defineLadder } from '@zodal/dials-core';

const dials = defineDials(z.object({
  size: z.number().default(64).meta({ writableScopes: ['user'], userBounds: { min: 16, max: 256 } }),
  seed: z.string().default('x'), // not writable from 'user'
}));

const ladder = defineLadder<Item>(dials, [
  { scope: 'preset', layer: (item) => PRESETS[item.type] },        // chosen from the context
  { scope: 'policy', layer: (item) => ruleFor(item)?.layer, managed: true },
  { scope: 'user', layer: () => userSettings, gated: true },       // only opened keys, within bounds
]);

const r = ladder.resolve(item);      // effective + provenance, and r.refused (closed or out-of-bounds user values)
ladder.explain('size', item);        // which scope won, what it shadowed
ladder.writableKeys('user');         // [{ key: 'size', bounds: { min: 16, max: 256 } }] for the panel
```

`scopeBounds: { <scope>: { min, max, oneOf } }` bounds any scope; `userBounds` is the shorthand for `user`; without either, a number's own `.min()`/`.max()` apply. A refused value is left out of the stack and reported (a secret is never echoed), never silently applied. A rung's `layer(ctx)` may return several scoped layers (`preset:song`, `preset:dark`), and `gate: (key, value, ctx) => false | true | bounds` replaces the meta allowlist when it comes from runtime config. `writableKeys('user', item)` marks keys the policy band holds for that item as `locked`. Bounds go on `replace` keys only (a partial object cannot bound a merged result).

## A settings sheet on a phone (`@zodal/dials-ui-vanilla`)

The schema says what each control needs; the vanilla renderer draws it, and an optional stylesheet sizes it for touch (44px targets, a 28px slider thumb, inputs at 16px or more) while inheriting the host's fonts.

```ts
import { toSettingsForm, toFieldStates } from '@zodal/dials-ui';
import { renderSettingsPanel } from '@zodal/dials-ui-vanilla';
import '@zodal/dials-ui-vanilla/styles.css'; // or <link rel="stylesheet"> to the file

const look = defineDials(z.object({
  placement: z.enum(['above', 'inline']).default('above')
    .meta({ enumLabels: { above: 'Above the line', inline: 'In the line' } }),   // chips show labels
  opacity: z.number().min(0.1).max(1).multipleOf(0.05).default(0.8),            // step 0.05
  chordSize: z.number().min(8).max(32).default(14).meta({ step: 1, unit: 'px' }), // readout "14px"
  ink: z.string().default('#222222').meta({ editWidget: 'color' }),              // <input type="color">
  lineSpacing: z.number().min(1).max(2).default(1.2).meta({ advanced: true }),    // behind "Advanced"
}));

const result = look.resolve([{ scope: 'user', layer: savedLayer }]);
const form = toSettingsForm(look, { result });
const states = toFieldStates(form.fields, result);
const panel = renderSettingsPanel(form, states, {
  onPreview: (key, value) => applyToView(key, value), // while a slider or colour moves
  onChange: (key, value) => store.set(key, value),     // once, on release
  format: (field, v) => (field.key === 'opacity' ? `${Math.round(Number(v) * 100)}%` : undefined),
});
```

The search box appears only when the form has more than 15 settings (`search: 'auto'`, the default; tune with `searchThreshold`, or force it with `search: true` / `false`).

A value that depends on another value (ink colour per paper, say) is best modelled as one setting per case (`ink.light`, `ink.dark`) with the host showing the one that applies, or as a scope the host pushes onto the cascade; the renderer does not key one setting by another.

## Persisting the user layer and API keys in a browser

```ts
import { providerLayerStore, providerSecretBackend } from '@zodal/dials-core';
import { createSettingsStore, persist } from '@zodal/dials-ui';
import { createLocalStorageProvider } from '@zodal/store-localstorage'; // or store-http, IndexedDB...

const settings = createSettingsStore(dials, { layer: {} });
persist(settings, providerLayerStore(createLocalStorageProvider({ storageKey: 'app.settings' }), { sensitivityFor: dials.sensitivityFor }));

const keys = providerSecretBackend(createLocalStorageProvider({ storageKey: 'app.keys' }));
await keys.set('openai', pasted);   // returns a masked SecretRef
await keys.reveal('openai');        // the plaintext, only on an explicit call
```

`providerLayerStore` never writes a secret, and drops any it finds on load (pass `sensitivityFor: dials.sensitivityFor`; without it, it fails closed on secret-looking names at any depth). `persist` marks the layer saved only after a save of that exact layer succeeds, coalesces rapid edits, keeps edits made while loading, and ignores its own echo from a watchable store. It saves nothing before a load has succeeded: after one that failed, the next edit loads again and is put on top of what is stored. A change from another tab is taken in under the edits that are not saved yet. A layer store over `@zodal/store-localstorage` is not watchable (it has no `subscribe`). `providerSecretBackend` keeps keys on the device: anyone with the unlocked device and browser profile can read them, which encrypting in the same storage would not change.
## A component's settings as a section (`mountSection`, `sectionOf`)

A reusable component owns its settings schema and reads it through one `settings` argument; the host mounts it under a prefix:

```ts
const dials = defineDials(z.object({
  theme: z.enum(['light', 'dark']).default('light'),
  ...mountSection('naming', namingSettingsSchema, { facet: 'Song titles' }), // naming.mode, naming.maxWords
}));
nameSong(words, { settings: sectionOf(store, 'naming', namingSettingsSchema) }); // { mode, maxWords }, defaults filled
```

The section's facet comes first (its heading) and the component's own facets follow (`facets: 'replace'` drops them). `sectionOf` takes a store, a resolution or a values map; a value the component's schema rejects falls back to its default.

## One object-valued setting, described by its leaves (`describeLeaves`)

A plugin that owns one setting whose value is a whole object gets a control per leaf, each knowing its path:

```ts
import { describeLeaves, valueAtPath } from '@zodal/dials-ui';

const gadget = z.object({ enabled: z.boolean().default(true), pads: z.object({ size: z.number().min(1).max(10).default(4) }) });
const leaves = describeLeaves(gadget, { prefix: 'gadget' }); // [{ path: 'gadget.enabled', widget: 'switch', ... }, { path: 'gadget.pads.size', widget: 'slider', segments: ['gadget','pads','size'], ... }]
valueAtPath(effective.gadget, leaves[1].segments.slice(1)); // read one leaf out of the setting's value
```

The schema may be wrapped (`.default()`, `.optional()`, `.nullable()`, `.prefault()`, `.catch()`, `.readonly()`, `.pipe()`; `unwrapObjectSchema` finds the object). Nested objects are flattened by path; arrays and records stay one structured field; hidden leaves are left out; a leaf's default is the one the setting declares for it. A leaf also takes what the groups and the setting above it say: read-only, advanced, their facets, optional (so not required), and above all a secret one (by `.meta()` or by name, in a group, the setting or the whole dotted `prefix`, as the host judges its key) makes every leaf under it secret, with no plaintext default. Keep secret leaves out of an object-valued setting that the host also stores: `defineDials` treats a whole setting that holds a secret as secret and masks it as one value. A schema that contains itself, or is built afresh on every access, stops at the repeat (or after 32 groups) as one structured field. Write a leaf with a path-based set of your own (or `segments`, when a key contains a dot).

## The `.meta()` keys a settings form reads

| key | effect |
|---|---|
| `title` | the label (default: the humanized key) |
| `description` | help text under the control |
| `facets: string[]` | the groups the setting appears in (the first is its section) |
| `order` | position within its section (lower first) |
| `advanced: true` | after the essentials, behind one "Advanced" disclosure |
| `hidden: true` | left out of the form (`includeHidden` brings it back) |
| `readOnly: true` / `editable: false` | drawn, but not editable |
| `editWidget` | force a widget (`'slider'`, `'color'`, `'radio'`, `'select'`, `'textarea'`, ...) |
| `enumLabels: { value: 'Label' }` | option text for enum values (the value is still what is saved) |
| `step`, `unit` | slider/number step and the readout's unit (`14px`) |
| `writableScopes`, `userBounds`, `scopeBounds` | what a gated scope may set, within which bounds (`defineLadder`) |

In React, `useSettings(store, dials)` from `@zodal/dials-ui-shadcn` returns `{ state, form, states }` for `SettingsPanel`.
## Resolving without zod (`@zodal/dials-core/cascade`)

Classic zod is ~92 kB gzip. Where the main path must stay light, compute a plan where zod is loaded (a build script, a server) and resolve with the zod-free entry, which imports neither zod nor `@zodal/core`:

```ts
// build time
import { toResolvePlan } from '@zodal/dials-core';
writeFileSync('settings-plan.json', JSON.stringify(toResolvePlan(dials)));

// main path (1.9 kB gzip vs 71 kB for defineDials + zod, esbuild --minify)
import { resolvePlan } from '@zodal/dials-core/cascade';
const { effective, provenance } = resolvePlan(plan, [{ scope: 'user', layer: savedLayer }]);
```

The result equals `dials.resolve(stack, options)` (masking included). Values are not validated on this path, so use it for layers validated when they were written.

## Two peers, no precedence (`combine`)

Layers are ordered: the higher one wins. For two **peers** (two saved views, two profiles) there is no order, so `combine(a, b, { mode: 'union' | 'intersection' })` returns what they agree on and the **conflicts** as part of the result (path, both values, sources), with per-key strategies (sets, ordered lists, a filter's own algebra); `resolveConflicts` settles them, and `toConflictList` in `@zodal/dials-ui` is the model of a screen that does. `combine` is also in the zod-free entry. See [`docs/combine.md`](docs/combine.md).

## Status

**Design phase.** This repo currently holds the research corpus ([`docs/research/`](docs/research/)), the design plan, and the agent dev toolkit. No package code yet — the first build checkpoint is `@zodal/dials-core` (the cascade keystone). Nothing is published to npm.

## Part of the zodal ecosystem

`zodal-dials` is the **settings/configuration specialization** of zodal, built the way [`zodal-graphs`](https://github.com/i2mint/zodal-graphs) specializes it for graphs: one canonical Zod model, a declared affordance layer, and pluggable targets selected by a capability-ranked registry. See the [zodal monorepo](https://github.com/i2mint/zodal).

## License

MIT
