import { defOf, Field, isStep, parseDate, type Rule } from './field';
import type { FieldValue, RuleName } from './types';

// Internal DOM helpers: reading/writing inputs, name parsing, HTML attribute rules, labels.

export type FormElement = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
export type Path = readonly (string | number)[];

const FIELD_TAGS = new Set(['INPUT', 'SELECT', 'TEXTAREA']);
const BUTTON_TYPES = new Set(['submit', 'button', 'reset', 'image']);

// tagName checks (not instanceof) keep this working across realms (iframes).
export const isFormRoot = (el: Element): el is HTMLFormElement => el.tagName === 'FORM';

export function isFormElement(node: unknown): node is FormElement {
  const el = node as FormElement | null;
  return !!el && FIELD_TAGS.has(el.tagName) && !BUTTON_TYPES.has(el.type);
}

export const isCheckable = (el: FormElement): el is HTMLInputElement =>
  el.type === 'checkbox' || el.type === 'radio';
const isMultiSelect = (el: FormElement): el is HTMLSelectElement => el.type === 'select-multiple';

/** The name an input is known by: `data-formidate-control` wins over `name`. */
export const nameOf = (el: FormElement): string => el.getAttribute('data-formidate-control') ?? el.name;

// names ----------------------------------------------------------------------

/** A parsed name: its segments, with `null` for `[]` ("each item of the list"). */
export type Parts = readonly (string | number | null)[];

const UNSAFE_SEGMENTS = new Set<unknown>(['__proto__', 'constructor', 'prototype']);
const NAME_RE = /^([^.[\]]+)((?:\[[^[\]]*\]|\.[^.[\]]+)*)$/;
const SEGMENT_RE = /\[([^[\]]*)\]|\.([^.[\]]+)/g;

const parsedNames = new Map<string, Parts | undefined>();

/**
 * Parse a name into the path it points at. One grammar for every name (inputs, declared fields,
 * error slots, names passed to methods), read the way servers do (PHP, Rails, Express `qs`) plus dots:
 *
 * - `email` → email
 * - `address.zip` / `address[zip]` → address › zip
 * - `rows[0].name` / `rows[0][name]` / `rows.0.name` → rows › 0 › name (numbers are list indexes)
 * - `emails[]` / `rows[].name` → `[]` stands for each item of the list
 *
 * A malformed name (`a[b`) is one flat segment. An empty name, or one with a `__proto__` /
 * `constructor` / `prototype` segment, is not a name (`undefined`): names can never reach a prototype.
 */
export function parseName(name: string): Parts | undefined {
  // Every input's name is parsed on each change, so results are kept (bounded: names can be generated).
  if (!parsedNames.has(name)) {
    if (parsedNames.size >= 5000) parsedNames.clear();
    const m = NAME_RE.exec(name);
    const parts: Parts = m
      ? [m[1]!, ...[...m[2]!.matchAll(SEGMENT_RE)].map(([, a, b]) => (a === '' ? null : toSegment(a ?? b!)))]
      : [name];
    parsedNames.set(name, name === '' || parts.some((p) => UNSAFE_SEGMENTS.has(p)) ? undefined : parts);
  }
  return parsedNames.get(name);
}

/**
 * A list index is a plain number up to 999. Anything else (`02134`, a record id like `1532`) is a
 * key, so a name can't make a huge list (`qs` draws the same line, at 20).
 */
const toSegment = (seg: string): string | number => (/^(0|[1-9]\d{0,2})$/.test(seg) ? Number(seg) : seg);

/** The path a name points at; `undefined` when it isn't a name or stands for several paths (`[]`). */
export function pathOf(name: string): Path | undefined {
  const parts = parseName(name);
  return parts?.includes(null) ? undefined : (parts as Path | undefined);
}

const join = (name: string, part: string | number | null): string =>
  typeof part === 'string' ? (name ? `${name}.${part}` : part) : `${name}[${part ?? ''}]`;

/** The canonical name of a path: `address.zip`, `rows[0].name`, `rows[].name`. */
export const toName = (parts: Parts): string => parts.reduce<string>(join, '');

