CREATE TABLE "ProductSalesSync" (
    "shop" TEXT NOT NULL,
    "scheduledAt" TIMESTAMP(3) NOT NULL,
    "reportDate" TEXT NOT NULL,
    "cursor" TEXT,
    "updatedCount" INTEGER NOT NULL DEFAULT 0,
    "failedCount" INTEGER NOT NULL DEFAULT 0,
    "failures" JSONB NOT NULL DEFAULT '[]',
    "completedAt" TIMESTAMP(3),
    "leaseToken" TEXT,
    "leaseUntil" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProductSalesSync_pkey" PRIMARY KEY ("shop")
);
