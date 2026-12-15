"use client";

import {
  type FormEvent,
  type ReactNode,
  startTransition,
  useActionState,
  useRef,
  useState,
} from "react";

import type { ActionState } from "@/lib/action-state";

type ActionFormProps = {
  action: (prev: ActionState, formData: FormData) => Promise<ActionState>;
  submitLabel: string;
  /**
   * When set, the first click only arms the button, which then shows this
   * text; a second click submits. Used for deletions.
   */
  confirmLabel?: string;
  danger?: boolean;
  /** Clear the fields after a successful submit (for "add" forms). */
  resetOnSuccess?: boolean;
  className?: string;
  children?: ReactNode;
};

const BUTTON =
  "rounded border px-3 py-1 text-sm disabled:opacity-50 cursor-pointer disabled:cursor-wait";

/**
 * A form posting to an admin server action, with the action's message shown
 * underneath. It submits through startTransition rather than the `action`
 * prop so a failed submit keeps what was typed (React resets forms after an
 * `action` prop runs).
 */
export function ActionForm({
  action,
  submitLabel,
  confirmLabel,
  danger = false,
  resetOnSuccess = false,
  className,
  children,
}: ActionFormProps) {
  const formRef = useRef<HTMLFormElement>(null);
  const [armed, setArmed] = useState(false);
  const [state, formAction, pending] = useActionState(
    async (prev: ActionState, formData: FormData) => {
      const result = await action(prev, formData);
      if (result?.ok && resetOnSuccess) formRef.current?.reset();
      return result;
    },
    null,
  );

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (confirmLabel && !armed) {
      setArmed(true);
      return;
    }
    setArmed(false);
    const formData = new FormData(event.currentTarget);
    startTransition(() => formAction(formData));
  }

  const buttonColour = danger
    ? "border-red-500 text-red-600 dark:text-red-400"
    : "border-neutral-400";

  return (
    <form ref={formRef} onSubmit={handleSubmit} className={className}>
      <div className="flex flex-wrap items-end gap-2">
        {children}
        <button
          type="submit"
          disabled={pending}
          onBlur={() => setArmed(false)}
          className={`${BUTTON} ${buttonColour} ${armed ? "bg-red-600 text-white" : ""}`}
        >
          {pending ? "処理中…" : armed ? confirmLabel : submitLabel}
        </button>
      </div>
      {state && (
        <p
          role="status"
          className={`mt-1 text-sm ${state.ok ? "text-green-700 dark:text-green-400" : "text-red-600 dark:text-red-400"}`}
        >
          {state.message}
        </p>
      )}
    </form>
  );
}
