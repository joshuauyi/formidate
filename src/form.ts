import { formatMessage, type ResolvedOptions, resolveOptions } from './config';
import {
  ancestorIds,
  badInputKind,
  describe,
  elementsOf,
  type FormElement,
  getPath,
  groupByKey,
  groupByPath,
  isCheckable,
  isFormElement,
  isFormRoot,
  type Located,
  labelOf,
  locateInputs,
  locateSlots,
  looksLikeArray,
  nameOf,
  type Path,
  parseName,
  readValue,
  rulesFromAttributes,
  undescribe,
  writeValue,
} from './dom';
import { defOf, Field, type FieldDef, type Rule } from './field';
import type { StandardSchemaV1 } from './standard-schema';
import type {
  AnyField,
  ControlState,
  DynamicFields,
  FieldsMap,
  FieldValue,
  FormInput,
  FormOptions,
  FormOutput,
  FormState,
  FormValues,
  InvalidSubmitHandler,
  Issue,
  Listener,
  Message,
  PreventableEvent,
  RuleName,
  SubmitHandler,
  Values,
} from './types';

/** "Not validated yet" marker for the schema/async caches. */
const UNSET: unique symbol = Symbol('unset');

interface SchemaRun {
  value: FieldValue | typeof UNSET;
  issues: Issue[];
  output: unknown;
  pending: boolean;
  promise: Promise<void> | undefined;
}

interface AsyncRun {
  value: FieldValue | typeof UNSET;
  error: string | null;
  pending: boolean;
  controller: AbortController | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  start: (() => void) | undefined;
  promise: Promise<void> | undefined;
}

/** Internal state of one control. */
interface Entry {
  readonly name: string;
  readonly def: FieldDef;
  /** Created from an undeclared input (`infer: true`); removed again with its last input. */
  readonly inferred: boolean;
  /** Rules from HTML attributes, per input path (`[]` = the control itself). */
  htmlRules: { path: Path; label: string | null; rules: Rule[] }[];
  /** Number/date inputs whose typed text the browser rejected (`validity.badInput`), checked live. */
  badInput: { el: HTMLInputElement; path: Path; kind: 'number' | 'date'; label: string | null }[];
  domLabel: string | null;
  value: FieldValue;
  initial: FieldValue;
  /** The value came from code; it is written into the inputs when they first connect. */
  explicit: boolean;
  /** Connected to inputs at least once since `bind()` (the initial value is settled). */
  attached: boolean;
  /** Has inputs in the page right now. */
  bound: boolean;
  touched: boolean;
  /** `touch()` or a submit: every input of the control shows its errors. */
  touchedAll: boolean;
  /** Inputs that lost focus (by element, so a touched row stays with its row when others are removed). */
  touchedEls: WeakSet<Element>;
  disabled: boolean;
  /**
   * What code asked for: `true` (`disable()`) also disables inputs that join later; `false`
   * (`enable()`) is applied to the inputs once, after which their `disabled` attribute decides again.
   */
  disabledByCode: boolean | undefined;
  sync: Issue[];
  /** Errors set from code (`setErrors`), usually the server's; dropped when the value changes. */
  external: Issue[];
  /** The value `external` was set for. */
  externalFor: FieldValue;
  schema: SchemaRun;
  async: AsyncRun;
  snapshot: ControlState | undefined;
}

const freshSchema = (): SchemaRun => ({
  value: UNSET,
  issues: [],
  output: undefined,
  pending: false,
  promise: undefined,
});

const freshAsync = (): AsyncRun => ({
  value: UNSET,
  error: null,
  pending: false,
  controller: undefined,
  timer: undefined,
  start: undefined,
  promise: undefined,
});

const isEmpty = (v: FieldValue): boolean => v === null || v === '' || (Array.isArray(v) && v.length === 0);

/** Deep equality for field values (strings, `null`, arrays, plain objects); object key order doesn't matter. */
function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b))
    return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => equal((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
  );
}

const sameList = <T>(a: readonly T[], b: readonly T[], eq: (x: T, y: T) => boolean = Object.is): boolean =>
  a.length === b.length && a.every((x, i) => eq(x, b[i]!));

const sameIssue = (a: Issue, b: Issue): boolean => a.message === b.message && sameList(a.path, b.path);

const isPromise = (v: unknown): v is PromiseLike<unknown> =>
  typeof (v as PromiseLike<unknown> | null)?.then === 'function';

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Deep-freeze structured values so snapshots can't be mutated from outside. */
function freeze<T extends FieldValue>(v: T): T {
  if (v !== null && typeof v === 'object' && !Object.isFrozen(v)) {
    for (const child of Object.values(v)) freeze(child);
    Object.freeze(v);
  }
  return v;
}

/**
 * Normalize a value from code: blank and `false` → `null`, numbers and `true` → strings (`true` ticks a
 * checkbox, see writeValue), structures copied and frozen.
 */
function normalize(v: unknown): FieldValue {
  if (v === undefined || v === null || v === false) return null;
  if (typeof v === 'string') return v.trim() === '' ? null : v;
  if (typeof v === 'number' || v === true) return String(v);
  return freeze(structuredClone(v) as FieldValue);
}

const toIssues = (issues: readonly StandardSchemaV1.Issue[]): Issue[] =>
  issues.map((i) => ({
    message: i.message,
    path: (i.path ?? []).map((seg) => {
      const key = typeof seg === 'object' ? seg.key : seg;
      return typeof key === 'number' ? key : String(key);
    }),
  }));

let errorIds = 0;

/** The touched inputs of one control, by path id (`0.email`). */
interface TouchedPaths {
  /** Ids of the touched input paths. */
  at: Set<string>;
  /** Those ids and the ids of their ancestors. */
  under: Set<string>;
}

