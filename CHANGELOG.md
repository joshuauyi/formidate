# Changelog

## 2.0.0-beta.1

### Minor Changes

- f2056e0: One rule for names: **a name is a path into the form's values, and anything that takes a name takes any name.**
  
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
- 329c209: Breaking changes (v2 is still in beta):
  
  - `field.array(defaults?)` replaces the `.array()` chain method, which silently dropped a default
    or a schema set before it. Write `field.array().minItems(1)` instead of `field().array().minItems(1)`.
  - `url('message')` now works like every other rule; options still go first when you have them:
    `url({ allowLocal: true }, 'message')`.
  - `ControlState.untouched` and `ControlState.pristine` are removed; use `!touched` and `!dirty`.
  - The `html` option now only controls rules from HTML attributes. Creating controls for undeclared
    inputs has its own option, `infer` (default `true`): `{ infer: false }` reads only inputs at or
    under a name you declared and keeps their attribute rules.
  - Async rules start when the form is first used (`bind()`, `subscribe()`, a value change or
    `validate()`), not when it is created, so a React render no longer sends requests.
  
  Improvements:
  
  - Changed attributes are followed automatically: toggling `required`, `disabled` (also on a
    `<fieldset>`), `readonly`, `min`, `pattern`, `name`, `type`, … on a bound input no longer needs
    `form.refresh()`.
  - `form.submitting` and `form.submitCount` join the other getters, so every field of `getState()`
    can be read from the form.
  - `setValue()`, `setValues()` and `reset()` accept numbers and booleans in their types, as they
    always did at runtime (new type: `FormInput<F>`).
  - `handleSubmit` handlers can declare their event type: `(values, event?: SubmitEvent) => …`.
  - Like browsers, `minlength`/`maxlength` are ignored on inputs that aren't text-like, and `pattern`
    outside text-like inputs.
  
  Fixes:
  
  - `setValue()` and `reset()` no longer overwrite the hidden input that sits beside a checkbox as its
    "unchecked" fallback.
  - A row added to a control disabled with `disable()` is disabled too, and the control keeps its value.
  - After `enable()`, the inputs' `disabled` attribute decides again (it used to be ignored for good).
  - A listener that throws during a submit no longer leaves the form stuck in `submitting`.
  - An input that is removed and put back no longer keeps a stale `aria-describedby` after `unbind()`.
  - A declared control whose inputs were removed is emptied once, not on every later change of the page.
    It is also enabled again if only its inputs were disabled.
  - An input that leaves its control (disabled row, changed `name`) no longer keeps `aria-invalid` or
    the old error element in `aria-describedby`.
  - A lone `rows[1][name]` input gives `[null, { name }]` instead of an array with a hole.
  - `field(null)` no longer counts as a default that blanks the value rendered in the page.
- 329c209: - **Server errors:** `form.setErrors({ email: 'Already registered', 'address.zip': ['Unknown ZIP'] })`
    shows errors that didn't come from a rule. Keys are control or input names, as Laravel, Rails and
    others return them. The errors clear when the control's value changes, on the next submit, on
    `reset()`, or with `form.clearErrors(name?)`.
  - **React, large forms:** `useFormInstance()` creates a form without re-rendering the component;
    `useControl(form, name)` and `useFormSelector(form, selector)` re-render only the components that
    read the part that changed.
  - Size limits: core 9 kB → 9.25 kB and React 9 kB → 9.5 kB, to make room for these and for the
    fixes in this release; the CDN limit stays at 9.5 kB.

### Patch Changes

- 329c209: Fixes from the post-release review:
  
  - Clicking in a bound form no longer leaves a `pointercancel` listener on the document each time
    (they piled up and kept an unbound form in memory).
  - `reset(values)` no longer throws when the form has a control named like an `Object.prototype`
    member (`toString`, `valueOf`, …), and such names are no longer filled in as message placeholders.
  - `date()` rejects a date-time whose UTC offset doesn't exist (`+99:99`); an offset without a colon
    (`+0530`) now parses in every engine.
  - `number()` and the other number rules reject a very long non-number in linear time.
  - Inputs added later to a form inside an iframe are picked up.
  - Large forms stay fast: the work done on each keystroke now grows in step with the number of
    inputs (it used to grow with its square once many inputs had errors).

## 2.0.0-beta.0

### Major Changes

- Formidate 2.0 is a rewrite; see MIGRATION.md for upgrading from 1.x.

  - **Zero config:** `createForm().bind('#form')` validates a plain HTML form from its constraint
    attributes (`required`, `type`, `minlength`, `pattern`, …); undeclared inputs become controls.
  - **Typed, immutable `field()` builder** with Zod-compatible rules (`email()` ≈ `z.email()`,
    `url()` ≈ `z.httpUrl()`, ISO `date()`, …); messages are templates or functions, translatable via
    `configure()`.
  - **Standard Schema** support: Zod, Valibot, Yup, ArkType and others, with typed output.
  - **Store API:** immutable snapshots, `subscribe()` (works with React, Svelte, Vue), `validate()`,
    `handleSubmit()` with `submitting`/`submitCount`, `reset(values?)`.
  - **Async rules** with `AbortSignal` and debounce.
  - **DOM:** server-style names (`a[b]`, `a[0][b]`, `emails[]`), dynamic inputs picked up
    automatically, accessible errors (`aria-invalid`, `aria-describedby`, `[data-formidate-error]`),
    focus on the first invalid input, native submit/reset handling.
  - **React:** `useForm` from `formidate/react`.
  - **Packaging:** zero dependencies, ESM-only with types, CDN build `dist/formidate.iife.js`, ~8.5 kB.
