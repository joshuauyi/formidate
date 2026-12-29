// Regression tests for defects found in the independent v2 review.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createForm, field } from './index';
import type { StandardSchemaV1 } from './standard-schema';
import { messagesOf, mount, tick, type } from './test-utils';

afterEach(() => {
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('review regressions', () => {
  it('ignores input names that would pollute prototypes', () => {
    const form = mount(
      '<form><input name="x.__proto__.polluted" value="yes"><input name="__proto__" value="a"><input name="constructor.prototype.p" value="b"></form>',
    );
    const f = createForm();
    f.bind(form);
    type(form.querySelector('input')!, 'again');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).p).toBeUndefined();
    expect(Object.keys(f.controls)).toEqual([]);
  });

  it('does not reset when the native reset event is cancelled', () => {
    vi.useFakeTimers();
    const form = mount('<form><input name="a" value="init"></form>');
    const f = createForm();
    f.bind(form);
    type(form.querySelector('input')!, 'typed');
    form.addEventListener('reset', (e) => e.preventDefault());
    form.dispatchEvent(new Event('reset', { cancelable: true }));
    vi.runAllTimers();
    expect(f.values.a).toBe('typed');
  });

  it('delivers the latest state to every listener when a listener changes the form', () => {
    const f = createForm({ a: field(), b: field() });
    f.subscribe((s) => {
      if (s.values.a === 'go' && s.values.b === null) f.setValue('b', 'x');
    });
    const seen: unknown[] = [];
    f.subscribe((s) => seen.push(s.values.b));
    f.setValue('a', 'go');
    expect(seen.at(-1)).toBe('x');
    expect(f.getState().values.b).toBe('x');
  });

  it('does not run async rules for a field removed while its async schema was pending', async () => {
    let resolve!: (r: StandardSchemaV1.Result<unknown>) => void;
    const schema: StandardSchemaV1 = {
      '~standard': { version: 1, vendor: 't', validate: () => new Promise((r) => (resolve = r)) },
    };
    const rule = vi.fn(async () => null);
    const f = createForm({ a: field('v').schema(schema).async(rule) });
    f.removeFields('a');
    resolve({ value: 'v' });
    await Promise.resolve();
    await Promise.resolve();
    expect(rule).not.toHaveBeenCalled();
  });

  it('mirrors disable()/enable() called before bind into the DOM', () => {
    const form = mount('<form><input name="a"><input name="b" disabled></form>');
    const f = createForm({ a: field(), b: field() });
    f.disable('a');
    f.enable('b');
    f.bind(form);
    const [a, b] = Array.from(form.querySelectorAll('input'));
    expect(a!.disabled).toBe(true);
    expect(b!.disabled).toBe(false);
    expect(f.controls.b.disabled).toBe(false);
  });

  it('restores error slots on unbind', () => {
    const form = mount('<form><input name="a" required><p data-formidate-error="a">server</p></form>');
    const f = createForm();
    const unbind = f.bind(form);
    f.touch();
    const slot = form.querySelector('p')!;
    expect(slot.textContent).toBe('This field is required');
    unbind();
    expect(slot.textContent).toBe('server');
    expect(slot.hidden).toBe(false);
    expect(slot.hasAttribute('id')).toBe(false);
  });

  it('ignores invalid pattern attributes like browsers do', () => {
    const form = mount('<form><input name="a" pattern="a)|(b"></form>');
    const f = createForm();
    f.bind(form);
    type(form.querySelector('input')!, 'axxxx');
    expect(messagesOf(f.controls.a)).toEqual([]);
  });

  it('keeps anchored pattern semantics for valid patterns', () => {
    const form = mount('<form><input name="a" pattern="a|b"></form>');
    const f = createForm();
    f.bind(form);
    type(form.querySelector('input')!, 'ab');
    expect(messagesOf(f.controls.a)).toEqual(['This field is not in the expected format']);
  });

  it('deep-freezes structured values so snapshots cannot be mutated', () => {
    const f = createForm({ t: field.array(['a']) });
    expect(() => (f.values.t as string[]).push('b')).toThrow(TypeError);
    const input = ['x'];
    f.setValue('t', input);
    input.push('y');
    expect(f.values.t).toEqual(['x']);
  });

  it('ignores inputs inside the form that belong to another form via form="id"', () => {
    const form = mount(
      '<form id="f1"><input name="mine"><input name="theirs" form="f2"></form><form id="f2"></form>',
    );
    const f = createForm();
    f.bind(form);
    type(form.querySelectorAll('input')[1]!, 'x');
    expect(Object.keys(f.controls)).toEqual(['mine']);
  });
});

