/**
 * The conflict list as DOM: what `toConflictList` (`@zodal/dials-ui`) says, one fieldset per
 * disagreement with a radio per side, "take all from …" buttons for everything and for a setting with
 * several rows, and Apply, disabled while a row is open. It decides nothing: a press is handed to the
 * app, which answers with `takeSide`, builds the list again and passes it to `update`.
 *
 * Only the texts of the list are drawn (secrets masked there), never `row.conflict`, which may hold
 * plain values.
 */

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
  open: '{count} still to settle',
  settled: 'Nothing left to settle',
  apply: 'Apply',
});

export interface ConflictHandlers {
  /** A side was taken for these rows, or (`undefined`) they are to be opened again: `takeSide(choices, rows, side)`. */
  onTake: (rows: readonly ConflictRow[], side: ConflictSide | undefined) => void;
  /** Apply was pressed, every row settled: `applyConflicts(result, choices)`. */
  onApply?: () => void;
}

export interface ConflictListView {
  element: HTMLElement;
  /** Draw the list again. The keyboard focus stays on the same control. */
  update: (list: ConflictList) => void;
}

const SIDES: readonly ConflictSide[] = ['a', 'b'];
let views = 0;

const fill = (template: string, values: Record<string, string>): string => template.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole);

/** Draw a conflict list. */
export function renderConflictList(list: ConflictList, handlers: ConflictHandlers, options: { messages?: Partial<ConflictMessages> } = {}): ConflictListView {
  const messages = { ...DEFAULT_CONFLICT_MESSAGES, ...options.messages };
  const view = ++views;
  const body = el('div', { class: 'zodal-dials-conflicts-body' });
  const status = el('p', { class: 'zodal-dials-conflicts-status', role: 'status' });
  let current = list;
  const apply = el('button', {
    type: 'button',
    class: 'zodal-dials-conflicts-apply',
    'data-focus': 'apply',
    onclick: () => {
      if (current.canApply) handlers.onApply?.();
    },
  }, messages.apply);
  const element = el('div', { class: 'zodal-dials-conflicts' }, body, el('div', { class: 'zodal-dials-conflicts-footer' }, status, apply));

  /** One "take all" button per side; pressing a side all rows already take opens them again. */
  function takeAll(progress: ConflictProgress, scope: string, name: string): HTMLElement {
    return el('div', { class: 'zodal-dials-conflicts-take', role: 'group', 'aria-label': name },
      ...SIDES.map((side) => {
        const state = progress.state[side];
        return el('button', {
          type: 'button',
          class: 'zodal-dials-conflicts-take-side',
          'data-focus': JSON.stringify([scope, side]),
          'aria-pressed': state === 'some' ? 'mixed' : String(state === 'all'),
          disabled: progress.rows.every((row) => row[side].refused !== undefined),
          onclick: () => handlers.onTake(progress.rows, state === 'all' ? undefined : side),
        }, fill(messages.takeAll, { source: progress.rows[0]![side].source }));
      }),
    );
  }

  function rowOf(row: ConflictRow, name: string): HTMLElement {
    return el('fieldset', { class: 'zodal-dials-conflict', 'data-id': row.id, 'data-open': String(row.choice === undefined) },
      el('legend', { class: 'zodal-dials-conflict-label' }, row.label),
      ...SIDES.map((side) =>
        el('label', { class: 'zodal-dials-conflict-side', 'data-side': side },
          el('input', {
            type: 'radio',
            name,
            value: side,
            'data-focus': JSON.stringify([row.id, side]),
            checked: row.choice === side,
            disabled: row[side].refused !== undefined,
            onchange: () => handlers.onTake([row], side),
          }),
          el('span', { class: 'zodal-dials-conflict-source' }, row[side].source),
          el('span', { class: 'zodal-dials-conflict-text' }, row[side].text),
          row[side].refused === undefined ? null : el('span', { class: 'zodal-dials-conflict-note' }, messages.unavailable),
        ),
      ),
      row.choice === 'value' ? el('p', { class: 'zodal-dials-conflict-chosen' }, fill(messages.chosen, { text: row.chosen! })) : null,
      row.refused === undefined ? null : el('p', { class: 'zodal-dials-conflict-note' }, messages.notTaken),
    );
  }

  function update(next: ConflictList): void {
    current = next;
    const active = element.ownerDocument.activeElement;
    const focused = active && element.contains(active) ? active.getAttribute('data-focus') : null;
    let index = 0;
    body.replaceChildren(
      ...(next.rows.length > 1 ? [takeAll(next, 'all', messages.everything)] : []),
      ...next.groups.map((group) =>
        el('section', { class: 'zodal-dials-conflict-group', 'data-group': group.key },
          // A setting with one row of its own is named by that row already.
          group.rows.length > 1 ? el('h3', { class: 'zodal-dials-group-title' }, group.label) : null,
          group.rows.length > 1 ? takeAll(group, JSON.stringify(['group', group.key]), group.label) : null,
          ...group.rows.map((row) => rowOf(row, `zodal-dials-conflict-${view}-${index++}`)),
        ),
      ),
    );
    status.textContent = next.open === 0 ? messages.settled : fill(messages.open, { count: String(next.open) });
    apply.disabled = !next.canApply;
    if (focused !== null && focused !== 'apply') {
      for (const node of Array.from(body.querySelectorAll<HTMLElement>('[data-focus]'))) {
        if (node.getAttribute('data-focus') === focused) node.focus();
      }
    }
  }

  update(list);
  return { element, update };
}