/** The names of `path` and of each path above it, longest first. */
export function idsOf(path: Path): string[] {
  const ids: string[] = [];
  let id = '';
  for (const seg of path) {
    id = join(id, seg);
    ids.unshift(id);
  }
  return ids;
}

/** Is `path` at or under the path `parts` describe? `[]` matches any index. */
export const covers = (parts: Parts, path: Path): boolean =>
  parts.length <= path.length &&
  parts.every((part, i) => (part === null ? typeof path[i] === 'number' : part === path[i]));

/** The paths `parts` stand for in `value`: `[]` becomes one path per item that exists. */
export function expand(value: FieldValue, parts: Parts): Path[] {
  let paths: Path[] = [[]];
  parts.forEach((part, at) => {
    paths =
      part !== null
        ? paths.map((p) => [...p, part])
        : paths.flatMap((p) => {
            const rows = getPath(value, p);
            if (!Array.isArray(rows)) return [];
            // A row that holds nothing (the gap `rows[0]` + `rows[2]` leaves) has no fields to check.
            const used = (row: FieldValue) =>
              at === parts.length - 1 || (row !== null && typeof row === 'object');
            return rows.flatMap((row, i) => (used(row) ? [[...p, i]] : []));
          });
  });
  return paths;
}

/** Named, non-button fields of `root`, in document order (includes `form="id"` associated controls). */
export function elementsOf(root: Element): FormElement[] {
  const all = isFormRoot(root)
    ? Array.from(root.elements)
    : Array.from(root.querySelectorAll('input,select,textarea'));
  return all.filter((el): el is FormElement => isFormElement(el) && nameOf(el) !== '');
}

export interface Located<T> {
  item: T;
  id: string;
  path: Path;
  /** Named `name[]`: its value is a list. */
  list: boolean;
}

/**
 * Resolve the path of each item that has a usable name (`[]` only at the end). In a `name[]` list,
 * positional items (text inputs, error slots) get their index in document order (`emails[]` →
 * `emails[0]`, `emails[1]`, …); checkboxes and `<select multiple>` share the one path `emails`.
 */
function locate<T>(
  items: readonly T[],
  nameFn: (item: T) => string,
  positional: (item: T) => boolean,
): Located<T>[] {
  const counters = new Map<string, number>();
  return items.flatMap((item) => {
    const parts = parseName(nameFn(item));
    if (!parts) return [];
    const list = parts[parts.length - 1] === null;
    let path = (list ? parts.slice(0, -1) : parts) as Path;
    if (path.includes(null as never)) return [];
    if (list && positional(item)) {
      const id = toName(path);
      const index = counters.get(id) ?? 0;
      counters.set(id, index + 1);
      path = [...path, index];
    }
    return [{ item, id: toName(path), path, list: list && path.length < parts.length }];
  });
}

export const locateInputs = (els: readonly FormElement[]): Located<FormElement>[] =>
  locate(els, nameOf, (el) => !isCheckable(el) && !isMultiSelect(el));

export const locateSlots = (slots: readonly HTMLElement[]): Located<HTMLElement>[] =>
  locate(
    slots,
    (el) => el.getAttribute('data-formidate-error') ?? '',
    () => true,
  );

/** The inputs that share a path: one text input, a radio group, a checkbox list. */
export interface Group {
  id: string;
  path: Path;
  list: boolean;
  els: FormElement[];
}

/**
 * Group inputs by the path they hold. Like `FormData`, disabled inputs are left out of a name that
 * still has enabled ones (a name whose inputs are all disabled keeps them, and is itself disabled).
 */
export function groupInputs(elements: readonly FormElement[]): Map<string, Group> {
  const named = new Map<string, FormElement[]>();
  for (const el of elements) {
    const els = named.get(nameOf(el)) ?? [];
    named.set(nameOf(el), els);
    els.push(el);
  }
  const dropped = new Set<FormElement>();
  for (const els of named.values()) {
    const off = els.filter((el) => el.matches(':disabled'));
    if (off.length < els.length) for (const el of off) dropped.add(el);
  }
  const groups = new Map<string, Group>();
  for (const { item, id, path, list } of locateInputs(elements.filter((el) => !dropped.has(el)))) {
    const group = groups.get(id);
    if (group) group.els.push(item);
    else groups.set(id, { id, path, list, els: [item] });
  }
  return groups;
}

