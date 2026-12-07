"use client";

import Link from "next/link";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatNumber } from "@/lib/format";
import { cn } from "@/lib/utils";

export type ColumnPoint = { key: string; label: string; value: number };

/** A round axis maximum with a whole-number midpoint. */
function niceMax(v: number): number {
  if (v <= 2) return 2;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 4, 6, 8, 10]) if (m * p >= v) return Math.max(2, m * p);
  return 10 * p;
}

/**
 * One series over time as columns. Hover, or focus the chart and use the arrow
 * keys, to read a single column; "Table" shows the same numbers as rows.
 */
export function ColumnChart({ data, unit, units, empty }: { data: ColumnPoint[]; /** "email" */ unit: string; /** "emails" */ units: string; empty: string }) {
  const [view, setView] = useState<"chart" | "table">("chart");
  const [active, setActive] = useState<number | null>(null);
  const n = data.length;
  const total = data.reduce((a, d) => a + d.value, 0);
  const max = niceMax(Math.max(0, ...data.map((d) => d.value)));
  const ticks = [max, max / 2, 0];
  // About six date labels, always including the first and the last column.
  const step = Math.max(1, Math.ceil((n - 1) / 5));
  const labelled = new Set<number>();
  for (let i = 0; i < n - 1; i += step) labelled.add(i);
  if (n - 1 - Math.max(-1, ...labelled) < step / 2 && labelled.size > 1) labelled.delete(Math.max(...labelled));
  labelled.add(n - 1);
  const point = active === null ? null : data[active];

  return (
    <div className="flex flex-col gap-3">
      <div className="flex justify-end gap-1" role="group" aria-label="Show as">
        {(["chart", "table"] as const).map((v) => (
          <Button key={v} type="button" size="xs" variant={view === v ? "secondary" : "ghost"} aria-pressed={view === v} onClick={() => setView(v)}>
            {v === "chart" ? "Chart" : "Table"}
          </Button>
        ))}
      </div>

      {total === 0 ? (
        <p className="py-10 text-center text-sm text-muted-foreground">{empty}</p>
      ) : view === "table" ? (
        <div className="max-h-72 overflow-y-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead className="text-right capitalize">{units}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.map((d) => (
                <TableRow key={d.key}>
                  <TableCell>{d.label}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatNumber(d.value)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      ) : (
        <div className="flex gap-2">
          <div className="flex h-44 w-8 shrink-0 flex-col justify-between text-right text-xs text-muted-foreground tabular-nums" aria-hidden>
            {ticks.map((t) => (
              <span key={t} className="leading-none first:-translate-y-1/2 last:translate-y-1/2">
                {formatNumber(t)}
              </span>
            ))}
          </div>
          <div className="min-w-0 flex-1">
            <div
              className="relative h-44 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
              tabIndex={0}
              role="img"
              aria-label={`${formatNumber(total)} ${total === 1 ? unit : units} over ${n} columns. Use the left and right arrow keys to read each one, or switch to the table.`}
              onMouseLeave={() => setActive(null)}
              onBlur={() => setActive(null)}
              onKeyDown={(e) => {
                if (e.key === "ArrowRight") setActive((i) => Math.min(n - 1, (i ?? -1) + 1));
                else if (e.key === "ArrowLeft") setActive((i) => Math.max(0, (i ?? n) - 1));
                else if (e.key === "Escape") setActive(null);
                else return;
                e.preventDefault();
              }}
            >
              <div className="pointer-events-none absolute inset-0 flex flex-col justify-between" aria-hidden>
                {ticks.map((t) => (
                  <div key={t} className={cn("h-px", t === 0 ? "bg-foreground/25" : "bg-border")} />
                ))}
              </div>
              <div className="absolute inset-0 flex items-stretch">
                {data.map((d, i) => (
                  // The whole slot is the hover target, so thin columns are easy to hit.
                  <div key={d.key} className={cn("flex min-w-0 flex-1 items-end justify-center px-px", active === i && "bg-foreground/5")} onMouseEnter={() => setActive(i)}>
                    <div className={cn("w-full max-w-6 rounded-t-[4px] bg-viz", active !== null && active !== i && "opacity-60")} style={{ height: `${(d.value / max) * 100}%`, minHeight: d.value > 0 ? 2 : 0 }} />
                  </div>
                ))}
              </div>
              {point && active !== null ? (
                <div
                  role="status"
                  className={cn(
                    "pointer-events-none absolute top-1 z-10 rounded-md border bg-popover px-2.5 py-1.5 text-xs whitespace-nowrap text-popover-foreground shadow-md",
                    active < n * 0.2 ? "" : active > n * 0.8 ? "-translate-x-full" : "-translate-x-1/2",
                  )}
                  style={{ left: `${((active + 0.5) / n) * 100}%` }}
                >
                  <div className="text-muted-foreground">{point.label}</div>
                  <div className="text-sm font-medium">
                    {formatNumber(point.value)} {point.value === 1 ? unit : units}
                  </div>
                </div>
              ) : null}
            </div>
            <div className="relative mt-1.5 h-4 text-xs text-muted-foreground" aria-hidden>
              {data.map((d, i) =>
                labelled.has(i) ? (
                  <span key={d.key} className={cn("absolute whitespace-nowrap", i === 0 ? "" : i === n - 1 ? "-translate-x-full" : "-translate-x-1/2")} style={{ left: i === 0 ? 0 : i === n - 1 ? "100%" : `${((i + 0.5) / n) * 100}%` }}>
                    {d.label}
                  </span>
                ) : null,
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export type BarRow = { key: string; label: string; value: number; href: string };

/** Ranked horizontal bars with the value written at the end of each bar. Each row links to the people behind it. */
export function BarList({ rows, scaleMax, labelWidth = "w-32" }: { rows: BarRow[]; /** Pass the same value to lists shown together so their bars share one scale. */ scaleMax?: number; labelWidth?: string }) {
  const max = Math.max(1, scaleMax ?? 0, ...rows.map((r) => r.value));
  return (
    <ul className="flex flex-col">
      {rows.map((r) => (
        <li key={r.key}>
          <Link href={r.href} title={`${r.label}: ${formatNumber(r.value)}. Open the list.`} className="-mx-2 flex items-center gap-3 rounded-md px-2 py-1 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
            <span className={cn("shrink-0 truncate text-sm", labelWidth)}>{r.label}</span>
            <span className="flex min-w-0 flex-1 items-center gap-2">
              {/* Leaves room for the number after the longest bar. */}
              <span className="h-4 rounded-r-[4px] bg-viz" style={{ width: `calc((100% - 3.5rem) * ${r.value / max})`, minWidth: r.value > 0 ? 2 : 0 }} />
              <span className="text-sm tabular-nums">{formatNumber(r.value)}</span>
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