/** What an error slot looked like before Formidate wrote to it. */
interface SlotOriginal {
  text: string;
  hidden: HTMLElement['hidden'];
  id: string;
}

/** Attributes whose change re-scans the bound inputs. */
const WATCHED =
  'name data-formidate-control type form disabled readonly required multiple min max step minlength maxlength pattern'.split(
    ' ',
  );

/**
 * A form: a set of controls, their validation state, and (optionally) a bound DOM element.
 * Create with {@link createForm}. All state reads return immutable snapshots.
 */
export class Form<F extends FieldsMap = DynamicFields> {
  private readonly entries = new Map<string, Entry>();
  private readonly options: ResolvedOptions;
  private readonly listeners = new Set<Listener<F>>();
  private state: FormState<F> | undefined;
  /** The last delivered snapshot: kept when nothing changed, so listeners aren't called for nothing. */
  private delivered: FormState<F> | undefined;
  private valuesCache: Values | undefined;
  private busy = false;
  private attempts = 0;
  /** Not in use yet (only constructed, e.g. during a render): async rules wait. */
  private idle = true;
  private emitting = false;
  private emitAgain = false;

  // DOM binding
  private root: Element | null = null;
  /** `form="id"` controls outside the root, listened to directly. */
  private outside = new Set<FormElement>();
  private observer: MutationObserver | undefined;
  private gateRun = 0;
  private held: EventTarget[] | undefined;
  private resetTimer: ReturnType<typeof setTimeout> | undefined;
  private addedNoValidate = false;
  private readonly ariaInvalid = new Set<Element>();
  private readonly describedBy = new Map<Element, Set<string>>();
  /** Original state of the error slots we wrote to, restored on unbind. */
  private readonly slots = new Map<HTMLElement, SlotOriginal>();

  constructor(fields?: F, options?: FormOptions) {
    this.options = resolveOptions(options);
    if (fields) for (const [name, f] of Object.entries(fields)) this.create(name, f, false);
    this.revalidate(true);
  }

  // state ---------------------------------------------------------------------------

  /** Current immutable snapshot. Returns the same object until something changes. */
  getState = (): FormState<F> => {
    if (this.state) return this.state;
    const controls: Record<string, ControlState> = {};
    const values: Values = {};
    let valid = true;
    let invalid = false;
    let pending = false;
    let dirty = false;
    let touched = false;
    const prev = this.delivered;
    let same = !!prev && Object.keys(prev.controls).length === this.entries.size;
    for (const e of this.entries.values()) {
      const c = this.controlState(e);
      controls[e.name] = c;
      same &&= (prev!.controls as Record<string, ControlState>)[e.name] === c;
      values[e.name] = e.value;
      if (c.disabled) continue;
      valid &&= c.valid;
      invalid ||= c.invalid;
      pending ||= c.pending;
      dirty ||= c.dirty;
      touched ||= c.touched;
    }
    if (same && prev!.submitting === this.busy && prev!.submitCount === this.attempts) {
      this.state = prev;
      return prev!;
    }
    this.state = Object.freeze({
      values: Object.freeze(values) as FormValues<F>,
      controls: Object.freeze(controls) as FormState<F>['controls'],
      valid,
      invalid,
      pending,
      dirty,
      touched,
      submitting: this.busy,
      submitCount: this.attempts,
    });
    return this.state;
  };

  /** Current values by control name (disabled controls included). */
  get values(): FormValues<F> {
    return this.getState().values;
  }
  /** Current {@link ControlState} snapshots by control name. */
  get controls(): FormState<F>['controls'] {
    return this.getState().controls;
  }
  /** Every enabled control passes and nothing is pending. */
  get valid(): boolean {
    return this.getState().valid;
  }
  /** At least one enabled control has an error. */
  get invalid(): boolean {
    return this.getState().invalid;
  }
  /** A schema or async rule is still running (or debouncing). */
  get pending(): boolean {
    return this.getState().pending;
  }
  /** At least one enabled control differs from its initial value. */
  get dirty(): boolean {
    return this.getState().dirty;
  }
  /** At least one enabled control was touched. */
  get touched(): boolean {
    return this.getState().touched;
  }
  /** A `handleSubmit` handler is running. */
  get submitting(): boolean {
    return this.busy;
  }
  /** Submit attempts through `handleSubmit` since the last `reset()`. */
  get submitCount(): number {
    return this.attempts;
  }

  /**
   * Subscribe to state changes. The listener runs immediately with the current state and after every
   * change; returns an unsubscribe function. Satisfies `useSyncExternalStore` and the Svelte store contract.
   */
  subscribe = (listener: Listener<F>): (() => void) => {
    this.listeners.add(listener);
    if (this.idle) {
      this.idle = false;
      for (const e of this.entries.values()) this.schedule(e);
    }
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  };

  // commands --------------------------------------------------------------------------

  /** Set one control's value (mirrored into bound inputs) and validate. */
  setValue<K extends keyof F & string>(name: K, value: FormInput<F>[K]): void {
    this.setValues({ [name]: value } as FormInput<F>);
  }

  /** Set several values at once and validate. Unknown names are ignored. */
  setValues(values: FormInput<F>): void {
    const groups = this.groups();
    for (const [name, value] of Object.entries(values)) {
      const e = this.entries.get(name);
      if (!e) continue;
      e.value = normalize(value);
      e.explicit = true;
      this.write(e, groups.get(e.name));
    }
    this.revalidate();
  }