/** Several checkboxes or a `<select multiple>` naturally hold a list. */
export const looksLikeArray = (els: FormElement[]): boolean =>
  els.some(isMultiSelect) || els.filter((el) => el.type === 'checkbox').length > 1;

/** Read the value a group of inputs holds. */
export function readGroup(els: FormElement[], asArray: boolean): FieldValue {
  if (asArray) {
    const out: string[] = [];
    for (const el of els) {
      if (isCheckable(el)) {
        if (el.checked) out.push(el.value);
      } else if (isMultiSelect(el)) {
        for (const opt of Array.from(el.selectedOptions)) out.push(opt.value);
      } else if (el.value.trim() !== '') {
        out.push(el.value);
      }
    }
    return out;
  }
  const checkables = els.filter(isCheckable);
  if (checkables.length > 0) return checkables.find((el) => el.checked)?.value ?? null;
  const el = els[els.length - 1]!;
  if (isMultiSelect(el)) return el.selectedOptions[0]?.value ?? null;
  return el.value.trim() === '' ? null : el.value;
}

/** Write a value into a group of inputs (no events are dispatched). */
export function writeGroup(els: FormElement[], value: FieldValue): void {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return;
  const list = Array.isArray(value) ? value.map(String) : value === null ? [] : [value];
  // A hidden input beside a checkbox is the server's fallback for "unchecked": only the boxes are written.
  const boxes = els.some(isCheckable);
  let i = 0;
  for (const el of els) {
    // A boolean from code (`true` → 'true') ticks a lone checkbox whatever its `value`.
    if (isCheckable(el)) el.checked = list.includes(el.value) || (value === 'true' && els.length === 1);
    else if (isMultiSelect(el))
      for (const opt of Array.from(el.options)) opt.selected = list.includes(opt.value);
    else if (el.type !== 'file' && !boxes)
      el.value = Array.isArray(value) ? (list[i++] ?? '') : (value ?? '');
  }
}

// values ---------------------------------------------------------------------

type Tree = FieldValue | undefined;
// biome-ignore lint/suspicious/noExplicitAny: structural assembly of nested values
type Any = any;

export const isObject = (v: unknown): v is { [key: string]: FieldValue } =>
  !!v && typeof v === 'object' && !Array.isArray(v);

/** The value at `path`; `undefined` when nothing is there. Only own keys and list indexes are read. */
export function getPath(value: Tree, path: Path): Tree {
  for (const seg of path) {
    if (Array.isArray(value)) value = typeof seg === 'number' ? value[seg] : undefined;
    else if (isObject(value)) value = Object.hasOwn(value, seg) ? value[seg] : undefined;
    else return undefined;
  }
  return value;
}

/**
 * Set `value` at `path`, copying what it passes through (`copy: false` builds in place). Like `qs`
 * and PHP, a name segment on a list (`a[0]` + `a[k]`) makes it an object.
 */
export function setPath(root: Tree, path: Path, value: FieldValue, copy = true, i = 0): FieldValue {
  if (i === path.length) return value;
  const seg = path[i]!;
  const index = typeof seg === 'number';
  let node: Any = root && typeof root === 'object' ? root : index ? [] : {};
  if (Array.isArray(node) && !index) node = { ...node };
  else if (copy && node === root) node = Array.isArray(node) ? [...node] : { ...node };
  if (index && Array.isArray(node)) for (let j = node.length; j < seg; j++) node[j] = null; // a lone `rows[1]` leaves no hole at 0
  node[seg] = setPath(Object.hasOwn(node, seg) ? node[seg] : undefined, path, value, copy, i + 1);
  return node;
}

