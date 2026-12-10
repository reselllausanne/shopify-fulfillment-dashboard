-- A Galaxus position closed on the Galaxus side (cancelled by Galaxus or the customer) while the order stays
-- open: the portal's "not sent / not delivered" exports no longer list it. Our copy never received such a
-- change (no EDI message for it), so an operator or the reconciliation script records it here.
ALTER TABLE "GalaxusOrderLine" ADD COLUMN IF NOT EXISTS "closedAt" TIMESTAMP(3);
ALTER TABLE "GalaxusOrderLine" ADD COLUMN IF NOT EXISTS "closedReason" TEXT;