describe('post-release review regressions', () => {
  it('removes its document pointer listeners once the pointer is released', () => {
    vi.useFakeTimers();
    const live = new Set<unknown>();
    const add = vi.spyOn(document, 'addEventListener').mockImplementation((_type, listener) => {
      live.add(listener);
    });
    const remove = vi.spyOn(document, 'removeEventListener').mockImplementation((_type, listener) => {
      live.delete(listener);
    });
    const form = mount('<form><input name="a"></form>');
    const f = createForm();
    f.bind(form);
    const input = form.querySelector('input')!;
    input.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(live.size).toBe(1);
    // Fire the release the way the browser would: through the listener that was registered.
    const release = add.mock.calls[0]![1] as EventListener;
    release(new Event('pointerup'));
    vi.runAllTimers();
    expect(live.size).toBe(0);
    add.mockRestore();
    remove.mockRestore();
  });

  it('resets a form holding a control named like an Object.prototype member', () => {
    const form = mount('<form><input name="toString" value="a"><input name="b" value="x"></form>');
    const f = createForm();
    f.bind(form);
    expect(() => f.reset({ b: 'y' })).not.toThrow();
    expect(f.values.toString).toBe('a');
    expect(f.values.b).toBe('y');
  });

  it('leaves a placeholder named like an Object.prototype member alone', () => {
    const f = createForm({ a: field().required('{label} {constructor} {toString}') });
    expect(f.controls.a.error).toBe('This field {constructor} {toString}');
  });

  it('rejects a date-time whose offset does not exist, and accepts an offset without a colon', () => {
    const f = createForm({ d: field().date().minDate('2024-05-31T00:00Z') });
    f.setValue('d', '2024-05-31T14:30+99:99');
    expect(f.controls.d.error).toBe('This field must be a valid date');
    f.setValue('d', '2024-05-31T14:30+0530');
    expect(f.controls.d.valid).toBe(true);
  });

  it('describes a nested input by its own slot and its container slots, in document order', () => {
    const form = mount(
      `<form><p id="all" data-formidate-error="rows"></p>
        <input name="rows[0][email]" type="email" required><p id="r0" data-formidate-error="rows[0][email]"></p>
        <input name="rows[1][email]" type="email" required><p id="r1" data-formidate-error="rows[1][email]"></p>
        <p id="row1" data-formidate-error="rows[1]"></p></form>`,
    );
    const f = createForm();
    f.bind(form);
    f.touch();
    const [first, second] = Array.from(form.querySelectorAll('input'));
    expect(first!.getAttribute('aria-describedby')).toBe('all r0');
    expect(second!.getAttribute('aria-describedby')).toBe('all r1 row1');
    // Each error goes to the most specific slot; the container slots stay empty.
    expect(form.querySelector('#r0')!.textContent).toBe('This field is required');
    expect(form.querySelector('#r1')!.textContent).toBe('This field is required');
    expect(form.querySelector('#all')!.textContent).toBe('');
    expect(form.querySelector('#row1')!.textContent).toBe('');
    type(first!, 'a@example.com');
    expect(first!.hasAttribute('aria-invalid')).toBe(false);
    expect(second!.getAttribute('aria-invalid')).toBe('true');
  });

  it('rejects a very long non-number quickly', () => {
    const f = createForm({ n: field().number() });
    const start = performance.now();
    f.setValue('n', `${'1'.repeat(200_000)}x`);
    expect(f.controls.n.invalid).toBe(true);
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it('picks up inputs added to a form in another realm (iframe)', async () => {
    const frame = document.createElement('iframe');
    document.body.append(frame);
    const doc = frame.contentDocument!;
    doc.body.innerHTML = '<form><input name="a" value="1"></form>';
    const form = doc.querySelector('form')!;
    const f = createForm();
    f.bind(form);
    const extra = doc.createElement('div');
    extra.innerHTML = '<input name="b" value="2">';
    form.append(extra);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(f.values).toEqual({ a: '1', b: '2' });
    f.unbind();
  });
});

describe('second review regressions', () => {
  const inputs = (form: HTMLFormElement) => Array.from(form.querySelectorAll('input'));

  it('leaves the hidden fallback beside a checkbox alone when writing values', () => {
    const form = mount(
      '<form><input type="hidden" name="agree" value="0"><input type="checkbox" name="agree" value="1"></form>',
    );
    const f = createForm();
    f.bind(form);
    const [hidden, box] = inputs(form);
    f.setValue('agree', '1');
    expect([hidden!.value, box!.checked]).toEqual(['0', true]);
    f.reset();
    expect([hidden!.value, box!.checked]).toEqual(['0', false]);
  });

  it('keeps the values of a control disabled from code when a row is added', async () => {
    const form = mount(
      '<form><input name="emails[]" value="a@b.co"><input name="emails[]" value="c@d.co"></form>',
    );
    const f = createForm();
    f.bind(form);
    f.disable('emails');
    form.insertAdjacentHTML('beforeend', '<input name="emails[]">');
    await tick();
    expect(inputs(form).every((el) => el.disabled)).toBe(true);
    expect(f.values.emails).toEqual(['a@b.co', 'c@d.co', null]);
    f.enable('emails');
    expect(f.values.emails).toEqual(['a@b.co', 'c@d.co', null]);
    expect(f.controls.emails?.disabled).toBe(false);
  });

  it('follows the disabled attribute again after enable()', () => {
    const form = mount('<form><input name="a"></form>');
    const f = createForm();
    f.bind(form);
    f.disable('a');
    f.enable('a');
    inputs(form)[0]!.disabled = true;
    f.refresh();
    expect(inputs(form)[0]!.disabled).toBe(true);
    expect(f.controls.a?.disabled).toBe(true);
  });

  it('does not stay submitting when a listener throws during a submit', async () => {
    const f = createForm({ a: field('x') });
    let fail = false;
    f.subscribe(() => {
      if (fail) throw new Error('listener');
    });
    fail = true;
    await expect(f.handleSubmit(() => {})()).rejects.toThrow('listener');
    fail = false;
    const onValid = vi.fn();
    await f.handleSubmit(onValid)();
    expect(onValid).toHaveBeenCalledTimes(1);
    expect(f.getState().submitting).toBe(false);
  });

  it('starts async rules on first use, not when the form is created', async () => {
    const check = vi.fn(async () => null);
    const f = createForm({ user: field('josh').async(check) });
    expect(f.pending).toBe(true);
    expect(check).not.toHaveBeenCalled();
    f.subscribe(() => {});
    expect(check).toHaveBeenCalledTimes(1);
    await tick();
    expect(f.valid).toBe(true);

    const other = createForm({ user: field('josh').async(check) });
    expect(await other.validate()).toBe(true);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('removes its aria-describedby ids from an input that leaves, so a returning input is tracked', async () => {
    const form = mount('<form><input name="a" required><p data-formidate-error="a"></p></form>');
    const f = createForm();
    f.bind(form);
    const input = inputs(form)[0]!;
    expect(input.getAttribute('aria-describedby')).toMatch(/^formidate-error-\d+$/);
    input.remove();
    await tick();
    expect(input.hasAttribute('aria-describedby')).toBe(false);
    form.prepend(input);
    await tick();
    expect(input.getAttribute('aria-describedby')).toMatch(/^formidate-error-\d+$/);
    f.unbind();
    expect(input.hasAttribute('aria-describedby')).toBe(false);
  });

  it('rejects a declared name that inputs can never bind to', () => {
    expect(() => createForm({ 'address.zip': field() })).toThrow(/belong to "address"/);
    expect(() => createForm().addFields({ 'rows[0]': field() })).toThrow(/belong to "rows"/);
  });

  it('empties a control once when its inputs leave, then keeps values set from code', async () => {
    const form = mount('<form><input name="email" value="a@b.co"><span></span></form>');
    const f = createForm({ email: field() });
    f.bind(form);
    inputs(form)[0]!.remove();
    await tick();
    expect(f.values.email).toBeNull();
    f.setValue('email', 'x@y.co');
    form.insertAdjacentHTML('beforeend', '<input name="other">');
    await tick();
    expect(f.values.email).toBe('x@y.co');
    // inputs that come back show the value set meanwhile
    form.insertAdjacentHTML('beforeend', '<input name="email">');
    await tick();
    expect(form.querySelector<HTMLInputElement>('[name=email]')!.value).toBe('x@y.co');
    expect(f.values.email).toBe('x@y.co');
  });
});

describe('third review regressions', () => {
  const q = <T extends Element = HTMLInputElement>(root: Element, selector: string) =>
    root.querySelector<T>(selector)!;

  it('removes aria-invalid from an input that drops out of its control', async () => {
    const form = mount('<form><input name="emails[]" required><input name="emails[]" required></form>');
    const f = createForm();
    f.bind(form);
    f.touch();
    const second = form.querySelectorAll('input')[1]!;
    expect(second.getAttribute('aria-invalid')).toBe('true');
    second.disabled = true;
    await tick();
    expect(second.hasAttribute('aria-invalid')).toBe(false);
    second.value = 'a@b.co';
    second.disabled = false;
    await tick();
    expect(second.hasAttribute('aria-invalid')).toBe(false);
    f.unbind();
    expect(form.querySelector('[aria-invalid]')).toBeNull();
  });

  it('follows readonly and data-formidate-control', async () => {
    const form = mount('<form><input name="a" required readonly></form>');
    const f = createForm();
    f.bind(form);
    expect(f.valid).toBe(true);
    q(form, 'input').readOnly = false;
    await tick();
    expect(f.valid).toBe(false);
    q(form, 'input').setAttribute('data-formidate-control', 'b');
    await tick();
    expect(Object.keys(f.controls)).toEqual(['b']);
  });

  it('does not re-scan for attribute changes on other elements', async () => {
    const form = mount('<form><input name="emails[]"><button>Save</button></form>');
    const f = createForm({ emails: field.array() });
    f.bind(form);
    f.setValue('emails', ['a@b.co', 'c@d.co']);
    q<HTMLButtonElement>(form, 'button').disabled = true;
    await tick();
    expect(f.values.emails).toEqual(['a@b.co', 'c@d.co']);
  });

  it('enables a declared control again when its disabled input is removed', async () => {
    const form = mount('<form><input name="coupon" disabled></form>');
    const f = createForm({ coupon: field().required() });
    f.bind(form);
    expect(f.controls.coupon.disabled).toBe(true);
    q(form, 'input').remove();
    await tick();
    expect(f.controls.coupon.disabled).toBe(false);
    expect(f.valid).toBe(false);
  });

  it('keeps a control disabled from code when its inputs are removed', async () => {
    const form = mount('<form><input name="coupon"></form>');
    const f = createForm({ coupon: field().required() });
    f.bind(form);
    f.disable('coupon');
    q(form, 'input').remove();
    await tick();
    expect(f.controls.coupon.disabled).toBe(true);
  });

  it('drops the old slot from aria-describedby when an input is renamed', async () => {
    const form = mount('<form><input name="a" required><p data-formidate-error="a"></p></form>');
    const f = createForm();
    f.bind(form);
    const input = q(form, 'input');
    expect(input.hasAttribute('aria-describedby')).toBe(true);
    input.name = 'b';
    await tick();
    expect(input.hasAttribute('aria-describedby')).toBe(false);
  });

  it('enable() on a bound control without inputs does not override inputs added later', async () => {
    const form = mount('<form></form>');
    const f = createForm({ a: field() });
    f.bind(form);
    f.enable('a');
    form.insertAdjacentHTML('beforeend', '<input name="a" disabled>');
    await tick();
    expect(q(form, 'input').disabled).toBe(true);
    expect(f.controls.a.disabled).toBe(true);
  });

  it('fills the gap before a lone indexed row', () => {
    const form = mount('<form><input name="rows[1][name]" value="x"></form>');
    const f = createForm();
    f.bind(form);
    expect(f.values.rows).toEqual([null, { name: 'x' }]);
    expect(0 in (f.values.rows as unknown[])).toBe(true);
  });

  it('field(null) is not a default: the value in the page is kept', () => {
    const form = mount('<form><input name="a" value="server"></form>');
    const f = createForm({ a: field(null) });
    f.bind(form);
    expect(f.values.a).toBe('server');
    expect(q(form, 'input').value).toBe('server');
  });

  it('ignores minlength, maxlength and pattern where browsers do', () => {
    const form = mount(
      '<form><input name="n" type="number" minlength="5" pattern="x" value="1">' +
        '<textarea name="t" minlength="3" pattern="x">ab</textarea></form>',
    );
    const f = createForm();
    f.bind(form);
    expect(messagesOf(f.controls.n)).toEqual([]);
    expect(messagesOf(f.controls.t)).toEqual(['This field must be at least 3 characters']);
  });

  it('accepts numbers and booleans, typed events, and exposes every state field on the form', async () => {
    const f = createForm({ age: field(), agree: field() });
    f.setValue('age', 42);
    f.setValues({ agree: true });
    expect(f.values).toEqual({ age: '42', agree: 'true' });
    f.reset({ age: 7, agree: false });
    expect(f.values).toEqual({ age: '7', agree: null });
    const seen: (SubmitEvent | undefined)[] = [];
    const onSubmit = f.handleSubmit((_values, event?: SubmitEvent) => {
      seen.push(event);
      expect(f.submitting).toBe(true);
    });
    await onSubmit();
    expect(seen).toEqual([undefined]);
    expect(f.submitting).toBe(false);
    expect(f.submitCount).toBe(1);
  });
});