/** Remove what is at `path` (a list item is cut out), and the objects that leaves empty. */
export function delPath(root: Tree, path: Path, i = 0): Tree {
  if (i === path.length) return undefined;
  const seg = path[i]!;
  if (getPath(root, [seg]) === undefined) return root;
  const node: Any = Array.isArray(root) ? [...root] : { ...(root as object) };
  const child = delPath(node[seg], path, i + 1);
  if (child !== undefined) node[seg] = child;
  else if (Array.isArray(node)) node.splice(seg as number, 1);
  else delete node[seg];
  return i > 0 && isObject(node) && Object.keys(node).length === 0 ? undefined : node;
}

/** Lay `top` over `base`: objects merge, anything else in `top` wins. `null` never hides a structure. */
export function over(base: Tree, top: Tree): Tree {
  if (top === undefined || (top === null && base && typeof base === 'object')) return base;
  if (!isObject(base) || !isObject(top)) return top;
  const out = { ...base };
  for (const key of Object.keys(top)) out[key] = over(getPath(base, [key]), top[key]) as FieldValue;
  return out;
}

// labels ---------------------------------------------------------------------

const cleanText = (el: Element | null | undefined): string | null => {
  if (!el) return null;
  const clone = el.cloneNode(true) as Element;
  for (const n of Array.from(clone.querySelectorAll('[data-formidate-error],input,select,textarea')))
    n.remove();
  const text = (clone.textContent ?? '')
    .replace(/\s+/g, ' ')
    .replace(/[\s*:]+$/, '')
    .trim();
  return text || null;
};

/** `aria-labelledby` text, else `aria-label`. */
const ariaName = (el: Element | null): string | null => {
  const ids = el?.getAttribute('aria-labelledby')?.split(/\s+/) ?? [];
  const text = ids.map((id) => (id ? cleanText(el!.ownerDocument.getElementById(id)) : null)).filter(Boolean);
  return text.join(' ') || (el?.getAttribute('aria-label') ?? null);
};

/**
 * Human label for a control: its `<label>`, else `aria-labelledby`/`aria-label`. A radio or checkbox
 * group uses its `<fieldset>`'s `<legend>`, else the name of its `role="group"`/`"radiogroup"` container.
 */
export function labelOf(els: FormElement[]): string | null {
  const first = els[0]!; // callers pass non-empty groups
  if (!(els.length > 1 && els.every(isCheckable))) return cleanText(first.labels?.[0]) ?? ariaName(first);
  return (
    cleanText(first.closest('fieldset')?.querySelector('legend')) ??
    ariaName(first.closest('[role=group],[role=radiogroup]')) ??
    ariaName(first)
  );
}

// HTML constraint attributes → rules ------------------------------------------

let patternFlags: 'v' | 'u' | undefined;

const compiles = (source: string, flags: string): boolean => {
  try {
    new RegExp(source, flags);
    return true;
  } catch {
    return false;
  }
};

/**
 * Compile a `pattern` attribute like browsers do: the unanchored source must be valid with the `v`
 * flag (else the attribute is ignored), then it is matched anchored. Engines without `v` use `u`.
 */
function patternOf(source: string): RegExp | null {
  patternFlags ??= compiles('', 'v') ? 'v' : 'u';
  return compiles(source, patternFlags) ? new RegExp(`^(?:${source})$`, patternFlags) : null;
}

/** Like browsers, hidden and readonly inputs are never validated by their attributes. */
const validatable = (el: FormElement): boolean => el.type !== 'hidden' && !(el as HTMLInputElement).readOnly;

/** An element-wise rule reported with `kind`'s message. */
const rule = (kind: RuleName, params: Record<string, unknown>, test: (s: string) => boolean): Rule => ({
  kind,
  params,
  message: undefined,
  each: true,
  test,
});

const ORDERED: Record<string, RegExp> = {
  time: /^\d\d:\d\d(:\d\d(\.\d+)?)?$/,
  month: /^\d{4}-\d\d$/,
  week: /^\d{4}-W\d\d$/,
};

