/**
 * Read-only comparison of the labelled warehouse stock with what the sales side believes is on the shelf.
 * Nothing is written to either database (both sessions are READ ONLY); the report goes to a local folder.
 *
 *   MAIN_URL=<main DIRECT_URL> [SOURCE_URL=<warehouse db>] [OUT_DIR=<folder>] npx tsx scripts/warehouse/reconcile-stock.ts
 *
 * Compared, per GTIN:
 *   - pairs PRESENT in the warehouse module (own stock and deposits)
 *   - Shopify physical stock per location (ShopifyVariantLocationStock, sourceType 'physical')
 *   - the old owned-stock ledger (LocalStockLot, OPEN)
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";

const LOCAL = /@(127\.0\.0\.1|localhost)[:/]/;
const SOURCE_URL = process.env.SOURCE_URL ?? "postgresql://warehouse:warehouse@127.0.0.1:54329/warehouse_live";
const MAIN_URL = process.env.MAIN_URL ?? "";
const OUT_DIR = process.env.OUT_DIR ?? join(homedir(), "resell-warehouse-backups", "reports");

const client = (url: string) =>
  new Client({
    connectionString: url.replace(/\?.*$/, ""),
    ssl: LOCAL.test(url) ? undefined : { rejectUnauthorized: false },
    options: "-c statement_timeout=60000 -c default_transaction_read_only=on -c timezone=UTC",
  });

/** Same GTIN whatever the padding (EAN-13 stored as GTIN-14, leading zeros dropped by a spreadsheet). */
const norm = (gtin: unknown) => String(gtin ?? "").replace(/\D/g, "").replace(/^0+/, "");

type Row = {
  gtin: string;
  name: string;
  size: string;
  own: number;
  deposit: number;
  depositors: Set<string>;
  shopify: Map<string, number>;
  lots: number;
  sku: string;
};

