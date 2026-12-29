// Shared helpers for the tests (not part of the package).
import type { ControlState } from './types';

/** Every error message of a control. */
export function messagesOf(control: Pick<ControlState, 'issues'>): string[];
export function messagesOf(control: Pick<ControlState, 'issues'> | undefined): string[] | undefined;
export function messagesOf(control: Pick<ControlState, 'issues'> | undefined): string[] | undefined {
  return control?.issues.map((i) => i.message);
}

/** Add `html` to the page and return its `<form>` (or its first element, when it has no form). */
export function mount<T extends Element = HTMLFormElement>(html: string): T {
  const host = document.createElement('div');
  host.innerHTML = html.trim();
  document.body.append(host);
  return (host.querySelector('form') ?? host.firstElementChild) as T;
}

/** Set a value the way typing does: with a bubbling `input` event. */
export function type(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string): void {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

/** Leave an input. */
export const blur = (el: Element): boolean => el.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));

/** Dispatch a cancelable `submit` event on the form and return it. */
export function submit(form: HTMLFormElement): Event {
  const event = new Event('submit', { bubbles: true, cancelable: true });
  form.dispatchEvent(event);
  return event;
}

/** Let MutationObserver callbacks and zero-delay timers run. */
export const tick = (): Promise<void> => new Promise<void>((r) => setTimeout(r, 0));
