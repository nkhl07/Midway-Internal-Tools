/**
 * Server-side CSV export for the large tables. The export uses the same filters
 * and sort as the page it is linked from, but returns every matching row.
 */
import { toCsv, type CsvCell } from "@/lib/csv";
import { STAGE_LABEL } from "@/lib/stages";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { fullName } from "./query";

/** Upper bound on rows in one export, so a mistake can't build an unbounded file in memory. */
export const EXPORT_MAX_ROWS = 50_000;
const CHUNK = 1000;

export function csvResponse(filename: string, headers: string[], rows: CsvCell[][]): Response {
  // The BOM makes Excel read the file as UTF-8.
  return new Response(`﻿${toCsv(headers, rows)}`, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
    },
  });
}

export const exportFilename = (base: string, now = new Date()): string => `${base}-${now.toISOString().slice(0, 10)}.csv`;

export const PROSPECT_EXPORT_HEADERS = [
  "Name", "Title", "Seniority", "Company", "Company domain", "Company size", "Employees", "Email", "Email status", "Stage", "Stage changed at",
  "Owner", "Sequence", "Enrollment status", "Enrolled at", "Emails sent", "LinkedIn", "Added at",
];

export async function exportProspects(prisma: PrismaClient, where: Prisma.ProspectWhereInput, orderBy: Prisma.ProspectOrderByWithRelationInput[]): Promise<CsvCell[][]> {
  const rows: CsvCell[][] = [];
  for (let skip = 0; skip < EXPORT_MAX_ROWS; skip += CHUNK) {
    const page = await prisma.prospect.findMany({
      where,
      orderBy,
      skip,
      take: CHUNK,
      include: {
        company: true,
        owner: { select: { name: true } },
        claimSequence: { select: { name: true } },
        enrollment: { select: { status: true, enrolledAt: true, sequence: { select: { name: true } } } },
        _count: { select: { messages: { where: { sentAt: { not: null } } } } },
      },
    });
    for (const p of page) {
      rows.push([
        fullName(p), p.title, p.seniority, p.company?.name, p.company?.domain,
        p.company ? (p.company.sizeBucket === "SMALL" ? "Smaller startup" : "Larger startup") : null,
        p.company?.employeeCount, p.email, p.emailStatus, STAGE_LABEL[p.stage], p.stageChangedAt,
        p.owner?.name, p.enrollment?.sequence.name ?? p.claimSequence?.name, p.enrollment?.status.toLowerCase(), p.enrollment?.enrolledAt,
        p._count.messages, p.linkedinUrl, p.createdAt,
      ]);
    }
    if (page.length < CHUNK) break;
  }
  return rows;
}

export const EMAIL_EXPORT_HEADERS = [
  "To", "Prospect", "Company", "Sequence", "Step", "Subject", "Status", "From", "Sender", "Scheduled at", "Sent at",
  "Opens", "Clicks", "First opened at", "Replied at", "Reply type", "Bounced at", "Unsubscribed at", "Not sent reason", "Apollo message id",
];

export async function exportEmails(prisma: PrismaClient, where: Prisma.EmailMessageWhereInput, orderBy: Prisma.EmailMessageOrderByWithRelationInput[]): Promise<CsvCell[][]> {
  const rows: CsvCell[][] = [];
  for (let skip = 0; skip < EXPORT_MAX_ROWS; skip += CHUNK) {
    const page = await prisma.emailMessage.findMany({
      where,
      orderBy,
      skip,
      take: CHUNK,
      include: {
        prospect: { select: { firstName: true, lastName: true, lastNameObfuscated: true, company: { select: { name: true } } } },
        sequence: { select: { name: true } },
        sender: { select: { name: true } },
      },
    });
    for (const m of page) {
      rows.push([
        m.toEmail, m.prospect ? fullName(m.prospect) : null, m.prospect?.company?.name, m.sequence?.name, m.stepNumber, m.subject, m.status.toLowerCase().replace("_", " "),
        m.fromEmail, m.sender?.name, m.scheduledAt, m.sentAt, m.numOpens, m.numClicks, m.openedAt, m.repliedAt, m.replyClass, m.bouncedAt, m.unsubscribedAt, m.notSentReason, m.apolloMessageId,
      ]);
    }
    if (page.length < CHUNK) break;
  }
  return rows;
}
