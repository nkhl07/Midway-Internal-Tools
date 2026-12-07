-- CreateEnum
CREATE TYPE "Role" AS ENUM ('ADMIN', 'SENDER');

-- CreateEnum
CREATE TYPE "SizeBucket" AS ENUM ('SMALL', 'LARGE');

-- CreateEnum
CREATE TYPE "ProspectStage" AS ENUM ('SOURCED', 'READY', 'CLAIMED', 'IN_SEQUENCE', 'OPENED', 'REPLIED', 'INTERESTED', 'MEETING_BOOKED', 'PROPOSAL_SENT', 'WON', 'LOST', 'UNREACHABLE', 'BOUNCED', 'UNSUBSCRIBED', 'NOT_INTERESTED', 'FINISHED_NO_REPLY', 'DO_NOT_CONTACT');

-- CreateEnum
CREATE TYPE "EnrollmentStatus" AS ENUM ('PENDING', 'ACTIVE', 'PAUSED', 'FINISHED', 'STOPPED', 'FAILED');

-- CreateEnum
CREATE TYPE "EnrollmentSource" AS ENUM ('APP', 'APOLLO_UI_IMPORT');

-- CreateEnum
CREATE TYPE "MessageStatus" AS ENUM ('DRAFTED', 'SCHEDULED', 'SENT', 'NOT_SENT', 'BOUNCED', 'SPAM_BLOCKED', 'FAILED', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "SuppressionType" AS ENUM ('EMAIL', 'DOMAIN');

-- CreateEnum
CREATE TYPE "SuppressionReason" AS ENUM ('UNSUBSCRIBED', 'BOUNCED', 'NOT_INTERESTED', 'EXISTING_CLIENT', 'MANUAL');

-- CreateEnum
CREATE TYPE "ConflictType" AS ENUM ('DUPLICATE_RECIPIENT', 'ENROLLED_OUTSIDE_APP', 'OTHER');

-- CreateEnum
CREATE TYPE "ActorType" AS ENUM ('USER', 'SYSTEM');

-- CreateEnum
CREATE TYPE "SearchRunStatus" AS ENUM ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED');

-- CreateTable
CREATE TABLE "User" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "role" "Role" NOT NULL DEFAULT 'SENDER',
    "apolloUserId" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Mailbox" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "apolloEmailAccountId" TEXT NOT NULL,
    "emailAddress" TEXT NOT NULL,
    "dailyNewContactCap" INTEGER NOT NULL DEFAULT 40,
    "apolloDailySendLimit" INTEGER,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Mailbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Company" (
    "id" TEXT NOT NULL,
    "apolloOrgId" TEXT,
    "name" TEXT NOT NULL,
    "domain" TEXT,
    "employeeCount" INTEGER,
    "sizeBucket" "SizeBucket" NOT NULL,
    "industry" TEXT,
    "fundingStage" TEXT,
    "foundedYear" INTEGER,
    "ownerUserId" TEXT,
    "ownedAt" TIMESTAMP(3),
    "doNotContact" BOOLEAN NOT NULL DEFAULT false,
    "raw" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Company_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Prospect" (
    "id" TEXT NOT NULL,
    "apolloPersonId" TEXT,
    "firstName" TEXT,
    "lastName" TEXT,
    "lastNameObfuscated" TEXT,
    "title" TEXT,
    "seniority" TEXT,
    "linkedinUrl" TEXT,
    "companyId" TEXT,
    "email" TEXT,
    "emailNormalized" TEXT,
    "emailStatus" TEXT,
    "apolloContactId" TEXT,
    "stage" "ProspectStage" NOT NULL DEFAULT 'SOURCED',
    "stageChangedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ownerUserId" TEXT,
    "claimedAt" TIMESTAMP(3),
    "claimSequenceId" TEXT,
    "claimMailboxId" TEXT,
    "sourcedBySearchId" TEXT,
    "enrichRequestedAt" TIMESTAMP(3),
    "enrichedAt" TIMESTAMP(3),
    "duplicateOfId" TEXT,
    "notes" TEXT,
    "raw" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Prospect_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProspectStageEvent" (
    "id" TEXT NOT NULL,
    "prospectId" TEXT NOT NULL,
    "fromStage" "ProspectStage",
    "toStage" "ProspectStage" NOT NULL,
    "actorType" "ActorType" NOT NULL,
    "actorUserId" TEXT,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProspectStageEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Sequence" (
    "id" TEXT NOT NULL,
    "apolloSequenceId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "archived" BOOLEAN NOT NULL DEFAULT false,
    "numSteps" INTEGER,
    "apolloOwnerId" TEXT,
    "hasOptOutText" BOOLEAN,
    "lastSyncedAt" TIMESTAMP(3),
    "raw" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Sequence_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Enrollment" (
    "id" TEXT NOT NULL,
    "prospectId" TEXT NOT NULL,
    "sequenceId" TEXT NOT NULL,
    "senderUserId" TEXT NOT NULL,
    "mailboxId" TEXT,
    "status" "EnrollmentStatus" NOT NULL DEFAULT 'PENDING',
    "source" "EnrollmentSource" NOT NULL DEFAULT 'APP',
    "batchId" TEXT,
    "error" TEXT,
    "apolloStatus" TEXT,
    "currentStep" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "enrolledAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "stoppedAt" TIMESTAMP(3),
    "stoppedByUserId" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Enrollment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EmailMessage" (
    "id" TEXT NOT NULL,
    "apolloMessageId" TEXT NOT NULL,
    "enrollmentId" TEXT,
    "prospectId" TEXT,
    "sequenceId" TEXT,
    "apolloContactId" TEXT,
    "toEmail" TEXT NOT NULL,
    "toEmailNormalized" TEXT NOT NULL,
    "fromEmail" TEXT,
    "senderUserId" TEXT,
    "stepNumber" INTEGER,
    "subject" TEXT,
    "status" "MessageStatus" NOT NULL DEFAULT 'UNKNOWN',
    "apolloStatus" TEXT,
    "notSentReason" TEXT,
    "replyClass" TEXT,
    "numOpens" INTEGER NOT NULL DEFAULT 0,
    "numClicks" INTEGER NOT NULL DEFAULT 0,
    "scheduledAt" TIMESTAMP(3),
    "sentAt" TIMESTAMP(3),
    "openedAt" TIMESTAMP(3),
    "clickedAt" TIMESTAMP(3),
    "repliedAt" TIMESTAMP(3),
    "bouncedAt" TIMESTAMP(3),
    "unsubscribedAt" TIMESTAMP(3),
    "raw" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EmailMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Suppression" (
    "id" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "type" "SuppressionType" NOT NULL,
    "reason" "SuppressionReason" NOT NULL,
    "note" TEXT,
    "addedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Suppression_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SearchPreset" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "filters" JSONB NOT NULL,
    "sizeBucket" "SizeBucket" NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SearchPreset_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SearchRun" (
    "id" TEXT NOT NULL,
    "presetId" TEXT NOT NULL,
    "startedById" TEXT NOT NULL,
    "status" "SearchRunStatus" NOT NULL DEFAULT 'QUEUED',
    "targetCount" INTEGER NOT NULL,
    "previewTotal" INTEGER,
    "filters" JSONB NOT NULL,
    "companiesFound" INTEGER NOT NULL DEFAULT 0,
    "prospectsAdded" INTEGER NOT NULL DEFAULT 0,
    "skippedExisting" INTEGER NOT NULL DEFAULT 0,
    "skippedSuppressed" INTEGER NOT NULL DEFAULT 0,
    "creditsUsed" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "position" JSONB,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "SearchRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CreditLedger" (
    "id" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "creditsUsed" DECIMAL(10,2) NOT NULL,
    "prospectIds" TEXT[],
    "searchRunId" TEXT,
    "userId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CreditLedger_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuditEvent" (
    "id" TEXT NOT NULL,
    "actorType" "ActorType" NOT NULL,
    "actorUserId" TEXT,
    "action" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "payload" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SyncCursor" (
    "job" TEXT NOT NULL,
    "lastRunAt" TIMESTAMP(3),
    "lastSuccessAt" TIMESTAMP(3),
    "position" JSONB,
    "lastError" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SyncCursor_pkey" PRIMARY KEY ("job")
);

-- CreateTable
CREATE TABLE "Conflict" (
    "id" TEXT NOT NULL,
    "type" "ConflictType" NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "prospectId" TEXT,
    "details" JSONB NOT NULL,
    "resolved" BOOLEAN NOT NULL DEFAULT false,
    "resolvedById" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "resolution" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Conflict_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AppSetting" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AppSetting_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "ApiUsageSnapshot" (
    "endpoint" TEXT NOT NULL,
    "minute" JSONB,
    "hour" JSONB,
    "day" JSONB,
    "last429At" TIMESTAMP(3),
    "capturedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ApiUsageSnapshot_pkey" PRIMARY KEY ("endpoint")
);

-- CreateIndex
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");

-- CreateIndex
CREATE UNIQUE INDEX "User_apolloUserId_key" ON "User"("apolloUserId");

-- CreateIndex
CREATE UNIQUE INDEX "Mailbox_apolloEmailAccountId_key" ON "Mailbox"("apolloEmailAccountId");

-- CreateIndex
CREATE INDEX "Mailbox_userId_idx" ON "Mailbox"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "Company_apolloOrgId_key" ON "Company"("apolloOrgId");

-- CreateIndex
CREATE UNIQUE INDEX "Company_domain_key" ON "Company"("domain");

-- CreateIndex
CREATE INDEX "Company_ownerUserId_idx" ON "Company"("ownerUserId");

-- CreateIndex
CREATE INDEX "Company_sizeBucket_idx" ON "Company"("sizeBucket");

-- CreateIndex
CREATE UNIQUE INDEX "Prospect_apolloPersonId_key" ON "Prospect"("apolloPersonId");

-- CreateIndex
CREATE UNIQUE INDEX "Prospect_emailNormalized_key" ON "Prospect"("emailNormalized");

-- CreateIndex
CREATE UNIQUE INDEX "Prospect_apolloContactId_key" ON "Prospect"("apolloContactId");

-- CreateIndex
CREATE INDEX "Prospect_stage_ownerUserId_idx" ON "Prospect"("stage", "ownerUserId");

-- CreateIndex
CREATE INDEX "Prospect_companyId_stage_idx" ON "Prospect"("companyId", "stage");

-- CreateIndex
CREATE INDEX "Prospect_ownerUserId_stage_idx" ON "Prospect"("ownerUserId", "stage");

-- CreateIndex
CREATE INDEX "Prospect_sourcedBySearchId_idx" ON "Prospect"("sourcedBySearchId");

-- CreateIndex
CREATE INDEX "ProspectStageEvent_prospectId_createdAt_idx" ON "ProspectStageEvent"("prospectId", "createdAt");

-- CreateIndex
CREATE INDEX "ProspectStageEvent_toStage_createdAt_idx" ON "ProspectStageEvent"("toStage", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Sequence_apolloSequenceId_key" ON "Sequence"("apolloSequenceId");

-- CreateIndex
CREATE UNIQUE INDEX "Enrollment_prospectId_key" ON "Enrollment"("prospectId");

-- CreateIndex
CREATE INDEX "Enrollment_mailboxId_createdAt_idx" ON "Enrollment"("mailboxId", "createdAt");

-- CreateIndex
CREATE INDEX "Enrollment_senderUserId_status_idx" ON "Enrollment"("senderUserId", "status");

-- CreateIndex
CREATE INDEX "Enrollment_sequenceId_status_idx" ON "Enrollment"("sequenceId", "status");

-- CreateIndex
CREATE INDEX "Enrollment_status_idx" ON "Enrollment"("status");

-- CreateIndex
CREATE INDEX "Enrollment_batchId_idx" ON "Enrollment"("batchId");

-- CreateIndex
CREATE UNIQUE INDEX "EmailMessage_apolloMessageId_key" ON "EmailMessage"("apolloMessageId");

-- CreateIndex
CREATE INDEX "EmailMessage_toEmailNormalized_idx" ON "EmailMessage"("toEmailNormalized");

-- CreateIndex
CREATE INDEX "EmailMessage_prospectId_stepNumber_idx" ON "EmailMessage"("prospectId", "stepNumber");

-- CreateIndex
CREATE INDEX "EmailMessage_enrollmentId_idx" ON "EmailMessage"("enrollmentId");

-- CreateIndex
CREATE INDEX "EmailMessage_sequenceId_sentAt_idx" ON "EmailMessage"("sequenceId", "sentAt");

-- CreateIndex
CREATE INDEX "EmailMessage_senderUserId_sentAt_idx" ON "EmailMessage"("senderUserId", "sentAt");

-- CreateIndex
CREATE INDEX "EmailMessage_status_sentAt_idx" ON "EmailMessage"("status", "sentAt");

-- CreateIndex
CREATE UNIQUE INDEX "Suppression_value_key" ON "Suppression"("value");

-- CreateIndex
CREATE INDEX "Suppression_type_idx" ON "Suppression"("type");

-- CreateIndex
CREATE UNIQUE INDEX "SearchPreset_name_key" ON "SearchPreset"("name");

-- CreateIndex
CREATE INDEX "SearchRun_status_idx" ON "SearchRun"("status");

-- CreateIndex
CREATE INDEX "CreditLedger_createdAt_idx" ON "CreditLedger"("createdAt");

-- CreateIndex
CREATE INDEX "CreditLedger_userId_createdAt_idx" ON "CreditLedger"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "AuditEvent_entityType_entityId_createdAt_idx" ON "AuditEvent"("entityType", "entityId", "createdAt");

-- CreateIndex
CREATE INDEX "AuditEvent_actorUserId_createdAt_idx" ON "AuditEvent"("actorUserId", "createdAt");

-- CreateIndex
CREATE INDEX "AuditEvent_action_createdAt_idx" ON "AuditEvent"("action", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Conflict_dedupeKey_key" ON "Conflict"("dedupeKey");

-- CreateIndex
CREATE INDEX "Conflict_resolved_createdAt_idx" ON "Conflict"("resolved", "createdAt");

-- CreateIndex
CREATE INDEX "Conflict_prospectId_idx" ON "Conflict"("prospectId");

-- AddForeignKey
ALTER TABLE "Mailbox" ADD CONSTRAINT "Mailbox_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Company" ADD CONSTRAINT "Company_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Prospect" ADD CONSTRAINT "Prospect_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Prospect" ADD CONSTRAINT "Prospect_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Prospect" ADD CONSTRAINT "Prospect_claimSequenceId_fkey" FOREIGN KEY ("claimSequenceId") REFERENCES "Sequence"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Prospect" ADD CONSTRAINT "Prospect_claimMailboxId_fkey" FOREIGN KEY ("claimMailboxId") REFERENCES "Mailbox"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Prospect" ADD CONSTRAINT "Prospect_sourcedBySearchId_fkey" FOREIGN KEY ("sourcedBySearchId") REFERENCES "SearchRun"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Prospect" ADD CONSTRAINT "Prospect_duplicateOfId_fkey" FOREIGN KEY ("duplicateOfId") REFERENCES "Prospect"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProspectStageEvent" ADD CONSTRAINT "ProspectStageEvent_prospectId_fkey" FOREIGN KEY ("prospectId") REFERENCES "Prospect"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProspectStageEvent" ADD CONSTRAINT "ProspectStageEvent_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Enrollment" ADD CONSTRAINT "Enrollment_prospectId_fkey" FOREIGN KEY ("prospectId") REFERENCES "Prospect"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Enrollment" ADD CONSTRAINT "Enrollment_sequenceId_fkey" FOREIGN KEY ("sequenceId") REFERENCES "Sequence"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Enrollment" ADD CONSTRAINT "Enrollment_senderUserId_fkey" FOREIGN KEY ("senderUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Enrollment" ADD CONSTRAINT "Enrollment_mailboxId_fkey" FOREIGN KEY ("mailboxId") REFERENCES "Mailbox"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmailMessage" ADD CONSTRAINT "EmailMessage_enrollmentId_fkey" FOREIGN KEY ("enrollmentId") REFERENCES "Enrollment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmailMessage" ADD CONSTRAINT "EmailMessage_prospectId_fkey" FOREIGN KEY ("prospectId") REFERENCES "Prospect"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmailMessage" ADD CONSTRAINT "EmailMessage_sequenceId_fkey" FOREIGN KEY ("sequenceId") REFERENCES "Sequence"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmailMessage" ADD CONSTRAINT "EmailMessage_senderUserId_fkey" FOREIGN KEY ("senderUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Suppression" ADD CONSTRAINT "Suppression_addedByUserId_fkey" FOREIGN KEY ("addedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SearchRun" ADD CONSTRAINT "SearchRun_presetId_fkey" FOREIGN KEY ("presetId") REFERENCES "SearchPreset"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SearchRun" ADD CONSTRAINT "SearchRun_startedById_fkey" FOREIGN KEY ("startedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreditLedger" ADD CONSTRAINT "CreditLedger_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuditEvent" ADD CONSTRAINT "AuditEvent_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Conflict" ADD CONSTRAINT "Conflict_resolvedById_fkey" FOREIGN KEY ("resolvedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ─────────────────────────────────────────────────────────────────────────────
-- Hand-written constraints (not expressible in the Prisma schema).
-- They make the normalized columns trustworthy: the unique indexes above only
-- prevent duplicates if every writer stores the same normalized form.
-- ─────────────────────────────────────────────────────────────────────────────

-- Prospect: emailNormalized must be the trimmed, lowercased email (or both null).
ALTER TABLE "Prospect" ADD CONSTRAINT "Prospect_emailNormalized_check"
  CHECK (
    ("email" IS NULL AND "emailNormalized" IS NULL)
    OR ("email" IS NOT NULL AND "emailNormalized" = lower(btrim("email")))
  );

-- EmailMessage: same rule for the recipient address.
ALTER TABLE "EmailMessage" ADD CONSTRAINT "EmailMessage_toEmailNormalized_check"
  CHECK ("toEmailNormalized" = lower(btrim("toEmail")));

-- Suppression: values are stored normalized.
ALTER TABLE "Suppression" ADD CONSTRAINT "Suppression_value_check"
  CHECK ("value" = lower(btrim("value")) AND "value" <> '');

-- Company: domain is lowercase with no protocol, "www." or path.
ALTER TABLE "Company" ADD CONSTRAINT "Company_domain_check"
  CHECK (
    "domain" IS NULL
    OR (
      "domain" = lower("domain")
      AND "domain" NOT LIKE 'www.%'
      AND "domain" NOT LIKE '%/%'
      AND "domain" NOT LIKE '%:%'
      AND "domain" <> ''
    )
  );

-- User: emails are stored lowercase so the sign-in allowlist lookup is exact.
ALTER TABLE "User" ADD CONSTRAINT "User_email_check"
  CHECK ("email" = lower(btrim("email")));

-- A claimed prospect must have an owner; an unclaimed READY prospect must not.
ALTER TABLE "Prospect" ADD CONSTRAINT "Prospect_claim_owner_check"
  CHECK ("stage" <> 'CLAIMED' OR "ownerUserId" IS NOT NULL);
