// @vitest-environment jsdom
/** The DOM of the conflict list: what is drawn, what is handed to the app, and no secret in it. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { combine } from '@zodal/dials-core';
import type { ConflictChoices, ConflictListOptions } from '@zodal/dials-ui';
import { applyConflicts, conflictId, takeSide, toConflictList } from '@zodal/dials-ui';
import { renderConflictList } from '../src/index.js';

afterEach(() => document.body.replaceChildren());

const sensitivityFor: NonNullable<ConflictListOptions['sensitivityFor']> = (key) => (key.endsWith('apiKey') ? 'secret' : 'public');

/** A screen as an app writes it: the choices are its state, every press redraws. */
function screen(a: Record<string, unknown>, b: Record<string, unknown>, options: ConflictListOptions = { sensitivityFor }) {
  const result = combine(a, b, { sources: ['mine', 'shared'], sensitivityFor: options.sensitivityFor });
  let choices: ConflictChoices = {};
  const onApply = vi.fn(() => applyConflicts(result, choices));
  const view = renderConflictList(toConflictList(result, choices, options), {
    onTake: (rows, side) => {
      choices = takeSide(choices, rows, side);
      view.update(toConflictList(result, choices, options));
    },
    onApply,
  });
  document.body.append(view.element);
  const all = <T extends Element>(selector: string) => [...view.element.querySelectorAll<T>(selector)];
  return {
    view,
    onApply,
    result,
    radios: () => all<HTMLInputElement>('input[type="radio"]'),
    takes: () => all<HTMLButtonElement>('.zodal-dials-conflicts-take-side'),
    apply: () => all<HTMLButtonElement>('.zodal-dials-conflicts-apply')[0]!,
    status: () => all('.zodal-dials-conflicts-status')[0]!.textContent,
    all,
  };
}

const two = () => screen({ theme: 'light', size: 1 }, { theme: 'dark', size: 2 });