  /** Validate everything now (flushing debounced async rules) and resolve to the form's validity. */
  async validate(): Promise<boolean> {
    this.pull();
    this.revalidate();
    // Schemas can start async rules when they settle, so wait in rounds (bounded).
    for (let round = 0; round < 20; round++) {
      const waits: Promise<void>[] = [];
      for (const e of this.entries.values()) {
        clearTimeout(e.async.timer);
        e.async.start?.();
        if (e.schema.pending && e.schema.promise) waits.push(e.schema.promise);
        if (e.async.pending && e.async.promise) waits.push(e.async.promise);
      }
      if (waits.length === 0) break;
      await Promise.all(waits);
    }
    return this.getState().valid;
  }

  /**
   * Wrap a submit handler. The returned function prevents the default action, ignores re-entry while
   * submitting, touches every control and waits for validation; then it calls `onValid(output)`, or
   * focuses the first invalid input and calls `onInvalid(state)`. Errors thrown by the handlers propagate.
   */
  handleSubmit =
    <E extends PreventableEvent = PreventableEvent>(
      onValid: SubmitHandler<F, E>,
      onInvalid?: InvalidSubmitHandler<F, E>,
    ): ((event?: E) => Promise<void>) =>
    async (event) => {
      event?.preventDefault?.();
      if (this.busy) return;
      this.dropErrors(); // a new attempt: the last response's errors no longer apply
      this.busy = true;
      this.attempts++;
      try {
        this.setTouched(undefined, true); // inside `try`: a listener that throws must not leave `submitting` set
        if (await this.validate()) {
          await onValid(this.output(), event);
        } else {
          if (this.options.focusOnError) this.focusFirstInvalid();
          await onInvalid?.(this.getState(), event);
        }
      } finally {
        this.busy = false;
        this.emit();
      }
    };

  /** Restore initial values (optionally replacing them first), clear touched/dirty/submitCount and revalidate. */
  reset(values?: FormInput<F>): void {
    const groups = this.groups();
    for (const e of this.entries.values()) {
      if (values && Object.hasOwn(values, e.name)) {
        e.initial = normalize((values as Values)[e.name]);
        e.explicit = true;
      }
      this.resetAsync(e);
      e.value = e.initial;
      e.touched = e.touchedAll = false;
      e.touchedEls = new WeakSet();
      e.schema = freshSchema();
      e.external = [];
      this.write(e, groups.get(e.name));
    }
    this.attempts = 0;
    this.revalidate();
  }

  /**
   * Show errors that didn't come from a rule, usually the server's answer to a submit. Keys are
   * control or input names as servers report them (`email`, `address.zip`, `rows[0][name]`); unknown
   * names are ignored. The controls become invalid and touched. The errors stay until the control's
   * value changes, the form is submitted again, or `reset()` / `clearErrors()`.
   *
   * @example form.setErrors({ email: 'That email is already registered' })
   */
  setErrors(errors: Readonly<Record<string, string | readonly string[] | null | undefined>>): void {
    const seen = new Set<Entry>();
    for (const [name, messages] of Object.entries(errors)) {
      const { key, path } = parseName(name);
      const e = this.entries.get(key);
      if (!e) continue;
      if (!seen.has(e)) {
        seen.add(e);
        e.external = [];
        e.externalFor = e.value;
      }
      const list = typeof messages === 'string' ? [messages] : (messages ?? []);
      if (list.length) e.touched = e.touchedAll = true;
      e.external = [...e.external, ...list.map((message) => ({ message, path }))];
    }
    this.emit();
  }

  /** Remove the errors set with `setErrors()` from one control (or all, when omitted). */
  clearErrors(name?: keyof F & string): void {
    if (this.dropErrors(name)) this.emit();
  }

  /** Mark one control (or all, when omitted) as touched. */
  touch(name?: keyof F & string): void {
    this.setTouched(name, true);
  }

  /** Mark one control (or all, when omitted) as untouched. */
  untouch(name?: keyof F & string): void {
    this.setTouched(name, false);
  }

  /** Exclude a control from validation and submitted output (bound inputs get `disabled`). */
  disable(name: keyof F & string): void {
    this.setDisabled(name, true);
  }

  /** Include a disabled control again (bound inputs lose `disabled`) and validate it. */
  enable(name: keyof F & string): void {
    this.setDisabled(name, false);
  }

  /** Add (or replace) controls. */
  addFields<G extends FieldsMap>(fields: G): Form<F & G> {
    for (const [name, f] of Object.entries(fields)) this.create(name, f, false);
    this.refresh();
    return this as unknown as Form<F & G>;
  }

  /** Remove controls. While bound, inputs still in the page come back as inferred controls (`infer: true`). */
  removeFields(...names: (keyof F & string)[]): void {
    for (const name of names) {
      const e = this.entries.get(name);
      if (e) this.cancelAsync(e);
      this.entries.delete(name);
    }
    this.refresh();
  }

  // DOM -------------------------------------------------------------------------------

  /**
   * Bind to a `<form>` (or any container), by element or CSS selector: reads and writes input values,
   * tracks touched state, infers rules from HTML attributes, wires accessible errors, follows inputs
   * added or removed later, and gates native submission. Returns an unbind function.
   */
  bind(target: Element | string): () => void {
    const root = typeof target === 'string' ? document.querySelector(target) : target;
    if (!root) throw new Error(`[formidate] bind(): no element matches "${String(target)}"`);
    if (root === this.root) return this.unbind;
    this.unbind();
    this.root = root;

    if (isFormRoot(root) && !root.noValidate) {
      root.noValidate = true;
      this.addedNoValidate = true;
    }
    // On the root, not the document: a form removed without unbind() is then garbage-collected.
    this.listen(root, true);
    this.observer = new MutationObserver(this.onMutations);
    this.observer.observe(root, { childList: true, subtree: true, attributeFilter: WATCHED });
    this.refresh();
    return this.unbind;
  }

