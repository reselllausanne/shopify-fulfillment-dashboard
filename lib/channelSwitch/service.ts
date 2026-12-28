import { randomUUID } from "node:crypto";
import { loadOfferStates, loadStockRows } from "@/decathlon/stock/run";
import { DECATHLON_SKU_PREFIX, EXCLUSIONS, planDecathlonOffers } from "@/decathlon/stock/plan";
import { gtinKey } from "@/lib/warehouse/pairChoice";
import { gtinForms, tableExists, type Query } from "@/lib/warehouseChannelStock/load";
import type { Exec } from "@/lib/warehouseChannelStock/mirror";
import { siteScope } from "@/lib/warehouseChannelStock/siteScope";
import { CHANNELS, type Channel } from "./blocks";
import { groupProducts, mainReason, marketState, siteState, type BlockFacts, type PageFacts, type Product, type ProductView, type ShelfRow } from "./products";
import type { ChannelShop } from "./shop";

/**
 * « Où c'est en vente » (Admin): what each product does on Galaxus, on the site and on Decathlon now, and the switch
 * that takes it off one of them or puts it back.
 *
 *   Galaxus    the block is told to Galaxus by the warehouse loop within two minutes (./tellGalaxus.ts)
 *   Decathlon  the offers loop reads the blocks at each pass (five minutes)
 *   site       the page is put to draft, or back to active, before the answer
 */
export type Deps = { q: Query; exec: Exec; shop: ChannelShop };
export type Show = "ALL" | "NOT_GALAXUS" | "NOT_SHOPIFY" | "NOT_DECATHLON" | "REMOVED";

export class ChannelSwitchError extends Error {}

const UTC_NOW = `(now() AT TIME ZONE 'UTC')`;
const PAGE = 40;

const SHELF_SQL = `
  SELECT i."id" AS "itemId", i."gtin", i."name", i."brand", i."styleCode", i."imageUrl",
         ARRAY(SELECT a."value" FROM "WarehouseItemAlias" a WHERE a."itemId" = i."id" AND a."namespace" = 'GTIN') AS "aliases",
         CASE WHEN u."ownerKind" = 'OWN' THEN 'OWN' ELSE coalesce(p."key", '?') END AS "owner",
         CASE
           WHEN EXISTS (SELECT 1 FROM "WarehouseSaleAllocation" x WHERE x."unitId" = u."id" AND x."status" = 'ACTIVE') THEN 'réservée pour une commande'
           WHEN u."qcState" <> 'PASSED' THEN 'contrôle pas terminé'
           WHEN u."saleState" = 'BLOCKED' THEN 'vente bloquée'
           WHEN u."condition" <> 'NEW' OR u."boxCondition" IN ('DAMAGED', 'MISSING') THEN 'pas neuve ou boîte abîmée'
           WHEN u."ownerKind" = 'PARTNER' AND NOT coalesce(p."active", false) THEN 'déposant désactivé'
           WHEN u."ownerKind" = 'PARTNER' AND NOT EXISTS (
             SELECT 1 FROM "WarehouseUnitPrice" pr WHERE pr."unitId" = u."id" AND pr."itemId" = u."itemId" AND pr."status" = 'VALIDATED' AND pr."publicPrice" > 0
           ) THEN 'le déposant n''a pas mis de prix'
         END AS "why",
         count(*)::int AS "pairs"
  FROM "WarehouseUnit" u
  JOIN "WarehouseItem" i ON i."id" = u."itemId" AND i."status" <> 'MERGED'
  LEFT JOIN "Partner" p ON p."id" = u."ownerPartnerId"
  WHERE u."presence" = 'PRESENT'
  GROUP BY i."id", 8, 9`;

const KICKDB_SQL = `
  SELECT v."gtin", v."ean", v."productId" AS "id" FROM "KickDBVariant" v WHERE v."gtin" = ANY($1::text[])
  UNION SELECT v."gtin", v."ean", v."productId" FROM "KickDBVariant" v WHERE v."ean" = ANY($1::text[])`;

