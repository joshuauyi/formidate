import type { Field } from './field';
import type { StandardSchemaV1 } from './standard-schema';

/**
 * A control's value. Inputs produce strings (blank → `null`); lists (`name[]`, checkbox groups,
 * `<select multiple>`, `field.array()`) produce arrays; structured names (`address[zip]`) produce objects.
 */
export type FieldValue = string | null | FieldValue[] | { [key: string]: FieldValue };

export type Values = Record<string, FieldValue>;

/** Built-in rule names — also the keys of {@link Messages}. */
export type RuleName =
  | 'required'
  | 'email'
  | 'url'
  | 'pattern'
  | 'length'
  | 'minLength'
  | 'maxLength'
  | 'number'
  | 'integer'
  | 'min'
  | 'max'
  | 'greaterThan'
  | 'lessThan'
  | 'multipleOf'
  | 'date'
  | 'minDate'
  | 'maxDate'
  | 'oneOf'
  | 'notOneOf'
  | 'minItems'
  | 'maxItems'
  | 'sameAs'
  | 'async';

/** Data available to a message template (`'{label} must be at least {min} characters'`) or function. */
export interface MessageContext {
  /** The control's label: `.label()`, the bound input's `<label>`, or the fallback label. */
  label: string;
  /** The control's name. */
  name: string;
  /** The current value. */
  value: FieldValue;
  /** Rule parameters: `min`, `max`, `length`, `limit`, `step`, `values`, `target`. */
  [param: string]: unknown;
}

/** A string template with `{placeholders}`, or a function building the message. */
export type Message = string | ((ctx: MessageContext) => string);

export type Messages = Record<RuleName, Message>;

/** A validation problem. `path` is relative to the control it is read from (empty for the control itself). */
export interface Issue {
  readonly message: string;
  readonly path: readonly (string | number)[];
}

export interface RuleContext {
  /** All current form values. */
  values: Values;
  /** The name of the control being validated (`email`, `guests[0].name`). */
  name: string;
}

export interface AsyncRuleContext extends RuleContext {
  /** Aborted when the value changes or the form resets — pass it to `fetch`. */
  signal: AbortSignal;
}

/** Return an error message to fail; `null`/`undefined` to pass. */
export type CustomRule<V = FieldValue> = (value: V, ctx: RuleContext) => string | null | undefined;

/** Resolve to an error message to fail; `null`/`undefined` to pass. */
export type AsyncRule<V = FieldValue> = (
  value: V,
  ctx: AsyncRuleContext,
) => Promise<string | null | undefined> | string | null | undefined;

export interface AsyncRuleOptions {
  /** Wait this many ms after the last change before running. Default `0`. */
  debounce?: number;
}

// biome-ignore lint/suspicious/noExplicitAny: variance-free "any field" constraint
export type AnyField = Field<any, any>;

/** The field map passed to `createForm`: a `Field` or any Standard Schema per control. */
export type FieldsMap = Record<string, AnyField | StandardSchemaV1>;

/** Default field map for forms created without fields (zero-config / HTML-inferred). */
export type DynamicFields = Record<string, Field<FieldValue, FieldValue>>;

/** The value type a control holds. */
export type ValueOf<T> = T extends Field<infer V, infer _O> ? V : FieldValue;

/** The value type a control submits when valid. */
export type OutputOf<T> =
  T extends Field<infer _V, infer O>
    ? O
    : T extends StandardSchemaV1
      ? StandardSchemaV1.InferOutput<T>
      : never;

/**
 * Zero-config forms (`DynamicFields`) only learn their controls on `bind()`, so every name may be
 * missing (`controls.email?.error`). Forms with declared fields keep exact keys.
 */
type Known<F, T> = string extends keyof F ? Partial<T> : T;

/** Declared names with more than one segment: `'address.zip'`, `'guests[].name'`. */
type PathKeys<T> = Extract<keyof T, `${string}.${string}` | `${string}[${string}`>;

/** `a[b][].c` → `a.b.*.c` */
type Dots<S extends string> = S extends `${infer A}[${infer K}]${infer R}`
  ? Dots<`${A}.${K extends '' ? '*' : K}${R}`>
  : S;

type Head<P extends string> = P extends `${infer H}.${string}` ? H : P;
type Below<M, H extends string> = {
  [P in keyof M & string as P extends `${H}.${infer T}` ? T : never]: M[P];
};
type Child<M, H extends string> = H extends keyof M ? M[H] : Tree<Below<M, H>>;

/** Build the nested value from a map of dotted paths: `*` and numbers are rows of an array. */
type Tree<M> =
  Head<keyof M & string> extends '*' | `${number}`
    ? Child<M, Head<keyof M & string>>[]
    : { [H in Head<keyof M & string>]: Child<M, H> };

/**
 * Join two maps. For a key in both, the nested shape replaces what a plain field holds or submits
 * (`string`, `string[]`); next to anything else (a schema) both hold.
 */
type Join<A, B> = {
  [K in keyof A | keyof B]: K extends keyof B
    ? K extends keyof A
      ? A[K] extends string | null | readonly string[]
        ? B[K]
        : A[K] & B[K]
      : B[K]
    : A[K & keyof A];
};

