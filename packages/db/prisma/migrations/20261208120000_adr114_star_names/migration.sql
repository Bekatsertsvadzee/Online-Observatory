-- ADR-114 -- a star named in the registry Stelar shares with astroman.ge.
--
-- The registry (astroman.ge's Star Registry) decides which star is whose; a star is
-- reserved there before it is sold here and registered there once it is paid for.
-- This table is Stelar's record of the sale, with the star's catalogue values copied
-- from the registry when it was reserved.

-- CreateEnum
CREATE TYPE "StarNameStatus" AS ENUM ('PENDING_PAYMENT', 'REGISTERED', 'CANCELLED', 'NEEDS_ATTENTION');

-- AlterEnum
ALTER TYPE "PaymentPurpose" ADD VALUE 'STAR_NAME';

-- AlterEnum
ALTER TYPE "EmailNotificationKind" ADD VALUE 'STAR_REGISTERED';

-- CreateTable
CREATE TABLE "StarName" (
    "id" UUID NOT NULL,
    "buyerUserId" UUID NOT NULL,
    "paymentId" UUID NOT NULL,
    "locale" "Locale" NOT NULL,
    "starCode" TEXT NOT NULL,
    "hip" INTEGER NOT NULL,
    "constellation" TEXT NOT NULL,
    "ra" DOUBLE PRECISION NOT NULL,
    "dec" DOUBLE PRECISION NOT NULL,
    "mag" DOUBLE PRECISION NOT NULL,
    "coords" TEXT NOT NULL,
    "starName" TEXT NOT NULL,
    "dedicatedTo" TEXT,
    "message" TEXT,
    "occasionDate" DATE,
    "priceMinor" INTEGER NOT NULL,
    "currency" "Currency" NOT NULL DEFAULT 'GEL',
    "status" "StarNameStatus" NOT NULL DEFAULT 'PENDING_PAYMENT',
    "registeredAt" TIMESTAMP(3),
    "failureNote" TEXT,
    "isDemo" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StarName_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "StarName_paymentId_key" ON "StarName"("paymentId");

-- CreateIndex
CREATE INDEX "StarName_buyerUserId_createdAt_idx" ON "StarName"("buyerUserId", "createdAt");

-- CreateIndex
CREATE INDEX "StarName_starCode_idx" ON "StarName"("starCode");

-- AddForeignKey
ALTER TABLE "StarName" ADD CONSTRAINT "StarName_buyerUserId_fkey" FOREIGN KEY ("buyerUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StarName" ADD CONSTRAINT "StarName_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- A registered name always says when.
ALTER TABLE "StarName" ADD CONSTRAINT "star_name_registered_has_time"
  CHECK ("status" <> 'REGISTERED' OR "registeredAt" IS NOT NULL);

ALTER TABLE "StarName" ADD CONSTRAINT "star_name_sane_price"
  CHECK ("priceMinor" >= 0);
