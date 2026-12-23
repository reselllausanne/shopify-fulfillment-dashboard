import type { Query } from "./load";
import { siteScope } from "./siteScope";

/**
 * Pages this module's creator made (WarehouseShopifyCreation via data / stockx / stockx-style) that the website gate
 * (./siteScope.ts) now keeps off the site are put back to draft: not deleted, the stock mirror keeps their quantity,
 * Galaxus keeps selling the barcode. Catalogue pages that existed before (via already / existing) are never touched.
 * On 2026-12-23: brake pads, a radio module, a lamp, a cable, earphones, dice, card sleeves, a puzzle, two board games.
 */

export type RetireShop = {
  readProducts(ids: string[]): Promise<Array<{ id: string; title: string; vendor: string; productType: string; status: string }>>;
  setDraft(id: string): Promise<void>;
};

export type RetireReport = { checked: number; offSite: Array<{ id: string; title: string; why: string }>; drafted: number; refused: string | null };

export async function retireOffSitePages(input: { q: Query; shop: RetireShop; live: boolean; maxDrafts?: number }): Promise<RetireReport> {
  const maxDrafts = input.maxDrafts ?? 25;
  const rows = await input.q<{ productId: string }>(
    `SELECT DISTINCT "productId" FROM "WarehouseShopifyCreation"
      WHERE "productId" IS NOT NULL AND "status" = 'DONE' AND "via" IN ('data', 'stockx', 'stockx-style')`
  );
  const ids = rows.map((r) => String(r.productId));
  const report: RetireReport = { checked: 0, offSite: [], drafted: 0, refused: null };
  for (let i = 0; i < ids.length; i += 100) {
    for (const p of await input.shop.readProducts(ids.slice(i, i + 100))) {
      if (p.status !== "ACTIVE") continue;
      report.checked += 1;
      const scope = siteScope({ name: p.title, brand: p.vendor, productType: p.productType });
      if (!scope.ok) report.offSite.push({ id: p.id, title: p.title, why: scope.why });
    }
  }
  if (report.offSite.length > maxDrafts) {
    report.refused = `${report.offSite.length} pages to put back to draft > cap ${maxDrafts}: nothing done, check the gate`;
    return report;
  }
  if (!input.live) return report;
  for (const p of report.offSite) {
    await input.shop.setDraft(p.id);
    report.drafted += 1;
  }
  return report;
}