const VARIANT_CODES_SQL = `SELECT v."productId" AS "id", v."gtin", v."ean" FROM "KickDBVariant" v WHERE v."productId" = ANY($1::text[])`;

const CATALOGUE_SQL = `
  SELECT p."id", p."name", p."styleId", p."imageUrl", s."shopifyProductId" AS "pageId"
  FROM "KickDBProduct" p LEFT JOIN "ShopifySyncState" s ON s."kickdbProductId" = p."kickdbProductId"`;

const LISTINGS_SQL = `
  SELECT l."gtinKey", l."productId", c."detail" FROM "WarehouseShopifyListing" l
  LEFT JOIN "WarehouseShopifyCreation" c ON c."gtinKey" = l."gtinKey"`;

/** Barcodes with a quantity in what Galaxus was last sent, any seller's offer. */
const GALAXUS_LIVE_SQL = `
  SELECT DISTINCT ltrim(m."gtin", '0') AS "key"
  FROM "VariantMapping" m JOIN "GalaxusFeedStockSnapshot" s ON s."providerKey" = m."providerKey"
  WHERE m."gtin" = ANY($1::text[]) AND s."rowJson"->>'QuantityOnStock' ~ '^[1-9]'`;

const BLOCKS_SQL = `
  SELECT "id", "channel", "name", "gtinKeys", "kickdbProductIds", "shopifyProductIds", "createdBy", "endedBy", "lastError",
         to_char("createdAt", 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "createdAt", "endedAt" IS NULL AS "inForce", "toldAt" IS NOT NULL AS "told"
  FROM "ProductChannelBlock" WHERE "endedAt" IS NULL OR "toldAt" IS NULL ORDER BY "createdAt" DESC`;

type Block = { id: string; channel: Channel; name: string; gtinKeys: string[]; kickdbProductIds: string[]; shopifyProductIds: string[]; createdBy: string | null; lastError: string | null; createdAt: string; inForce: boolean; told: boolean };

const chunks = <T>(list: T[], n = 2000): T[][] => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, (i + 1) * n));
const cleanKeys = (values: (string | null | undefined)[]) => [...new Set(values.map((v) => gtinKey(v)).filter((k) => /^\d{6,14}$/.test(k)))];

async function loadBlocks(q: Query): Promise<Block[]> {
  return (await tableExists(q, "ProductChannelBlock")) ? q<Block>(BLOCKS_SQL) : [];
}

async function loadShelf(q: Query): Promise<Product[]> {
  const raw = await q<any>(SHELF_SQL);
  const items = new Map<string, ShelfRow & { itemId: string; whys: (string | null)[] }>();
  for (const r of raw) {
    const keys = cleanKeys([r.gtin, ...(r.aliases ?? [])]);
    if (!keys.length) continue;
    const it = items.get(r.itemId) ?? items.set(r.itemId, { itemId: r.itemId, gtinKey: keys[0], keys, name: String(r.name ?? ""), owners: [], styleCode: r.styleCode ?? null, imageUrl: r.imageUrl ?? null, pageId: null, kickdbId: null, notFree: null, whys: [] }).get(r.itemId)!;
    it.owners.push({ owner: String(r.owner), pairs: Number(r.pairs) });
    it.whys.push(...Array(Number(r.pairs)).fill(r.why ?? null));
    it.notFree = it.whys.includes(null) ? null : mainReason(it.whys as string[]);
  }
  const rows = [...items.values()];
  const [listings, variants] = await Promise.all([q<any>(LISTINGS_SQL), Promise.all(chunks(gtinForms(rows.flatMap((r) => r.keys))).map((part) => q<any>(KICKDB_SQL, [part]))).then((x) => x.flat())]);
  const pages = new Map(listings.filter((l) => l.productId).map((l) => [String(l.gtinKey), String(l.productId)]));
  const products = new Map<string, Set<string>>();
  for (const v of variants) for (const k of cleanKeys([v.gtin, v.ean])) (products.get(k) ?? products.set(k, new Set()).get(k)!).add(String(v.id));
  for (const r of rows) {
    r.pageId = r.keys.map((k) => pages.get(k)).find(Boolean) ?? null;
    // One barcode on two StockX products says nothing of which one it is.
    const ids = new Set(r.keys.flatMap((k) => [...(products.get(k) ?? [])]));
    r.kickdbId = ids.size === 1 ? [...ids][0] : null;
  }
  return groupProducts(rows);
}

