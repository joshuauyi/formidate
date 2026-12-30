import { formatMessage, type ResolvedOptions, resolveOptions } from './config';
import {
  badInputKind,
  covers,
  delPath,
  describe,
  elementsOf,
  expand,
  type FormElement,
  type Group,
  getPath,
  groupInputs,
  idsOf,
  isFormElement,
  isFormRoot,
  labelOf,
  locateInputs,
  locateSlots,
  looksLikeArray,
  over,
  type Parts,
  type Path,
  parseName,
  pathOf,
  readGroup,
  rulesFromAttributes,
  setPath,
  toName,
  undescribe,
  writeGroup,
} from './dom';
import { defOf, Field, type FieldDef, type Rule } from './field';
import type { StandardSchemaV1 } from './standard-schema';
import type {
  ControlName,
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
  ValueAt,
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

/** A declared field: the paths its name stands for, and its rules. */
interface Decl {
  readonly parts: Parts;
  readonly def: FieldDef;
}

/** What the declared fields say about one path. */
interface Info {
  /** The rules of the fields declared for exactly this path. */
  def: FieldDef;
  declared: boolean;
  /** A field is declared for this path or for one above it. */
  covered: boolean;
  /** One of those has a schema (which replaces HTML-attribute rules). */
  schema: boolean;
  /** The rule kinds those declare (they win over the same HTML-attribute rule). */
  kinds: Set<RuleName>;
}

/** Internal state of one control: a path that has a declared field or inputs in the page. */
interface Control {
  readonly id: string;
  readonly path: Path;
  readonly def: FieldDef;
  /** The `<label>` of its inputs. */
  label: string | null;
  /** Rules from the HTML attributes of its inputs. */
  html: Rule[];
  /** Number/date inputs: the browser can reject typed text (`validity.badInput`), checked live. */
  bad: FormElement[];
  disabled: boolean;
  /** Disabled, or under a disabled control. */
  off: boolean;
  sync: Issue[];
  schema: SchemaRun;
  async: AsyncRun;
}

/** A set of paths that answers "is one of them at, under or above this path?". */
interface Paths {
  at: Set<string>;
  under: Set<string>;
}

const paths = (): Paths => ({ at: new Set(), under: new Set() });

function mark(set: Paths, path: Path): void {
  const ids = idsOf(path);
  set.at.add(ids[0]!);
  for (const id of ids) set.under.add(id);
}

const hit = (set: Paths, path: Path): boolean => {
  const ids = idsOf(path);
  return set.under.has(ids[0]!) || ids.some((id) => set.at.has(id));
};

/** Is the name `id` the name `root`, or a name under it? */
const within = (id: string, root: string): boolean =>
  id.startsWith(root) && (id.length === root.length || '.['.includes(id[root.length]!));

/** Everything derived from the controls for one state: issues, pending and touched paths. */
interface View {
  /** Every issue of an enabled control, with its full path. */
  all: Issue[];
  /** Those issues, under the name of each path they are at or under. */
  issues: Map<string, Issue[]>;
  /** Names with an issue exactly there. */
  exact: Set<string>;
  /** Names of the disabled controls. */
  off: Set<string>;
  pending: Paths;
  touched: Paths;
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
 * checkbox, see writeGroup), also inside objects and lists (which are copied).
 */
function normalize(v: unknown): FieldValue {
  if (v === undefined || v === null || v === false) return null;
  if (typeof v === 'string') return v.trim() === '' ? null : v;
  if (typeof v !== 'object') return String(v);
  if (Array.isArray(v)) return v.map(normalize);
  return Object.fromEntries(Object.entries(v).map(([key, value]) => [key, normalize(value)]));
}

/** Order paths so that, in a list, later items come first (cutting one out doesn't move the others). */
function lastFirst(a: Path, b: Path): number {
  const i = a.findIndex((seg, at) => seg !== b[at]);
  return i < 0 ? b.length - a.length : typeof a[i] === 'number' ? Number(b[i]) - a[i] : 0;
}

const NONE: FieldDef = defOf(new Field());

/** One definition for a path several declared fields stand for (`'rows[0]'` and `'rows[]'`). */
const merged = (defs: FieldDef[]): FieldDef =>
  defs.length < 2
    ? (defs[0] ?? NONE)
    : {
        defaultValue: defs.find((d) => d.defaultValue != null)?.defaultValue,
        array: defs.some((d) => d.array),
        label: defs.find((d) => d.label)?.label,
        rules: defs.flatMap((d) => d.rules),
        sameAs: defs.flatMap((d) => d.sameAs),
        custom: defs.flatMap((d) => d.custom),
        async: defs.flatMap((d) => d.async),
        schema: defs.find((d) => d.schema)?.schema,
      };

/** Keep the parts of `prev` that `next` repeats, so unchanged values keep their identity. */
function share<T>(prev: unknown, next: T): T {
  if (!prev || !next || typeof prev !== 'object' || typeof next !== 'object') return next;
  if (prev === next || Array.isArray(prev) !== Array.isArray(next)) return next;
  const was = prev as Record<string, unknown>;
  const out = (Array.isArray(next) ? [] : {}) as Record<string, unknown>;
  let same = Object.keys(was).length === Object.keys(next).length;
  for (const [key, value] of Object.entries(next)) {
    out[key] = share(was[key], value);
    same &&= out[key] === was[key];
  }
  return (same ? prev : out) as T;
}

const toIssues = (issues: readonly StandardSchemaV1.Issue[], base: Path): Issue[] =>
  issues.map((i) => ({
    message: i.message,
    path: [
      ...base,
      ...(i.path ?? []).map((seg) => {
        const key = typeof seg === 'object' ? seg.key : seg;
        return typeof key === 'number' ? key : String(key);
      }),
    ],
  }));

let errorIds = 0;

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
  private readonly options: ResolvedOptions;
  private readonly listeners = new Set<Listener<F>>();
  private readonly decls = new Map<string, Decl>();
  private readonly infos = new Map<string, Info>();
  private readonly nodes = new Map<string, Control>();
  private readonly snaps = new Map<string, ControlState>();

  // values: what the declared fields describe, under what code set, under what the inputs hold
  private blank: FieldValue = {};
  private code: FieldValue = {};
  private dom: FieldValue | undefined;
  private tree: Values = {};
  private initial: Values = {};
  /** Names whose value was set from code: it is written into inputs that connect later. */
  private readonly fromCode = new Set<string>();

  private external: (Issue & { for: FieldValue })[] = [];
  private readonly touchedIds = new Set<string>();
  private touchedEls = new WeakSet<Element>();
  /** `disable()` (`true`: also for inputs that join later) and `enable()` (`false`: applied to the inputs once). */
  private readonly byCode = new Map<string, boolean>();

  private state: FormState<F> | undefined;
  private view: View | undefined;
  /** The last delivered snapshot: kept when nothing changed, so listeners aren't called for nothing. */
  private delivered: FormState<F> | undefined;
  private busy = false;
  private attempts = 0;
  /** Not in use yet (only constructed, e.g. during a render): async rules wait. */
  private idle = true;
  private emitting = false;
  private emitAgain = false;

  // DOM binding
  private root: Element | null = null;
  /** The bound inputs, by the name of the path they hold. */
  private inputs = new Map<string, Group>();
  /** Names whose inputs connected since `bind()`. */
  private readonly seen = new Set<string>();
  /** The first scan since `bind()` is done: its inputs decided the initial values. */
  private settled = false;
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
    if (fields) this.declare(fields);
    this.compute();
    this.initial = this.tree;
    this.revalidate(true);
  }

  // state ---------------------------------------------------------------------------

  /** Current immutable snapshot. Returns the same object until something changes. */
  getState = (): FormState<F> => {
    if (this.state) return this.state;
    const view = this.derive();
    const controls: Record<string, ControlState> = {};
    const prev = this.delivered;
    let same = !!prev && prev.values === this.tree && Object.keys(prev.controls).length === this.nodes.size;
    let touched = false;
    for (const n of this.nodes.values()) {
      const c = this.stateOf(n.id, n.path);
      controls[n.id] = c;
      same &&= (prev!.controls as Record<string, ControlState>)[n.id] === c;
      touched ||= c.touched && !c.disabled;
    }
    const pending = view.pending.at.size > 0;
    const invalid = view.all.length > 0;
    const dirty = !equal(this.enabled(this.tree), this.enabled(this.initial));
    if (
      same &&
      prev!.submitting === this.busy &&
      prev!.submitCount === this.attempts &&
      prev!.dirty === dirty &&
      prev!.invalid === invalid &&
      prev!.pending === pending
    ) {
      this.state = prev;
      return prev!;
    }
    this.state = Object.freeze({
      values: this.tree as FormValues<F>,
      controls: Object.freeze(controls) as FormState<F>['controls'],
      valid: !invalid && !pending,
      invalid,
      pending,
      dirty,
      touched,
      submitting: this.busy,
      submitCount: this.attempts,
    });
    return this.state;
  };

  /** Current values, nested by name (disabled controls included). */
  get values(): FormValues<F> {
    return this.getState().values;
  }
  /** Current {@link ControlState} snapshots: one per declared field and per input in the page, by name. */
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
  /** The enabled values differ from the initial ones. */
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
   * The state at any name: a control from {@link controls}, or any other path (`address` when only
   * `address.zip` is a control), which reports the value there and every issue at or under it.
   */
  control<N extends ControlName<F>>(name: N): ControlState<ValueAt<F, N>> {
    const { controls } = this.getState();
    const path = pathOf(name) ?? [name];
    const id = toName(path);
    return (
      Object.hasOwn(controls, id) ? (controls as Record<string, ControlState>)[id] : this.stateOf(id, path)
    ) as ControlState<ValueAt<F, N>>;
  }

  /**
   * Subscribe to state changes. The listener runs immediately with the current state and after every
   * change; returns an unsubscribe function. Satisfies `useSyncExternalStore` and the Svelte store contract.
   */
  subscribe = (listener: Listener<F>): (() => void) => {
    this.listeners.add(listener);
    if (this.idle) {
      this.idle = false;
      for (const n of this.nodes.values()) this.schedule(n);
    }
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  };

  // commands --------------------------------------------------------------------------

  /** Set the value at a name (mirrored into bound inputs) and validate. */
  setValue<N extends ControlName<F>>(name: N, value: ValueAt<F, N> | number | boolean): void {
    this.setValues({ [name]: value } as FormInput<F>);
  }

  /** Set several values at once, by name, and validate. Names the form doesn't know are ignored. */
  setValues(values: FormInput<F>): void {
    const set: Path[] = [];
    for (const [name, value] of Object.entries(values)) {
      const path = this.known(name);
      if (!path) continue;
      this.code = setPath(this.code, path, normalize(value));
      this.fromCode.add(toName(path));
      set.push(path);
    }
    this.write(set);
    this.revalidate();
  }

  /** Validate everything now (flushing debounced async rules) and resolve to the form's validity. */
  async validate(): Promise<boolean> {
    this.pull();
    this.revalidate();
    // Schemas can start async rules when they settle, so wait in rounds (bounded).
    for (let round = 0; round < 20; round++) {
      const waits: Promise<void>[] = [];
      for (const n of this.nodes.values()) {
        clearTimeout(n.async.timer);
        n.async.start?.();
        if (n.schema.pending && n.schema.promise) waits.push(n.schema.promise);
        if (n.async.pending && n.async.promise) waits.push(n.async.promise);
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
      this.external = []; // a new attempt: the last response's errors no longer apply
      this.busy = true;
      this.attempts++;
      try {
        this.touch(); // inside `try`: a listener that throws must not leave `submitting` set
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

  /** Restore initial values (optionally replacing them first, by name), clear touched/dirty/submitCount and revalidate. */
  reset(values?: FormInput<F>): void {
    for (const [name, value] of Object.entries(values ?? {})) {
      const path = this.known(name);
      if (!path) continue;
      this.initial = setPath(this.initial, path, normalize(value)) as Values;
      this.fromCode.add(toName(path));
    }
    this.code = this.initial;
    this.write();
    for (const n of this.nodes.values()) {
      this.resetAsync(n);
      n.schema = freshSchema();
    }
    this.touchedIds.clear();
    this.touchedEls = new WeakSet();
    this.external = [];
    this.attempts = 0;
    this.compute();
    this.initial = this.tree; // what the inputs took (a checkbox gives back its own `value`) is the start
    this.revalidate();
  }

  /**
   * Show errors that didn't come from a rule, usually the server's answer to a submit. Keys are
   * names as servers report them (`email`, `address.zip`, `rows[0][name]`); names the form doesn't
   * know are ignored. Each error makes its path invalid and touched, and stays until the value there
   * changes, the form is submitted again, or `reset()` / `clearErrors()`.
   *
   * @example form.setErrors({ email: 'That email is already registered' })
   */
  setErrors(errors: Readonly<Record<string, string | readonly string[] | null | undefined>>): void {
    const named = Object.entries(errors).flatMap(([name, messages]) => {
      const path = this.known(name);
      return path ? [{ path, list: typeof messages === 'string' ? [messages] : (messages ?? []) }] : [];
    });
    // What was set at and under each name goes first, so the order of the keys doesn't matter.
    this.external = this.external.filter((x) => !named.some(({ path }) => covers(path, x.path)));
    for (const { path, list } of named) {
      const value = this.at(path);
      for (const message of list) this.external.push({ message, path, for: value });
      if (list.length) this.touchedIds.add(toName(path));
    }
    this.emit();
  }

  /** Remove the errors set with `setErrors()` at and under a name (or all, when omitted). */
  clearErrors(name?: ControlName<F>): void {
    const path = name === undefined ? [] : pathOf(name);
    const kept = this.external.filter((x) => !path || !covers(path, x.path));
    if (kept.length === this.external.length) return;
    this.external = kept;
    this.emit();
  }

  /** Mark a name and everything under it (or the whole form, when omitted) as touched. */
  touch(name?: ControlName<F>): void {
    const path = name === undefined ? undefined : pathOf(name);
    for (const id of path ? [toName(path)] : name === undefined ? Object.keys(this.tree) : [])
      this.touchedIds.add(id);
    this.emit();
  }

  /** Mark a name and everything under it (or the whole form, when omitted) as untouched. */
  untouch(name?: ControlName<F>): void {
    const root = name === undefined ? undefined : toName(pathOf(name) ?? [name]);
    for (const id of [...this.touchedIds]) {
      if (root === undefined || within(id, root)) this.touchedIds.delete(id);
      else if (within(root, id)) {
        // Touched from above: what else is under that name stays touched.
        this.touchedIds.delete(id);
        for (const key of [...this.nodes.keys(), ...this.inputs.keys()])
          if (within(key, id) && !within(key, root) && !within(root, key)) this.touchedIds.add(key);
      }
    }
    for (const g of this.inputs.values())
      if (root === undefined || within(g.id, root)) for (const el of g.els) this.touchedEls.delete(el);
    this.emit();
  }

  /** Exclude a name and everything under it from validation and submitted output (bound inputs get `disabled`). */
  disable(name: ControlName<F>): void {
    this.setDisabled(name, true);
  }

  /** Include a disabled name again (bound inputs lose `disabled`) and validate it. */
  enable(name: ControlName<F>): void {
    this.setDisabled(name, false);
  }

  /** Add (or replace) fields. */
  addFields<G extends FieldsMap>(fields: G): Form<F & G> {
    const added = this.declare(fields);
    this.rescan();
    this.compute();
    for (const path of added)
      this.initial = setPath(this.initial, path, getPath(this.tree, path) ?? null) as Values;
    this.revalidate();
    return this as unknown as Form<F & G>;
  }

  /** Remove fields. While bound, inputs still in the page come back as controls of their own (`infer: true`). */
  removeFields(...names: (keyof F & string)[]): void {
    for (const name of names) {
      const parts = this.decls.get(name)?.parts;
      if (!parts || !this.decls.delete(name)) continue;
      this.forget(parts);
      if (parts.includes(null)) continue;
      this.code = delPath(this.code, parts as Path)!;
      this.initial = delPath(this.initial, parts as Path) as Values;
    }
    this.describeFields();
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
   * Re-scan the bound inputs: new inputs become (or join) controls, controls that only existed for
   * inputs that are gone are removed, and labels, HTML rules and `disabled` are re-read. Runs
   * automatically when inputs are added or removed or their attributes change, so calling it is rarely
   * needed (a changed `<label>` text, or an attribute of a `form="id"` input outside the bound element).
   * Unbound, it only validates.
   */
  refresh(): void {
    this.rescan();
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
    // Values, controls and touched state stay as they are: what the inputs held is now held by the
    // form, and a later bind() connects its inputs afresh.
    this.code = over(this.code, this.dom)!;
    this.dom = undefined;
    for (const g of this.inputs.values()) {
      if (g.els.some((el) => this.touchedEls.has(el))) this.touchedIds.add(g.id);
      g.els = [];
    }
    this.seen.clear();
    this.settled = false;
    for (const n of this.nodes.values()) {
      n.bad = [];
      // No requests for an unmounted form: a check in flight runs again on the next bind() or validate().
      if (n.async.pending) this.resetAsync(n);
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

  // internals: fields and controls ------------------------------------------------------

  /** Take declared fields in. Returns the paths they name (a `[]` name stands for no path of its own). */
  private declare(fields: FieldsMap): Path[] {
    const added = Object.entries(fields).map(([name, f]) => {
      const parts = parseName(name);
      const def = defOf(f instanceof Field ? f : new Field().schema(f));
      if (!parts || toName(parts) !== name)
        throw new Error(
          `[formidate] "${name}" can't be a field name${parts ? `: write "${toName(parts)}"` : ''}`,
        );
      if (def.defaultValue != null && parts.includes(null))
        throw new Error(`[formidate] "${name}" stands for every row, so it can't have a default`);
      return { name, parts, def };
    });
    for (const { name, parts, def } of added) this.decls.set(name, { parts, def });
    // Shallow names first, so `address` never wipes what `address.zip` set.
    added.sort((a, b) => a.parts.length - b.parts.length);
    const concrete: Path[] = [];
    for (const { name, parts, def } of added) {
      this.forget(parts); // a replaced field starts fresh
      if (parts.includes(null)) continue;
      const path = parts as Path;
      concrete.push(path);
      this.seen.delete(name);
      if (def.defaultValue == null) {
        // An object or list there belongs to the names under it.
        if (typeof getPath(this.code, path) !== 'object') this.code = delPath(this.code, path)!;
        this.fromCode.delete(name);
      } else {
        this.code = setPath(this.code, path, normalize(def.defaultValue));
        this.fromCode.add(name);
      }
    }
    this.describeFields();
    return concrete;
  }

  /** The declared fields changed: rebuild what they say about paths, and the values they start from. */
  private describeFields(): void {
    this.infos.clear();
    let blank: FieldValue = {};
    for (const { parts, def } of this.decls.values()) {
      const rows = parts.indexOf(null);
      const path = (rows < 0 ? parts : parts.slice(0, rows)) as Path;
      blank = over(blank, setPath({}, path, rows < 0 && !def.array ? null : [], false))!;
    }
    this.blank = blank;
  }

  private info(path: Path): Info {
    const id = toName(path);
    let info = this.infos.get(id);
    if (!info) {
      const exact: FieldDef[] = [];
      info = { def: NONE, declared: false, covered: false, schema: false, kinds: new Set() };
      for (const { parts, def } of this.decls.values()) {
        if (!covers(parts, path)) continue;
        info.covered = true;
        info.schema ||= !!def.schema;
        for (const rule of def.rules) info.kinds.add(rule.kind);
        if (parts.length === path.length) exact.push(def);
      }
      info.def = merged(exact);
      info.declared = exact.length > 0;
      if (this.infos.size >= 5000) this.infos.clear(); // names can be generated
      this.infos.set(id, info);
    }
    return info;
  }

  /** Drop the controls a field name stands for. */
  private forget(parts: Parts): void {
    for (const n of this.nodes.values())
      if (n.path.length === parts.length && covers(parts, n.path)) this.drop(n);
  }

  private drop(n: Control): void {
    this.cancelAsync(n);
    this.nodes.delete(n.id);
    this.snaps.delete(n.id);
  }

  /** The path of a name the form holds something for (its first segment is in the values). */
  private known(name: string): Path | undefined {
    const path = pathOf(name);
    return path && Object.hasOwn(this.tree, path[0]!) ? path : undefined;
  }

  /** Was the value at `path` set from code (at this name or one above it)? */
  private explicit(path: Path): boolean {
    return idsOf(path).some((id) => this.fromCode.has(id));
  }

  /** `disable()` / `enable()` as it applies to `path`: the nearest name at or above it decides. */
  private asked(path: Path): boolean | undefined {
    for (const id of idsOf(path)) if (this.byCode.has(id)) return this.byCode.get(id);
    return undefined;
  }

  /** Rebuild the values: the fields' blank shape, under values from code, under the inputs' values. */
  private compute(): void {
    this.tree = freeze(share(this.tree, over(over(this.blank, this.code), this.dom)!)) as Values;
  }

  /** `tree` without the disabled controls. */
  private enabled(tree: FieldValue): FieldValue {
    const off = [...this.nodes.values()].filter((n) => n.disabled).map((n) => n.path);
    for (const path of off.sort(lastFirst)) tree = delPath(tree, path)!;
    return tree;
  }

  /** One control per path a declared field stands for (given the rows that exist) and per bound input. */
  private syncNodes(): void {
    const want = new Map<string, Path>();
    for (const { parts } of this.decls.values())
      for (const path of expand(this.tree, parts)) want.set(toName(path), path);
    for (const g of this.inputs.values()) want.set(g.id, g.path);
    for (const n of this.nodes.values()) if (!want.has(n.id)) this.drop(n);
    const off = new Set<string>();
    for (const [id, path] of want) {
      let n: Control | undefined = this.nodes.get(id);
      if (!n) {
        n = {
          id,
          path,
          def: this.info(path).def,
          label: null,
          html: [],
          bad: [],
          disabled: this.asked(path) === true,
          off: false,
          sync: [],
          schema: freshSchema(),
          async: freshAsync(),
        };
        this.nodes.set(id, n);
      }
      // Without inputs, `disable()` / `enable()` decide; with inputs, their `disabled` does (see attach()).
      if (!this.root) n.disabled = this.asked(path) ?? n.disabled;
      if (n.disabled) off.add(id);
    }
    for (const n of this.nodes.values()) n.off = idsOf(n.path).some((id) => off.has(id));
  }

  private setDisabled(name: string, disabled: boolean): void {
    const path = pathOf(name);
    if (!path) return;
    const id = toName(path);
    for (const key of this.byCode.keys()) if (within(key, id)) this.byCode.delete(key);
    this.byCode.set(id, disabled);
    for (const n of this.nodes.values()) {
      if (!within(n.id, id)) continue;
      n.disabled = disabled; // settled from the inputs when bound
      if (disabled) this.resetAsync(n); // re-run when enabled again
    }
    this.refresh(); // writes `disabled` to the inputs and re-reads them
  }

  private output(): FormOutput<F> {
    let out: FieldValue = this.tree;
    // Deepest first: the output of a schema above replaces what the ones under it gave.
    const schemas = [...this.nodes.values()].filter((n) => n.def.schema && !n.off);
    for (const n of schemas.sort((a, b) => b.path.length - a.path.length))
      out = setPath(out, n.path, n.schema.output as FieldValue);
    return this.enabled(out) as FormOutput<F>;
  }

  private label(n: Control | undefined, fallback: string = this.options.fallbackLabel): string {
    return n?.def.label ?? n?.label ?? fallback;
  }

  private message(
    n: Control,
    kind: RuleName,
    params: Readonly<Record<string, unknown>>,
    custom: Message | undefined,
    value: FieldValue,
  ): string {
    return formatMessage(custom ?? this.options.messages[kind], {
      ...params,
      label: this.label(n),
      name: n.id,
      value,
    });
  }

  // internals: inputs -------------------------------------------------------------------

  /** The inputs of the bound element that the form reads, grouped by the path they hold. */
  private scan(all: FormElement[] = elementsOf(this.root!)): Map<string, Group> {
    const groups = groupInputs(all);
    if (!this.options.infer)
      for (const g of [...groups.values()]) if (!this.info(g.path).covered) groups.delete(g.id);
    return groups;
  }

  /** The bound inputs as they are now; when inputs came or went, they are connected first. */
  private groups(): Map<string, Group> | undefined {
    if (!this.root) return undefined;
    const groups = this.scan();
    if (groups.size !== this.inputs.size || [...groups.keys()].some((id) => !this.inputs.has(id)))
      this.rescan();
    else this.inputs = groups;
    return this.inputs;
  }

  private rescan(): void {
    const root = this.root;
    if (!root) return;
    const all = elementsOf(root);
    const outside = new Set(all.filter((el) => !root.contains(el)));
    for (const el of this.outside) this.listen(el, false);
    for (const el of outside) this.listen(el, true);
    this.outside = outside;
    // `disable()`/`enable()` reach the inputs here, before grouping (which leaves disabled inputs out
    // of a name that still has enabled ones). `enable()` is then done: the inputs decide from here.
    if (this.byCode.size) {
      const located = locateInputs(all);
      for (const { item, path } of located) {
        const disabled = this.asked(path);
        if (disabled !== undefined && item.disabled !== disabled) item.disabled = disabled;
      }
      // `enable()` has reached the inputs, unless it stands against a `disable()` above it. A disabled
      // row (`rows[1]`) is now disabled in the page, where it stays with its inputs when rows move.
      for (const [id, disabled] of this.byCode) {
        const done = disabled
          ? /\[\d+\]/.test(id) && located.some((input) => within(input.id, id))
          : !idsOf(pathOf(id)!).some((at) => this.byCode.get(at));
        if (done) this.byCode.delete(id);
      }
    }
    this.attach(this.scan(all));
  }

  /** Connect the scanned inputs: values, controls, labels, HTML rules, `disabled`. Idempotent. */
  private attach(groups: Map<string, Group>): void {
    const code = this.code;
    // Values from code are written into inputs when they connect; after that the inputs are the truth.
    for (const g of groups.values()) {
      const value = getPath(code, g.path);
      if (!this.seen.has(g.id) && value !== undefined && this.explicit(g.path)) writeGroup(g.els, value);
    }
    for (const [id, g] of this.inputs) if (!groups.has(id)) this.release(g, groups);
    this.inputs = groups;
    this.dom = this.read(groups);
    this.compute();
    this.syncNodes();

    const under = new Map<string, FormElement[]>();
    for (const g of groups.values())
      for (const id of idsOf(g.path)) {
        if (!this.nodes.has(id)) continue;
        const els = under.get(id) ?? [];
        under.set(id, els);
        els.push(...g.els);
      }
    for (const n of this.nodes.values()) {
      const g = groups.get(n.id);
      const els = under.get(n.id) ?? [];
      const info = this.info(n.path);
      n.label = els.length ? labelOf(g?.els ?? els) : null;
      // Attributes describe one input, so their rules apply at its path (each `emails[]` row). A kind
      // declared in code, for that path or one above it, wins; so does a schema.
      n.html = g && this.options.html && !info.schema ? rulesFromAttributes(g.els, info.kinds) : [];
      n.bad = g && this.options.html ? g.els.filter(badInputKind) : [];
      n.disabled = els.length ? els.every((el) => el.matches(':disabled')) : this.asked(n.path) === true;
    }

    // An input's first value is its initial value. Once the form has settled, a new list row is a change.
    for (const g of groups.values()) {
      if (this.seen.has(g.id)) continue;
      this.seen.add(g.id);
      const set = getPath(code, g.path);
      const fromCode =
        set !== undefined && this.explicit(g.path) && !equal(getPath(this.initial, g.path) ?? null, set);
      if (!fromCode && !(this.settled && g.path.some((seg) => typeof seg === 'number')))
        this.initial = setPath(this.initial, g.path, getPath(this.tree, g.path) ?? null) as Values;
    }
    this.settled = true;
  }

  /** The inputs of a path are gone: its value is empty again, as if it never had inputs. */
  private release({ id, path }: Group, groups: Map<string, Group>): void {
    // Inside a list, the list is what empties, once none of its rows have inputs.
    const row = path.findIndex((seg) => typeof seg === 'number');
    const at = row < 0 ? path : path.slice(0, row);
    const leftover = !this.seen.delete(id); // (seen or not, inputs that come back connect afresh)
    if (row >= 0 && [...groups.values()].some((g) => covers(at, g.path))) return;
    const declared = getPath(this.blank, at) !== undefined;
    // Left from an earlier bind() (a wizard step): a declared field keeps what it held, and gives it
    // to its inputs when they come back.
    if (declared && leftover) {
      this.fromCode.add(toName(at));
      return;
    }
    this.code = delPath(this.code, at)!;
    if (!declared) this.initial = delPath(this.initial, at) as Values;
    this.fromCode.delete(id);
    this.fromCode.delete(toName(at));
  }

  private read(groups: Map<string, Group>): FieldValue {
    let root: FieldValue = {};
    for (const g of groups.values()) {
      const info = this.info(g.path);
      const list = g.list || info.def.array || (!info.declared && looksLikeArray(g.els));
      root = setPath(root, g.path, readGroup(g.els, list), false);
    }
    return root;
  }

  /** Re-read the bound inputs (typing, autofill, scripts). A value that changed is no longer the one code set. */
  private pull(): void {
    const groups = this.groups();
    if (!groups) return;
    const dom = this.read(groups);
    for (const g of groups.values())
      if (!equal(getPath(dom, g.path), getPath(this.dom, g.path)))
        for (const id of idsOf(g.path)) this.fromCode.delete(id);
    this.dom = dom;
  }

  /** Write values from code into the bound inputs at or under `paths` (all, when omitted), then read them back. */
  private write(paths?: Path[]): void {
    const groups = this.groups();
    if (!groups) return;
    const values = over(this.blank, this.code);
    for (const g of groups.values())
      if (!paths || paths.some((path) => covers(path, g.path)))
        writeGroup(g.els, getPath(values, g.path) ?? null);
    this.dom = this.read(groups); // checkboxes/radios give back the value they hold (`true` → the box's `value`)
  }

  // internals: validation -------------------------------------------------------------

  /** Re-run sync rules everywhere, (re)start schema and async checks whose value changed, notify. */
  private revalidate(idle = false): void {
    this.idle = idle;
    this.compute();
    this.syncNodes();
    this.external = this.external.filter((x) => equal(getPath(this.tree, x.path) ?? null, x.for));
    for (const n of this.nodes.values()) {
      n.sync = n.off ? [] : this.syncIssues(n);
      if (!n.off) this.runSchema(n);
    }
    this.runAsyncs();
    this.emit();
  }

  private at(path: Path): FieldValue {
    return getPath(this.tree, path) ?? null;
  }

  private syncIssues(n: Control): Issue[] {
    const value = this.at(n.path);
    const out: Issue[] = [];
    // Text the browser rejected (`12e` in a number input) reads as '' — report it instead of "required".
    const bad = n.bad.find((el) => (el as HTMLInputElement).validity?.badInput);
    if (bad) return [{ message: this.message(n, badInputKind(bad)!, {}, undefined, value), path: n.path }];
    // Chained rules always run, also next to a schema; schema fields get no HTML rules (see attach()).
    for (const rule of [...n.def.rules, ...n.html]) {
      const fail = (path: Path, failed: FieldValue) =>
        out.push({ message: this.message(n, rule.kind, rule.params, rule.message, failed), path });
      // Element-wise rules report each failing list entry at its own path.
      if (!rule.each) {
        if (!rule.test(value)) fail(n.path, value);
      } else if (Array.isArray(value)) {
        value.forEach((item, i) => {
          if (typeof item === 'string' && item !== '' && !rule.test(item)) fail([...n.path, i], item);
        });
      } else if (typeof value === 'string' && value !== '' && !rule.test(value)) {
        fail(n.path, value);
      }
    }
    for (const { target, message } of n.def.sameAs) {
      const other = pathOf(target);
      if (equal(value, other ? this.at(other) : null)) continue;
      const label = this.label(other && this.nodes.get(toName(other)), target);
      out.push({ message: this.message(n, 'sameAs', { target: label }, message, value), path: n.path });
    }
    for (const rule of n.def.custom) {
      const result = rule(value, { values: this.tree, name: n.id });
      if (typeof result === 'string' && result) out.push({ message: result, path: n.path });
    }
    return out;
  }

  private runSchema(n: Control): void {
    const schema = n.def.schema;
    const value = this.at(n.path);
    if (!schema || (n.schema.value !== UNSET && equal(n.schema.value, value))) return;
    const run = { ...freshSchema(), value };
    n.schema = run;
    const apply = (result: StandardSchemaV1.Result<unknown>) => {
      run.issues = result.issues ? toIssues(result.issues, n.path) : [];
      run.output = result.issues ? undefined : result.value;
      run.pending = false;
    };
    let result: ReturnType<StandardSchemaV1['~standard']['validate']>;
    try {
      result = schema['~standard'].validate(value);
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
        if (!this.live(n, run)) return; // stale, reset, removed or replaced
        apply(r);
        this.runAsyncs();
        this.emit();
      },
      (err: unknown) => {
        if (!this.live(n, run)) return;
        apply({ issues: [{ message: errorMessage(err) }] });
        this.emit();
      },
    );
  }

  /** Async rules run for a control once nothing at or under it fails or is still being checked by a schema. */
  private runAsyncs(): void {
    const failing = new Set<string>();
    for (const n of this.nodes.values()) {
      const at = [...n.sync, ...n.schema.issues].map((i) => i.path);
      for (const path of n.schema.pending ? [...at, n.path] : at)
        for (const id of idsOf(path)) failing.add(id);
    }
    for (const n of this.nodes.values()) this.runAsync(n, failing.has(n.id));
  }

  private runAsync(n: Control, failing: boolean): void {
    const rules = n.def.async;
    if (rules.length === 0) return;
    const value = this.at(n.path);
    if (n.off || failing || isEmpty(value)) {
      this.resetAsync(n);
      return;
    }
    // Done or in flight for this value (or still waiting for the form's first use).
    if (n.async.value !== UNSET && equal(n.async.value, value)) {
      this.schedule(n);
      return;
    }
    this.resetAsync(n);
    const run = n.async;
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
            result = await rule(value, { values: this.tree, name: n.id, signal: controller.signal });
          } catch {
            if (controller.signal.aborted) return;
            result = this.message(n, 'async', {}, undefined, value);
          }
          if (!this.live(n, run)) return; // superseded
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

    this.schedule(n);
  }

  /**
   * Start a waiting run, now or after its debounce. Runs wait for validate() while the form is only
   * constructed (a React render must not send requests) and without a DOM (SSR: no requests or
   * timers, and the snapshot (pending) matches the one the browser hydrates with).
   */
  private schedule(n: Control): void {
    const run = n.async;
    if (!run.start || run.timer !== undefined || this.idle || typeof document === 'undefined') return;
    const debounce = Math.max(...n.def.async.map((r) => r.debounce));
    if (debounce > 0) run.timer = setTimeout(run.start, debounce);
    else run.start();
  }

  /** Is this run still the current one, for a control that is still in the form? */
  private live(n: Control, run: SchemaRun | AsyncRun): boolean {
    return this.nodes.get(n.id) === n && (n.schema === run || n.async === run);
  }

  /** Cancel the async run and forget its result, so the rules run again for the same value. */
  private resetAsync(n: Control): void {
    this.cancelAsync(n);
    n.async = freshAsync();
  }

  /** Stop the async run's timer and request. Callers then replace the run or remove the control. */
  private cancelAsync(n: Control): void {
    clearTimeout(n.async.timer);
    n.async.controller?.abort();
  }

  // internals: state ------------------------------------------------------------------

  private derive(): View {
    if (this.view) return this.view;
    const view: View = {
      all: [],
      issues: new Map(),
      exact: new Set(),
      off: new Set(),
      pending: paths(),
      touched: paths(),
    };
    for (const n of this.nodes.values()) if (n.disabled) view.off.add(n.id);
    const add = (issue: Issue) => {
      const ids = idsOf(issue.path);
      if (ids.some((id) => view.off.has(id))) return; // a disabled control has no issues
      view.all.push(issue);
      view.exact.add(ids[0]!);
      for (const id of ids) {
        const list = view.issues.get(id) ?? [];
        view.issues.set(id, list);
        list.push(issue);
      }
    };
    for (const n of this.nodes.values()) {
      if (n.off) continue;
      n.sync.forEach(add);
      n.schema.issues.forEach(add);
      if (n.async.error) add({ message: n.async.error, path: n.path });
      if (n.schema.pending || n.async.pending) mark(view.pending, n.path);
    }
    this.external.forEach(add);
    for (const id of this.touchedIds) mark(view.touched, pathOf(id) ?? [id]);
    // By element, so a touched row stays with its row when others are removed.
    for (const g of this.inputs.values())
      if (g.els.some((el) => this.touchedEls.has(el))) mark(view.touched, g.path);
    this.view = view;
    return view;
  }

  /** The state at a path: its value, and every issue at or under it. */
  private stateOf(id: string, path: Path): ControlState {
    const view = this.derive();
    const n = this.nodes.get(id);
    const disabled = idsOf(path).some((at) => view.off.has(at));
    const issues = (view.issues.get(id) ?? []).map((i) => ({
      message: i.message,
      path: i.path.slice(path.length),
    }));
    const errors = issues.map((i) => i.message);
    const invalid = errors.length > 0;
    const pending = !disabled && hit(view.pending, path);
    const value = this.at(path);
    const next: ControlState = {
      name: id,
      label: this.label(n),
      value,
      errors,
      error: errors[0] ?? null,
      issues,
      valid: !invalid && !pending,
      invalid,
      pending,
      touched: hit(view.touched, path),
      dirty: !equal(value, getPath(this.initial, path) ?? null),
      disabled,
      status: disabled ? 'disabled' : pending ? 'pending' : invalid ? 'invalid' : 'valid',
    };
    // Structural sharing: keep the previous snapshot when nothing changed (cheap memoization for UIs).
    const prev = this.snaps.get(id);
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
    if (!prev && this.snaps.size >= 5000) this.snaps.clear(); // names can be generated
    this.snaps.set(id, Object.freeze(next));
    return next;
  }

  private emit(): void {
    this.state = this.view = undefined;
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
    if (!this.owns(event.target)) return;
    this.pull();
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
    if (this.touchedEls.has(target)) return;
    this.touchedEls.add(target); // per input, so each `emails[]` row shows its errors on its own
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
    this.external = [];
    this.pull();
    this.revalidate();
    const state = this.getState();
    if (state.valid) return;
    event.preventDefault();
    this.touch();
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

  /** Does an issue concern the inputs at `path`: one at or under it, or exactly at a path above it? */
  private wrong(path: Path, view: View): boolean {
    const ids = idsOf(path);
    return view.issues.has(ids[0]!) || ids.some((id) => view.exact.has(id));
  }

  /** Should errors at `path` be visible: is it enabled, and did the user leave an input at, under or above it? */
  private shows(path: Path, view: View): boolean {
    return hit(view.touched, path) && !idsOf(path).some((id) => view.off.has(id));
  }

  /** Focus the first input with a visible error (`aria-invalid`), else the first input an issue concerns. */
  private focusFirstInvalid(): void {
    if (!this.root) return;
    const view = this.derive();
    const all = elementsOf(this.root).filter((el) => !el.disabled);
    const bad = new Set<Element>();
    for (const g of this.inputs.values()) if (this.wrong(g.path, view)) for (const el of g.els) bad.add(el);
    (all.find((el) => this.ariaInvalid.has(el)) ?? all.find((el) => bad.has(el)))?.focus();
  }

  /**
   * Mirror visible errors into the DOM: `aria-invalid`, error slots, `aria-describedby`. Runs on every
   * change, so paths are matched through name lookups (linear in inputs + slots + issues).
   */
  private syncAria(root: Element): void {
    const view = this.derive();
    const present = new Set<Element>();

    for (const g of this.inputs.values()) {
      const invalid = this.wrong(g.path, view) && this.shows(g.path, view);
      for (const el of g.els) {
        present.add(el);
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
    // name → that path's slots, as indexes into `slots` (document order).
    const slotsAt = new Map<string, number[]>();
    slots.forEach(({ id }, index) => {
      const list = slotsAt.get(id) ?? [];
      slotsAt.set(id, list);
      list.push(index);
    });

    // Each issue goes to the most specific slot covering its path: `guests` shows list errors,
    // `guests[0].email` that row's. A slot shows the first issue routed to it, and only errors of
    // inputs the user has left (or all, after a submit), also in a container slot.
    const routed = new Map<HTMLElement, string>();
    for (const issue of view.all) {
      if (!this.shows(issue.path, view)) continue;
      const id = idsOf(issue.path).find((at) => slotsAt.has(at));
      const slot = id === undefined ? undefined : slots[slotsAt.get(id)![0]!]!.item;
      if (slot && !routed.has(slot)) routed.set(slot, issue.message);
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
    for (const g of this.inputs.values()) {
      const mine = idsOf(g.path)
        .flatMap((id) => slotsAt.get(id) ?? [])
        .sort((a, b) => a - b)
        .map((index) => slots[index]!.item.id);
      for (const input of g.els) {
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