  /**
   * Re-scan the bound inputs: new inputs join (or create) controls, controls inferred from inputs that
   * are gone are removed, and labels, HTML rules and `disabled` are re-read. Runs automatically when
   * inputs are added or removed or their attributes change, so calling it is rarely needed (a changed
   * `<label>` text, or an attribute of a `form="id"` input outside the bound element). Unbound, it
   * only validates.
   */
  refresh(): void {
    const root = this.root;
    if (!root) {
      this.revalidate();
      return;
    }
    const all = elementsOf(root);
    const outside = new Set(all.filter((el) => !root.contains(el)));
    for (const el of this.outside) this.listen(el, false);
    for (const el of outside) this.listen(el, true);
    this.outside = outside;
    // `disable()`/`enable()` reach the inputs here, before grouping (which leaves disabled inputs
    // out of a control that still has enabled ones), so rows added to a disabled control join it.
    for (const el of all) {
      const byCode = this.entries.get(parseName(nameOf(el)).key)?.disabledByCode;
      if (byCode !== undefined && el.disabled !== byCode) el.disabled = byCode;
    }
    const groups = groupByKey(all);
    for (const [key, els] of groups) {
      const e =
        this.entries.get(key) ?? (this.options.infer ? this.create(key, new Field(), true) : undefined);
      if (e) this.attach(e, els);
    }
    for (const e of this.entries.values()) {
      if (groups.has(e.name) || !e.bound) continue; // input-less controls keep their value
      if (e.inferred) {
        this.cancelAsync(e);
        this.entries.delete(e.name);
      } else {
        // All inputs removed (e.g. the last list row): empty once, as if it never had inputs.
        e.bound = e.explicit = false;
        e.disabled = e.disabledByCode === true;
        e.value = e.def.array ? freeze([]) : null;
        e.htmlRules = [];
        e.badInput = [];
      }
    }
    this.revalidate();
  }

  /** Detach from the bound element and undo everything Formidate added to it. */
  unbind = (): void => {
    const root = this.root;
    if (!root) return;
    for (const el of [root, ...this.outside]) this.listen(el, false);
    this.outside.clear();
    this.observer?.disconnect();
    this.observer = undefined;
    clearTimeout(this.resetTimer);
    this.held = undefined;
    for (const e of this.entries.values()) {
      e.attached = e.bound = false; // a later bind() starts fresh
      this.resetAsync(e); // no requests for an unmounted form; re-run on the next bind() or validate()
    }
    if (this.addedNoValidate && isFormRoot(root)) root.noValidate = false;
    this.addedNoValidate = false;
    for (const el of this.ariaInvalid) el.removeAttribute('aria-invalid');
    this.ariaInvalid.clear();
    for (const [el, ids] of this.describedBy) for (const id of ids) undescribe(el, id);
    this.describedBy.clear();
    for (const [slot, was] of this.slots) {
      slot.textContent = was.text;
      slot.hidden = was.hidden;
      if (was.id) slot.id = was.id;
      else slot.removeAttribute('id');
    }
    this.slots.clear();
    this.root = null;
    this.emit();
  };

  // internals: controls ---------------------------------------------------------------

  private create(name: string, f: AnyField | StandardSchemaV1, inferred: boolean): Entry {
    if (parseName(name).key !== name)
      throw new Error(
        `[formidate] "${name}" can't be a control: inputs with that name belong to "${parseName(name).key}"`,
      );
    const old = this.entries.get(name);
    if (old) this.cancelAsync(old);
    const def = defOf(f instanceof Field ? f : new Field().schema(f));
    const value = normalize(def.defaultValue ?? (def.array ? [] : null));
    const e: Entry = {
      name,
      def,
      inferred,
      htmlRules: [],
      badInput: [],
      domLabel: null,
      value,
      initial: value,
      explicit: def.defaultValue != null,
      attached: false,
      bound: false,
      touched: false,
      touchedAll: false,
      touchedEls: new WeakSet(),
      disabled: false,
      disabledByCode: undefined,
      sync: [],
      external: [],
      externalFor: null,
      schema: freshSchema(),
      async: freshAsync(),
      snapshot: undefined,
    };
    this.entries.set(name, e);
    return e;
  }

  /** Connect a control to its inputs: label, HTML rules, `disabled`, value. Idempotent (runs on every refresh). */
  private attach(e: Entry, els: FormElement[]): void {
    e.domLabel = labelOf(els);
    // Attributes describe one input, so their rules apply per input path (each `emails[]` row).
    const declared = new Set<RuleName>(e.def.rules.map((r) => r.kind));
    e.htmlRules =
      this.options.html && !e.def.schema
        ? groupByPath(els)
            .map((g) => ({
              path: g.path,
              label: g.path.length ? labelOf(g.els) : null,
              rules: rulesFromAttributes(g.els, declared),
            }))
            .filter((g) => g.rules.length > 0)
        : [];
    e.badInput = this.options.html
      ? locateInputs(els).flatMap(({ item, path }) => {
          const kind = badInputKind(item);
          const label = path.length ? labelOf([item]) : null;
          return kind ? [{ el: item as HTMLInputElement, path, kind, label }] : [];
        })
      : [];
    e.disabled = els.every((el) => el.matches(':disabled'));
    if (!e.disabledByCode) e.disabledByCode = undefined; // `enable()` is applied; the DOM decides from here
    // Code values are written when inputs connect; after that the DOM is the source of truth.
    if (e.explicit && !e.bound) {
      this.write(e, els);
    } else {
      e.value = this.read(e, els);
      if (!e.attached) e.initial = e.value;
    }
    e.attached = e.bound = true;
  }

  private read(e: Entry, els: FormElement[]): FieldValue {
    return freeze(readValue(els, e.def.array || (e.inferred && looksLikeArray(els))));
  }

