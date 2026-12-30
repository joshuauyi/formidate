// A name is a path into the form's values, and anything that takes a name takes any path.
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { z } from 'zod';
import { createForm, type FieldValue, field } from './index';
import { blur, messagesOf, mount, submit, tick, type } from './test-utils';

afterEach(() => {
  document.body.innerHTML = '';
});

const q = (root: Element, name: string) => root.querySelector<HTMLInputElement>(`[name="${name}"]`)!;

describe('names without a page', () => {
  it('gives every declared name its own control and keeps values nested', () => {
    const form = createForm({
      email: field().required(),
      'address.street': field().label('Street').required(),
      'address.zip': field()
        .label('ZIP')
        .required()
        .pattern(/^\d{5}$/, 'Enter a 5-digit ZIP'),
    });
    expect(Object.keys(form.controls)).toEqual(['email', 'address.street', 'address.zip']);
    expect(form.values.address).toEqual({ street: null, zip: null });
    expect(form.controls['address.zip'].error).toBe('ZIP is required');
    expect(form.controls['address.zip'].name).toBe('address.zip');
    form.setValue('address.zip', '123');
    expect(form.controls['address.zip'].issues).toEqual([{ message: 'Enter a 5-digit ZIP', path: [] }]);
    form.setValues({ email: 'a@b.co', address: { street: '12 Main St', zip: '90210' } });
    expect(form.valid).toBe(true);
    expect(form.values.address).toEqual({ street: '12 Main St', zip: '90210' });
  });

  it('control() answers for any path: its value and every issue at or under it', () => {
    const form = createForm({
      'address.street': field().label('Street').required(),
      'address.zip': field().label('ZIP').required(),
    });
    const address = form.control('address');
    expect(address.value).toEqual({ street: null, zip: null });
    expect(address.issues).toEqual([
      { message: 'Street is required', path: ['street'] },
      { message: 'ZIP is required', path: ['zip'] },
    ]);
    expect(address.valid).toBe(false);
    expect(form.control('address')).toBe(address); // same snapshot until it changes
    expect(form.control('address.zip')).toBe(form.controls['address.zip']);
    form.setValue('address.zip', '90210');
    expect(messagesOf(form.control('address'))).toEqual(['Street is required']);
    expect(form.control('address').dirty).toBe(true);
  });

  it('every method takes any path', () => {
    const form = createForm({
      'address.street': field().required(),
      'address.zip': field().required(),
    });
    form.touch('address.zip');
    expect(form.controls['address.zip'].touched).toBe(true);
    expect(form.controls['address.street'].touched).toBe(false);
    expect(form.control('address').touched).toBe(true);
    form.untouch('address');
    expect(form.touched).toBe(false);
    form.touch('address');
    expect(form.controls['address.street'].touched).toBe(true);

    form.disable('address.zip');
    expect(form.controls['address.zip'].status).toBe('disabled');
    expect(messagesOf(form.control('address'))).toEqual(['This field is required']);
    form.disable('address');
    expect(form.valid).toBe(true);
    form.enable('address');
    expect(form.controls['address.zip'].disabled).toBe(false);

    form.setValues({ 'address.street': 'x', 'address.zip': '1' });
    form.setErrors({ 'address.zip': 'Unknown ZIP' });
    expect(form.controls['address.zip'].error).toBe('Unknown ZIP');
    expect(form.controls['address.street'].valid).toBe(true);
    form.clearErrors('address');
    expect(form.valid).toBe(true);
    form.reset({ 'address.zip': '90210' });
    expect(form.values.address).toEqual({ street: null, zip: '90210' });
    expect(form.dirty).toBe(false);
  });

  it('leaves a disabled path out of what is submitted', async () => {
    const form = createForm({ 'address.street': field('Main St'), 'address.zip': field('1') });
    form.disable('address.zip');
    const received: unknown[] = [];
    await form.handleSubmit((values) => void received.push(values))();
    expect(received).toEqual([{ address: { street: 'Main St' } }]);
    expect(form.values.address).toEqual({ street: 'Main St', zip: '1' });
  });

  it('declared names are written one way', () => {
    expect(() => createForm({ 'address[zip]': field() })).toThrow(/write "address.zip"/);
    expect(() => createForm({ 'rows.0.name': field() })).toThrow(/write "rows\[0\].name"/);
    expect(() => createForm({ '__proto__.polluted': field('x') })).toThrow(/can't be a field name/);
    expect(() => createForm({ 'rows[].kind': field('x') })).toThrow(/every row/);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('`[]` stands for every row that exists', () => {
    const form = createForm({
      'guests[].name': field().label('Guest name').required(),
      'guests[].email': field().email(),
      'tags[]': field().maxLength(3),
    });
    expect(form.values).toEqual({ guests: [], tags: [] });
    expect(form.valid).toBe(true);
    expect(Object.keys(form.controls)).toEqual([]);
    form.setValues({
      guests: [
        { name: 'Ada', email: 'ada@example.com' },
        { name: null, email: 'nope' },
      ],
      tags: ['ok', 'too long'],
    });
    expect(Object.keys(form.controls)).toEqual([
      'guests[0].name',
      'guests[1].name',
      'guests[0].email',
      'guests[1].email',
      'tags[0]',
      'tags[1]',
    ]);
    expect(form.controls['guests[1].name']?.error).toBe('Guest name is required');
    expect(form.control('guests').issues).toEqual([
      { message: 'Guest name is required', path: [1, 'name'] },
      { message: 'This field must be a valid email address', path: [1, 'email'] },
    ]);
    expect(form.control('guests[0]').valid).toBe(true);
    expect(form.controls['tags[1]']?.error).toBe('This field must be at most 3 characters');
    form.setValue('guests[1].name', 'Bob');
    expect(form.controls['guests[1].name']?.valid).toBe(true);
  });

  it('runs custom and sameAs rules at the path, and sameAs can target any name', () => {
    const seen: unknown[] = [];
    const form = createForm({
      'account.password': field().label('Password').required(),
      'account.confirm': field().label('Confirmation').sameAs('account.password'),
      'account.name': field().custom((value, ctx) => {
        seen.push([value, ctx.name, ctx.values.account]);
        return value === 'admin' ? 'Reserved' : null;
      }),
      repeat: field().sameAs('account.password', '{label} must match {target}'),
    });
    form.setValues({ account: { password: 'a', confirm: 'b', name: 'admin' }, repeat: 'b' });
    expect(form.controls['account.confirm'].error).toBe('Confirmation must match Password');
    expect(form.controls['account.name'].error).toBe('Reserved');
    expect(seen.at(-1)).toEqual(['admin', 'account.name', { password: 'a', confirm: 'b', name: 'admin' }]);
    expect(form.controls.repeat.error).toBe('This field must match Password');
  });

  it('fills in defaults and uses the name as {name}', () => {
    const form = createForm({
      'address.country': field('US').oneOf(['US', 'CA'], '{name}: {value} is not served'),
      'address.zip': field(),
    });
    expect(form.values.address).toEqual({ country: 'US', zip: null });
    expect(form.dirty).toBe(false);
    form.setValue('address.country', 'FR');
    expect(form.controls['address.country'].error).toBe('address.country: FR is not served');
    expect(form.controls['address.country'].dirty).toBe(true);
    expect(form.controls['address.zip'].dirty).toBe(false);
  });

  it('a schema can sit at any name, next to fields under it, in either order', async () => {
    const schema = z.object({ zip: z.string().nullable(), street: z.string({ error: 'Street?' }) });
    for (const fields of [
      { address: schema, 'address.zip': field().required('ZIP?') },
      { 'address.zip': field().required('ZIP?'), address: schema },
    ]) {
      const form = createForm(fields);
      expect(form.values).toEqual({ address: { zip: null } });
      form.setValue('address', { zip: null, street: null });
      expect(await form.validate()).toBe(false);
      expect(messagesOf(form.controls.address).sort()).toEqual(['Street?', 'ZIP?']);
      expect(messagesOf(form.controls['address.zip'])).toEqual(['ZIP?']);
      expect(messagesOf(form.control('address.street'))).toEqual(['Street?']);
    }
    const nested = createForm({ 'profile.age': z.coerce.number().min(18, 'Too young') });
    nested.setValue('profile.age', '12');
    expect(nested.controls['profile.age'].error).toBe('Too young');
    nested.setValue('profile.age', '30');
    const received: unknown[] = [];
    await nested.handleSubmit((values) => void received.push(values))();
    expect(received).toEqual([{ profile: { age: 30 } }]);
  });

  it('async rules run per path, also for every row', async () => {
    const taken = vi.fn(async (value: string) => (value === 'ada@x.co' ? 'Taken' : null));
    const form = createForm({ 'guests[].email': field().email().async(taken) });
    form.setValue('guests', [{ email: 'ada@x.co' }, { email: 'bob@x.co' }, { email: 'nope' }]);
    expect(await form.validate()).toBe(false);
    expect(taken.mock.calls.map(([value]) => value)).toEqual(['ada@x.co', 'bob@x.co']);
    expect(form.controls['guests[0].email']?.error).toBe('Taken');
    expect(form.controls['guests[1].email']?.valid).toBe(true);
    expect(form.control('guests').issues.map((i) => i.path)).toEqual([
      [0, 'email'],
      [2, 'email'],
    ]);
  });

  it('addFields() and removeFields() take any name', () => {
    const form = createForm({ address: field() }).addFields({ 'address.zip': field().required() });
    expect(form.valid).toBe(false);
    expect(Object.keys(form.controls)).toEqual(['address', 'address.zip']);
    form.removeFields('address.zip');
    expect(form.valid).toBe(true);
    expect(Object.keys(form.controls)).toEqual(['address']);
  });

  it('types values, output, controls and names', () => {
    const form = createForm({
      email: field().required(),
      'address.zip': field().required(),
      'address.street': field(),
      'guests[].name': field().required(),
      'rows[0].qty': field(),
      'tags[]': field(),
    });
    expectTypeOf(form.values).toEqualTypeOf<{
      email: string | null;
      address: { zip: string | null; street: string | null };
      guests: { name: string | null }[];
      rows: { qty: string | null }[];
      tags: (string | null)[];
    }>();
    expectTypeOf(form.controls['address.zip'].value).toEqualTypeOf<string | null>();
    expectTypeOf(form.controls['guests[0].name']).toEqualTypeOf<
      (typeof form.controls)['guests[1].name'] | undefined
    >();
    expectTypeOf(form.control('address').value).toEqualTypeOf<{
      zip: string | null;
      street: string | null;
    }>();
    expectTypeOf(form.control('guests[3].name').value).toEqualTypeOf<string | null>();
    expectTypeOf(form.control('guests[3]').value).toEqualTypeOf<{ name: string | null }>();
    form.setValue('address.zip', '1');
    form.setValue('guests', [{ name: 'Ada' }]);
    form.touch('tags[0]');
    // @ts-expect-error not a name of this form
    form.touch('address.city');
    // @ts-expect-error a zip is not an object
    form.setValue('address.zip', { a: '1' });
    // @ts-expect-error only declared names (and `control()`) are typed controls
    void form.controls.address;
    void form.handleSubmit((values) => {
      expectTypeOf(values.address).toEqualTypeOf<{ zip: string; street: string | null }>();
      expectTypeOf(values.guests).toEqualTypeOf<{ name: string }[]>();
    });
    // a declared list or object takes the shape of the names under it
    const both = createForm({ guests: field.array().minItems(1), 'guests[].name': field().required() });
    expectTypeOf(both.values.guests).toEqualTypeOf<{ name: string | null }[]>();
    expectTypeOf(both.controls.guests.value).toEqualTypeOf<{ name: string | null }[]>();
    // flat forms keep their exact types
    const plain = createForm({ a: field().required(), n: z.coerce.number() });
    expectTypeOf(plain.values).toEqualTypeOf<{ a: string | null; n: FieldValue }>();
    expectTypeOf(plain.controls.a.value).toEqualTypeOf<string | null>();
    expectTypeOf(plain.touch)
      .parameter(0)
      .toEqualTypeOf<'a' | 'n' | `n.${string}` | `n[${string}` | undefined>();
  });
});

describe('names in the page', () => {
  it('every input is a control under its name, however the name is spelled', () => {
    const form = mount(`<form>
      <input name="email" value="a@b.co">
      <input name="address[street]" value="Main St"><input name="address.zip" required>
      <input name="rows[0][qty]" value="1"><input name="rows.1.qty" value="2">
      <input name="a[][b]" value="ignored"><input name="constructor[x]" value="ignored">
    </form>`);
    const f = createForm();
    f.bind(form);
    expect(Object.keys(f.controls)).toEqual([
      'email',
      'address.street',
      'address.zip',
      'rows[0].qty',
      'rows[1].qty',
    ]);
    expect(f.values).toEqual({
      email: 'a@b.co',
      address: { street: 'Main St', zip: null },
      rows: [{ qty: '1' }, { qty: '2' }],
    });
    expect(f.controls['address.zip']?.error).toBe('This field is required');
    expect(f.control('address').invalid).toBe(true);
    f.setValue('rows[1].qty', 5);
    expect(q(form, 'rows.1.qty').value).toBe('5');
    blur(q(form, 'address.zip'));
    expect(f.controls['address.zip']?.touched).toBe(true);
    expect(f.controls['address.street']?.touched).toBe(false);
  });

  it('validates nested inputs, routes errors to their slots and labels them from the page', async () => {
    const form = mount(`<form>
      <label for="street">Street</label><input id="street" name="address.street">
      <p data-formidate-error="address.street"></p>
      <label for="zip">ZIP code</label><input id="zip" name="address[zip]">
      <p data-formidate-error="address.zip"></p>
    </form>`);
    const f = createForm({
      'address.street': field().required(),
      'address.zip': field()
        .required()
        .pattern(/^\d{5}$/, 'Enter a 5-digit ZIP'),
    });
    f.bind(form);
    const slot = (name: string) => form.querySelector(`[data-formidate-error="${name}"]`)!;
    expect(slot('address.zip').textContent).toBe('');
    type(q(form, 'address[zip]'), '123');
    blur(q(form, 'address[zip]'));
    expect(slot('address.zip').textContent).toBe('Enter a 5-digit ZIP');
    expect(slot('address.street').textContent).toBe('');
    expect(q(form, 'address[zip]').getAttribute('aria-invalid')).toBe('true');
    expect(submit(form).defaultPrevented).toBe(true);
    expect(slot('address.street').textContent).toBe('Street is required');
    type(q(form, 'address.street'), '12 Main St');
    type(q(form, 'address[zip]'), '90210');
    expect(f.valid).toBe(true);
    expect(f.values.address).toEqual({ street: '12 Main St', zip: '90210' });
    const received: unknown[] = [];
    await f.handleSubmit((values) => void received.push(values))();
    expect(received).toEqual([{ address: { street: '12 Main St', zip: '90210' } }]);
  });

  it('checks every row, including rows added later', async () => {
    const form = mount(`<form>
      <input name="guests[0][name]" value="Ada"><input name="guests[0][email]" value="ada@example.com">
    </form>`);
    const f = createForm({
      'guests[].name': field().label('Guest name').required(),
      'guests[].email': field().email('Bad email'),
    });
    f.bind(form);
    expect(f.valid).toBe(true);
    form.insertAdjacentHTML(
      'beforeend',
      '<input name="guests[1][name]"><input name="guests[1][email]" value="nope">',
    );
    await tick();
    expect(f.control('guests').issues).toEqual([
      { message: 'Guest name is required', path: [1, 'name'] },
      { message: 'Bad email', path: [1, 'email'] },
    ]);
    expect(f.controls['guests[1].email']?.error).toBe('Bad email');
    expect(f.dirty).toBe(true); // a row was added
    form.querySelectorAll('[name^="guests[1]"]').forEach((el) => void el.remove());
    await tick();
    expect(f.dirty).toBe(false);
    expect(Object.keys(f.controls)).toEqual(['guests[0].name', 'guests[0].email']);
  });

  it('checks each row of a positional list', () => {
    const form = mount(
      '<form><input name="emails[]" value="a@b.co"><input name="emails[]" value="x"></form>',
    );
    const f = createForm({ 'emails[]': field().email('Bad email') });
    f.bind(form);
    expect(f.controls['emails[1]']?.error).toBe('Bad email');
    expect(f.control('emails').issues).toEqual([{ message: 'Bad email', path: [1] }]);
  });

  it('a kind declared for the path wins over the same HTML attribute', () => {
    const form = mount('<form><input name="address.zip" required minlength="5" value="1"></form>');
    const f = createForm({ 'address.zip': field().required('ZIP?').minLength(3, 'Too short') });
    f.bind(form);
    expect(messagesOf(f.controls['address.zip'])).toEqual(['Too short']);
  });

  it('a default is written into its own input only, and a path without inputs is empty again', async () => {
    const form = mount(
      '<form><input name="address.country"><input name="address.street" value="Main St"><input name="address.zip"></form>',
    );
    const f = createForm({ 'address.country': field('US'), 'address.zip': field() });
    f.bind(form);
    expect(q(form, 'address.country').value).toBe('US');
    expect(q(form, 'address.street').value).toBe('Main St');
    expect(f.values.address).toEqual({ country: 'US', street: 'Main St', zip: null });
    expect(f.dirty).toBe(false);
    form.replaceChildren();
    await tick();
    expect(f.values.address).toEqual({ country: null, zip: null });
  });

  it('infer: false reads only inputs at or under a declared name', () => {
    const form = mount(
      '<form><input name="address.zip" value="1"><input name="address.extra" value="x"><input name="other" value="y"></form>',
    );
    const f = createForm({ 'address.zip': field(), profile: z.object({}) }, { infer: false });
    f.bind(form);
    expect(f.values).toEqual({ address: { zip: '1' }, profile: null });
    expect(Object.keys(f.controls)).toEqual(['address.zip', 'profile']);
  });

  it('a declared field keeps its value when a later bind() has no input for it (wizard steps)', () => {
    const one = mount('<form><input name="account.email"></form>');
    const two = mount('<form><input name="plan" value="pro"></form>');
    const f = createForm({ 'account.email': field().required(), plan: field() });
    f.bind(one);
    type(q(one, 'account.email'), 'a@b.co');
    f.bind(two);
    expect(f.values).toEqual({ account: { email: 'a@b.co' }, plan: 'pro' });
    expect(f.valid).toBe(true);
  });
});

describe('review of the naming model', () => {
  it('values can be set after unbind()', () => {
    const el = mount('<form><input name="email" value="a"></form>');
    const f = createForm({ email: field() });
    f.bind(el);
    f.unbind();
    expect(f.values.email).toBe('a');
    f.setValue('email', 'b');
    expect(f.values.email).toBe('b');
    f.reset({ email: 'c' });
    expect(f.values.email).toBe('c');
  });

  it('a field named like a list property is an ordinary key', async () => {
    const f = createForm({ length: field(), width: field(), 'box.length': field() });
    f.setValues({ length: '10', width: '4', 'box.length': '3' });
    expect(f.values).toEqual({ length: '10', width: '4', box: { length: '3' } });
    expect(typeof f.control('toString' as never).value).not.toBe('function');
    expect(f.control('toString' as never).valid).toBe(true);
  });

  it('a large or zero-padded number in a name is a key, not a list index', () => {
    const el = mount(
      '<form><input name="qty[1532]" value="1"><input name="zip[02134]" value="x"><input name="rows[999]" value="y"></form>',
    );
    const f = createForm({ 'rows[]': field().required() });
    f.bind(el);
    const values: Record<string, unknown> = f.values;
    expect(values.qty).toEqual({ 1532: '1' });
    expect(values.zip).toEqual({ '02134': 'x' });
    expect(Object.keys(f.controls)).toContain('qty.1532');
    expect((f.values.rows as unknown[]).length).toBe(1000);
  });

  it('a gap between rows is not a row to validate', async () => {
    const el = mount('<form><input name="g[0].name" value="a"><input name="g[2].name" value="c"></form>');
    const f = createForm({ 'g[].name': field().required() });
    f.bind(el);
    expect(f.valid).toBe(true);
    expect(Object.keys(f.controls)).toEqual(['g[0].name', 'g[2].name']);
  });

  it('a wizard step that comes back gets its values back', () => {
    const f = createForm({ 'account.email': field().required(), plan: field() });
    const one = mount('<form><input name="account.email"></form>');
    f.bind(one);
    type(q(one, 'account.email'), 'a@b.co');
    f.bind(mount('<form><input name="plan" value="pro"></form>'));
    const again = mount('<form><input name="account.email"></form>');
    f.bind(again);
    expect(q(again, 'account.email').value).toBe('a@b.co');
    expect(f.values).toEqual({ account: { email: 'a@b.co' }, plan: 'pro' });
  });

  it('setErrors() keeps every error of one call, whatever the order of its keys', () => {
    for (const errors of [
      { 'address.zip': 'Unknown ZIP', address: 'Address not found' },
      { address: 'Address not found', 'address.zip': 'Unknown ZIP' },
    ]) {
      const f = createForm({ 'address.zip': field(), 'address.street': field() });
      f.setErrors(errors);
      expect(f.control('address').issues).toHaveLength(2);
      f.setErrors({ address: null });
      expect(f.valid).toBe(true);
    }
  });

  it('enable() of a name under a disabled one holds', () => {
    const el = mount('<form><input name="address.zip"><input name="address.street"></form>');
    const f = createForm({ 'address.zip': field(), 'address.street': field() });
    f.bind(el);
    f.disable('address');
    f.enable('address.zip');
    f.refresh();
    expect(q(el, 'address.zip').disabled).toBe(false);
    expect(q(el, 'address.street').disabled).toBe(true);
    expect(f.controls['address.zip'].disabled).toBe(false);
  });

  it('a disabled row stays with its inputs when rows are renumbered', async () => {
    const el = mount(
      '<form><input name="g[0].name" value="a"><input name="g[1].name" value="b"><input name="g[2].name" value="c"></form>',
    );
    const f = createForm({ 'g[].name': field().required() });
    f.bind(el);
    f.disable('g[1]');
    expect(q(el, 'g[1].name').disabled).toBe(true);
    q(el, 'g[1].name').remove();
    q(el, 'g[2].name').name = 'g[1].name';
    await tick();
    expect(q(el, 'g[1].name').disabled).toBe(false);
    expect(f.values.g).toEqual([{ name: 'a' }, { name: 'c' }]);
  });

  it('rows made from code under a disabled name are disabled', () => {
    const f = createForm({ 'items[].sku': field().required() });
    f.bind(mount('<form><input name="other"></form>'));
    f.disable('items');
    f.setValue('items', [{ sku: null }]);
    expect(f.controls['items[0].sku']?.disabled).toBe(true);
    expect(f.valid).toBe(true);
  });

  it('a row that comes back at the same index takes the value set meanwhile', async () => {
    const el = mount('<form><input name="g[0].name" value="a"><input name="g[1].name" value="b"></form>');
    const f = createForm({ 'g[].name': field() });
    f.bind(el);
    q(el, 'g[1].name').remove();
    await tick();
    f.setValue('g', [{ name: 'a' }, { name: 'B2' }]);
    el.insertAdjacentHTML('beforeend', '<input name="g[1].name">');
    await tick();
    expect(q(el, 'g[1].name').value).toBe('B2');
  });

  it('declaring a name keeps what the names under it hold', () => {
    const f = createForm({ 'address.country': field('US') }).addFields({
      address: z.object({ country: z.string() }),
    });
    expect(f.values.address).toEqual({ country: 'US' });
  });

  it('untouch() of a name under a touched one leaves the rest touched', () => {
    const f = createForm({ 'address.zip': field(), 'address.street': field(), email: field() });
    f.touch();
    f.untouch('address.zip');
    expect(f.controls['address.zip'].touched).toBe(false);
    expect(f.controls['address.street'].touched).toBe(true);
    expect(f.controls.email.touched).toBe(true);
  });

  it('unbind() keeps the result of an async check', async () => {
    const f = createForm({ email: field().async(async () => 'Taken') });
    f.bind(mount('<form><input name="email" value="a@b.co"></form>'));
    await f.validate();
    f.unbind();
    expect(f.valid).toBe(false);
    expect(f.controls.email.error).toBe('Taken');
  });

  it('leaves the right disabled rows out of what is submitted', async () => {
    const el = mount('<form><input name="e[1]" value="b" disabled><input name="e[2]" value="c"></form>');
    const f = createForm();
    f.bind(el);
    el.insertAdjacentHTML('afterbegin', '<input name="e[0]" value="a" disabled>');
    await tick();
    const out: unknown[] = [];
    await f.handleSubmit((values) => void out.push(values))();
    expect(out).toEqual([{ e: ['c'] }]);
  });

  it('normalizes values inside objects and lists like any other', () => {
    const f = createForm({ 'address.zip': field().required().email(), 'address.n': field() });
    f.setValue('address', { zip: '', n: 5 } as never);
    expect(f.values.address).toEqual({ zip: null, n: '5' });
    expect(f.dirty).toBe(true);
    f.setValue('address.n', null);
    expect(f.dirty).toBe(false);
  });

  it('a declared list submits the rows declared under it', () => {
    const f = createForm({ guests: field.array().minItems(1), 'guests[].name': field().required() });
    void f.handleSubmit((values) => {
      expectTypeOf(values.guests).toEqualTypeOf<{ name: string }[]>();
    });
  });
});
