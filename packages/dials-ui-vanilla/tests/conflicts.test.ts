// @vitest-environment jsdom
/** The DOM of the conflict list: what is drawn, what is handed to the app, and no secret in it. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { combine } from '@zodal/dials-core';
import type { ConflictChoices, ConflictListOptions } from '@zodal/dials-ui';
import { applyConflicts, takeSide, toConflictList } from '@zodal/dials-ui';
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
    const view = renderConflictList(toConflictList(result, {}), { onTake: vi.fn() });
    view.update(toConflictList(result, { '["theme"]': { value: 'system' } }));
    expect(view.element.textContent).toContain('Chosen: system');
    expect(view.element.querySelector<HTMLButtonElement>('.zodal-dials-conflicts-apply')!.disabled).toBe(false);
  });
});
