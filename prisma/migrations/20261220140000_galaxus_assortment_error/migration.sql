-- Galaxus « Assortment errors » report (supplier portal), downloaded every day: every product Galaxus keeps
-- offline, and why. Replaced as a whole by each download.
CREATE TABLE IF NOT EXISTS "GalaxusAssortmentError" (
  "providerKey" TEXT NOT NULL,
  "errorTitle" TEXT NOT NULL,
  "further" TEXT NOT NULL DEFAULT '',
  "gtin" TEXT,
  "brand" TEXT,
  "productName" TEXT,
  "category" TEXT,
  "errorValue" TEXT,
  "feedField" TEXT,
  "actionType" TEXT,
  "failureDate" TEXT,
  "reportDay" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "GalaxusAssortmentError_pkey" PRIMARY KEY ("providerKey", "errorTitle", "further")
);
CREATE INDEX IF NOT EXISTS "GalaxusAssortmentError_gtin_idx" ON "GalaxusAssortmentError" ("gtin");
CREATE INDEX IF NOT EXISTS "GalaxusAssortmentError_errorTitle_idx" ON "GalaxusAssortmentError" ("errorTitle");
ALTER TABLE "GalaxusAssortmentError" ENABLE ROW LEVEL SECURITY;
