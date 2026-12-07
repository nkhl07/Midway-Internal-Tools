"use client";

import { useActionState, useEffect, useState, useTransition, type ComponentProps, type ReactNode } from "react";
import { toast } from "sonner";
import { NativeSelect } from "@/components/native-select";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { ActionResult } from "@/lib/action-result";
import { cn } from "@/lib/utils";

type FormAction = (prev: ActionResult | null, form: FormData) => Promise<ActionResult>;

/**
 * A form that submits to a server action, shows progress on its button and the
 * outcome as a toast. The fields are whatever the server rendered inside it.
 */
export function ActionForm({
  action,
  children,
  submitLabel,
  pendingLabel = "Saving…",
  className,
  submitVariant = "default",
  confirm,
}: {
  action: FormAction;
  children: ReactNode;
  submitLabel: string;
  pendingLabel?: string;
  className?: string;
  submitVariant?: ComponentProps<typeof Button>["variant"];
  /** Ask before submitting. */
  confirm?: string;
}) {
  const [state, formAction, pending] = useActionState(action, null);
  useEffect(() => {
    if (!state) return;
    if (state.ok) {
      if (state.message) toast.success(state.message);
    } else toast.error(state.message, { duration: 8000 });
  }, [state]);
  return (
    <form
      action={formAction}
      className={cn("flex flex-col gap-3", className)}
      onSubmit={(e) => {
        if (confirm && !window.confirm(confirm)) e.preventDefault();
      }}
    >
      {children}
      <div>
        <Button type="submit" variant={submitVariant} disabled={pending}>
          {pending ? pendingLabel : submitLabel}
        </Button>
      </div>
      {state && !state.ok ? (
        <p role="alert" className="text-sm text-destructive">
          {state.message}
        </p>
      ) : null}
    </form>
  );
}

/** A dropdown that saves as soon as a value is picked. `action` is a server action bound to everything but the value. */
export function InlineSelect({
  value,
  options,
  action,
  label,
  placeholder,
  className,
  disabled,
  confirm,
}: {
  value: string;
  options: { value: string; label: string }[];
  action: (value: string) => Promise<ActionResult>;
  /** Accessible name, e.g. "Role for Marcus Lee". */
  label: string;
  /** Shown as a first, unselectable entry when nothing is chosen yet. */
  placeholder?: string;
  className?: string;
  disabled?: boolean;
  confirm?: (value: string) => string | null;
}) {
  const [pending, start] = useTransition();
  const [current, setCurrent] = useState(value);
  // Follow the server's value when it changes (e.g. another admin's edit).
  const [seen, setSeen] = useState(value);
  if (seen !== value) {
    setSeen(value);
    setCurrent(value);
  }
  return (
    <NativeSelect
      aria-label={label}
      value={current}
      disabled={disabled || pending}
      className={cn("w-auto", className)}
      onChange={(e) => {
        const next = e.target.value;
        const question = confirm?.(next);
        if (question && !window.confirm(question)) return;
        setCurrent(next);
        start(async () => {
          const result = await action(next);
          if (result.ok) {
            if (result.message) toast.success(result.message);
          } else {
            toast.error(result.message);
            setCurrent(value);
          }
        });
      }}
    >
      {placeholder ? (
        <option value="" disabled>
          {placeholder}
        </option>
      ) : null}
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </NativeSelect>
  );
}

/** A small number field with its own Save button, shown once the value differs. */
export function InlineNumber({ value, min, max, action, label, suffix }: { value: number; min: number; max: number; action: (value: number) => Promise<ActionResult>; label: string; suffix?: string }) {
  const [pending, start] = useTransition();
  const [text, setText] = useState(String(value));
  const [seen, setSeen] = useState(value);
  if (seen !== value) {
    setSeen(value);
    setText(String(value));
  }
  const n = Number(text);
  const valid = Number.isInteger(n) && n >= min && n <= max;
  const changed = text !== String(value);
  return (
    <span className="inline-flex items-center gap-1.5">
      <Input aria-label={label} type="number" min={min} max={max} value={text} onChange={(e) => setText(e.target.value)} className="h-7 w-20" aria-invalid={!valid} />
      {suffix ? <span className="text-xs text-muted-foreground">{suffix}</span> : null}
      {changed ? (
        <Button
          type="button"
          size="xs"
          variant="secondary"
          disabled={!valid || pending}
          onClick={() =>
            start(async () => {
              const result = await action(n);
              if (result.ok) {
                if (result.message) toast.success(result.message);
              } else toast.error(result.message);
            })
          }
        >
          {pending ? "Saving…" : "Save"}
        </Button>
      ) : null}
    </span>
  );
}
