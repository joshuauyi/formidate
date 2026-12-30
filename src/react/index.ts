import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import { createForm, Form } from '../form';
import type {
  ControlName,
  ControlState,
  DynamicFields,
  FieldsMap,
  FormOptions,
  FormState,
  ValueAt,
} from '../types';

export interface UseFormInstanceResult<F extends FieldsMap> {
  /** The underlying form — `form.setValue()`, `form.reset()`, `form.disable()`, … */
  form: Form<F>;
  /** Callback ref for your `<form>`: binds on mount, unbinds on unmount. */
  ref: (element: HTMLElement | null) => void;
  /** `form.handleSubmit` — use as `<form onSubmit={handleSubmit(save)}>`. */
  handleSubmit: Form<F>['handleSubmit'];
}

export interface UseFormResult<F extends FieldsMap> extends FormState<F>, UseFormInstanceResult<F> {}

/**
 * Create a form without subscribing to it: the component does **not** re-render when the form
 * changes. Read state where it is shown with {@link useControl} or {@link useFormSelector}, so
 * typing in one field re-renders only the components that read that field.
 *
 * @example
 * const { form, ref, handleSubmit } = useFormInstance({ email: field().required().email() });
 * return (
 *   <form ref={ref} onSubmit={handleSubmit(save)}>
 *     <input name="email" />
 *     <FieldError form={form} name="email" />
 *   </form>
 * );
 */
export function useFormInstance<F extends FieldsMap = DynamicFields>(
  fields?: F | Form<F>,
  options?: FormOptions,
): UseFormInstanceResult<F> {
  const [form] = useState<Form<F>>(() => (fields instanceof Form ? fields : createForm(fields, options)));
  const ref = useCallback(
    (element: HTMLElement | null) => {
      if (element) form.bind(element);
      else form.unbind();
    },
    [form],
  );
  return useMemo(() => ({ form, ref, handleSubmit: form.handleSubmit }), [form, ref]);
}

/**
 * Use a Formidate form in a React component. The form is created once; the component re-renders
 * with an immutable snapshot whenever its state changes. For large forms, see {@link useFormInstance}.
 *
 * @example
 * const { ref, handleSubmit, controls } = useForm({ email: field().required().email() });
 * return (
 *   <form ref={ref} onSubmit={handleSubmit(save)}>
 *     <input name="email" />
 *     {controls.email.touched && controls.email.error}
 *   </form>
 * );
 */
export function useForm<F extends FieldsMap = DynamicFields>(
  fields?: F | Form<F>,
  options?: FormOptions,
): UseFormResult<F> {
  const instance = useFormInstance(fields, options);
  const state = useSyncExternalStore(instance.form.subscribe, instance.form.getState, instance.form.getState);
  return useMemo(() => ({ ...state, ...instance }), [state, instance]);
}

/**
 * Read one part of a form's state; the component re-renders only when that part changes. Return a
 * value taken from the snapshot (`s.valid`, `s.controls.email`, `s.values.plan`), not a new object
 * or array: a new reference on every call would re-render forever.
 *
 * @example const valid = useFormSelector(form, (s) => s.valid);
 */
export function useFormSelector<F extends FieldsMap, T>(
  form: Form<F>,
  selector: (state: FormState<F>) => T,
): T {
  const select = () => selector(form.getState());
  return useSyncExternalStore(form.subscribe, select, select);
}

/**
 * Read the state at one name; the component re-renders only when it changes. Takes any name, like
 * `form.control()`: `email`, `address.zip`, `guests[0].name`.
 *
 * @example const email = useControl(form, 'email'); // email.error, email.touched, email.value, …
 */
export function useControl<F extends FieldsMap, N extends ControlName<F>>(
  form: Form<F>,
  name: N,
): ControlState<ValueAt<F, N>> {
  const read = () => form.control(name);
  return useSyncExternalStore(form.subscribe, read, read);
}
