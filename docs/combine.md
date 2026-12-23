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

## Secrets

A conflict is made to be shown, so its `a` and `b` are the values as they are. Pass `sensitivityFor` to show a `SecretRef` in place of each secret:

```ts
const both = combine(mine, shared, { sensitivityFor: dials.sensitivityFor });
both.conflicts[0]; // { key: 'apiKey', a: { _tag: 'SecretRef', isSet: true, … }, b: { … }, masked: true, … }
resolveConflicts(both, { apiKey: 'a' }).value.apiKey; // the first side's real key
```

- A masked conflict does not carry the secret: logging, storing or sending it gives the `SecretRef` only. The real values stay in the process that called `combine`, for the very conflict objects it returned.
- Choosing a side on a copy or a proxy of one (a state library's draft, say) throws, and so does `{ value }` with the `SecretRef` that was shown: neither writes a `SecretRef` over a real secret. A `SecretRef` with the same `key` and `isSet` counts as the one shown, so to put a newly stored secret there, give the ref a key of its own. Keep the `masked` field with the values: a copy without it is an ordinary conflict. Editing a masked conflict's `a` or `b` changes only what is shown.
- `dials.sensitivityFor` judges a whole top-level setting: an object with one secret field is secret, so every conflict in it shows two `SecretRef`s, its public fields included. To hide only the secret part, pass your own function, which is asked for each dotted key (`llm`, `llm.model`, `llm.apiKey`; where a key is a number, as in a list, also `servers.apiKey`, without it).
- A value that is no plain data (a class instance, a `Map`, a `File`, a function; not a `Date`) is hidden whole, and so is one met again inside itself. Keys are not hidden: do not use a secret as the key of a record.
- **Two sides from two stores** (your settings and a colleague's, each with its own secret store): pass `separateStores: true`. A `SecretRef` that a store gave says that it has a secret, not which one, so each of the second side is a conflict with `reason: 'secret'`, also when the refs look the same or only that side has one. Take the first side, or read the secret where it is stored (`revealSetting`) and answer `{ value }`; choosing the second side throws.
- `value` is the data to apply, not to show. A secret both sides agree on, or that only one side has, is in it as given (`maskSecrets` makes a version to show).
- Whether two secrets differ is still told: that is what the conflict is.
- The same rule for any value: `concealSecrets(value, sensitivityFor, { path })`.

## Showing the conflicts

`@zodal/dials-ui` turns a result into what a screen shows. It is plain data in and out: keep the choices wherever the app keeps state.

```ts
import { applyConflicts, describeSettings, takeSide, toConflictList } from '@zodal/dials-ui';

const both = combine(mine, shared, { sources: ['mine', 'shared'], sensitivityFor: dials.sensitivityFor });
let choices = {}; // the app's state
const shown = { fields: describeSettings(dials), sensitivityFor: dials.sensitivityFor };
let list = toConflictList(both, choices, shown);

list.groups; // one per setting: { key, label, rows, state, open }
list.rows[0]; // { id, label: 'Theme', a: { source: 'mine', text: 'Light' }, b: { source: 'shared', text: 'Dark' }, choice: undefined, … }

choices = takeSide(choices, list.rows, 'a'); // everything from the first side; or one group's rows, or [row]
// a "take all" control: takeAllControl(list.rows, 'a') gives its state, and the rows and side a press passes to takeSide
choices = { ...choices, [list.rows[0].id]: { value: 'system' } }; // a value of its own
list = toConflictList(both, choices, shown);

list.state; // { a: 'some', b: 'none' }: none / some / all of the rows take that side
if (list.canApply) save(applyConflicts(both, choices));
```

- **An open conflict blocks Apply**: `canApply` is false, and `applyConflicts` throws, naming what is open.
- **What cannot be chosen is known before the click**: a side has `refused` when it cannot be taken (a secret in a copy of the result), and a row has it when its answer is not taken. Such a row stays open.
- Labels, units and option names come from `fields`; add `describeLeaves(schema, { prefix })` for the settings inside an object. `format` replaces the text of a value.
- A secret reads as its mask, also one just typed: what `combine` masked, and what `fields` or the list's own `sensitivityFor` call secret. `fields` know a secret by its exact key only; `sensitivityFor` also judges a key by its name, such as an `apiKey` in a `z.any()` setting. Pass it to both; with none of them, nothing says that it is one, and `row.conflict` holds what `combine` returned. An object whose field config is secret (one secret inside makes it so) is hidden with its public fields, as in `combine`.
- `canApply` says that every conflict has an answer, not that a typed value is valid: check that with the dials' own schema before saving.
- Keep the result itself, not a copy, next to the choices: see [Secrets](#secrets).

In plain DOM, `@zodal/dials-ui-vanilla` draws the list:

```ts
import { renderConflictList } from '@zodal/dials-ui-vanilla';

const view = renderConflictList(list, {
  onTake: (rows, side) => {
    choices = takeSide(choices, rows, side);
    view.update(toConflictList(both, choices, shown));
  },
  onApply: () => save(applyConflicts(both, choices)),
});
container.append(view.element);
```

It draws a radio per side, "take all from …" buttons (for the whole list, and for a setting with several rows), and Apply, disabled while a row is open. It draws only the list's texts, never `row.conflict`. A value of one's own has no field there yet: set it in `choices` and call `update`.

## Views as overlays

A saved view is a **sparse layer** over the collection's default view: it holds only what it changes, and is resolved at read time with provenance (`resolve([{ scope: 'default', … }, { scope: 'view', … }])`). To bring two such views together, `combine` them first (a conflict is a key both change differently), settle, and use the result as the one view layer. The test `the view-overlay use case` in `packages/dials-core/tests/combine.test.ts` runs exactly this.

## Not here yet

A shadcn renderer for the conflict list and ready-made strategies for filter expressions are the next slices: see i2mint/zodal-dials#57.