describe('renderConflictList', () => {
  it('draws a named row per conflict with a radio per side, Apply blocked', () => {
    const s = two();
    expect(s.all('legend').map((n) => n.textContent)).toEqual(['Theme', 'Size']);
    expect(s.radios()).toHaveLength(4);
    expect(new Set(s.radios().map((r) => r.name)).size).toBe(2);
    expect(s.apply().disabled).toBe(true);
    expect(s.status()).toBe('2 still to settle');
  });

  it('settles row by row, then applies what was taken', () => {
    const s = two();
    s.radios()[1]!.click();
    expect(s.status()).toBe('1 still to settle');
    s.radios()[2]!.click();
    expect([s.radios()[1]!.checked, s.radios()[2]!.checked, s.apply().disabled]).toEqual([true, true, false]);
    s.apply().click();
    expect(s.onApply).toHaveReturnedWith({ theme: 'dark', size: 1 });
  });

  it('takes all of a side, shows some as mixed, and opens them again on a second press', () => {
    const s = two();
    s.takes()[0]!.click();
    expect(s.takes().map((b) => b.getAttribute('aria-pressed'))).toEqual(['true', 'false']);
    expect(s.takes()[0]!.textContent).toBe('Take all from mine');
    s.radios()[1]!.click();
    expect(s.takes().map((b) => b.getAttribute('aria-pressed'))).toEqual(['mixed', 'mixed']);
    s.takes()[0]!.click();
    s.takes()[0]!.click();
    expect(s.status()).toBe('2 still to settle');
  });

  it('heads a setting with several rows and gives it its own buttons', () => {
    const s = screen({ layout: { width: 1, height: 1 }, theme: 'light' }, { layout: { width: 2, height: 2 }, theme: 'dark' });
    expect(s.all('h3').map((n) => n.textContent)).toEqual(['Layout']);
    s.all<HTMLButtonElement>('[data-group="layout"] .zodal-dials-conflicts-take-side')[1]!.click();
    expect(s.status()).toBe('1 still to settle');
    expect(s.radios().filter((r) => r.checked).map((r) => r.value)).toEqual(['b', 'b']);
  });

  it('keeps the focus on the pressed control, so arrow keys and Tab go on from there', () => {
    const s = two();
    s.radios()[3]!.focus();
    s.radios()[3]!.click();
    expect(document.activeElement).toBe(s.radios()[3]);
    s.takes()[0]!.focus();
    s.takes()[0]!.click();
    expect(document.activeElement).toBe(s.takes()[0]);
  });

  it('puts no secret in the DOM', () => {
    const s = screen({ apiKey: 'sk-first', llm: { apiKey: 'sk-inner-1' } }, { apiKey: 'sk-second', llm: { apiKey: 'sk-inner-2' } });
    s.takes()[0]!.click();
    expect(s.view.element.outerHTML).not.toMatch(/sk-/);
    expect(s.apply().disabled).toBe(false);
  });

  it('draws the list’s texts only, when the conflicts themselves hold the secrets', () => {
    const result = combine({ apiKey: 'sk-first' }, { apiKey: 'sk-second' });
    expect(result.conflicts[0]!.a).toBe('sk-first');
    const view = renderConflictList(toConflictList(result, {}, { sensitivityFor }), { onTake: vi.fn() });
    view.update(toConflictList(result, { '["apiKey"]': { value: 'sk-typed' } }, { sensitivityFor }));
    expect(view.element.outerHTML).not.toMatch(/sk-/);
  });

  it('keeps words apart without the stylesheet, and draws no Apply without a handler', () => {
    const list = toConflictList(combine({ theme: 'light', size: 1 }, { theme: 'dark', size: 2 }), {});
    const view = renderConflictList(list, { onTake: vi.fn() }, { messages: { takeAll: undefined } });
    expect([...view.element.querySelectorAll('label')].slice(0, 2).map((n) => n.textContent)).toEqual(['a light', 'b dark']);
    expect(view.element.querySelector('.zodal-dials-conflicts-take-side')!.textContent).toBe('Take all from a');
    expect(view.element.querySelector('.zodal-dials-conflicts-apply')).toBeNull();
  });

  it('gives two lists on a page radio groups of their own', () => {
    const list = toConflictList(combine({ theme: 'light' }, { theme: 'dark' }), {});
    const name = () => renderConflictList(list, { onTake: vi.fn() }).element.querySelector('input')!.name;
    expect(name()).not.toBe(name());
  });

  it('ties the note about an answer that is not taken to its row', () => {
    const list = toConflictList(combine({ apiKey: 'sk-first' }, { apiKey: 'sk-second' }, { sensitivityFor }), { '["apiKey"]': { value: undefined as never } }, { sensitivityFor });
    const row = { ...list.rows[0]!, choice: undefined, refused: 'for a developer' };
    const view = renderConflictList({ ...list, rows: [row], groups: [{ ...list.groups[0]!, rows: [row] }] }, { onTake: vi.fn() });
    const note = view.element.querySelector('p.zodal-dials-conflict-note')!;
    expect(note.textContent).toBe('This answer cannot be applied');
    expect(view.element.querySelector('fieldset')!.getAttribute('aria-describedby')).toBe(note.id);
  });

  it('keeps the focus on a setting’s own button, also when a setting is called group', () => {
    const s = screen({ x: { p: 1, q: 1 }, group: { x: 1 } }, { x: { p: 2, q: 2 }, group: { x: 2 } });
    const own = () => s.all<HTMLButtonElement>('[data-group="x"] .zodal-dials-conflicts-take-side')[0]!;
    own().focus();
    own().click();
    expect(document.activeElement).toBe(own());
  });

  it('the focus does not leave the list while it is drawn again', () => {
    const s = two();
    s.radios()[0]!.focus();
    const heldBy: (Element | null)[] = [];
    const wentTo: (EventTarget | null)[] = [];
    // A browser tells of a control that is taken out with the focus on it; jsdom does not, so look when it goes.
    const body = s.all<HTMLElement>('.zodal-dials-conflicts-body')[0]!;
    const { replaceChildren } = body;
    body.replaceChildren = (...nodes) => {
      heldBy.push(document.activeElement);
      replaceChildren.apply(body, nodes);
    };
    s.view.element.addEventListener('focusout', (e) => wentTo.push(e.relatedTarget));
    s.radios()[0]!.click();
    expect(heldBy).toEqual([s.view.element]);
    expect(wentTo).toEqual([s.view.element, s.radios()[0]]);
    expect(document.activeElement).toBe(s.radios()[0]);
    expect(s.view.element.hasAttribute('tabindex')).toBe(false);
    s.view.element.tabIndex = 0; // the app's own
    s.radios()[1]!.click();
    expect(s.view.element.getAttribute('tabindex')).toBe('0');
  });

  it('keeps the focus inside a shadow root', () => {
    const result = combine({ theme: 'light' }, { theme: 'dark' });
    const view = renderConflictList(toConflictList(result, {}), { onTake: vi.fn() });
    const root = document.body.appendChild(document.createElement('div')).attachShadow({ mode: 'open' });
    root.append(view.element);
    view.element.querySelectorAll('input')[1]!.focus();
    view.update(toConflictList(result, {}));
    expect(root.activeElement).toBe(view.element.querySelectorAll('input')[1]);
  });

  it('disables a side that cannot be taken, and says so', () => {
    const made = screen({ apiKey: 'sk-first' }, { apiKey: 'sk-second' });
    // A copy of the result has lost the real values behind its masked conflicts.
    const copy = JSON.parse(JSON.stringify(made.result)) as typeof made.result;
    const onTake = vi.fn();
    const view = renderConflictList(toConflictList(copy, {}, { sensitivityFor }), { onTake });
    const radios = [...view.element.querySelectorAll('input')];
    expect(radios.map((r) => r.disabled)).toEqual([true, true]);
    expect(view.element.textContent).toContain('Cannot be chosen');
    expect([...view.element.querySelectorAll('button')].every((b) => b.disabled)).toBe(true);
  });

  it('shows a value of one’s own, as the list reads it', () => {
    const result = combine({ theme: 'light' }, { theme: 'dark' });
    const view = renderConflictList(toConflictList(result, {}), { onTake: vi.fn(), onApply: vi.fn() });
    view.update(toConflictList(result, { '["theme"]': { value: 'system' } }));
    expect(view.element.textContent).toContain('Chosen: system');
    expect(view.element.querySelector<HTMLButtonElement>('.zodal-dials-conflicts-apply')!.disabled).toBe(false);
  });

  it('opens a single answered row again, and keeps the focus on that row', () => {
    const s = screen({ theme: 'light' }, { theme: 'dark' });
    expect(s.all('.zodal-dials-conflict-reopen')).toHaveLength(0);
    s.radios()[1]!.click();
    const undo = s.all<HTMLButtonElement>('.zodal-dials-conflict-reopen')[0]!;
    expect(undo.getAttribute('aria-label')).toBe('Undo choice: Theme');
    undo.focus();
    undo.click();
    expect([s.status(), s.radios().map((r) => r.checked)]).toEqual(['1 still to settle', [false, false]]);
    expect(document.activeElement).toBe(s.radios()[0]);
  });

  it('shows a side as all taken when every row that can take it does, and leaves the other rows alone', () => {
    const result = combine({ one: 1, two: 2 }, { one: 3, two: 4 });
    // A value that cannot be read can not be taken: the second row refuses side a, for real.
    result.conflicts[1] = { ...result.conflicts[1]!, a: { get broken(): never { throw new Error('no'); } } };
    let choices: ConflictChoices = { [conflictId(result.conflicts[1]!)]: 'b' };
    const onTake = vi.fn((rows, side) => {
      choices = takeSide(choices, rows, side);
      view.update(toConflictList(result, choices));
    });
    const view = renderConflictList(toConflictList(result, choices), { onTake });
    const fromA = () => view.element.querySelector<HTMLButtonElement>('.zodal-dials-conflicts-take-side')!;
    fromA().click();
    expect(fromA().getAttribute('aria-pressed')).toBe('true');
    fromA().click();
    expect([fromA().getAttribute('aria-pressed'), choices]).toEqual(['false', { [conflictId(result.conflicts[1]!)]: 'b' }]);
  });

  it('moves the focus to the row now in its place when the focused row is gone', () => {
    const result = combine({ one: 1, two: 2, three: 3 }, { one: 4, two: 5, three: 6 });
    const list = toConflictList(result, {});
    const view = renderConflictList(list, { onTake: vi.fn() });
    document.body.append(view.element);
    const radios = () => [...view.element.querySelectorAll('input')];
    radios()[2]!.focus();
    const rows = [list.rows[0]!, list.rows[2]!];
    view.update({ ...list, rows, groups: rows.map((r) => ({ ...list.groups[0]!, key: r.id, rows: [r] })) });
    expect(document.activeElement).toBe(radios()[2]);
    view.update({ ...list, rows: [], groups: [] });
    expect(document.activeElement).toBe(view.element);
  });

  it('keeps the focus on a setting’s own row when its button goes, and leaves a disabled Apply', () => {
    const result = combine({ x: { p: 1, q: 1 }, y: 1 }, { x: { p: 2, q: 2 }, y: 2 });
    const list = toConflictList(result, {});
    const view = renderConflictList(list, { onTake: vi.fn(), onApply: vi.fn() });
    document.body.append(view.element);
    view.element.querySelector<HTMLButtonElement>('[data-group="x"] .zodal-dials-conflicts-take-side')!.focus();
    const rows = [list.rows[2]!, list.rows[1]!];
    view.update({ ...list, rows, groups: [{ ...list.groups[1]! }, { ...list.groups[0]!, rows: [list.rows[1]!] }] });
    expect(document.activeElement!.closest('fieldset')!.getAttribute('data-id')).toBe(list.rows[1]!.id);
    view.update({ ...list, open: 0, canApply: true });
    view.element.querySelector<HTMLButtonElement>('.zodal-dials-conflicts-apply')!.focus();
    view.update(list);
    expect(document.activeElement).toBe(view.element.querySelector('input'));
  });

  it('passes over a row with nothing to press for the next one, not the buttons over them all', () => {
    const list = toConflictList(combine({ one: 1, two: 2, three: 3 }, { one: 4, two: 5, three: 6 }), {});
    const view = renderConflictList(list, { onTake: vi.fn() });
    document.body.append(view.element);
    const radios = () => [...view.element.querySelectorAll('input')];
    radios()[0]!.focus();
    const dead = { ...list.rows[0]!, a: { ...list.rows[0]!.a, refused: 'no' }, b: { ...list.rows[0]!.b, refused: 'no' } };
    const rows = [dead, list.rows[1]!, list.rows[2]!];
    view.update({ ...list, rows, groups: rows.map((r) => ({ ...list.groups[0]!, key: r.id, rows: [r] })) });
    expect(document.activeElement).toBe(radios()[2]);
  });
});
