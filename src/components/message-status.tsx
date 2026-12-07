import { Badge } from "@/components/ui/badge";
import type { MessageStatus } from "@/generated/prisma/client";
import { formatDateTime } from "@/lib/format";
import { MESSAGE_STATUS_LABEL } from "@/server/pipeline/emails-query";

const VARIANT: Record<MessageStatus, "default" | "secondary" | "outline" | "destructive"> = {
  DRAFTED: "outline",
  SCHEDULED: "outline",
  SENT: "secondary",
  NOT_SENT: "outline",
  BOUNCED: "destructive",
  SPAM_BLOCKED: "destructive",
  FAILED: "destructive",
  UNKNOWN: "outline",
};

export function MessageStatusBadge({ status }: { status: MessageStatus }) {
  return <Badge variant={VARIANT[status]}>{MESSAGE_STATUS_LABEL[status]}</Badge>;
}

type Engaged = {
  numOpens: number;
  numClicks: number;
  openedAt: Date | null;
  clickedAt: Date | null;
  repliedAt: Date | null;
  replyClass: string | null;
  unsubscribedAt: Date | null;
};

const REPLY_LABEL: Record<string, string> = {
  willing_to_meet: "wants to meet",
  follow_up_question: "has a question",
  person_referral: "referred someone",
  out_of_office: "out of office",
  already_left_company_or_not_right_person: "wrong person",
  not_interested: "not interested",
  unsubscribe: "asked to unsubscribe",
  none_of_the_above: "other",
};

/** What the recipient did with one email: opened, clicked, replied, unsubscribed. */
export function Engagement({ m }: { m: Engaged }) {
  const opened = m.numOpens > 0 || !!m.openedAt;
  const clicked = m.numClicks > 0 || !!m.clickedAt;
  if (!opened && !clicked && !m.repliedAt && !m.unsubscribedAt) return null;
  return (
    <span className="inline-flex flex-wrap gap-1">
      {m.repliedAt ? (
        <Badge title={`Reply first seen ${formatDateTime(m.repliedAt)}`}>
          Replied{m.replyClass && REPLY_LABEL[m.replyClass] ? `: ${REPLY_LABEL[m.replyClass]}` : ""}
        </Badge>
      ) : null}
      {m.unsubscribedAt ? <Badge variant="destructive">Unsubscribed</Badge> : null}
      {clicked ? <Badge variant="secondary">Clicked{m.numClicks > 1 ? ` ×${m.numClicks}` : ""}</Badge> : null}
      {opened ? (
        <Badge variant="outline" title={m.openedAt ? `Open first seen ${formatDateTime(m.openedAt)}` : undefined}>
          Opened{m.numOpens > 1 ? ` ×${m.numOpens}` : ""}
        </Badge>
      ) : null}
    </span>
  );
}
