# Combining two peers: `combine`, and when ordered layers are the right tool

zodal-dials resolves **ordered layers**: a personal tweak over a shared view over the default view. Where two layers set the same key, the higher one wins, and provenance says so. That is right when there is an order between the layers (layers of preference).

It is the wrong tool for **two peers**: two saved views to merge, two profiles to unite, two people's settings to compare. Neither is "above" the other, so letting the last argument win would hide a disagreement the person should see. For that, `combine(a, b, { mode })` returns what the two agree on **and the conflicts as part of the result**, to show and settle.

| | ordered layers (`resolve`) | two peers (`combine`) |
|---|---|---|
| Same key, different values | the higher layer wins; the lower is shown as shadowed | a conflict: `{ path, a, b, sources }`; neither wins |
| A key on one side only | in the result | in a union, in the result; in an intersection, not |
| Result | an effective value + provenance per key | the agreed value + the conflicts to settle |
| Reference | NixOS-style per-key strategy, RFC 7386 | CUE-style unification: a clash is an error value |

```ts
import { combine, resolveConflicts, resolve } from '@zodal/dials-core'; // also in '@zodal/dials-core/cascade'

const mine = { sort: 'size', density: 'compact' };
const shared = { sort: 'date', density: 'compact' };

const both = combine(mine, shared, { sources: ['mine', 'shared'] });
both.value;     // { density: 'compact' }: what they agree on
both.conflicts; // [{ path: ['sort'], key: 'sort', a: 'size', b: 'date', sources: ['mine', 'shared'], reason: 'different' }]

const settled = resolveConflicts(both, { sort: 'a' }); // or a function (conflict) => 'a' | 'b' | { value } | undefined
settled.conflicts; // [] once everything is settled; a result with conflicts left is not a value to apply
```

`mode: 'union'` (the default) keeps what either side has; `mode: 'intersection'` keeps only what both have (a clash is still a conflict).

## Per-key strategy

`strategyFor(path)` says how two values at a path combine; the default is `'merge'` for two objects and `'conflict'` for anything else.

| strategy | two values | union | intersection |
|---|---|---|---|
| `'merge'` | two objects | key by key | key by key, only the keys of both |
| `'conflict'` | anything | equal agrees, else a conflict | the same |
| `'set'` | two arrays | the items of either | the items of both |
| `'ordered'` | two arrays (duplicates dropped, as in `set`) | the items only the second has go after their predecessor in the second (both adding in one gap: the first's come first); a conflict (`reason: 'order'`) when the shared items are ordered differently | the same, only the shared items |
| `(a, b, mode) => { value } \| { conflict: true }` | the value's own algebra | e.g. a filter: OR | e.g. a filter: AND |

`combineStrategyFrom(dials.mergeStrategyFor)` derives the strategy of each top-level setting from the cascade's own: `deep-merge` merges, `append` combines as a set (two peers that append are the union of what they append; unlike the cascade, which concatenates, it drops duplicates), `replace` conflicts when the two differ. `mergeStrategyFor` answers `replace` for every key without a declared strategy, objects included, so with this helper a nested object without one conflicts as a whole instead of merging.

An intersection of two sets with nothing in common is `[]`, a real value ("none"), where two objects with nothing in common are left out. `resolveConflicts` takes `'a'`, `'b'`, a source name, or `{ value }` and throws on anything else; a record of choices is keyed by the dotted key and refuses a result where two conflicts share one (use a function and `conflict.path`).

**Secrets:** conflicts carry the values as they are, to be shown. Pass layers with secrets already redacted to `SecretRef` (a stored layer is). The conflict-UI slice should take an `isSecret` option that masks `a` and `b`.

## Views as overlays

A saved view is a **sparse layer** over the collection's default view: it holds only what it changes, and is resolved at read time with provenance (`resolve([{ scope: 'default', … }, { scope: 'view', … }])`). To bring two such views together, `combine` them first (a conflict is a key both change differently), settle, and use the result as the one view layer. The test `the view-overlay use case` in `packages/dials-core/tests/combine.test.ts` runs exactly this.

## Not here yet

The interactive conflict UI (the none/some/all tri-state of zodal-groups' bulk edits, conflicts blocking Apply) and ready-made strategies for filter expressions are the next slices; see the follow-up issue linked from zodal-dials#52.
