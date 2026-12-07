"use client";

import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * A GET form for list filters: the filters live in the URL, so a filtered view
 * can be bookmarked, shared and exported. Choosing from a dropdown applies at
 * once; the search box applies on Enter.
 */
export function FilterForm({ children, className, hidden }: { children: ReactNode; className?: string; /** Parameters to keep as they are (e.g. the current view). */ hidden?: Record<string, string | undefined> }) {
  return (
    <form
      method="get"
      className={cn("flex flex-wrap items-end gap-3", className)}
      onChange={(e) => {
        if (e.target instanceof HTMLSelectElement) e.currentTarget.requestSubmit();
      }}
    >
      {Object.entries(hidden ?? {}).map(([name, value]) => (value ? <input key={name} type="hidden" name={name} value={value} /> : null))}
      {children}
    </form>
  );
}

export function FilterField({ label, htmlFor, children, className }: { label: string; htmlFor: string; children: ReactNode; className?: string }) {
  return (
    <div className={cn("flex flex-col gap-1", className)}>
      <label htmlFor={htmlFor} className="text-xs font-medium text-muted-foreground">
        {label}
      </label>
      {children}
    </div>
  );
}
