// Errors set from code (`setErrors`): the server's answer to a submit.
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createForm, field } from './index';
import { messagesOf, mount, submit, type } from './test-utils';

afterEach(() => {
  document.body.innerHTML = '';
});

describe('setErrors / clearErrors', () => {
  it('marks the control invalid and touched, next to its rule errors', () => {
    const f = createForm({ email: field('a@example.com').required().email(), name: field('Jo') });
    expect(f.valid).toBe(true);
    f.setErrors({ email: 'That email is already registered' });
    expect(f.controls.email.error).toBe('That email is already registered');
    expect(f.controls.email.issues).toEqual([{ message: 'That email is already registered', path: [] }]);
    expect(f.controls.email.touched).toBe(true);
    expect(f.controls.email.invalid).toBe(true);
    expect(f.controls.name.touched).toBe(false);
    expect(f.valid).toBe(false);
  });

  it('accepts several messages, ignores unknown names, and null clears', () => {
    const f = createForm({ a: field('x'), b: field('y') });
    f.setErrors({ a: ['One', 'Two'], nope: 'ignored' });
    expect(messagesOf(f.controls.a)).toEqual(['One', 'Two']);
    f.setErrors({ a: null, b: 'B' });
    expect(messagesOf(f.controls.a)).toEqual([]);
    expect(messagesOf(f.controls.b)).toEqual(['B']);
    f.setErrors({ b: 'Replaced' });
    expect(messagesOf(f.controls.b)).toEqual(['Replaced']);
  });

  it('drops the errors when the value changes, on reset, and with clearErrors()', () => {
    const f = createForm({ a: field('x'), b: field('y') });
    f.setErrors({ a: 'A', b: 'B' });
    f.setValue('a', 'changed');
    expect(f.controls.a.valid).toBe(true);
    expect(f.controls.b.error).toBe('B'); // other controls keep theirs
    f.clearErrors('b');
    expect(f.valid).toBe(true);
    f.setErrors({ a: 'A', b: 'B' });
    f.clearErrors();
    expect(f.valid).toBe(true);
    f.setErrors({ a: 'A' });
    f.reset();
    expect(messagesOf(f.controls.a)).toEqual([]);
    expect(f.controls.a.touched).toBe(false);
  });

  it('a new submit starts without the previous errors, so the same values can be sent again', async () => {
    const f = createForm({ password: field('secret').required() });
    const sent: unknown[] = [];
    const save = f.handleSubmit((values) => {
      sent.push(values);
      f.setErrors({ password: 'Wrong password' });
    });
    await save();
    expect(f.controls.password.error).toBe('Wrong password');
    await save();
    expect(sent).toHaveLength(2);
  });

  it('routes input names with a path to that input, its slot and aria-invalid', () => {
    const form = mount(
      `<form><input name="address.street" value="1 Main St"><p data-formidate-error="address.street"></p>
        <input name="address.zip" value="abc"><p data-formidate-error="address.zip"></p></form>`,
    );
    const f = createForm({ address: z.object({ street: z.string(), zip: z.string() }) });
    f.bind(form);
    f.setErrors({ 'address.zip': 'Unknown ZIP code', 'address[street]': ['No such street'] });
    const [street, zip] = Array.from(form.querySelectorAll('input'));
    expect(f.controls.address.issues).toEqual([
      { message: 'Unknown ZIP code', path: ['zip'] },
      { message: 'No such street', path: ['street'] },
    ]);
    expect(zip!.getAttribute('aria-invalid')).toBe('true');
    expect(form.querySelector('[data-formidate-error="address.zip"]')!.textContent).toBe('Unknown ZIP code');
    expect(form.querySelector('[data-formidate-error="address.street"]')!.textContent).toBe('No such street');
    // each error stays until the value at its own path changes
    type(zip!, '12345');
    expect(messagesOf(f.controls.address)).toEqual(['No such street']);
    type(street!, '2 Main St');
    expect(f.valid).toBe(true);
    expect(street!.hasAttribute('aria-invalid')).toBe(false);
  });

  it('the native submit gate lets a resubmit through', () => {
    const form = mount('<form><input name="a" value="x"></form>');
    const f = createForm();
    f.bind(form);
    f.setErrors({ a: 'Rejected' });
    expect(f.valid).toBe(false);
    expect(submit(form).defaultPrevented).toBe(false);
    expect(f.valid).toBe(true);
  });
});