async function searchCatalogue(q: Query, term: string, limit: number): Promise<Product[]> {
  const digits = term.replace(/\D/g, "");
  let rows: any[];
  if (/^[\d\s-]+$/.test(term) && digits.length >= 11) {
    const ids = [...new Set((await q<any>(KICKDB_SQL, [gtinForms([digits])])).map((v) => String(v.id)))];
    rows = ids.length ? await q<any>(`${CATALOGUE_SQL} WHERE p."id" = ANY($1::text[]) LIMIT ${limit}`, [ids]) : [];
  } else {
    const words = term.split(/\s+/).filter(Boolean).slice(0, 6).map((w) => `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    if (!words.length) return [];
    const every = words.map((_, i) => `(p."name" ILIKE $${i + 1} OR p."styleId" ILIKE $${i + 1})`).join(" AND ");
    rows = await q<any>(`${CATALOGUE_SQL} WHERE ${every} ORDER BY p."name" LIMIT ${limit}`, words);
  }
  return rows.map((r) => ({ key: `K:${r.id}`, name: r.name ?? "", styleCode: r.styleId ?? null, imageUrl: r.imageUrl ?? null, pairs: 0, owners: [], sizes: [], gtinKeys: [], pageIds: r.pageId ? [String(r.pageId)] : [], kickdbIds: [String(r.id)] }));
}

/** Barcodes of each StockX product, sizes we do not hold included. */
async function codesOf(q: Query, kickdbIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!kickdbIds.length) return out;
  for (const r of await q<any>(VARIANT_CODES_SQL, [[...new Set(kickdbIds)]])) out.set(String(r.id), [...(out.get(String(r.id)) ?? []), ...cleanKeys([r.gtin, r.ean])]);
  return out;
}

const factsOf = (b: Block | undefined): BlockFacts => (b ? { inForce: b.inForce, told: b.told, at: b.createdAt, by: b.createdBy, error: b.lastError } : null);

/** The blocks that touch this product, the one in force first. */
function blocksOf(blocks: Block[], channel: Channel, p: Pick<Product, "gtinKeys" | "kickdbIds">, allKeys: string[]): Block[] {
  const keys = new Set([...p.gtinKeys, ...allKeys]);
  return blocks
    .filter((b) => b.channel === channel && (b.kickdbProductIds.some((id) => p.kickdbIds.includes(id)) || b.gtinKeys.some((k) => keys.has(k))))
    .sort((a, b) => Number(b.inForce) - Number(a.inForce));
}

async function withStates(deps: Deps, products: Product[], blocks: Block[]): Promise<ProductView[]> {
  if (!products.length) return [];
  const { q, shop } = deps;
  // Sizes we do not hold matter for a product we do not hold, and for one taken off (nothing of it may be left).
  const inForce = blocks.filter((b) => b.inForce);
  const whole = products.filter((p) => !p.sizes.length || CHANNELS.some((c) => blocksOf(inForce, c, p, []).length));
  const codes = await codesOf(q, whole.flatMap((p) => p.kickdbIds));
  const all = new Map(products.map((p) => [p.key, [...new Set([...p.gtinKeys, ...p.kickdbIds.flatMap((id) => codes.get(id) ?? [])])]]));
  // A product on the shelf without a page of ours may still have its StockX page.
  const alone = products.filter((p) => !p.pageIds.length && p.kickdbIds.length).flatMap((p) => p.kickdbIds);
  const stockxPage = new Map((alone.length ? await q<any>(`${CATALOGUE_SQL} WHERE p."id" = ANY($1::text[])`, [alone]) : []).filter((r) => r.pageId).map((r) => [String(r.id), String(r.pageId)]));
  const pagesOf = (p: Product) => (p.pageIds.length ? p.pageIds : p.kickdbIds.map((id) => stockxPage.get(id)).filter((x): x is string => Boolean(x)));
  const [liveRows, statusRows, listings, stockRows, offers, pages] = await Promise.all([
    Promise.all(chunks(gtinForms([...all.values()].flat())).map((part) => q<{ key: string }>(GALAXUS_LIVE_SQL, [part]))).then((x) => x.flat()),
    q<{ gtinKey: string; state: string; reason: string | null }>(`SELECT "gtinKey", "state", "reason" FROM "WarehouseGalaxusStatus"`),
    q<{ gtinKey: string; productId: string | null; detail: string | null }>(LISTINGS_SQL),
    loadStockRows(q),
    loadOfferStates(q),
    shop.readPages([...new Set(products.flatMap(pagesOf))]),
  ]);
  const onGalaxus = new Set(liveRows.map((r) => String(r.key)));
  const galaxusWhy = new Map(statusRows.filter((s) => s.state !== "LIVE" && s.reason).map((s) => [s.gtinKey, s.reason!]));
  const listed = new Map(listings.map((l) => [l.gtinKey, l]));
  const onDecathlon = new Set([...offers.states.values()].filter((s) => (s.stock ?? 0) > 0 && s.productStatus === "KNOWN").map((s) => gtinKey(s.sku.slice(DECATHLON_SKU_PREFIX.length))));
  const decathlonWhy = new Map(planDecathlonOffers({ rows: stockRows, states: offers.states }).excluded.map((e) => [e.gtinKey, EXCLUSIONS[e.reason] as string]));
  const pageById = new Map<string, PageFacts>(pages.map((p) => [p.id, p]));
  const some = (codes: string[], set: Set<string>) => codes.some((k) => set.has(k));
  const reasons = (p: Product, sold: Set<string>, map: Map<string, string>) =>
    p.sizes.filter((s) => !some(s.keys, sold)).map((s) => s.notFree ?? s.keys.map((k) => map.get(k)).find(Boolean) ?? "").filter(Boolean);

  return products.map((p) => {
    const keys = all.get(p.key)!;
    const block = (c: Channel) => factsOf(blocksOf(blocks, c, p, keys)[0]);
    const held = p.sizes.length > 0;
    const free = p.sizes.filter((s) => !s.notFree);
    const notOurs = held && !free.length ? mainReason(p.sizes.map((s) => s.notFree!)) : null;
    const without = free.filter((s) => !s.keys.some((k) => listed.get(k)?.productId));
    const sizesOn = (set: Set<string>) => p.sizes.filter((s) => some(s.keys, set)).length;
    return {
      ...p,
      channels: {
        GALAXUS: marketState({
          block: block("GALAXUS"),
          live: held ? sizesOn(onGalaxus) : keys.filter((k) => onGalaxus.has(k)).length,
          total: p.sizes.length,
          leftover: some(keys, onGalaxus),
          notOurs,
          reasons: reasons(p, onGalaxus, galaxusWhy),
          none: held ? "absent du dernier envoi" : "aucune taille dans le dernier envoi",
        }),
        SHOPIFY: siteState({
          block: block("SHOPIFY"),
          pages: pagesOf(p).map((id) => pageById.get(id) ?? { id, status: "GONE", url: null }),
          without: without.length,
          notOurs,
          reasons: without.map((s) => s.keys.map((k) => listed.get(k)?.detail).find(Boolean) ?? ""),
        }),
        DECATHLON: marketState({
          block: block("DECATHLON"),
          live: sizesOn(onDecathlon),
          total: p.sizes.length,
          leftover: some(keys, onDecathlon),
          notOurs,
          reasons: reasons(p, onDecathlon, decathlonWhy),
          none: held ? "pas encore envoyé" : "Decathlon ne reçoit que les paires en stock",
        }),
      },
    };
  });
}

export async function listProducts(deps: Deps, input: { search?: string; catalogue?: boolean; owner?: string; show?: Show; offset?: number }): Promise<{ total: number; owners: string[]; items: ProductView[] }> {
  const { q } = deps;
  const term = String(input.search ?? "").trim();
  const offset = Math.max(0, Math.trunc(Number(input.offset) || 0));
  const blocks = await loadBlocks(q);
  if (input.catalogue) {
    const found = await searchCatalogue(q, term, PAGE);
    return { total: found.length, owners: [], items: await withStates(deps, found, blocks) };
  }
  const shelf = await loadShelf(q);
  const owners = [...new Set(shelf.flatMap((p) => p.owners.map((o) => o.owner)))].sort((a, b) => Number(b === "OWN") - Number(a === "OWN") || a.localeCompare(b));
  const words = term.toLowerCase().split(/\s+/).filter(Boolean);
  const digits = gtinKey(term);
  let list = shelf
    .filter((p) => !input.owner || p.owners.some((o) => o.owner === input.owner))
    .filter((p) => !words.length || (digits.length >= 8 && p.gtinKeys.includes(digits)) || words.every((w) => `${p.name} ${p.styleCode ?? ""}`.toLowerCase().includes(w)));

  if (input.show && input.show !== "ALL") {
    if (input.show === "REMOVED") {
      const inForce = blocks.filter((b) => b.inForce);
      const touched = new Set<string>();
      list = list.filter((p) => {
        const mine = CHANNELS.flatMap((c) => blocksOf(inForce, c, p, []));
        for (const b of mine) touched.add(b.id);
        return mine.length > 0;
      });
      // Taken off, and not on the shelf (any more).
      const known = new Set(shelf.flatMap((p) => CHANNELS.flatMap((c) => blocksOf(inForce, c, p, []).map((b) => b.id))));
      const rest = inForce.filter((b) => !known.has(b.id) && !touched.has(b.id) && !input.owner && words.every((w) => b.name.toLowerCase().includes(w)));
      const ids = rest.flatMap((b) => b.kickdbProductIds);
      const cat = new Map((ids.length ? await q<any>(`${CATALOGUE_SQL} WHERE p."id" = ANY($1::text[])`, [ids]) : []).map((r) => [String(r.id), r]));
      const seen = new Set<string>();
      for (const b of rest) {
        const c = b.kickdbProductIds.map((id) => cat.get(id)).find(Boolean);
        const key = c ? `K:${c.id}` : `B:${b.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        list.push({ key, name: b.name, styleCode: c?.styleId ?? null, imageUrl: c?.imageUrl ?? null, pairs: 0, owners: [], sizes: [], gtinKeys: b.gtinKeys, pageIds: [...new Set([...b.shopifyProductIds, ...(c?.pageId ? [String(c.pageId)] : [])])], kickdbIds: b.kickdbProductIds });
      }
    } else {
      const channel = input.show.slice(4) as Channel;
      const states = await withStates(deps, list, blocks);
      const off = states.filter((p) => p.channels[channel].state !== "ON");
      return { total: off.length, owners, items: off.slice(offset, offset + PAGE) };
    }
  }
  return { total: list.length, owners, items: await withStates(deps, list.slice(offset, offset + PAGE), blocks) };
}

