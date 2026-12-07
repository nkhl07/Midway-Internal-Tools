import Link from "next/link";
import { Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatNumber } from "@/lib/format";

export const PAGE_SIZE = 50;

/** "1–50 of 1,234" with previous / next links. `hrefFor(page)` builds each link. */
export function Pagination({ page, total, pageSize = PAGE_SIZE, hrefFor }: { page: number; total: number; pageSize?: number; hrefFor: (page: number) => string }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = Math.min(total, page * pageSize);
  return (
    <nav className="flex flex-wrap items-center justify-between gap-3 text-sm" aria-label="Pages">
      <p className="text-muted-foreground tabular-nums">
        {total === 0 ? "0 results" : `${formatNumber(from)}–${formatNumber(to)} of ${formatNumber(total)}`}
      </p>
      <div className="flex items-center gap-2">
        <span className="text-muted-foreground tabular-nums">
          Page {formatNumber(Math.min(page, pages))} of {formatNumber(pages)}
        </span>
        {page > 1 ? (
          <Button asChild variant="outline" size="sm">
            <Link href={hrefFor(page - 1)} scroll={false}>
              Previous
            </Link>
          </Button>
        ) : (
          <Button variant="outline" size="sm" disabled>
            Previous
          </Button>
        )}
        {page < pages ? (
          <Button asChild variant="outline" size="sm">
            <Link href={hrefFor(page + 1)} scroll={false}>
              Next
            </Link>
          </Button>
        ) : (
          <Button variant="outline" size="sm" disabled>
            Next
          </Button>
        )}
      </div>
    </nav>
  );
}

/** Downloads every row that matches the current filters (not just this page) from the server. */
export function ExportLink({ href, label = "Export CSV" }: { href: string; label?: string }) {
  return (
    <Button asChild variant="outline" size="sm">
      {/* A plain link: the browser downloads the file the route returns. */}
      <a href={href} download>
        <Download />
        {label}
      </a>
    </Button>
  );
}
