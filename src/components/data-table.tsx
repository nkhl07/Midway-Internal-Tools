"use client";

import { useMemo, useTransition, type ReactNode } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { createColumnHelper, rowSortingFeature, tableFeatures, useTable } from "@tanstack/react-table";
import { ArrowDown, ArrowUp, ChevronsUpDown } from "lucide-react";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";

export type DataColumn = {
  id: string;
  header: string;
  /** The server can sort by this column (the id is sent as ?sort=). */
  sortable?: boolean;
  align?: "left" | "right";
  /** Extra classes for this column's cells (e.g. to let long text wrap). */
  className?: string;
};

/** One row, with every cell already rendered by the server. */
export type DataRow = { id: string; cells: Record<string, ReactNode> };

const features = tableFeatures({ rowSortingFeature });
const helper = createColumnHelper<typeof features, DataRow>();

/**
 * The table used by every large list. The server does the filtering, sorting and
 * paging; this component draws the rows and turns a click on a column header
 * into ?sort=&dir= in the URL, so a sorted view can be shared and exported.
 */
export function DataTable({ columns, rows, sort, empty = "Nothing matches these filters." }: { columns: DataColumn[]; rows: DataRow[]; sort: { id: string; desc: boolean } | null; empty?: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [pending, startTransition] = useTransition();

  const defs = useMemo(
    () =>
      helper.columns(
        columns.map((c) =>
          helper.accessor((row) => row.id, {
            id: c.id,
            header: c.header,
            enableSorting: !!c.sortable,
            cell: (ctx) => ctx.row.original.cells[c.id] ?? null,
          }),
        ),
      ),
    [columns],
  );
  const byId = useMemo(() => new Map(columns.map((c) => [c.id, c])), [columns]);
  const sorting = useMemo(() => (sort ? [{ id: sort.id, desc: sort.desc }] : []), [sort]);

  const table = useTable({
    features,
    columns: defs,
    data: rows,
    getRowId: (row) => row.id,
    manualSorting: true,
    enableSortingRemoval: false,
    state: { sorting },
    onSortingChange: (updater) => {
      const next = typeof updater === "function" ? updater(sorting) : updater;
      const first = next[0];
      if (!first) return;
      const q = new URLSearchParams(searchParams.toString());
      q.set("sort", first.id);
      q.set("dir", first.desc ? "desc" : "asc");
      q.delete("page");
      startTransition(() => router.push(`${pathname}?${q.toString()}`, { scroll: false }));
    },
  });

  return (
    <Table className={cn(pending && "opacity-60")} aria-busy={pending}>
      <TableHeader>
        {table.getHeaderGroups().map((group) => (
          <TableRow key={group.id}>
            {group.headers.map((header) => {
              const col = byId.get(header.column.id);
              const sorted = header.column.getIsSorted();
              const right = col?.align === "right";
              return (
                <TableHead key={header.id} className={cn(right && "text-right")} aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : undefined}>
                  {header.column.getCanSort() ? (
                    <button
                      type="button"
                      onClick={header.column.getToggleSortingHandler()}
                      className={cn("-mx-1 inline-flex items-center gap-1 rounded px-1 py-0.5 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none", right && "flex-row-reverse")}
                    >
                      <table.FlexRender header={header} />
                      {sorted === "asc" ? <ArrowUp className="size-3.5" aria-hidden /> : sorted === "desc" ? <ArrowDown className="size-3.5" aria-hidden /> : <ChevronsUpDown className="size-3.5 text-muted-foreground/60" aria-hidden />}
                    </button>
                  ) : (
                    <table.FlexRender header={header} />
                  )}
                </TableHead>
              );
            })}
          </TableRow>
        ))}
      </TableHeader>
      <TableBody>
        {table.getRowModel().rows.length === 0 ? (
          <TableRow>
            <TableCell colSpan={columns.length} className="h-24 text-center text-muted-foreground">
              {empty}
            </TableCell>
          </TableRow>
        ) : (
          table.getRowModel().rows.map((row) => (
            <TableRow key={row.id}>
              {row.getAllCells().map((cell) => {
                const col = byId.get(cell.column.id);
                return (
                  <TableCell key={cell.id} className={cn(col?.align === "right" && "text-right tabular-nums", col?.className)}>
                    <table.FlexRender cell={cell} />
                  </TableCell>
                );
              })}
            </TableRow>
          ))
        )}
      </TableBody>
    </Table>
  );
}
