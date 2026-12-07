import type { NextRequest } from "next/server";
import { getCurrentUser } from "@/server/auth/session";
import { prisma } from "@/server/db";
import { EMAIL_SORTS, emailWhere, parseEmailFilters, type EmailSort } from "@/server/pipeline/emails-query";
import { csvResponse, EMAIL_EXPORT_HEADERS, exportEmails, exportFilename } from "@/server/pipeline/export";
import { parseSort, type SearchParams } from "@/server/pipeline/query";

/** CSV of every email matching the filters in the query string. */
export async function GET(request: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return new Response("Sign in to export.", { status: 401 });
  const sp: SearchParams = Object.fromEntries(request.nextUrl.searchParams);
  const filters = parseEmailFilters(sp);
  const sort = parseSort(sp, Object.keys(EMAIL_SORTS) as EmailSort[], { id: "when", desc: true });
  const rows = await exportEmails(prisma, emailWhere(filters, user.id), EMAIL_SORTS[sort.id](sort.desc ? "desc" : "asc"));
  return csvResponse(exportFilename("emails"), EMAIL_EXPORT_HEADERS, rows);
}
