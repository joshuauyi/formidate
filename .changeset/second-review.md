---
'formidate': minor
---

Breaking changes (v2 is still in beta):

- `field.array(defaults?)` replaces the `.array()` chain method, which silently dropped a default
  or a schema set before it. Write `field.array().minItems(1)` instead of `field().array().minItems(1)`.
- `url('message')` now works like every other rule; options still go first when you have them:
  `url({ allowLocal: true }, 'message')`.
- `ControlState.untouched`, `ControlState.pristine`, `ControlState.status` and `ControlState.errors`
  are removed; use `!touched`, `!dirty`, the `disabled` / `pending` / `invalid` / `valid` flags, and
  `error` (first message) or `issues.map((i) => i.message)` (all of them).
- Declaring a control whose name contains a path (`'address.zip'`, `'rows[0]'`) throws: such inputs
  belong to the control `address` / `rows`, so the declared one could never bind.
- The `html` option now only controls rules from HTML attributes. Creating controls for undeclared
  inputs has its own option, `infer` (default `true`): `{ infer: false }` gives a form exactly the
  controls you declared and keeps their attribute rules.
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