const csvCell = (v: unknown) => {
  const s = String(v ?? "");
  return /[",;\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

async function main() {
  if (!MAIN_URL) throw new Error("MAIN_URL manquant (DIRECT_URL de la base principale).");
  const source = client(SOURCE_URL);
  const main = client(MAIN_URL);
  await source.connect();
  await main.connect();
  try {
    const rows = new Map<string, Row>();
    const row = (gtin: string): Row => {
      let r = rows.get(gtin);
      if (!r) rows.set(gtin, (r = { gtin, name: "", size: "", own: 0, deposit: 0, depositors: new Set(), shopify: new Map(), lots: 0, sku: "" }));
      return r;
    };

    const units = await source.query(`
      select i."gtin", i."brand", i."name", i."sizeLabel", u."ownerKind", p."name" as "partner", u."saleState", u."qcState", count(*)::int as n
      from "WarehouseUnit" u
      join "WarehouseItem" i on i."id" = u."itemId"
      left join "Partner" p on p."id" = u."ownerPartnerId"
      where u."presence" = 'PRESENT'
      group by 1, 2, 3, 4, 5, 6, 7, 8`);
    let noGtin = 0;
    const byOwner = new Map<string, number>();
    const bySaleState = new Map<string, number>();
    for (const u of units.rows) {
      const owner = u.ownerKind === "OWN" ? "Stock propre" : (u.partner ?? "Déposant");
      byOwner.set(owner, (byOwner.get(owner) ?? 0) + u.n);
      bySaleState.set(u.saleState, (bySaleState.get(u.saleState) ?? 0) + u.n);
      const g = norm(u.gtin);
      if (!g) {
        noGtin += u.n;
        continue;
      }
      const r = row(g);
      r.name ||= [u.brand, u.name].filter(Boolean).join(" ");
      r.size ||= u.sizeLabel ?? "";
      if (u.ownerKind === "OWN") r.own += u.n;
      else {
        r.deposit += u.n;
        r.depositors.add(u.partner ?? "Déposant");
      }
    }

    const mirror = await main.query(`
      select "gtin", "sku", "locationName", sum("available")::int as n
      from "ShopifyVariantLocationStock"
      where "sourceType" = 'physical' and "available" > 0 and "gtin" is not null and trim("gtin") <> ''
      group by 1, 2, 3`);
    const locations = new Map<string, number>();
    for (const m of mirror.rows) {
      const g = norm(m.gtin);
      if (!g) continue;
      const r = row(g);
      r.shopify.set(m.locationName, (r.shopify.get(m.locationName) ?? 0) + m.n);
      r.sku ||= m.sku ?? "";
      locations.set(m.locationName, (locations.get(m.locationName) ?? 0) + m.n);
    }
    const mirrorNoGtin = (
      await main.query(`select coalesce(sum("available"), 0)::int as n from "ShopifyVariantLocationStock" where "sourceType" = 'physical' and "available" > 0 and ("gtin" is null or trim("gtin") = '')`)
    ).rows[0].n as number;

    const lots = await main.query(`
      select "gtin", "sku", sum("qtyAvailable")::int as n from "LocalStockLot"
      where "status" = 'OPEN' and "qtyAvailable" > 0 and "gtin" is not null group by 1, 2`);
    let lotsTotal = 0;
    for (const l of lots.rows) {
      const g = norm(l.gtin);
      if (!g) continue;
      const r = row(g);
      r.lots += l.n;
      r.sku ||= l.sku ?? "";
      lotsTotal += l.n;
    }

    // Names for GTINs the warehouse does not know: the shop's own variant titles are not in this database copy,
    // the SKU is enough to find the product.
    const all = [...rows.values()];
    const shopifyTotal = (r: Row) => [...r.shopify.values()].reduce((a, b) => a + b, 0);
    const bussigny = (r: Row) => [...r.shopify.entries()].filter(([name]) => /bussigny/i.test(name)).reduce((a, [, n]) => a + n, 0);

    const labelled = all.filter((r) => r.own + r.deposit > 0);
    const ownAndListed = all.filter((r) => r.own > 0 && shopifyTotal(r) > 0);
    const ownNotListed = all.filter((r) => r.own > 0 && shopifyTotal(r) === 0);
    const listedNoPair = all.filter((r) => r.own + r.deposit === 0 && bussigny(r) > 0);
    const listedNoPairOther = all.filter((r) => r.own + r.deposit === 0 && shopifyTotal(r) > 0 && bussigny(r) === 0);
    const qtyDiffers = ownAndListed.filter((r) => r.own !== bussigny(r));
    const depositListed = all.filter((r) => r.deposit > 0 && r.own === 0 && shopifyTotal(r) > 0);
    const sum = (list: Row[], f: (r: Row) => number) => list.reduce((a, r) => a + f(r), 0);

    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
    mkdirSync(OUT_DIR, { recursive: true });
    const csvPath = join(OUT_DIR, `rapprochement-stock-${stamp}.csv`);
    const header = ["gtin", "modele", "taille", "sku", "etiquetees_propres", "etiquetees_depot", "deposants", "shopify_bussigny", "shopify_autres_lieux", "ancien_registre", "situation"];
    const situation = (r: Row) => {
      const b = bussigny(r);
      const other = shopifyTotal(r) - b;
      if (r.own + r.deposit === 0) return b > 0 ? "en vente à Bussigny, aucune paire étiquetée" : "en vente ailleurs, aucune paire étiquetée";
      if (r.own > 0 && b === r.own) return "accord";
      if (r.own > 0 && b + other === 0) return "étiquetée, pas en vente";
      if (r.own > 0) return `écart de quantité (${r.own} étiquetées, ${b} en vente à Bussigny)`;
      return b + other > 0 ? "dépôt, modèle aussi en vente chez nous" : "dépôt seul";
    };
    const lines = all
      .sort((a, b) => situation(a).localeCompare(situation(b)) || a.name.localeCompare(b.name))
      .map((r) => [r.gtin, r.name, r.size, r.sku, r.own, r.deposit, [...r.depositors].join(" / "), bussigny(r), shopifyTotal(r) - bussigny(r), r.lots, situation(r)].map(csvCell).join(";"));
    writeFileSync(csvPath, [header.join(";"), ...lines].join("\n") + "\n");

    const fmt = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(", ");
    const summary = [
      `Rapprochement du ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC (lecture seule)`,
      ``,
      `Stock étiqueté présent : ${sum(labelled, (r) => r.own + r.deposit) + noGtin} paires (${fmt(byOwner)})`,
      `  dont sans GTIN : ${noGtin}`,
      `  droit de vente : ${fmt(bySaleState)}`,
      `Stock physique côté Shopify : ${[...locations.values()].reduce((a, b) => a + b, 0)} unités (${fmt(locations)}), plus ${mirrorNoGtin} sans GTIN`,
      `Ancien registre du stock propre (lots ouverts) : ${lotsTotal} unités`,
      ``,
      `Stock propre étiqueté`,
      `  modèles aussi en vente (stock physique Shopify) : ${ownAndListed.length} GTIN, ${sum(ownAndListed, (r) => r.own)} paires`,
      `    dont quantité différente de Bussigny : ${qtyDiffers.length} GTIN`,
      `  modèles étiquetés mais pas en vente : ${ownNotListed.length} GTIN, ${sum(ownNotListed, (r) => r.own)} paires`,
      `Stock en vente sans paire étiquetée`,
      `  à Bussigny : ${listedNoPair.length} GTIN, ${sum(listedNoPair, bussigny)} unités`,
      `  dans d'autres lieux : ${listedNoPairOther.length} GTIN, ${sum(listedNoPairOther, shopifyTotal)} unités`,
      `Dépôts`,
      `  paires de déposants : ${sum(all, (r) => r.deposit)} sur ${all.filter((r) => r.deposit > 0).length} GTIN`,
      `  dont modèles que nous vendons aussi en stock physique : ${depositListed.length} GTIN`,
      ``,
      `Détail par GTIN : ${csvPath}`,
    ].join("\n");
    const txtPath = join(OUT_DIR, `rapprochement-stock-${stamp}.txt`);
    writeFileSync(txtPath, summary + "\n");
    console.log(summary);
  } finally {
    await source.end();
    await main.end();
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
