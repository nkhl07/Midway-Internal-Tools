/** Filters and sorts shared by the emails table and its CSV export. */
import type { MessageStatus } from "@/generated/prisma/client";
import type { Prisma } from "@/server/db";
import type { SearchParams } from "./query";

export const MESSAGE_STATUS_LABEL: Record<MessageStatus, string> = {
  DRAFTED: "Draft",
  SCHEDULED: "Scheduled",
  SENT: "Sent",
  NOT_SENT: "Not sent",
  BOUNCED: "Bounced",
  SPAM_BLOCKED: "Spam blocked",
  FAILED: "Failed",
  UNKNOWN: "Unknown",
};
const STATUSES = Object.keys(MESSAGE_STATUS_LABEL) as MessageStatus[];

export const ENGAGEMENT_LABEL = {
  opened: "Opened",
  clicked: "Clicked",
  replied: "Replied",
  unsubscribed: "Unsubscribed",
  unopened: "Sent, not opened",
} as const;
export type Engagement = keyof typeof ENGAGEMENT_LABEL;

export type EmailFilters = {
  q: string;
  status: MessageStatus | "";
  sequenceId: string;
  /** "" = anyone, "me", or a user id. */
  sender: string;
  engagement: Engagement | "";
  prospectId: string;
};

const one = (v: string | string[] | undefined): string => (Array.isArray(v) ? (v[0] ?? "") : (v ?? "")).trim();

export function parseEmailFilters(sp: SearchParams): EmailFilters {
  const status = one(sp.status);
  const engagement = one(sp.engagement);
  return {
    q: one(sp.q).slice(0, 100),
    status: (STATUSES as string[]).includes(status) ? (status as MessageStatus) : "",
    sequenceId: one(sp.sequence),
    sender: one(sp.sender),
    engagement: engagement in ENGAGEMENT_LABEL ? (engagement as Engagement) : "",
    prospectId: one(sp.prospect),
  };
}

export function emailWhere(f: EmailFilters, currentUserId: string): Prisma.EmailMessageWhereInput {
  const and: Prisma.EmailMessageWhereInput[] = [];
  if (f.q) {
    const contains = { contains: f.q, mode: "insensitive" as const };
    and.push({
      OR: [{ toEmail: contains }, { subject: contains }, { prospect: { firstName: contains } }, { prospect: { lastName: contains } }, { prospect: { company: { name: contains } } }],
    });
  }
  if (f.status) and.push({ status: f.status });
  if (f.sequenceId) and.push({ sequenceId: f.sequenceId });
  if (f.sender === "me") and.push({ senderUserId: currentUserId });
  else if (f.sender) and.push({ senderUserId: f.sender });
  if (f.prospectId) and.push({ prospectId: f.prospectId });
  if (f.engagement === "opened") and.push({ OR: [{ numOpens: { gt: 0 } }, { openedAt: { not: null } }] });
  else if (f.engagement === "clicked") and.push({ OR: [{ numClicks: { gt: 0 } }, { clickedAt: { not: null } }] });
  else if (f.engagement === "replied") and.push({ repliedAt: { not: null } });
  else if (f.engagement === "unsubscribed") and.push({ unsubscribedAt: { not: null } });
  else if (f.engagement === "unopened") and.push({ status: "SENT", numOpens: 0, openedAt: null, repliedAt: null });
  return and.length ? { AND: and } : {};
}

export const EMAIL_SORTS = {
  // Newest first puts emails that are still scheduled (no sent time yet) at the top.
  when: (dir) => [{ sentAt: { sort: dir, nulls: dir === "desc" ? "first" : "last" } }, { scheduledAt: dir }, { id: "asc" }],
  to: (dir) => [{ toEmailNormalized: dir }, { stepNumber: "asc" }, { id: "asc" }],
  sequence: (dir) => [{ sequence: { name: dir } }, { stepNumber: "asc" }, { id: "asc" }],
  step: (dir) => [{ stepNumber: { sort: dir, nulls: "last" } }, { id: "asc" }],
  status: (dir) => [{ status: dir }, { id: "asc" }],
  opens: (dir) => [{ numOpens: dir }, { id: "asc" }],
} satisfies Record<string, (dir: "asc" | "desc") => Prisma.EmailMessageOrderByWithRelationInput[]>;
export type EmailSort = keyof typeof EMAIL_SORTS;