/** Turn a map keyed by declared names into one nested object: `'address.zip'` goes under `address`. */
type Nest<T> = [PathKeys<T>] extends [never]
  ? T
  : Join<Omit<T, PathKeys<T>>, Tree<{ [K in PathKeys<T> as Dots<K>]: T[K] }>>;

/** The form's values: one nested object, built from the declared names. */
type Held<F extends FieldsMap> = Nest<{ [K in keyof F]: ValueOf<F[K]> }>;

/** `guests[].name` → `guests[${number}].name` */
type Rows<S extends string> = S extends `${infer A}[]${infer R}` ? `${A}[${number}]${Rows<R>}` : S;

/** The names under a value: `.zip`, `[0]`, `[0].name`. */
type Sub<T> = [FieldValue] extends [T]
  ? `.${string}` | `[${string}`
  : T extends readonly (infer U)[]
    ? `[${number}]` | `[${number}]${Sub<U>}`
    : T extends object
      ? { [K in keyof T & string]: `.${K}` | `.${K}${Sub<T[K]>}` }[keyof T & string]
      : never;

type Step<T, K extends string> = T extends readonly (infer U)[] ? U : K extends keyof T ? T[K] : never;
type Walk<T, P extends string> = [FieldValue] extends [T]
  ? FieldValue
  : P extends `${infer H}.${infer R}`
    ? Walk<Step<T, H>, R>
    : Step<T, P>;

/**
 * Every name of a form: a name is a path into its values (`email`, `address.zip`, `guests[0].name`),
 * and anything that takes a name takes any of them.
 */
export type ControlName<F extends FieldsMap> = string extends keyof F
  ? string
  : { [K in keyof Held<F> & string]: K | `${K}${Sub<Held<F>[K]>}` }[keyof Held<F> & string];

/** The type of the value at a name. */
export type ValueAt<F extends FieldsMap, N extends string> = string extends keyof F
  ? FieldValue
  : Walk<Held<F>, Dots<N>>;

export type FormValues<F extends FieldsMap> = Known<F, Held<F>>;
/** What `setValues` and `reset` accept, by name: numbers and booleans are stored as strings (`false` as `null`). */
export type FormInput<F extends FieldsMap> = {
  [N in ControlName<F>]?: ValueAt<F, N> | number | boolean;
};
export type FormOutput<F extends FieldsMap> = Known<F, Nest<{ [K in keyof F]: OutputOf<F[K]> }>>;

export type ControlStatus = 'valid' | 'invalid' | 'pending' | 'disabled';

/** Immutable snapshot of one control. */
export interface ControlState<V = FieldValue> {
  readonly name: string;
  readonly label: string;
  readonly value: V;
  /** All error messages (empty when valid or disabled). */
  readonly errors: readonly string[];
  /** The first error message, or `null`. */
  readonly error: string | null;
  /** Errors with their path inside the value (useful for object/array values). */
  readonly issues: readonly Issue[];
  readonly valid: boolean;
  readonly invalid: boolean;
  /** A schema or async rule is running or debouncing. */
  readonly pending: boolean;
  /** An input of this control lost focus, or `touch()`/submit was called. "Untouched" is `!touched`. */
  readonly touched: boolean;
  /** The value differs from the initial value. "Pristine" is `!dirty`. */
  readonly dirty: boolean;
  readonly disabled: boolean;
  /** `disabled`, else `pending`, else `invalid`, else `valid`: handy as a class name. */
  readonly status: ControlStatus;
}

/** Immutable snapshot of the whole form. Same reference until something changes. */
export interface FormState<F extends FieldsMap = DynamicFields> {
  readonly values: FormValues<F>;
  /** One control per declared field (a `[]` name: one per row) and per input in the page, by name. */
  readonly controls: Known<
    F,
    { readonly [K in keyof F & string as Rows<K>]: ControlState<ValueAt<F, Rows<K>>> }
  >;
  readonly valid: boolean;
  readonly invalid: boolean;
  readonly pending: boolean;
  readonly dirty: boolean;
  readonly touched: boolean;
  readonly submitting: boolean;
  readonly submitCount: number;
}

export interface FormOptions {
  /** Override default messages (i18n). Merged over `configure({ messages })`. */
  messages?: Partial<Messages>;
  /** Label used in messages when none is found. Default `"This field"`. */
  fallbackLabel?: string;
  /** On `bind`, turn HTML constraint attributes (`required`, `minlength`, …) into rules. Default `true`. */
  html?: boolean;
  /** On `bind`, create controls for named inputs that have no declared field. Default `true`. */
  infer?: boolean;
  /** On `bind`, manage `aria-invalid`, `aria-describedby` and `[data-formidate-error]` elements. Default `true`. */
  aria?: boolean;
  /** Focus the first invalid input after a failed submit. Default `true`. */
  focusOnError?: boolean;
}

/** Minimal event shape accepted by `handleSubmit` (DOM `Event` or React `SyntheticEvent`). */
export interface PreventableEvent {
  preventDefault?: () => void;
}

export type SubmitHandler<F extends FieldsMap, E extends PreventableEvent = PreventableEvent> = (
  values: FormOutput<F>,
  event?: E,
) => unknown | Promise<unknown>;

export type InvalidSubmitHandler<F extends FieldsMap, E extends PreventableEvent = PreventableEvent> = (
  state: FormState<F>,
  event?: E,
) => unknown | Promise<unknown>;

export type Listener<F extends FieldsMap> = (state: FormState<F>) => void;
