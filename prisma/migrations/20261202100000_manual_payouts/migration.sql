-- Manual payouts (payout_method setting). Additive and safe on a live database:
--  * new enum types and nullable / constant-default columns only (PostgreSQL 11+ stores a constant default without rewriting the table);
--  * every existing payout becomes RAZORPAYX (the column default), every existing payout account RAZORPAYX: that is how they were made;
--  * dropping NOT NULL on the RazorpayX ids never fails and leaves existing rows untouched (the unique index allows many NULLs).
-- Code from before this migration never reads the new columns, so it keeps working while a deploy rolls over.

-- CreateEnum
CREATE TYPE "PayoutMethod" AS ENUM ('MANUAL', 'RAZORPAYX');

-- CreateEnum
CREATE TYPE "PayoutAccountSource" AS ENUM ('RAZORPAYX', 'MANUAL');

-- AlterTable
ALTER TABLE "payout_accounts" ADD COLUMN     "source" "PayoutAccountSource" NOT NULL DEFAULT 'RAZORPAYX',
ADD COLUMN     "transferDetails" TEXT,
ALTER COLUMN "razorpayxContactId" DROP NOT NULL,
ALTER COLUMN "razorpayxFundAccountId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "payouts" ADD COLUMN     "method" "PayoutMethod" NOT NULL DEFAULT 'RAZORPAYX',
ADD COLUMN     "settledBy" TEXT,
ADD COLUMN     "settlementNote" TEXT;

