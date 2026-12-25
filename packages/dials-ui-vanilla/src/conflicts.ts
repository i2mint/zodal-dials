/**
 * The conflict list as DOM: what `toConflictList` (`@zodal/dials-ui`) says, one fieldset per
 * disagreement with a radio per side, "take all from …" buttons for everything and for a setting with
 * several rows, a button that opens an answered row again, and Apply, disabled while a row is open. It decides nothing: a press is handed to the
 * app, which answers with `takeSide`, builds the list again and passes it to `update`.
 *
 * Only the texts of the list are drawn (secrets masked there), never `row.conflict`, which may hold
 * plain values.
 */

import { takeAllControl } from '@zodal/dials-ui';
import type { ConflictList, ConflictProgress, ConflictRow, ConflictSide } from '@zodal/dials-ui';
import { el } from './dom.js';

/** Every word the list says. `{source}`, `{count}` and `{text}` are filled in. */
export interface ConflictMessages {
  /** The name of the group of buttons over the whole list. */
  everything: string;
  takeAll: string;
  /** On a side that cannot be chosen. */
  unavailable: string;
  /** Under a row whose answer is not taken. */
  notTaken: string;
  /** A value of the person's own. */
  chosen: string;
  /** On an answered row: opens it again. */
  reopen: string;
  open: string;
  settled: string;
  apply: string;
}

export const DEFAULT_CONFLICT_MESSAGES: ConflictMessages = Object.freeze({
  everything: 'All differences',
  takeAll: 'Take all from {source}',
  unavailable: 'Cannot be chosen',
  notTaken: 'This answer cannot be applied',
  chosen: 'Chosen: {text}',
  reopen: 'Undo choice',
  open: '{count} still to settle',
  settled: 'Nothing left to settle',
  apply: 'Apply',
});

export interface ConflictHandlers {
  /** A side was taken for these rows, or (`undefined`) they are to be opened again: `takeSide(choices, rows, side)`. */
  onTake: (rows: readonly ConflictRow[], side: ConflictSide | undefined) => void;
  /** Apply was pressed, every row settled: `applyConflicts(result, choices)`. Without it no Apply button is drawn. */
  onApply?: () => void;
}

export interface ConflictListView {
  element: HTMLElement;
  /**
   * Draw the list again: call it after every `onTake`, also one you turned down. The keyboard focus stays on the same
   * control; when that one is gone or disabled, it moves to the same row, else to the row now in its place.
   */
  update: (list: ConflictList) => void;
}

const SIDES: readonly ConflictSide[] = ['a', 'b'];

const fill = (template: string, values: Record<string, string>): string => template.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole);