async function findProduct(q: Query, key: string, blocks: Block[]): Promise<Product | null> {
  const id = key.slice(2);
  if (key.startsWith("G:")) return (await loadShelf(q)).find((p) => p.gtinKeys.includes(id)) ?? null;
  if (key.startsWith("K:")) {
    const [r] = await q<any>(`${CATALOGUE_SQL} WHERE p."id" = $1`, [id]);
    return r ? { key, name: r.name ?? "", styleCode: r.styleId ?? null, imageUrl: r.imageUrl ?? null, pairs: 0, owners: [], sizes: [], gtinKeys: [], pageIds: r.pageId ? [String(r.pageId)] : [], kickdbIds: [String(r.id)] } : null;
  }
  const b = key.startsWith("B:") ? blocks.find((x) => x.id === id) : null;
  return b ? { key, name: b.name, styleCode: null, imageUrl: null, pairs: 0, owners: [], sizes: [], gtinKeys: b.gtinKeys, pageIds: b.shopifyProductIds, kickdbIds: b.kickdbProductIds } : null;
}

const INSERT_SQL = `
  INSERT INTO "ProductChannelBlock" ("id", "channel", "name", "gtinKeys", "kickdbProductIds", "shopifyProductIds", "createdBy", "createdAt", "toldAt")
  VALUES ($1, $2, $3, $4::text[], $5::text[], $6::text[], $7, ${UTC_NOW}, CASE WHEN $8::boolean THEN ${UTC_NOW} END)`;
