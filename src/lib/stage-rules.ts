/**
 * Which stage changes a person may make by hand. Shared by the board (to decide
 * what can be dragged where) and the server (which enforces it).
 *
 * The sync owns everything up to Replied. From there a member records how the
 * conversation goes: Interested, Meeting booked, Proposal sent, Won or Lost.
 * "Not interested" and "Do not contact" also suppress the address.
 */
import type { Stage } from "./stages";

/** Stages a member can move a prospect to. */
export const MANUAL_TARGETS: readonly Stage[] = ["INTERESTED", "MEETING_BOOKED", "PROPOSAL_SENT", "WON", "LOST", "NOT_INTERESTED", "DO_NOT_CONTACT"];

/** A prospect must have been contacted (or have replied) before it can enter the manual stages. */
const CONTACTED: readonly Stage[] = ["IN_SEQUENCE", "OPENED", "REPLIED", "FINISHED_NO_REPLY", "INTERESTED", "MEETING_BOOKED", "PROPOSAL_SENT", "WON", "LOST"];

export function canMoveManually(from: Stage, to: Stage): boolean {
  if (from === to) return false;
  if (!MANUAL_TARGETS.includes(to)) return false;
  // Anyone can be marked "do not contact", whatever their stage.
  if (to === "DO_NOT_CONTACT") return true;
  return CONTACTED.includes(from);
}

/** Where a prospect in `from` can be moved to by hand. */
export function manualTargets(from: Stage): Stage[] {
  return MANUAL_TARGETS.filter((to) => canMoveManually(from, to));
}

/** Moving here adds the person's email to the suppression list. */
export function suppressesOnEntry(to: Stage): boolean {
  return to === "NOT_INTERESTED" || to === "DO_NOT_CONTACT";
}