  /** Re-read bound inputs, for values set without events (autofill, scripts). Returns whether any changed. */
  private pull(): boolean {
    if (!this.root) return false;
    const groups = this.groups();
    let changed = false;
    for (const e of this.entries.values()) {
      const els = groups.get(e.name);
      if (!els || !e.bound) continue;
      const value = this.read(e, els);
      if (equal(value, e.value)) continue;
      e.value = value;
      e.explicit = false;
      changed = true;
    }
    return changed;
  }

  private groups(): Map<string, FormElement[]> {
    return this.root ? groupByKey(elementsOf(this.root)) : new Map();
  }

  /** Write the value into the inputs; checkboxes/radios then give back the value they hold (`true` → the box's `value`). */
  private write(e: Entry, els: FormElement[] | undefined): void {
    if (!els) return;
    writeValue(els, e.value);
    if (!els.every(isCheckable)) return;
    const value = this.read(e, els);
    if (equal(e.initial, e.value)) e.initial = value;
    e.value = value;
  }

  private dropErrors(name?: string): boolean {
    let dropped = false;
    for (const e of this.entries.values()) {
      if ((name !== undefined && e.name !== name) || e.external.length === 0) continue;
      e.external = [];
      dropped = true;
    }
    return dropped;
  }

  private setTouched(name: string | undefined, touched: boolean): void {
    for (const e of this.entries.values()) {
      if (name !== undefined && e.name !== name) continue;
      e.touched = e.touchedAll = touched;
      e.touchedEls = new WeakSet();
    }
    this.emit();
  }

  private setDisabled(name: string, disabled: boolean): void {
    const e = this.entries.get(name);
    if (!e) return;
    e.disabled = disabled;
    // `enable()` reaches the inputs once: those in the page now, or at the next `bind()`. Bound with
    // no inputs there is nothing to enable, and inputs that come later decide for themselves.
    e.disabledByCode = disabled || e.bound || !this.root ? disabled : undefined;
    if (disabled) this.resetAsync(e); // re-run when enabled again
    this.refresh(); // writes `disabled` to the inputs and re-reads them
  }

  private allValues(): Values {
    if (!this.valuesCache) {
      this.valuesCache = {};
      for (const e of this.entries.values()) this.valuesCache[e.name] = e.value;
    }
    return this.valuesCache;
  }

  private output(): FormOutput<F> {
    const out: Record<string, unknown> = {};
    for (const e of this.entries.values()) {
      if (!e.disabled) out[e.name] = e.def.schema ? e.schema.output : e.value;
    }
    return out as FormOutput<F>;
  }

  private label(e: Entry | undefined, fallback: string = this.options.fallbackLabel): string {
    return e?.def.label ?? e?.domLabel ?? fallback;
  }

  private message(
    e: Entry,
    kind: RuleName,
    params: Readonly<Record<string, unknown>>,
    custom: Message | undefined,
    label: string | null = null,
    value: FieldValue = e.value,
  ): string {
    const ctx = { ...params, label: label ?? this.label(e), name: e.name, value };
    return formatMessage(custom ?? this.options.messages[kind], ctx);
  }

  // internals: validation -------------------------------------------------------------

  /** Re-run sync rules everywhere, (re)start schema and async checks whose value changed, notify. */
  private revalidate(idle = false): void {
    this.idle = idle;
    this.valuesCache = undefined;
    for (const e of this.entries.values()) {
      if (e.external.length && !equal(e.value, e.externalFor)) e.external = [];
      e.sync = e.disabled ? [] : this.syncIssues(e);
      if (!e.disabled) this.runSchema(e);
    }
    for (const e of this.entries.values()) this.runAsync(e);
    this.emit();
  }

  private syncIssues(e: Entry): Issue[] {
    const v = e.value;
    // Text the browser rejected (`12e` in a number input) reads as '' — report it instead of "required".
    const bad = e.badInput.filter((b) => b.el.validity?.badInput);
    const issues: Issue[] = bad.map((b) => ({
      message: this.message(e, b.kind, {}, undefined, b.label),
      path: b.path,
    }));
    if (bad.some((b) => b.path.length === 0)) return issues;
    const unreadable = new Set(bad.map((b) => b.path.join('.')));
    // Chained rules always run, also next to a schema; schema fields get no HTML rules (see attach()).
    for (const rule of e.def.rules) this.check(e, rule, v, [], null, issues);
    for (const { path, label, rules } of e.htmlRules) {
      if (unreadable.has(path.join('.'))) continue;
      const sub = path.length ? getPath(v, path) : v;
      for (const rule of rules) this.check(e, rule, sub, path, label, issues);
    }
    const values = this.allValues();
    for (const { target, message } of e.def.sameAs) {
      if (equal(v, values[target] ?? null)) continue;
      const targetLabel = this.label(this.entries.get(target), target);
      issues.push({ message: this.message(e, 'sameAs', { target: targetLabel }, message), path: [] });
    }
    for (const rule of e.def.custom) {
      const result = rule(v, { values, name: e.name });
      if (typeof result === 'string' && result) issues.push({ message: result, path: [] });
    }
    return issues;
  }

  /** Apply one rule at `path`; element-wise rules report each failing list entry at its own path. */
  private check(
    e: Entry,
    rule: Rule,
    value: FieldValue,
    path: Path,
    label: string | null,
    out: Issue[],
  ): void {
    const fail = (at: Path, failed: FieldValue) =>
      out.push({ message: this.message(e, rule.kind, rule.params, rule.message, label, failed), path: at });
    if (!rule.each) {
      if (!rule.test(value)) fail(path, value);
    } else if (Array.isArray(value)) {
      value.forEach((item, i) => {
        if (typeof item === 'string' && item !== '' && !rule.test(item)) fail([...path, i], item);
      });
    } else if (typeof value === 'string' && value !== '' && !rule.test(value)) {
      fail(path, value);
    }
  }

