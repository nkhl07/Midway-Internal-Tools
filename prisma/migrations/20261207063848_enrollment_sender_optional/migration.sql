-- DropForeignKey
ALTER TABLE "Enrollment" DROP CONSTRAINT "Enrollment_senderUserId_fkey";

-- AlterTable
ALTER TABLE "Enrollment" ALTER COLUMN "senderUserId" DROP NOT NULL;

-- AddForeignKey
ALTER TABLE "Enrollment" ADD CONSTRAINT "Enrollment_senderUserId_fkey" FOREIGN KEY ("senderUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
