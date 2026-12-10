-- Depositor payouts (lib/partnerPayouts): bank details, append-only money ledger, payouts and their statements.
-- ADDITIVE ONLY: eight new columns on WarehouseDepositAgreement (constant defaults, no rewrite), one index on
-- WarehouseSaleAllocation, six new tables. Idempotent: safe to run twice. Nothing reads or writes the new tables
-- until PARTNER_PAYOUTS=1.

-- 1. Agreement terms (commission % and fixed commission already exist: commissionRate, fixedFee).
ALTER TABLE "WarehouseDepositAgreement" ADD COLUMN IF NOT EXISTS "commissionMinRappen" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "WarehouseDepositAgreement" ADD COLUMN IF NOT EXISTS "handlingFeeRappen" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "WarehouseDepositAgreement" ADD COLUMN IF NOT EXISTS "returnWindowDays" INTEGER NOT NULL DEFAULT 14;
ALTER TABLE "WarehouseDepositAgreement" ADD COLUMN IF NOT EXISTS "minPayoutRappen" INTEGER NOT NULL DEFAULT 5000;
ALTER TABLE "WarehouseDepositAgreement" ADD COLUMN IF NOT EXISTS "payoutFrequency" TEXT NOT NULL DEFAULT 'BIWEEKLY';
ALTER TABLE "WarehouseDepositAgreement" ADD COLUMN IF NOT EXISTS "refundFeesOnReturn" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "WarehouseDepositAgreement" ADD COLUMN IF NOT EXISTS "priceBasis" TEXT NOT NULL DEFAULT 'INC_VAT';
ALTER TABLE "WarehouseDepositAgreement" ADD COLUMN IF NOT EXISTS "commissionVatRateBp" INTEGER NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'WarehouseDepositAgreement_payout_terms_check') THEN
    ALTER TABLE "WarehouseDepositAgreement" ADD CONSTRAINT "WarehouseDepositAgreement_payout_terms_check" CHECK (
      "commissionMinRappen" >= 0 AND "handlingFeeRappen" >= 0 AND "returnWindowDays" BETWEEN 0 AND 365
      AND "minPayoutRappen" >= 0 AND "commissionVatRateBp" BETWEEN 0 AND 10000
      AND "payoutFrequency" IN ('WEEKLY', 'BIWEEKLY', 'MONTHLY') AND "priceBasis" IN ('EX_VAT', 'INC_VAT')
    ) NOT VALID;
  END IF;
END $$;

-- 2. Cursor of the settlement loop over the allocation table.
CREATE INDEX IF NOT EXISTS "WarehouseSaleAllocation_updatedAt_id_idx" ON "WarehouseSaleAllocation"("updatedAt", "id");