  private runSchema(e: Entry): void {
    const schema = e.def.schema;
    if (!schema || (e.schema.value !== UNSET && equal(e.schema.value, e.value))) return;
    const run = { ...freshSchema(), value: e.value };
    e.schema = run;
    const apply = (result: StandardSchemaV1.Result<unknown>) => {
      run.issues = result.issues ? toIssues(result.issues) : [];
      run.output = result.issues ? undefined : result.value;
      run.pending = false;
    };
    let result: ReturnType<StandardSchemaV1['~standard']['validate']>;
    try {
      result = schema['~standard'].validate(e.value);
    } catch (err) {
      result = { issues: [{ message: errorMessage(err) }] };
    }
    if (!isPromise(result)) {
      apply(result);
      return;
    }
    run.pending = true;
    run.promise = Promise.resolve(result).then(
      (r) => {
        if (!this.live(e, run)) return; // stale, reset, removed or replaced
        apply(r);
        this.runAsync(e);
        this.emit();
      },
      (err: unknown) => {
        if (!this.live(e, run)) return;
        apply({ issues: [{ message: errorMessage(err) }] });
        this.emit();
      },
    );
  }

  private runAsync(e: Entry): void {
    const rules = e.def.async;
    if (rules.length === 0) return;
    if (e.disabled || e.sync.length || e.schema.pending || e.schema.issues.length || isEmpty(e.value)) {
      this.resetAsync(e);
      return;
    }
    // Done or in flight for this value (or still waiting for the form's first use).
    if (e.async.value !== UNSET && equal(e.async.value, e.value)) {
      this.schedule(e);
      return;
    }
    this.resetAsync(e);
    const run = e.async;
    const value = e.value;
    run.value = value;
    run.pending = true;

    run.start = () => {
      run.start = undefined;
      const controller = new AbortController();
      run.controller = controller;
      run.promise = (async () => {
        let error: string | null = null;
        for (const { rule } of rules) {
          let result: unknown;
          try {
            result = await rule(value, { values: this.allValues(), name: e.name, signal: controller.signal });
          } catch {
            if (controller.signal.aborted) return;
            result = this.message(e, 'async', {}, undefined);
          }
          if (!this.live(e, run)) return; // superseded
          if (typeof result === 'string' && result) {
            error = result;
            break;
          }
        }
        run.error = error;
        run.pending = false;
        run.controller = undefined;
        this.emit();
      })();
    };

    this.schedule(e);
  }

  /**
   * Start a waiting run, now or after its debounce. Runs wait for validate() while the form is only
   * constructed (a React render must not send requests) and without a DOM (SSR: no requests or
   * timers, and the snapshot (pending) matches the one the browser hydrates with).
   */
  private schedule(e: Entry): void {
    const run = e.async;
    if (!run.start || run.timer !== undefined || this.idle || typeof document === 'undefined') return;
    const debounce = Math.max(...e.def.async.map((r) => r.debounce));
    if (debounce > 0) run.timer = setTimeout(run.start, debounce);
    else run.start();
  }

  /** Is this run still the current one, for a control that is still in the form? */
  private live(e: Entry, run: SchemaRun | AsyncRun): boolean {
    return this.entries.get(e.name) === e && (e.schema === run || e.async === run);
  }

  /** Cancel the async run and forget its result, so the rules run again for the same value. */
  private resetAsync(e: Entry): void {
    this.cancelAsync(e);
    e.async = freshAsync();
  }

  /** Stop the async run's timer and request. Callers then replace the run or remove the control. */
  private cancelAsync(e: Entry): void {
    clearTimeout(e.async.timer);
    e.async.controller?.abort();
  }

  private controlState(e: Entry): ControlState {
    const issues: Issue[] = e.disabled
      ? []
      : [
          ...e.sync,
          ...e.schema.issues,
          ...(e.async.error ? [{ message: e.async.error, path: [] }] : []),
          ...e.external,
        ];
    const pending = !e.disabled && (e.schema.pending || e.async.pending);
    const invalid = issues.length > 0; // a disabled control has no issues
    const dirty = !equal(e.value, e.initial);
    const next: ControlState = {
      name: e.name,
      label: this.label(e),
      value: e.value,
      error: issues[0]?.message ?? null,
      issues,
      valid: !invalid && !pending,
      invalid,
      pending,
      touched: e.touched,
      dirty,
      disabled: e.disabled,
    };
    // Structural sharing: keep the previous snapshot when nothing changed (cheap memoization for UIs).
    const prev = e.snapshot;
    if (
      prev &&
      prev.value === next.value &&
      prev.label === next.label &&
      prev.pending === next.pending &&
      prev.touched === next.touched &&
      prev.dirty === next.dirty &&
      prev.disabled === next.disabled &&
      sameList(prev.issues, next.issues, sameIssue)
    ) {
      return prev;
    }
    e.snapshot = Object.freeze(next);
    return e.snapshot;
  }

  private emit(): void {
    this.state = undefined;
    if (this.root && this.options.aria) this.syncAria(this.root);
    // A listener may change the form; restart delivery so every listener ends on the latest state.
    if (this.emitting) {
      this.emitAgain = true;
      return;
    }
    this.emitting = true;
    try {
      do {
        this.emitAgain = false;
        const state = this.getState();
        if (state === this.delivered) break;
        this.delivered = state;
        for (const listener of this.listeners) {
          listener(state);
          if (this.emitAgain) {
            this.delivered = undefined; // later listeners missed it: deliver the next state to all
            break;
          }
        }
      } while (this.emitAgain);
    } finally {
      this.emitting = false;
    }
  }

