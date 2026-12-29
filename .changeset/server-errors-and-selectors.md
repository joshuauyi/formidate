---
'formidate': minor
---

- **Server errors:** `form.setErrors({ email: 'Already registered', 'address.zip': ['Unknown ZIP'] })`
  shows errors that didn't come from a rule. Keys are control or input names, as Laravel, Rails and
  others return them. The errors clear when the control's value changes, on the next submit, on
  `reset()`, or with `form.clearErrors(name?)`.
- **React, large forms:** `useFormInstance()` creates a form without re-rendering the component;
  `useControl(form, name)` and `useFormSelector(form, selector)` re-render only the components that
  read the part that changed.
- Size limits: core 9 kB → 9.25 kB and React 9 kB → 9.5 kB, to make room for these and for the
  fixes in this release; the CDN limit stays at 9.5 kB.