-- 3. Bank details.
CREATE TABLE IF NOT EXISTS "PartnerPayoutProfile" (
  "id"            TEXT NOT NULL,
  "partnerId"     TEXT NOT NULL,
  "accountHolder" TEXT NOT NULL,
  "iban"          TEXT NOT NULL,
  "bic"           TEXT,
  "addressLine1"  TEXT,
  "addressLine2"  TEXT,
  "postalCode"    TEXT,
  "city"          TEXT,
  "country"       TEXT NOT NULL DEFAULT 'CH',
  "vatNumber"     TEXT,
  "verifiedAt"    TIMESTAMP(3),
  "verifiedBy"    TEXT,
  "pendingIban"   TEXT,
  "pendingHolder" TEXT,
  "pendingBic"    TEXT,
  "pendingSince"  TIMESTAMP(3),
  "holdUntil"     TIMESTAMP(3),
  "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PartnerPayoutProfile_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PartnerPayoutProfile_partnerId_fkey" FOREIGN KEY ("partnerId") REFERENCES "Partner"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "PartnerPayoutProfile_partnerId_key" ON "PartnerPayoutProfile"("partnerId");

-- 4. Money ledger: integer rappen, signed, append-only.
CREATE TABLE IF NOT EXISTS "PartnerLedgerEntry" (
  "id"               TEXT NOT NULL,
  "partnerId"        TEXT NOT NULL,
  "kind"             TEXT NOT NULL,
  "amountRappen"     BIGINT NOT NULL,
  "currency"         TEXT NOT NULL DEFAULT 'CHF',
  "unitId"           TEXT,
  "saleAllocationId" TEXT,
  "orderRef"         TEXT,
  "channel"          TEXT,
  "productName"      TEXT,
  "sizeLabel"        TEXT,
  "labelCode"        TEXT,
  "salePriceRappen"  BIGINT,
  "agreementId"      TEXT,
  "agreementVersion" INTEGER,
  "termsSnapshot"    JSONB,
  "relatedEntryId"   TEXT,
  "occurredAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "availableAt"      TIMESTAMP(3) NOT NULL,
  "idempotencyKey"   TEXT NOT NULL,
  "createdAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdBy"        TEXT NOT NULL,
  "note"             TEXT,
  CONSTRAINT "PartnerLedgerEntry_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PartnerLedgerEntry_partnerId_fkey" FOREIGN KEY ("partnerId") REFERENCES "Partner"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PartnerLedgerEntry_kind_check" CHECK ("kind" IN ('SALE', 'COMMISSION', 'FEE', 'RETURN_REVERSAL', 'ADJUSTMENT', 'PAYOUT', 'PAYOUT_REVERSAL')),
  CONSTRAINT "PartnerLedgerEntry_currency_check" CHECK ("currency" = 'CHF'),
  CONSTRAINT "PartnerLedgerEntry_sign_check" CHECK (
    ("kind" = 'SALE' AND "amountRappen" >= 0)
    OR ("kind" IN ('COMMISSION', 'FEE', 'PAYOUT') AND "amountRappen" <= 0)
    OR ("kind" = 'PAYOUT_REVERSAL' AND "amountRappen" >= 0)
    OR "kind" IN ('RETURN_REVERSAL', 'ADJUSTMENT')
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS "PartnerLedgerEntry_idempotencyKey_key" ON "PartnerLedgerEntry"("idempotencyKey");
CREATE INDEX IF NOT EXISTS "PartnerLedgerEntry_partnerId_availableAt_idx" ON "PartnerLedgerEntry"("partnerId", "availableAt");
CREATE INDEX IF NOT EXISTS "PartnerLedgerEntry_partnerId_createdAt_idx" ON "PartnerLedgerEntry"("partnerId", "createdAt");
CREATE INDEX IF NOT EXISTS "PartnerLedgerEntry_saleAllocationId_idx" ON "PartnerLedgerEntry"("saleAllocationId");

-- A ledger is never rewritten: a mistake is corrected by a new entry (ADJUSTMENT), never by an UPDATE or DELETE.
CREATE OR REPLACE FUNCTION "PartnerLedgerEntry_append_only"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'PartnerLedgerEntry is append-only (% refused)', TG_OP;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS "PartnerLedgerEntry_append_only_trg" ON "PartnerLedgerEntry";
CREATE TRIGGER "PartnerLedgerEntry_append_only_trg" BEFORE UPDATE OR DELETE ON "PartnerLedgerEntry"
  FOR EACH ROW EXECUTE FUNCTION "PartnerLedgerEntry_append_only"();

-- 5. Payouts and their lines.
CREATE TABLE IF NOT EXISTS "PartnerPayout" (
  "id"              TEXT NOT NULL,
  "partnerId"       TEXT NOT NULL,
  "statementNumber" TEXT NOT NULL,
  "periodEnd"       TIMESTAMP(3) NOT NULL,
  "amountRappen"    BIGINT NOT NULL,
  "currency"        TEXT NOT NULL DEFAULT 'CHF',
  "status"          TEXT NOT NULL DEFAULT 'DRAFT',
  "ibanSnapshot"    TEXT NOT NULL,
  "holderSnapshot"  TEXT NOT NULL,
  "bicSnapshot"     TEXT,
  "bankReference"   TEXT,
  "exportRef"       TEXT,
  "createdAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdBy"       TEXT NOT NULL,
  "approvedBy"      TEXT,
  "approvedAt"      TIMESTAMP(3),
  "sentAt"          TIMESTAMP(3),
  "paidAt"          TIMESTAMP(3),
  "failedAt"        TIMESTAMP(3),
  "failureReason"   TEXT,
  "updatedAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PartnerPayout_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PartnerPayout_partnerId_fkey" FOREIGN KEY ("partnerId") REFERENCES "Partner"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PartnerPayout_status_check" CHECK ("status" IN ('DRAFT', 'APPROVED', 'SENT', 'PAID', 'FAILED', 'CANCELLED')),
  CONSTRAINT "PartnerPayout_amount_check" CHECK ("amountRappen" > 0),
  CONSTRAINT "PartnerPayout_currency_check" CHECK ("currency" = 'CHF')
);
CREATE UNIQUE INDEX IF NOT EXISTS "PartnerPayout_statementNumber_key" ON "PartnerPayout"("statementNumber");
CREATE INDEX IF NOT EXISTS "PartnerPayout_partnerId_createdAt_idx" ON "PartnerPayout"("partnerId", "createdAt");
CREATE INDEX IF NOT EXISTS "PartnerPayout_status_createdAt_idx" ON "PartnerPayout"("status", "createdAt");

CREATE TABLE IF NOT EXISTS "PartnerPayoutLine" (
  "id"            TEXT NOT NULL,
  "payoutId"      TEXT NOT NULL,
  "ledgerEntryId" TEXT NOT NULL,
  CONSTRAINT "PartnerPayoutLine_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PartnerPayoutLine_payoutId_fkey" FOREIGN KEY ("payoutId") REFERENCES "PartnerPayout"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "PartnerPayoutLine_ledgerEntryId_fkey" FOREIGN KEY ("ledgerEntryId") REFERENCES "PartnerLedgerEntry"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "PartnerPayoutLine_ledgerEntryId_key" ON "PartnerPayoutLine"("ledgerEntryId");
CREATE INDEX IF NOT EXISTS "PartnerPayoutLine_payoutId_idx" ON "PartnerPayoutLine"("payoutId");

-- 6. Position of the settlement loop.
CREATE TABLE IF NOT EXISTS "PartnerPayoutCursor" (
  "name"      TEXT NOT NULL,
  "cursorAt"  TIMESTAMP(3) NOT NULL,
  "cursorId"  TEXT NOT NULL DEFAULT '',
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PartnerPayoutCursor_pkey" PRIMARY KEY ("name")
);

-- RLS on, no policy: only the application reads and writes these tables.
ALTER TABLE "PartnerPayoutProfile" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PartnerLedgerEntry" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PartnerPayout" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PartnerPayoutLine" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PartnerPayoutCursor" ENABLE ROW LEVEL SECURITY;