  // internals: DOM events -------------------------------------------------------------

  /** Listen on the root, and directly on `form="id"` inputs outside it. The document only gets listeners while a pointer is down. */
  private listen(target: EventTarget, on: boolean): void {
    const method = on ? 'addEventListener' : 'removeEventListener';
    target[method]('input', this.onInput);
    target[method]('change', this.onInput);
    target[method]('focusout', this.leave);
    target[method]('pointerdown', this.onPointerDown);
    if (target !== this.root) return; // `submit` and `reset` only fire on the form
    target[method]('submit', this.onSubmit);
    target[method]('reset', this.onReset);
  }

  /** Is `node` a field of the bound root (inside it, or associated with it via `form="id"`)? */
  private owns(node: unknown): node is FormElement {
    const root = this.root;
    if (!root || !isFormElement(node)) return false;
    return isFormRoot(root) ? node.form === root : root.contains(node);
  }

  private onInput = (event: Event): void => {
    const target = event.target;
    if (!this.owns(target)) return;
    const { key } = parseName(nameOf(target));
    const e = this.entries.get(key);
    if (!e) {
      if (key && this.options.infer) this.refresh(); // a new name: refresh() creates and reads it
      return;
    }
    e.value = this.read(e, this.groups().get(key) ?? []);
    e.explicit = false;
    this.revalidate();
  };

  /**
   * While a pointer is pressed in the form, leaving an input doesn't reveal its errors until the
   * pointer is released (after the click): otherwise an error appearing on `pointerdown` can shift
   * the button being clicked (Submit) away from the pointer, and the click is lost.
   */
  private onPointerDown = (event: Event): void => {
    if (this.held) return;
    const held: EventTarget[] = [];
    this.held = held;
    const doc = (event.target as Node).ownerDocument!;
    // Whichever fires removes both: a `once` listener for the other would stay on the document.
    const release = () => {
      doc.removeEventListener('pointerup', release, true);
      doc.removeEventListener('pointercancel', release, true);
      setTimeout(() => {
        if (this.held === held) this.held = undefined;
        for (const target of held.splice(0)) this.leave({ target });
      });
    };
    doc.addEventListener('pointerup', release, true);
    doc.addEventListener('pointercancel', release, true);
  };

  /** An input lost focus (`focusout`, or a held one after the pointer was released): show its errors. */
  private leave = ({ target }: { target: EventTarget | null }): void => {
    if (!this.owns(target)) return;
    if (this.held) {
      this.held.push(target);
      return;
    }
    const { key } = parseName(nameOf(target));
    const e = this.entries.get(key);
    if (!e || (e.touched && e.touchedEls.has(target))) return;
    e.touched = true;
    e.touchedEls.add(target); // per input, so each `emails[]` row shows its errors on its own
    this.emit();
  };

  private onMutations = (records: MutationRecord[]): void => {
    // nodeType (not instanceof) keeps this working across realms (iframes).
    const has = (selector: string) => (n: Node) =>
      n.nodeType === 1 &&
      ((n as Element).matches(selector) || (n as Element).querySelector(selector) !== null);
    const nodes = records.flatMap((r) => [...r.addedNodes, ...r.removedNodes]);
    const changed = (r: MutationRecord) =>
      r.type === 'attributes' && (r.target as Element).matches('input,select,textarea,fieldset');
    if (records.some(changed) || nodes.some(has('input,select,textarea'))) this.refresh();
    // Error slots rendered later (a component re-render) are filled and wired right away.
    else if (this.root && this.options.aria && nodes.some(has('[data-formidate-error]')))
      this.syncAria(this.root);
  };

  /**
   * Native submission gate: block an invalid/pending form, reveal its errors, focus the first problem.
   * When only async checks were pending, submit again once they pass (unless `handleSubmit` took over).
   */
  private onSubmit = (event: Event): void => {
    if (event.defaultPrevented) return;
    this.clearErrors();
    if (this.pull()) this.revalidate();
    const state = this.getState();
    if (state.valid) return;
    event.preventDefault();
    this.setTouched(undefined, true);
    if (state.invalid) {
      if (this.options.focusOnError) this.focusFirstInvalid();
      return;
    }
    const form = event.target as HTMLFormElement;
    const by = (event as SubmitEvent).submitter as HTMLButtonElement | null;
    const count = this.attempts;
    const run = ++this.gateRun;
    void this.validate().then((valid) => {
      if (valid && run === this.gateRun && count === this.attempts && this.root?.contains(form))
        form.requestSubmit(by?.form === form ? by : undefined);
    });
  };

  /** `reset` fires before the browser restores the inputs, so sync afterwards (unless cancelled). */
  private onReset = (event: Event): void => {
    clearTimeout(this.resetTimer);
    this.resetTimer = setTimeout(() => {
      if (!event.defaultPrevented) this.reset();
    }, 0);
  };

  /** Focus the first input with a visible error (`aria-invalid`), else the first input of an invalid control. */
  private focusFirstInvalid(): void {
    if (!this.root) return;
    const controls = this.getState().controls as Record<string, ControlState | undefined>;
    const all = elementsOf(this.root).filter((el) => !el.disabled);
    (
      all.find((el) => this.ariaInvalid.has(el)) ??
      all.find((el) => controls[parseName(nameOf(el)).key]?.invalid)
    )?.focus();
  }

  /** Should errors of `e` at `path` be visible (to an input, or to a slot that also covers sub-paths)? */
  private shows(e: Entry | undefined, path: Path, touched?: TouchedPaths): boolean {
    if (!e || e.disabled || !e.touched) return false;
    if (e.touchedAll || path.length === 0) return true;
    if (!touched) return false;
    // A touched input at this path or below it, or at one of its ancestors.
    return touched.under.has(path.join('.')) || ancestorIds(path).some((id) => touched.at.has(id));
  }

