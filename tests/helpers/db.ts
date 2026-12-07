import { prisma } from "@/server/db";

const TABLES = [
  "EmailMessage", "EnrollBatch", "Enrollment", "ProspectStageEvent", "Prospect", "Company", "Suppression",
  "SearchRun", "SearchPreset", "CreditLedger", "AuditEvent", "SyncCursor", "Conflict",
  "AppSetting", "ApiUsageSnapshot", "Mailbox", "Sequence", "User",
];

/** Empty every app table. Call in beforeEach. */
export async function resetDb(): Promise<void> {
  await prisma.$executeRawUnsafe(
    `TRUNCATE TABLE ${TABLES.map((t) => `"${t}"`).join(", ")} RESTART IDENTITY CASCADE`,
  );
}

export { prisma };
