import type { NextRequest } from "next/server";
import type { CsvCell } from "@/lib/csv";
import { auditPayloadText, auditWhere, SUPPRESSION_REASON_LABEL, suppressionWhere } from "@/server/admin/queries";
import { getCurrentUser } from "@/server/auth/session";
import { prisma } from "@/server/db";
import { csvResponse, EXPORT_MAX_ROWS, exportFilename } from "@/server/pipeline/export";
import type { SearchParams } from "@/server/pipeline/query";

const CHUNK = 1000;

/** Admin CSV exports: the suppression list or the audit log, with the filters in the query string. */
export async function GET(request: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return new Response("Sign in to export.", { status: 401 });
  if (user.role !== "ADMIN") return new Response("Only an admin can export this.", { status: 403 });
  const sp: SearchParams = Object.fromEntries(request.nextUrl.searchParams);
  const rows: CsvCell[][] = [];

  if (sp.what === "suppression") {
    const where = suppressionWhere(sp);
    for (let skip = 0; skip < EXPORT_MAX_ROWS; skip += CHUNK) {
      const page = await prisma.suppression.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "asc" }], skip, take: CHUNK, include: { addedBy: { select: { name: true } } } });
      for (const s of page) rows.push([s.value, s.type === "DOMAIN" ? "domain" : "email", SUPPRESSION_REASON_LABEL[s.reason], s.note, s.addedBy?.name ?? "Sync", s.createdAt]);
      if (page.length < CHUNK) break;
    }
    return csvResponse(exportFilename("suppression-list"), ["Value", "Type", "Reason", "Note", "Added by", "Added at"], rows);
  }

  if (sp.what === "audit") {
    const where = auditWhere(sp);
    for (let skip = 0; skip < EXPORT_MAX_ROWS; skip += CHUNK) {
      const page = await prisma.auditEvent.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip, take: CHUNK, include: { actor: { select: { name: true } } } });
      for (const e of page) rows.push([e.createdAt, e.actor?.name ?? (e.actorType === "SYSTEM" ? "System" : ""), e.action, e.entityType, e.entityId, auditPayloadText(e.payload)]);
      if (page.length < CHUNK) break;
    }
    return csvResponse(exportFilename("audit-log"), ["When", "Done by", "Action", "Entity type", "Entity id", "Details"], rows);
  }

  return new Response("Unknown export.", { status: 400 });
}
