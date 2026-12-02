-- Galaxus publication audit (phase 1): Partner Portal "Assortment errors" reports.
-- Additive only: two new tables, no change to existing tables.

-- CreateTable
CREATE TABLE "GalaxusPortalReport" (
    "id" TEXT NOT NULL,
    "fetchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "source" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "rowCount" INTEGER NOT NULL,
    "rowsStored" BOOLEAN NOT NULL DEFAULT true,
    "reportDate" TIMESTAMP(3),
    "summaryJson" JSONB,

    CONSTRAINT "GalaxusPortalReport_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GalaxusPortalError" (
    "id" BIGSERIAL NOT NULL,
    "reportId" TEXT NOT NULL,
    "providerKey" TEXT NOT NULL,
    "gtin" TEXT,
    "supplierKey" TEXT,
    "productName" TEXT,
    "errorTitle" TEXT NOT NULL,
    "errorCode" TEXT NOT NULL,
    "actionType" TEXT,
    "feedField" TEXT,
    "errorValue" TEXT,
    "description" TEXT,
    "failureDate" TIMESTAMP(3),
    "suggestedOrder" TEXT,

    CONSTRAINT "GalaxusPortalError_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "GalaxusPortalReport_sha256_key" ON "GalaxusPortalReport"("sha256");

-- CreateIndex
CREATE INDEX "GalaxusPortalReport_reportDate_idx" ON "GalaxusPortalReport"("reportDate");

-- CreateIndex
CREATE INDEX "GalaxusPortalError_reportId_idx" ON "GalaxusPortalError"("reportId");

-- CreateIndex
CREATE INDEX "GalaxusPortalError_providerKey_reportId_idx" ON "GalaxusPortalError"("providerKey", "reportId");

-- CreateIndex
CREATE INDEX "GalaxusPortalError_errorCode_idx" ON "GalaxusPortalError"("errorCode");

-- AddForeignKey
ALTER TABLE "GalaxusPortalError" ADD CONSTRAINT "GalaxusPortalError_reportId_fkey" FOREIGN KEY ("reportId") REFERENCES "GalaxusPortalReport"("id") ON DELETE CASCADE ON UPDATE CASCADE;
