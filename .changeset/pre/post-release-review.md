---
'formidate': patch
---

Fixes from the post-release review:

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
