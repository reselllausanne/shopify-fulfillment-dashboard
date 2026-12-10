/** Read-only check of the Aubonne scanner data: npx tsx scripts/aubonne-scan-check.ts [code] */
import { loadAubonneOpportunities, scanAubonneCode } from "@/lib/aubonne/opportunity";

async function main() {
  const code = process.argv[2] || "00198967960793";
  const t0 = Date.now();
  const scan = await scanAubonneCode(code);
  console.log("scan ms", Date.now() - t0);
  if (!scan.ok) {
    console.log(scan.error);
  } else {
    console.log(JSON.stringify({ product: scan.product, scanned: scan.scanned && { ...scan.scanned, openOrders: scan.scanned.openOrders.length } }, null, 1).slice(0, 2500));
    console.log("sizes", scan.sizes.map((s) => `${s.sizeEu}:${s.level ?? "-"}:${s.stockxCostChf ?? "-"}:${s.verdict.code}:${s.verdict.maxBuyChf ?? "-"}/${s.verdict.maxPotentialChf ?? "-"}`).join(" "));
  }
  for (const c of ["AR1000-100", "00196607679623", "FQ0908-002"]) {
    const t = Date.now();
    const r = await scanAubonneCode(c);
    console.log("warm scan", c, Date.now() - t, "ms", r.ok ? `${r.product.name} sizes=${r.sizes.length} scanned=${r.scanned?.verdict.title ?? "-"}` : r.error);
  }
  const t1 = Date.now();
  const opp = await loadAubonneOpportunities();
  console.log("opportunities ms", Date.now() - t1);
  console.log("summary", JSON.stringify(opp.summary));
  console.log("open orders", opp.openOrders.length, opp.openOrders.map((o) => `${o.channel} ${o.ref} ${o.name} ${o.level} net=${o.netChf}`).join(" | "));
  console.log("visit top 8");
  for (const v of opp.visit.slice(0, 8)) console.log(" ", v.styleColor, v.name, v.bestTier, "style", v.styleSales, "model", v.modelSales, "maxBuy", v.bestMaxBuyChf, "sizes", v.sizes.length);
  const tiers: Record<string, number> = {};
  for (const v of opp.visit) tiers[v.bestTier] = (tiers[v.bestTier] ?? 0) + 1;
  console.log("tiers", JSON.stringify(tiers), "with maxBuy", opp.visit.filter((v) => v.bestMaxBuyChf != null).length);
  console.log("sales rows", opp.sales.length, opp.sales.slice(0, 5).map((s) => `${s.at.slice(0, 10)} ${s.channel} ${s.ref} ${s.name} ${s.priceChf}`).join(" | "));
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
