import { STAGE_LABEL, type Stage } from "@/lib/stages";
import { cn } from "@/lib/utils";

type Tone = "neutral" | "progress" | "positive" | "won" | "negative";

const TONE: Record<Stage, Tone> = {
  SOURCED: "neutral",
  READY: "neutral",
  CLAIMED: "neutral",
  IN_SEQUENCE: "progress",
  OPENED: "progress",
  REPLIED: "positive",
  INTERESTED: "positive",
  MEETING_BOOKED: "positive",
  PROPOSAL_SENT: "positive",
  WON: "won",
  LOST: "negative",
  UNREACHABLE: "neutral",
  BOUNCED: "negative",
  UNSUBSCRIBED: "negative",
  NOT_INTERESTED: "negative",
  FINISHED_NO_REPLY: "neutral",
  DO_NOT_CONTACT: "negative",
};

const TONE_CLASS: Record<Tone, string> = {
  neutral: "bg-secondary text-secondary-foreground",
  progress: "bg-sky-100 text-sky-900 dark:bg-sky-950 dark:text-sky-200",
  positive: "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200",
  won: "bg-emerald-600 text-white",
  negative: "bg-destructive/10 text-destructive",
};

/** A prospect's stage as a coloured label. The text always carries the meaning; colour only groups. */
export function StageBadge({ stage, className }: { stage: Stage; className?: string }) {
  return (
    <span className={cn("inline-flex h-5 w-fit shrink-0 items-center rounded-full px-2 text-xs font-medium whitespace-nowrap", TONE_CLASS[TONE[stage]], className)}>
      {STAGE_LABEL[stage]}
    </span>
  );
}
