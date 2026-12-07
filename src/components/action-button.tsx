"use client";

import { useTransition, type ComponentProps } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import type { ActionResult } from "@/lib/action-result";

type Props = Omit<ComponentProps<typeof Button>, "onClick" | "type"> & {
  /** A server action already bound to its arguments. */
  action: () => Promise<ActionResult>;
  /** Shown while the action runs. */
  pendingLabel?: string;
  /** Ask before running (for actions that are hard to undo). */
  confirm?: string;
  onDone?: (result: ActionResult) => void;
};

/** A button that runs a server action, shows progress, and reports the outcome as a toast. */
export function ActionButton({ action, pendingLabel, confirm, onDone, children, disabled, ...rest }: Props) {
  const [pending, start] = useTransition();
  return (
    <Button
      type="button"
      {...rest}
      disabled={disabled || pending}
      onClick={() => {
        if (confirm && !window.confirm(confirm)) return;
        start(async () => {
          const result = await action();
          if (result.ok) {
            if (result.message) toast.success(result.message);
          } else {
            toast.error(result.message);
          }
          onDone?.(result);
        });
      }}
    >
      {pending && pendingLabel ? pendingLabel : children}
    </Button>
  );
}