/** Draw a conflict list. */
export function renderConflictList(list: ConflictList, handlers: ConflictHandlers, options: { messages?: Partial<ConflictMessages> } = {}): ConflictListView {
  const given = Object.entries(options.messages ?? {}).filter(([, text]) => text !== undefined);
  const messages: ConflictMessages = { ...DEFAULT_CONFLICT_MESSAGES, ...Object.fromEntries(given) };
  // Radio groups are shared by name across a page, also between two copies of this package.
  const view = String(Math.random()).slice(2, 10); // digits: letters may spell anything, also what looks like a key
  const body = el('div', { class: 'zodal-dials-conflicts-body' });
  const status = el('p', { class: 'zodal-dials-conflicts-status', role: 'status' });
  let current = list;
  /** The list can have the focus because this made it so. */
  let isHolding = false;
  const { onApply } = handlers;
  const apply = onApply
    ? el('button', {
        type: 'button',
        class: 'zodal-dials-conflicts-apply',
        'data-focus': 'apply',
        onclick: () => {
          if (current.canApply) onApply();
        },
      }, messages.apply)
    : null;
  const element = el('div', { class: 'zodal-dials-conflicts' }, body, el('div', { class: 'zodal-dials-conflicts-footer' }, status, apply));

  /** One "take all" button per side; pressing a side all rows already take opens them again. */
  function takeAll(progress: ConflictProgress, scope: readonly string[], name: string): HTMLElement {
    return el('div', { class: 'zodal-dials-conflicts-take', role: 'group', 'aria-label': name },
      ...SIDES.map((side) => {
        const control = takeAllControl(progress.rows, side);
        return el('button', {
          type: 'button',
          class: 'zodal-dials-conflicts-take-side',
          'data-focus': JSON.stringify([...scope, side]),
          'aria-pressed': control.state === 'some' ? 'mixed' : String(control.state === 'all'),
          disabled: control.disabled,
          onclick: () => handlers.onTake(control.rows, control.side),
        }, fill(messages.takeAll, { source: progress.rows[0]![side].source }));
      }),
    );
  }

  function rowOf(row: ConflictRow, name: string): HTMLElement {
    const note = row.refused === undefined ? undefined : `${name}-note`;
    return el('fieldset', { class: 'zodal-dials-conflict', 'data-id': row.id, 'data-open': String(row.choice === undefined), 'aria-describedby': note },
      el('legend', { class: 'zodal-dials-conflict-label' }, row.label),
      ...SIDES.map((side) =>
        el('label', { class: 'zodal-dials-conflict-side', 'data-side': side },
          el('input', {
            type: 'radio',
            name,
            value: side,
            'data-focus': JSON.stringify(['row', row.id, side]),
            checked: row.choice === side,
            disabled: row[side].refused !== undefined,
            onchange: () => handlers.onTake([row], side),
          }),
          el('span', { class: 'zodal-dials-conflict-source' }, row[side].source),
          ' ',
          el('span', { class: 'zodal-dials-conflict-text' }, row[side].text),
          row[side].refused === undefined ? null : ' ',
          row[side].refused === undefined ? null : el('span', { class: 'zodal-dials-conflict-note' }, messages.unavailable),
        ),
      ),
      row.choice === 'value' ? el('p', { class: 'zodal-dials-conflict-chosen' }, fill(messages.chosen, { text: row.chosen! })) : null,
      note === undefined ? null : el('p', { class: 'zodal-dials-conflict-note', id: note }, messages.notTaken),
      // A radio cannot be unchecked, and a list of one row has no "take all": the way back to open.
      row.choice === undefined && row.refused === undefined
        ? null
        : el('button', {
            type: 'button',
            class: 'zodal-dials-conflict-reopen',
            'data-focus': JSON.stringify(['row', row.id, 'reopen']),
            'aria-label': `${messages.reopen}: ${row.label}`,
            onclick: () => handlers.onTake([row], undefined),
          }, messages.reopen),
    );
  }

  function update(next: ConflictList): void {
    current = next;
    const active = (element.getRootNode() as Document | ShadowRoot).activeElement;
    const focused = active && element.contains(active) ? active.getAttribute('data-focus') : null;
    const near = focused === null ? [] : rowsNear(active!);
    if (focused !== null) {
      // The list itself holds the focus while the control goes, so that it does not leave the list: a popover may close on that.
      if (!element.hasAttribute('tabindex')) {
        element.tabIndex = -1;
        isHolding = true;
      }
      element.focus({ preventScroll: true });
    }
    let index = 0;
    body.replaceChildren(
      ...(next.rows.length > 1 ? [takeAll(next, ['all'], messages.everything)] : []),
      ...next.groups.map((group) =>
        el('section', { class: 'zodal-dials-conflict-group', 'data-group': group.key },
          // A setting with one row of its own is named by that row already.
          group.rows.length > 1 ? el('h3', { class: 'zodal-dials-group-title' }, group.label) : null,
          group.rows.length > 1 ? takeAll(group, ['group', group.key], group.label) : null,
          ...group.rows.map((row) => rowOf(row, `zodal-dials-conflict-${view}-${index++}`)),
        ),
      ),
    );
    status.textContent = next.open === 0 ? messages.settled : fill(messages.open, { count: String(next.open) });
    if (apply) apply.disabled = !next.canApply;
    if (focused !== null) restoreFocus(focused, near);
  }

  const idsOfRows = (root: Element): string[] => Array.from(root.querySelectorAll('.zodal-dials-conflict'), (row) => row.getAttribute('data-id')!);

  /** The ids of the rows to fall back on for a control, nearest first: its row and those around it, or its group's. */
  function rowsNear(control: Element): string[] {
    const own = control.closest('.zodal-dials-conflict')?.getAttribute('data-id');
    if (own != null) {
      const ids = idsOfRows(body);
      const at = ids.indexOf(own);
      return [...ids.slice(at), ...ids.slice(0, at).reverse()];
    }
    const group = control.closest('[data-group]');
    return group ? idsOfRows(group) : [];
  }

  /** Put the focus back where it was, or as near as the new list allows: never drop it to the page. The list itself has it now. */
  function restoreFocus(focused: string, near: readonly string[]): void {
    const controls = (root: Element): HTMLElement[] =>
      Array.from(root.querySelectorAll<HTMLElement>('[data-focus]')).filter((node) => !(node as HTMLButtonElement).disabled);
    const rows = new Map(Array.from(body.querySelectorAll('.zodal-dials-conflict'), (row) => [row.getAttribute('data-id')!, row]));
    // A row before a button over several: one more Enter there would answer for them all.
    // A row with nothing to press (both its sides refused) is passed over.
    const row = [...near.map((id) => rows.get(id)), ...rows.values()].find((found) => found !== undefined && controls(found).length > 0);
    const next =
      controls(element).find((node) => node.getAttribute('data-focus') === focused) ?? (row && controls(row)[0]) ?? controls(body)[0];
    if (!next) return; // the list keeps it
    next.focus();
    if (isHolding) element.removeAttribute('tabindex'); // not one that the app has set
    isHolding = false;
  }

  update(list);
  return { element, update };
}
