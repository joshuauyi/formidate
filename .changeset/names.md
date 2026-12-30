---
'formidate': minor
---

One rule for names: **a name is a path into the form's values, and anything that takes a name takes any name.**

```ts
const form = createForm({
  'address.zip': field().label('ZIP').required().pattern(/^\d{5}$/),
  'guests[].name': field().required(), // every row
  'guests[].email': field().email().async(isTaken),
});

form.values.address.zip; // values stay nested
form.controls['address.zip'].error; // one control per declared field and per input, by name
form.control('address').issues; // any name: every issue at or under it
form.setValue('guests[0].name', 'Ada');
form.touch('address');
form.disable('guests[1]');
useControl(form, 'address.zip');
```

- Fields can be declared at any name (`'address.zip'`, `'guests[0].name'`), and `[]` stands for every row that exists (`'guests[].name'`, `'emails[]'`), including rows added later.
  Every rule works there, `schema()` and `async()` included.
- `setValue`, `setValues`, `reset`, `touch`, `untouch`, `disable`, `enable`, `setErrors`, `clearErrors`, `sameAs` and `useControl` take any name.
- New: `form.control(name)` returns the state at any name, also one without a control of its own.
- New types: `ControlName<F>` (every name of a form) and `ValueAt<F, Name>`.
- `{name}` in a message is the full name (`guests[1].name`).

Breaking changes (v2 is still in beta):

- **Every input is its own control.**
  Inputs `address[street]` and `address[zip]` used to be one control `address`; they are now `controls['address.street']` and `controls['address.zip']`.
  `values.address` is still `{ street, zip }`, and `form.control('address')` gives the combined state.
  Text inputs named `emails[]` are `emails[0]`, `emails[1]`, …; checkboxes and `<select multiple>` still share one control.
- **Names have one spelling in code**: `address.zip`, `rows[0].name`, `rows[].name`.
  Declaring `'address[zip]'` or a name with a `__proto__`-like segment throws.
  Input `name` attributes can still use server style (`address[zip]`, `rows[0][name]`).
- An input whose name has `[]` before the end (`a[][b]`) is ignored; it used to be a flat control.
- A number above 999 or with a leading zero in a name is a key, not a list index: `qty[1532]` is `{ qty: { 1532: … } }`, so a record id can't make a huge list.
- After `unbind()` the form keeps the values and async results it had, and `setValue()` / `reset()` work on them.
  A declared field whose step is shown again (`bind()` to a new element) gets its value written back.
- An error from `setErrors()` clears when the value at its own name changes, not when anything in the same top-level control changes.
- A disabled nested input (`address.zip`) stays in `values` and is left out of what is submitted, like a disabled top-level input.
- A default belongs to its own input: `'address.country': field('US')` no longer clears sibling inputs when it connects.
  When a field's inputs are removed, it is empty again (its default is not restored).
- A value set from code for more rows than the page has is not kept beside the inputs: the bound inputs are the value.
- Size limits: 11 kB for the core, React and CDN bundles (the core is 10.6 kB; it was 9.2 kB).
