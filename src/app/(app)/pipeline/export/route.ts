import type { NextRequest } from "next/server";
import { getCurrentUser } from "@/server/auth/session";
import { prisma } from "@/server/db";
import { csvResponse, exportFilename, exportProspects, PROSPECT_EXPORT_HEADERS } from "@/server/pipeline/export";
import { parseProspectFilters, parseSort, PROSPECT_SORTS, prospectWhere, type ProspectSort, type SearchParams } from "@/server/pipeline/query";

/** CSV of every prospect matching the pipeline filters in the query string. */
export async function GET(request: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return new Response("Sign in to export.", { status: 401 });
  const sp: SearchParams = Object.fromEntries(request.nextUrl.searchParams);
  const filters = parseProspectFilters(sp);
  const sort = parseSort(sp, Object.keys(PROSPECT_SORTS) as ProspectSort[], { id: "changed", desc: true });
  const rows = await exportProspects(prisma, prospectWhere(filters, user.id), PROSPECT_SORTS[sort.id](sort.desc ? "desc" : "asc"));
  return csvResponse(exportFilename("pipeline"), PROSPECT_EXPORT_HEADERS, rows);
}
