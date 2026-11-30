/**
 * Sets the ACTIVE deposit agreement of a partner through the same service as the admin API (pricing.saveAgreement:
 * versioned, the previous ACTIVE one is ENDED) — LOCAL TEST DATABASE ONLY.
 *
 *   WAREHOUSE_TEST_DATABASE_URL=postgresql://warehouse:warehouse@127.0.0.1:54329/warehouse_live?schema=public \
 *     npx tsx scripts/warehouse/set-partner-agreement.ts TONY 0.10 [fixedFee=0] [note]
 *
 * Does nothing when the active agreement already has these terms.
 */
import { PrismaClient } from "@prisma/client";
import * as pricing from "../../lib/warehouse/pricing";

const url = process.env.WAREHOUSE_TEST_DATABASE_URL ?? "";
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(url)) {
  console.error("Refus : WAREHOUSE_TEST_DATABASE_URL doit pointer sur une base locale (127.0.0.1).");
  process.exit(1);
}
process.env.WAREHOUSE_MODULE_ENABLED = "true";
process.env.WAREHOUSE_WRITES_ENABLED = "true";

const [key, rate, fee = "0", note] = process.argv.slice(2);
if (!key || !rate) {
  console.error("usage: set-partner-agreement.ts <PARTNER_KEY> <commissionRate 0..1> [fixedFee] [note]");
  process.exit(1);
}

(async () => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  try {
    const p = await db.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Partner" WHERE upper("key") = ${key.toUpperCase()}`;
    if (!p[0]) throw new Error(`Partenaire ${key} introuvable`);
    const active = await pricing.getActiveAgreement(db, p[0].id);
    if (active && active.saleAllowed && Number(active.commissionRate) === Number(rate) && Number(active.fixedFee) === Number(fee) && active.pricingBasisIs === "PUBLIC_PRICE") {
      console.log(`Déjà en place : v${active.version} commission ${active.commissionRate} frais ${active.fixedFee}`);
      return;
    }
    const saved = await pricing.saveAgreement(
      db,
      {
        partnerId: p[0].id,
        saleAllowed: true,
        pricingMode: "MANUAL",
        pricingBasisIs: "PUBLIC_PRICE",
        commissionRate: rate,
        fixedFee: fee,
        notes: note ?? `Commission ${Number(rate) * 100} % du prix de vente public, sans frais fixes (accord oral).`,
      },
      { role: "admin" }
    );
    console.log(JSON.stringify(saved, null, 2));
  } finally {
    await db.$disconnect();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