const END_SQL = `
  UPDATE "ProductChannelBlock" SET "endedAt" = ${UTC_NOW}, "endedBy" = $2, "lastError" = NULL, "toldAt" = CASE WHEN "channel" = 'GALAXUS' THEN NULL ELSE ${UTC_NOW} END
  WHERE "id" = ANY($1::text[]) AND "endedAt" IS NULL`;

/** Takes a product off a channel, or puts it back. Answers with the product as it stands after the change. */
export async function setChannel(deps: Deps, input: { key: string; channel: Channel; on: boolean; actor: string }): Promise<ProductView> {
  const { q, exec, shop } = deps;
  if (!CHANNELS.includes(input.channel)) throw new ChannelSwitchError("Canal inconnu.");
  if (!(await tableExists(q, "ProductChannelBlock"))) throw new ChannelSwitchError("La table des retraits manque encore dans la base : rien n'a été changé.");
  const blocks = await loadBlocks(q);
  const p = await findProduct(q, input.key, blocks);
  if (!p) throw new ChannelSwitchError("Produit introuvable : recharger la page.");
  const keys = [...new Set([...p.gtinKeys, ...[...(await codesOf(q, p.kickdbIds)).values()].flat()])];
  const inForce = blocksOf(blocks, input.channel, p, keys).filter((b) => b.inForce);

  let drafted: string[] = [];
  if (input.channel === "SHOPIFY") {
    const more = p.kickdbIds.length ? (await q<any>(`${CATALOGUE_SQL} WHERE p."id" = ANY($1::text[])`, [p.kickdbIds])).map((r) => r.pageId).filter(Boolean).map(String) : [];
    const mine = [...new Set([...p.pageIds, ...inForce.flatMap((b) => b.shopifyProductIds), ...more])];
    const pages = await shop.readPages(mine);
    if (input.on) {
      // Only what this switch drafted; without a record of it, the pages the product is sold on.
      const ours = new Set(inForce.flatMap((b) => b.shopifyProductIds));
      const sold = new Set(p.pageIds.length ? p.pageIds : more);
      const back = pages.filter((x) => x.status === "DRAFT" && (ours.size ? ours.has(x.id) : sold.has(x.id)));
      for (const x of back) {
        const scope = siteScope({ name: x.title, brand: x.vendor, productType: x.productType });
        if (!scope.ok) throw new ChannelSwitchError(`Pas remis sur le site : le site ne vend que mode et objets de collection (${scope.why}).`);
      }
      for (const x of back) await shop.setStatus(x.id, "ACTIVE");
    } else {
      const live = pages.filter((x) => x.status === "ACTIVE");
      for (const x of live) {
        await shop.setStatus(x.id, "DRAFT");
        drafted.push(x.id);
      }
    }
  } else if (!keys.length) throw new ChannelSwitchError("Aucun code-barres connu pour ce produit : rien à retirer.");

  if (input.on) {
    if (inForce.length) await exec(END_SQL, [inForce.map((b) => b.id), input.actor]);
  } else if (!inForce.length || drafted.length) {
    await exec(INSERT_SQL, [randomUUID(), input.channel, p.name.slice(0, 300), keys, p.kickdbIds, drafted, input.actor, input.channel !== "GALAXUS"]);
  }
  const [after] = await withStates(deps, [p], await loadBlocks(q));
  return after;
}