  /**
   * Mirror visible errors into the DOM: `aria-invalid`, error slots, `aria-describedby`. Runs on every
   * change, so paths are matched through id lookups (linear in inputs + slots + issues).
   */
  private syncAria(root: Element): void {
    const { controls } = this.getState();
    const issuesOf = (key: string) =>
      (controls as Record<string, ControlState | undefined>)[key]?.issues ?? [];
    const inputs = new Map<string, Located<FormElement>[]>();
    const touched = new Map<string, TouchedPaths>();
    for (const [key, els] of this.groups()) {
      const located = locateInputs(els);
      inputs.set(key, located);
      const e = this.entries.get(key);
      if (!e?.touched) continue;
      const paths: TouchedPaths = { at: new Set(), under: new Set() };
      for (const { item, path } of located) {
        if (!e.touchedEls.has(item)) continue;
        paths.at.add(path.join('.'));
        for (const id of ancestorIds(path)) paths.under.add(id);
      }
      touched.set(key, paths);
    }
    const present = new Set<Element>();

    for (const [key, located] of inputs) {
      const e = this.entries.get(key);
      // Which input paths have an issue: a whole-value issue concerns every input, others the
      // inputs at or above their path.
      const issues = issuesOf(key);
      const whole = issues.some((i) => i.path.length === 0);
      const withIssue = new Set(issues.flatMap((i) => ['', ...ancestorIds(i.path)]));
      for (const { item: el, path } of located) {
        present.add(el);
        const invalid = (whole || withIssue.has(path.join('.'))) && this.shows(e, path, touched.get(key));
        if (invalid) {
          el.setAttribute('aria-invalid', 'true');
          this.ariaInvalid.add(el);
        } else if (this.ariaInvalid.delete(el)) {
          el.removeAttribute('aria-invalid');
        }
      }
    }

    const slots = locateSlots(Array.from(root.querySelectorAll<HTMLElement>('[data-formidate-error]')));
    const live = new Set(slots.map((s) => s.item));
    for (const slot of this.slots.keys()) if (!live.has(slot)) this.slots.delete(slot);
    // key → path id → that path's slots, as indexes into `slots` (document order).
    const slotsAt = new Map<string, Map<string, number[]>>();
    slots.forEach(({ key, path }, index) => {
      const byPath = slotsAt.get(key) ?? new Map<string, number[]>();
      slotsAt.set(key, byPath);
      const id = path.join('.');
      byPath.set(id, [...(byPath.get(id) ?? []), index]);
    });

    // Each issue goes to the most specific slot covering its path: `guests` shows list errors,
    // `guests[0][email]` that row's. A slot shows the first issue routed to it.
    const routed = new Map<HTMLElement, string>();
    for (const [key, byPath] of slotsAt) {
      const e = this.entries.get(key);
      for (const issue of issuesOf(key)) {
        // Only errors of inputs the user has left (or all, after a submit), also in a container slot.
        if (!this.shows(e, issue.path, touched.get(key))) continue;
        const id = [...ancestorIds(issue.path), ''].find((a) => byPath.has(a));
        const slot = id === undefined ? undefined : slots[byPath.get(id)![0]!]!.item;
        if (slot && !routed.has(slot)) routed.set(slot, issue.message);
      }
    }

    for (const { item: el } of slots) {
      present.add(el);
      const message = routed.get(el) ?? '';
      if (!this.slots.has(el))
        this.slots.set(el, { text: el.textContent ?? '', hidden: el.hidden, id: el.id });
      if (el.textContent !== message) el.textContent = message;
      // A live region must stay in the accessibility tree to be announced, so it is never hidden.
      if (!el.hasAttribute('aria-live') && !el.hasAttribute('role')) el.hidden = message === '';
      // Generated ids skip ones already in the page (e.g. a second copy of Formidate counting from 1).
      while (!el.id) {
        const id = `formidate-error-${++errorIds}`;
        if (!el.ownerDocument.getElementById(id)) el.id = id;
      }
    }

    // An input is described by the slots that speak for it: those at its path and above, in
    // document order.
    const wanted = new Map<Element, Set<string>>();
    for (const [key, located] of inputs) {
      const byPath = slotsAt.get(key);
      if (!byPath) continue;
      for (const { item: input, path } of located) {
        const mine = ['', ...ancestorIds(path)]
          .flatMap((id) => byPath.get(id) ?? [])
          .sort((a, b) => a - b)
          .map((index) => slots[index]!.item.id);
        wanted.set(input, new Set(mine));
        for (const id of mine) {
          if (!describe(input, id)) continue;
          const ids = this.describedBy.get(input) ?? new Set<string>();
          this.describedBy.set(input, ids.add(id));
        }
      }
    }

    // Undo what no longer applies: inputs that left, were renamed or disabled, and slots that left.
    // Forgetting them also lets removed rows be collected.
    for (const el of this.ariaInvalid) {
      if (present.has(el)) continue;
      el.removeAttribute('aria-invalid');
      this.ariaInvalid.delete(el);
    }
    for (const [el, ids] of this.describedBy) {
      for (const id of ids) if (!wanted.get(el)?.has(id) && ids.delete(id)) undescribe(el, id);
      if (!ids.size) this.describedBy.delete(el);
    }
  }
}

/**
 * Create a form. Without fields, every named input becomes a control when you `bind()` it, validated
 * by its HTML attributes.
 *
 * @example
 * const form = createForm({ email: field().required().email() });
 * form.bind('#signup');
 */
export function createForm<F extends FieldsMap = DynamicFields>(fields?: F, options?: FormOptions): Form<F> {
  return new Form<F>(fields, options);
}
