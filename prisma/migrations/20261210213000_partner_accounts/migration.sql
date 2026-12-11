-- Partner accounts (email + password, invitations, applications, terms acceptance). Additive only:
-- new nullable or defaulted columns on "PartnerUser" and four new tables. No unique index on Partner.key casing
-- (production holds flo/Flo/FLO, ner/Ner/NER, the/The/THE, xnt/XNT): uniqueness is checked by the application.

ALTER TABLE "PartnerUser" ADD COLUMN IF NOT EXISTS "name" TEXT;
ALTER TABLE "PartnerUser" ADD COLUMN IF NOT EXISTS "accountRole" TEXT NOT NULL DEFAULT 'OWNER';
ALTER TABLE "PartnerUser" ADD COLUMN IF NOT EXISTS "status" TEXT NOT NULL DEFAULT 'ACTIVE';
ALTER TABLE "PartnerUser" ADD COLUMN IF NOT EXISTS "failedLoginCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "PartnerUser" ADD COLUMN IF NOT EXISTS "lockedUntil" TIMESTAMP(3);
ALTER TABLE "PartnerUser" ADD COLUMN IF NOT EXISTS "lastLoginAt" TIMESTAMP(3);
ALTER TABLE "PartnerUser" ADD COLUMN IF NOT EXISTS "passwordChangedAt" TIMESTAMP(3);
ALTER TABLE "PartnerUser" ADD COLUMN IF NOT EXISTS "sessionVersion" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "PartnerUser" ADD COLUMN IF NOT EXISTS "notifyOnSale" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "PartnerUser" ADD COLUMN IF NOT EXISTS "notifyOnPayout" BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE IF NOT EXISTS "PartnerLoginAudit" (
  "id"            TEXT NOT NULL,
  "kind"          TEXT NOT NULL,
  "success"       BOOLEAN NOT NULL,
  "reason"        TEXT,
  "partnerUserId" TEXT,
  "partnerId"     TEXT,
  "ipHash"        TEXT NOT NULL,
  "emailHash"     TEXT,
  "userAgent"     TEXT,
  "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PartnerLoginAudit_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "PartnerLoginAudit_kind_success_ipHash_createdAt_idx" ON "PartnerLoginAudit"("kind", "success", "ipHash", "createdAt");
CREATE INDEX IF NOT EXISTS "PartnerLoginAudit_kind_success_emailHash_createdAt_idx" ON "PartnerLoginAudit"("kind", "success", "emailHash", "createdAt");
CREATE INDEX IF NOT EXISTS "PartnerLoginAudit_partnerUserId_createdAt_idx" ON "PartnerLoginAudit"("partnerUserId", "createdAt");

CREATE TABLE IF NOT EXISTS "PartnerAuthToken" (
  "id"            TEXT NOT NULL,
  "kind"          TEXT NOT NULL,
  "tokenHash"     TEXT NOT NULL,
  "partnerUserId" TEXT NOT NULL,
  "expiresAt"     TIMESTAMP(3) NOT NULL,
  "usedAt"        TIMESTAMP(3),
  "createdBy"     TEXT,
  "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PartnerAuthToken_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "PartnerAuthToken_tokenHash_key" ON "PartnerAuthToken"("tokenHash");
CREATE INDEX IF NOT EXISTS "PartnerAuthToken_partnerUserId_kind_idx" ON "PartnerAuthToken"("partnerUserId", "kind");
CREATE INDEX IF NOT EXISTS "PartnerAuthToken_expiresAt_idx" ON "PartnerAuthToken"("expiresAt");

CREATE TABLE IF NOT EXISTS "PartnerApplication" (
  "id"             TEXT NOT NULL,
  "kind"           TEXT NOT NULL,
  "companyName"    TEXT,
  "contactName"    TEXT NOT NULL,
  "email"          TEXT NOT NULL,
  "phone"          TEXT NOT NULL,
  "expectedVolume" TEXT NOT NULL,
  "categories"     TEXT[] DEFAULT ARRAY[]::TEXT[],
  "note"           TEXT,
  "status"         TEXT NOT NULL DEFAULT 'PENDING',
  "ipHash"         TEXT NOT NULL,
  "userAgent"      TEXT,
  "decidedAt"      TIMESTAMP(3),
  "decidedBy"      TEXT,
  "decisionNote"   TEXT,
  "partnerId"      TEXT,
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PartnerApplication_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "PartnerApplication_status_createdAt_idx" ON "PartnerApplication"("status", "createdAt");
CREATE INDEX IF NOT EXISTS "PartnerApplication_ipHash_createdAt_idx" ON "PartnerApplication"("ipHash", "createdAt");
CREATE INDEX IF NOT EXISTS "PartnerApplication_email_idx" ON "PartnerApplication"("email");

CREATE TABLE IF NOT EXISTS "PartnerAgreementAcceptance" (
  "id"          TEXT NOT NULL,
  "partnerId"   TEXT NOT NULL,
  "agreementId" TEXT NOT NULL,
  "version"     INTEGER NOT NULL,
  "userId"      TEXT NOT NULL,
  "acceptedAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "ipHash"      TEXT NOT NULL,
  CONSTRAINT "PartnerAgreementAcceptance_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "PartnerAgreementAcceptance_partnerId_agreementId_key" ON "PartnerAgreementAcceptance"("partnerId", "agreementId");
CREATE INDEX IF NOT EXISTS "PartnerAgreementAcceptance_partnerId_acceptedAt_idx" ON "PartnerAgreementAcceptance"("partnerId", "acceptedAt");