/** Build rules from constraint attributes, skipping kinds already declared in `existing`. */
export function rulesFromAttributes(group: FormElement[], existing: ReadonlySet<RuleName>): Rule[] {
  const els = group.filter(validatable);
  const el = els.find((e) => !isCheckable(e)) ?? els[0];
  if (!el) return [];
  let f = new Field<FieldValue>();
  const want = (kind: RuleName) => !existing.has(kind);
  const attr = (name: string) => el.getAttribute(name);
  const num = (name: string) => {
    const v = attr(name);
    return v === null || v.trim() === '' || Number.isNaN(Number(v)) ? null : Number(v);
  };

  if (want('required') && els.some((e) => e.hasAttribute('required'))) f = f.required();

  const type = el.type;
  if (type === 'email' && want('email')) f = f.email({ multiple: (el as HTMLInputElement).multiple });
  if (type === 'url' && want('url')) f = f.url(); // http(s) only: a `javascript:` URL is not a link
  const extra: Rule[] = [];
  if (type === 'number' || type === 'range') {
    if (want('number')) f = f.number();
    const min = num('min');
    const max = num('max');
    if (min !== null && want('min')) f = f.min(min);
    if (max !== null && want('max')) f = f.max(max);
    // `step` (default 1, `any` = none) counts from `min`, as in browsers. Range inputs snap to it themselves.
    const step = num('step');
    const by = attr('step')?.trim().toLowerCase() === 'any' ? null : step !== null && step > 0 ? step : 1;
    if (type === 'number' && by !== null && want('multipleOf'))
      extra.push(rule('multipleOf', { step: by }, (s) => isStep(Number(s), by, min ?? 0)));
  }
  const lo = attr('min');
  const hi = attr('max');
  if (type === 'date' || type === 'datetime-local') {
    if (want('date')) f = f.date();
    // Like browsers, an unparsable `min`/`max` is ignored.
    if (lo && parseDate(lo) && want('minDate')) f = f.minDate(lo);
    if (hi && parseDate(hi) && want('maxDate')) f = f.maxDate(hi);
  }
  // Browser values of these types sort as strings. A reversed `time` range (overnight) is not checked.
  const order = ORDERED[type];
  if (order && !(type === 'time' && lo && hi && lo > hi)) {
    if (lo && order.test(lo) && want('minDate')) extra.push(rule('minDate', { min: lo }, (s) => s >= lo));
    if (hi && order.test(hi) && want('maxDate')) extra.push(rule('maxDate', { max: hi }, (s) => s <= hi));
  }
  // Like browsers: length limits apply to text-like inputs and textareas, `pattern` to text-like inputs.
  const text = /^(text|search|url|tel|email|password)$/.test(type);
  const minLength = text || type === 'textarea' ? num('minlength') : null;
  const maxLength = text || type === 'textarea' ? num('maxlength') : null;
  if (minLength !== null && want('minLength')) f = f.minLength(minLength);
  if (maxLength !== null && want('maxLength')) f = f.maxLength(maxLength);
  const pattern = text ? attr('pattern') : null;
  const re = pattern ? patternOf(pattern) : null;
  if (re && want('pattern')) f = f.pattern(re);

  return [...defOf(f).rules, ...extra];
}

/**
 * Inputs whose typed text the browser can reject before it reaches `value` (`12e` in a number input
 * reads as `''`): their `validity.badInput` is the only way to know something was typed.
 */
const BAD_INPUT_TYPES: Record<string, 'number' | 'date'> = {
  number: 'number',
  date: 'date',
  'datetime-local': 'date',
  month: 'date',
  week: 'date',
  time: 'date',
};

export const badInputKind = (el: FormElement): 'number' | 'date' | undefined =>
  validatable(el) ? BAD_INPUT_TYPES[el.type] : undefined;

// aria-describedby ------------------------------------------------------------

const describedBy = (el: Element): string[] =>
  (el.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);

/** Add `id` to the element's `aria-describedby`; `false` when it was already there. */
export function describe(el: Element, id: string): boolean {
  const ids = describedBy(el);
  if (ids.includes(id)) return false;
  el.setAttribute('aria-describedby', [...ids, id].join(' '));
  return true;
}

export function undescribe(el: Element, id: string): void {
  const ids = describedBy(el).filter((t) => t !== id);
  if (ids.length) el.setAttribute('aria-describedby', ids.join(' '));
  else el.removeAttribute('aria-describedby');
}
