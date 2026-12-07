-- CreateTable
CREATE TABLE "EnrollBatch" (
    "id" TEXT NOT NULL,
    "senderUserId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "prospectIds" TEXT[],
    "outcomes" JSONB,
    "dryRun" BOOLEAN NOT NULL DEFAULT false,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "EnrollBatch_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "EnrollBatch_senderUserId_createdAt_idx" ON "EnrollBatch"("senderUserId", "createdAt");

-- CreateIndex
CREATE INDEX "EnrollBatch_status_idx" ON "EnrollBatch"("status");

-- AddForeignKey
ALTER TABLE "EnrollBatch" ADD CONSTRAINT "EnrollBatch_senderUserId_fkey" FOREIGN KEY ("senderUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
