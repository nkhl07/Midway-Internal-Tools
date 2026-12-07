/**
 * Stage vocabulary shared by server and client code. Kept free of server-only
 * imports so client components can use it.
 */
export const STAGE_ORDER = [
  "SOURCED",
  "READY",
  "CLAIMED",
  "IN_SEQUENCE",
  "OPENED",
  "REPLIED",
  "INTERESTED",
  "MEETING_BOOKED",
  "PROPOSAL_SENT",
  "WON",
  "LOST",
  "UNREACHABLE",
  "BOUNCED",
  "UNSUBSCRIBED",
  "NOT_INTERESTED",
  "FINISHED_NO_REPLY",
  "DO_NOT_CONTACT",
] as const;
export type Stage = (typeof STAGE_ORDER)[number];

export const STAGE_LABEL: Record<Stage, string> = {
  SOURCED: "Sourced",
  READY: "Ready",
  CLAIMED: "Claimed",
  IN_SEQUENCE: "In sequence",
  OPENED: "Opened",
  REPLIED: "Replied",
  INTERESTED: "Interested",
  MEETING_BOOKED: "Meeting booked",
  PROPOSAL_SENT: "Proposal sent",
  WON: "Won",
  LOST: "Lost",
  UNREACHABLE: "Unreachable",
  BOUNCED: "Bounced",
  UNSUBSCRIBED: "Unsubscribed",
  NOT_INTERESTED: "Not interested",
  FINISHED_NO_REPLY: "Finished, no reply",
  DO_NOT_CONTACT: "Do not contact",
};

/** Stages the sync job may set. Everything after REPLIED is a human decision. */
export const AUTOMATIC_STAGES: readonly Stage[] = ["SOURCED", "READY", "CLAIMED", "IN_SEQUENCE", "OPENED", "REPLIED"];

/** Stages a member moves a prospect through by hand after a reply. */
export const MANUAL_STAGES: readonly Stage[] = ["INTERESTED", "MEETING_BOOKED", "PROPOSAL_SENT", "WON", "LOST"];

/** Terminal states outside the main path. */
export const EXIT_STAGES: readonly Stage[] = [
  "UNREACHABLE",
  "BOUNCED",
  "UNSUBSCRIBED",
  "NOT_INTERESTED",
  "FINISHED_NO_REPLY",
  "DO_NOT_CONTACT",
];
