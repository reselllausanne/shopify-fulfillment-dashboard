/**
 * What the warehouse → Galaxus mirror WOULD publish, from a given warehouse database. Nothing is written anywhere:
 * both sessions are READ ONLY, no feed is built, no channel is called.
 *
 *   [WAREHOUSE_URL=<warehouse db>] [MAIN_URL=<main DIRECT_URL>] npx tsx scripts/warehouse/galaxus-mirror-dry-run.ts
 *       [--csv <folder>] [--limit 60] [--strict]
 *
 *   WAREHOUSE_URL  default: the local warehouse database (127.0.0.1:54329/warehouse_live)
 *   MAIN_URL       the main database (session URL, port 5432, never the pooler): the Galaxus catalogue, the feed
 *                  snapshot and the Shopify location copy. Without it, only the warehouse side is shown.
 *   --strict       as with WAREHOUSE_GALAXUS_MIRROR_STRICT_SALE_RIGHT=1
 *
 * Per barcode: quantity, held back for open orders, price source, delivery promise, and where the Galaxus catalogue
 * stands for it. Per pair left out: the reason.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Pool } from "pg";
import { GALAXUS_DELIVERY_ROUTE_48H, bussignyWarehouseLocationId } from "@/galaxus/warehouse/delivery48h";
import { isLocalDatabaseUrl, readOnlyQuery, transactionPoolerReason } from "@/lib/localChannelMirror";
import { mirror48hEnabled, mirrorCombineMode, mirrorSellablePolicy } from "@/lib/warehouseChannelStock/config";
import { loadCatalogPrices } from "@/lib/warehouseChannelStock/catalogPrice";
import { gtinForms, loadOpenDemand, loadWarehouseUnits, type Query } from "@/lib/warehouseChannelStock/load";
import { SKIP_REASONS, gtinKey, planWarehouseChannelStock, type MirrorRow, type SkipReason } from "@/lib/warehouseChannelStock/plan";

const WAREHOUSE_URL = process.env.WAREHOUSE_URL ?? "postgresql://warehouse:warehouse@127.0.0.1:54329/warehouse_live";
const MAIN_URL = (process.env.MAIN_URL ?? "").trim();

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const LIMIT = Math.max(Number(arg("--limit") ?? 60) || 60, 1);
const CSV_DIR = arg("--csv");
const STRICT = process.argv.includes("--strict");

const pools: Pool[] = [];
function readOnly(url: string): Query {
  const pooler = transactionPoolerReason(url);
  if (pooler) throw new Error(`refuse to read through a transaction pooler (${pooler}); use the direct/session URL`);
  const pool = new Pool({
    connectionString: url.replace(/\?.*$/, ""),
    ssl: isLocalDatabaseUrl(url) ? undefined : { rejectUnauthorized: false },
    max: 1,
    connectionTimeoutMillis: 10_000,
    options: "-c statement_timeout=20000",
  });
  pools.push(pool);
  return async <T>(sql: string, params: unknown[] = []) => (await readOnlyQuery(pool, sql, params)).rows as T[];
}

type Offer = {
  providerKey: string;
  supplierKey: string | null;
  status: string | null;
  price: number | null;
  stock: number | null;
  manualLock: boolean;
  manualPrice: number | null;
  hasImage: boolean;
  brand: string | null;
  inMaster: boolean;
  feedQty: number | null;
  feedRoute: string | null;
  feedPrice: number | null;
};

type Verdict = "EN_LIGNE" | "FICHE_CONNUE" | "JAMAIS_ENVOYEE" | "HORS_CATALOGUE" | "NON_VERIFIE";
const VERDICT_TEXT: Record<Verdict, string> = {
  EN_LIGNE: "déjà en ligne chez Galaxus : la quantité et la route changent",
  FICHE_CONNUE: "fiche connue de Galaxus, pas d'offre en ligne : l'export la republie si prix et fiche sont complets",
  JAMAIS_ENVOYEE: "au catalogue chez nous, fiche jamais envoyée à Galaxus : rien ne se vendra avant l'envoi des fiches produit",
  HORS_CATALOGUE: "aucune fiche catalogue pour ce code-barres : ne peut pas apparaître dans le flux",
  NON_VERIFIE: "catalogue non lu (MAIN_URL absent)",
};

const priceOf = (row: Record<string, unknown> | null): number | null => {
  if (!row) return null;
  const key = Object.keys(row).find((k) => /^(Purchase|Sales)PriceExclVat/.test(k));
  const n = key ? Number(row[key]) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
};

async function loadCatalog(q: Query, gtins: string[]): Promise<{ offers: Map<string, Offer[]>; shopBussigny: Map<string, number> }> {
  const forms = gtinForms(gtins);
  const offers = new Map<string, Offer[]>();
  const shopBussigny = new Map<string, number>();
  if (!forms.length) return { offers, shopBussigny };
  const mappings = await q<any>(
    `SELECT m."gtin", m."providerKey", m."supplierKey", m."status",
            v."price"::float8 AS "price", v."stock", v."manualLock", v."manualPrice"::float8 AS "manualPrice", v."supplierBrand" AS "brand",
            (coalesce(v."hostedImageUrl", '') <> '' OR coalesce(v."sourceImageUrl", '') <> '' OR v."images" IS NOT NULL) AS "hasImage"
     FROM "VariantMapping" m LEFT JOIN "SupplierVariant" v ON v."supplierVariantId" = m."supplierVariantId"
     WHERE m."gtin" = ANY($1::text[]) AND m."providerKey" IS NOT NULL`,
    [forms]
  );
  const keys = [...new Set(mappings.map((m) => String(m.providerKey)))];
  const byKey = async (table: string, cols: string) =>
    keys.length ? q<any>(`SELECT "providerKey"${cols} FROM "${table}" WHERE "providerKey" = ANY($1::text[])`, [keys]) : [];
  const [stock, offer, master] = [
    await byKey("GalaxusFeedStockSnapshot", `, "rowJson"`),
    await byKey("GalaxusFeedOfferSnapshot", `, "rowJson"`),
    await byKey("GalaxusFeedMasterSnapshot", ""),
  ];
  const stockBy = new Map(stock.map((r) => [String(r.providerKey), r.rowJson as Record<string, unknown>]));
  const offerBy = new Map(offer.map((r) => [String(r.providerKey), r.rowJson as Record<string, unknown>]));
  const masterKeys = new Set(master.map((r) => String(r.providerKey)));
  for (const m of mappings) {
    const k = gtinKey(m.gtin);
    const pk = String(m.providerKey);
    const s = stockBy.get(pk) ?? null;
    const list = offers.get(k) ?? [];
    if (list.some((o) => o.providerKey === pk)) continue;
    list.push({
      providerKey: pk,
      supplierKey: m.supplierKey ?? null,
      status: m.status ?? null,
      price: m.price == null ? null : Number(m.price),
      stock: m.stock == null ? null : Number(m.stock),
      manualLock: Boolean(m.manualLock),
      manualPrice: m.manualPrice == null ? null : Number(m.manualPrice),
      hasImage: Boolean(m.hasImage),
      brand: m.brand ?? null,
      inMaster: masterKeys.has(pk),
      feedQty: s ? Number(s.QuantityOnStock ?? 0) : null,
      feedRoute: s ? String(s.DeliveryRouteId ?? "") : null,
      feedPrice: priceOf(offerBy.get(pk) ?? null),
    });
    offers.set(k, list);
  }
  const shop = await q<{ gtin: string; n: number }>(
    `SELECT s."gtin", sum(s."available")::int AS n FROM "ShopifyVariantLocationStock" s
     WHERE s."sourceType" = 'physical' AND s."available" > 0 AND s."locationId" = $2 AND s."gtin" = ANY($1::text[]) GROUP BY s."gtin"`,
    [forms, bussignyWarehouseLocationId()]
  );
  for (const r of shop) shopBussigny.set(gtinKey(r.gtin), (shopBussigny.get(gtinKey(r.gtin)) ?? 0) + Number(r.n));
  return { offers, shopBussigny };
}

function verdictOf(offers: Offer[] | undefined, catalogRead: boolean): { verdict: Verdict; live: Offer | null } {
  if (!catalogRead) return { verdict: "NON_VERIFIE", live: null };
  if (!offers?.length) return { verdict: "HORS_CATALOGUE", live: null };
  const live = offers.filter((o) => o.feedPrice != null).sort((a, b) => (b.feedQty ?? 0) - (a.feedQty ?? 0))[0] ?? null;
  if (live) return { verdict: "EN_LIGNE", live };
  if (offers.some((o) => o.inMaster)) return { verdict: "FICHE_CONNUE", live: null };
  return { verdict: "JAMAIS_ENVOYEE", live: null };
}

function priceText(row: MirrorRow, offers: Offer[] | undefined, live: Offer | null): string {
  if (row.priceSource === "WAREHOUSE_PRICE" && row.priceChf != null) return `prix validé entrepôt ${row.priceChf.toFixed(2)} (publié tel quel)`;
  const locked = (live ? [live] : (offers ?? [])).find((o) => o.manualLock && (o.manualPrice ?? 0) > 0);
  if (locked) return `prix verrouillé ${locked.manualPrice!.toFixed(2)} (${locked.providerKey})`;
  if (live?.feedPrice != null) return `prix catalogue, flux actuel ${live.feedPrice.toFixed(2)} (${live.providerKey})`;
  const best = (offers ?? []).filter((o) => (o.price ?? 0) > 0).sort((a, b) => a.price! - b.price!)[0];
  if (best) return `prix catalogue, calculé à l'export (achat ${best.price!.toFixed(2)}, ${best.providerKey})`;
  return "aucun prix connu";
}

const cell = (v: unknown) => {
  const s = String(v ?? "");
  return /[",;\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const pad = (s: unknown, n: number) => String(s ?? "").slice(0, n).padEnd(n);

async function main() {
  const wq = readOnly(WAREHOUSE_URL);
  const mq = MAIN_URL ? readOnly(MAIN_URL) : null;
  const env = { ...process.env, ...(STRICT ? { WAREHOUSE_GALAXUS_MIRROR_STRICT_SALE_RIGHT: "1" } : {}) };
  const policy = mirrorSellablePolicy(env);
  const promise = mirror48hEnabled(env) ? `48 h (route ${GALAXUS_DELIVERY_ROUTE_48H})` : "route par défaut";

  const units = await loadWarehouseUnits(wq);
  const gtins = units.flatMap((u) => [u.gtin, ...u.aliasGtins]).filter((g): g is string => Boolean(g));
  const { known: bookKnown, demand } = await loadOpenDemand(wq, gtins);
  const catalog = mq ? await loadCatalog(mq, gtins) : null;
  // The catalogue price of our own pairs without a validated price, as the worker reads it (main database only).
  const unpriced = units.filter((u) => u.ownerKind === "OWN" && u.presence === "PRESENT" && !u.reserved && !(u.validatedPrice != null && u.validatedPrice > 0));
  const catalogPrices = mq && unpriced.length ? await loadCatalogPrices(mq, unpriced.flatMap((u) => [u.gtin, ...u.aliasGtins])).catch(() => null) : null;
  const plan = planWarehouseChannelStock({ units, policy, demand, catalogKeys: catalog ? new Set(catalog.offers.keys()) : null, catalogPrices });

  const lines = plan.rows.map((row) => {
    const offers = catalog?.offers.get(row.gtinKey);
    const { verdict, live } = verdictOf(offers, Boolean(catalog));
    const suppliers = [...new Set((offers ?? []).map((o) => o.providerKey.split("_")[0]))].sort();
    return {
      row,
      verdict,
      live,
      suppliers,
      price: priceText(row, offers, live),
      shopBussigny: catalog?.shopBussigny.get(row.gtinKey) ?? null,
    };
  });
  const by = (v: Verdict) => lines.filter((l) => l.verdict === v);
  const pairs = (ls: typeof lines) => ls.reduce((n, l) => n + l.row.qty, 0);
  const listable = lines.filter((l) => l.verdict !== "HORS_CATALOGUE" && l.row.qty > 0);

  console.log(`Entrepôt : ${units.length} paires sur place.`);
  console.log(`  vendables : ${plan.totals.sellableUnits} paires sur ${plan.totals.rows} codes-barres`);
  console.log(`  retenues pour une commande ouverte : ${plan.totals.heldUnits}${bookKnown ? "" : " (carnet de commandes absent de cette base : aucune retenue calculée)"}`);
  console.log(`  à publier : ${plan.totals.publishedUnits} paires, promesse ${promise}, règle de cumul « ${mirrorCombineMode(env)} »`);
  if (catalog) {
    console.log(`Catalogue Galaxus (base principale, lecture seule) :`);
    for (const v of ["EN_LIGNE", "FICHE_CONNUE", "JAMAIS_ENVOYEE", "HORS_CATALOGUE"] as Verdict[]) {
      console.log(`  ${pad(v, 15)} ${String(by(v).length).padStart(4)} codes-barres, ${String(pairs(by(v))).padStart(4)} paires : ${VERDICT_TEXT[v]}`);
    }
    const otherKey = lines.filter((l) => l.live && !l.live.providerKey.startsWith("STX_"));
    if (otherKey.length) console.log(`  dont ${otherKey.length} en ligne sous une clé d'un autre fournisseur (${[...new Set(otherKey.map((l) => l.live!.providerKey.split("_")[0]))].join(", ")}) : la paire partirait sous cette clé et à son prix`);
    const multi = lines.filter((l) => l.suppliers.length > 1);
    if (multi.length) console.log(`  dont ${multi.length} avec plusieurs offres (${[...new Set(multi.flatMap((l) => l.suppliers))].join(", ")}) : l'élection du flux choisit, pas l'entrepôt`);
    const already48 = lines.filter((l) => l.live?.feedRoute === GALAXUS_DELIVERY_ROUTE_48H).length;
    console.log(`  déjà sur la route 48 h aujourd'hui : ${already48}`);
    const both = lines.filter((l) => (l.shopBussigny ?? 0) > 0);
    const differ = both.filter((l) => l.shopBussigny !== l.row.qty);
    console.log(`Shopify « Warehouse Bussigny » compte aussi ${both.length} de ces codes-barres (${both.reduce((n, l) => n + (l.shopBussigny ?? 0), 0)} paires) ; ${differ.length} avec une autre quantité que l'entrepôt.`);
  } else {
    console.log(`Catalogue Galaxus non lu : donner MAIN_URL pour savoir ce qui peut réellement apparaître.`);
  }

  console.log(`\nSeraient publiées (${listable.length} codes-barres, ${pairs(listable)} paires)${listable.length > LIMIT ? `, ${LIMIT} premières` : ""} :`);
  console.log(`${pad("GTIN", 15)}${pad("Taille", 10)}${pad("Qté", 5)}${pad("Ret.", 5)}${pad("À qui", 12)}${pad("Catalogue", 16)}Prix · promesse · article`);
  for (const l of listable.slice(0, LIMIT)) {
    const who = l.row.partnerQty ? (l.row.ownQty ? "propre+dépôt" : "dépôt") : "propre";
    console.log(`${pad(l.row.gtin, 15)}${pad(l.row.sizeLabel, 10)}${pad(l.row.qty, 5)}${pad(l.row.held, 5)}${pad(who, 12)}${pad(l.verdict, 16)}${l.price} · ${promise} · ${l.row.name}`);
  }

  const offCatalog = by("HORS_CATALOGUE");
  console.log(`\nLaissées de côté :`);
  if (offCatalog.length) console.log(`  ${String(offCatalog.reduce((n, l) => n + l.row.onHand, 0)).padStart(4)} paires (${offCatalog.length} codes-barres) : ${VERDICT_TEXT.HORS_CATALOGUE}`);
  const heldOnly = lines.filter((l) => l.verdict !== "HORS_CATALOGUE" && l.row.qty === 0);
  if (heldOnly.length) console.log(`  ${String(heldOnly.reduce((n, l) => n + l.row.held, 0)).padStart(4)} paires (${heldOnly.length} codes-barres) : toutes retenues pour des commandes ouvertes`);
  for (const [reason, n] of Object.entries(plan.totals.skippedByReason).sort((a, b) => b[1] - a[1])) {
    const sample = plan.skipped.filter((s) => s.reason === reason).slice(0, 3).map((s) => `${s.owner} ${s.name} ${s.sizeLabel ?? ""}`.trim());
    console.log(`  ${String(n).padStart(4)} paires : ${SKIP_REASONS[reason as SkipReason]}   ex. ${sample.join(" | ")}`);
  }

  if (CSV_DIR) {
    mkdirSync(CSV_DIR, { recursive: true });
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
    const listed = [
      "gtin;article;taille;quantite;retenues;stock_propre;depot;catalogue;cle_en_ligne;quantite_flux_actuel;route_flux_actuel;prix;promesse;shopify_bussigny",
      ...lines.map((l) =>
        [l.row.gtin, l.row.name, l.row.sizeLabel, l.row.qty, l.row.held, l.row.ownQty, l.row.partnerQty, l.verdict, l.live?.providerKey ?? "",
         l.live?.feedQty ?? "", l.live?.feedRoute ?? "", l.price, l.verdict === "HORS_CATALOGUE" ? "" : promise, l.shopBussigny ?? ""].map(cell).join(";")
      ),
    ].join("\n");
    const skippedCsv = [
      "paire;gtin;article;taille;proprietaire;raison",
      ...plan.skipped.map((s) => [s.unitId, s.gtin, s.name, s.sizeLabel, s.owner, SKIP_REASONS[s.reason]].map(cell).join(";")),
    ].join("\n");
    const a = join(CSV_DIR, `galaxus-mirror-publie-${stamp}.csv`);
    const b = join(CSV_DIR, `galaxus-mirror-ecarte-${stamp}.csv`);
    writeFileSync(a, listed + "\n");
    writeFileSync(b, skippedCsv + "\n");
    console.log(`\nDétail complet : ${a}\n                 ${b}`);
  }
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  })
  .finally(() => Promise.all(pools.map((p) => p.end().catch(() => undefined))));
