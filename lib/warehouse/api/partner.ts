import { NextRequest, NextResponse } from "next/server";
import { getPartnerSession } from "@/app/lib/partnerAuth";
import { isPartnerAllowedForWarehouse, isWarehouseModuleEnabled } from "../config";
import { getWarehouseDb, type WarehouseDb } from "../db";
import { WarehouseError } from "../errors";
import * as inbound from "../inbound";
import * as items from "../items";
import * as partnerView from "../partnerView";
import * as pricing from "../pricing";
import { bool, compileRoutes, fail, fileResponse, int, matchRoute, moduleDisabledResponse, ok, reqStr, str, type Method } from "./http";

/**
 * Partner API of the warehouse module. Paths are relative to `/api/partners/warehouse`.
 *
 * Isolation rule: the partner id comes from the signed session cookie ONLY. No route accepts a
 * partner id, an owner filter or a site-wide scope from the client; a foreign or unknown unit id
 * answers the same NOT_FOUND. The partner reads its stock, sets its OWN prices (only on pairs it owns:
 * every price query is filtered by the session partner) and sends requests.
 */

type PartnerCall = {
  db: WarehouseDb;
  partnerId: string;
  params: Record<string, string>;
  query: URLSearchParams;
  body: Record<string, any>;
};

type PartnerRoute = { method: Method; path: string; handler: (call: PartnerCall) => Promise<unknown> };

const list = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => String(x)).filter(Boolean) : []);

const filters = (q: URLSearchParams): partnerView.PartnerUnitFilters => ({
  search: str(q.get("search")),
  status: str(q.get("status")) as any,
  itemId: str(q.get("itemId")),
  includeOut: bool(q.get("includeOut")),
  priced: q.get("priced") === "PRICED" || q.get("priced") === "UNPRICED" ? (q.get("priced") as "PRICED" | "UNPRICED") : undefined,
});

const routes: PartnerRoute[] = [
  { method: "GET", path: "summary", handler: (c) => partnerView.getPartnerStockSummary(c.db, c.partnerId) },
  {
    method: "GET",
    path: "sales",
    handler: (c) => partnerView.listPartnerSales(c.db, c.partnerId),
  },
  {
    method: "GET",
    path: "units",
    handler: (c) =>
      c.query.get("group") === "item"
        ? partnerView.listPartnerStockByItem(c.db, c.partnerId, { ...filters(c.query), limit: int(c.query.get("limit")), offset: int(c.query.get("offset")) })
        : partnerView.listPartnerUnits(c.db, c.partnerId, { ...filters(c.query), limit: int(c.query.get("limit")), cursor: str(c.query.get("cursor")) ?? null }),
  },
  {
    method: "GET",
    path: "units/export",
    handler: async (c) => {
      const out = await partnerView.exportPartnerStockCsv(c.db, c.partnerId, filters(c.query));
      return fileResponse(out.csv, "text/csv; charset=utf-8", "mon-stock.csv");
    },
  },
  { method: "GET", path: "units/:id", handler: (c) => partnerView.getPartnerUnit(c.db, c.partnerId, c.params.id) },
  // Prices are the depositor's own: he picks the public price (or a method), fees and net follow his agreement.
  {
    method: "GET",
    path: "prices/market",
    handler: async (c) => {
      // Only variants he owns: a foreign item id simply has no line.
      const ids = (str(c.query.get("itemIds")) ?? "").split(",").filter(Boolean).slice(0, 300);
      if (ids.length === 0) return {};
      const owned = await c.db.$queryRaw<{ itemId: string }[]>`
        SELECT DISTINCT "itemId" FROM "WarehouseUnit" WHERE "ownerPartnerId" = ${c.partnerId} AND "ownerKind" = 'PARTNER' AND "itemId" = ANY(${ids}::text[])`;
      // Automatic prices follow the market: recomputed when the depositor looks at his prices.
      await pricing.refreshAutoPrices(c.db, c.partnerId).catch(() => undefined);
      return pricing.marketForItems(c.db, owned.map((o) => o.itemId), { partnerId: c.partnerId });
    },
  },
  {
    method: "GET",
    path: "prices/rules",
    handler: (c) => pricing.listPricingRules(c.db, c.partnerId, (str(c.query.get("itemIds")) ?? "").split(",").filter(Boolean)),
  },
  { method: "POST", path: "prices/preview", handler: (c) => pricing.previewPartnerPricing(c.db, { partnerId: c.partnerId, itemIds: list(c.body.itemIds), mode: c.body.mode, value: c.body.value, floor: c.body.floor }) },
  {
    method: "POST",
    path: "prices/apply",
    handler: (c) =>
      pricing.applyPartnerPricing(
        c.db,
        { opKey: reqStr(c.body.opKey, "Clé d'action"), partnerId: c.partnerId, itemIds: list(c.body.itemIds), mode: c.body.mode, value: c.body.value, floor: c.body.floor },
        { role: "system", operatorId: null, stationId: null }
      ),
  },
  // ---- shipments announced by the depositor ----
  { method: "GET", path: "shipments", handler: (c) => inbound.listInboundShipments(c.db, { partnerId: c.partnerId }) },
  {
    method: "POST",
    path: "shipments",
    handler: (c) =>
      inbound.createInboundShipment(c.db, {
        partnerId: c.partnerId,
        carrier: str(c.body.carrier) ?? null,
        trackingNumber: str(c.body.trackingNumber) ?? null,
        shipDate: str(c.body.shipDate) ?? null,
        note: str(c.body.note) ?? null,
        lines: Array.isArray(c.body.lines) ? c.body.lines : [],
      }),
  },
  { method: "POST", path: "shipments/:id/cancel", handler: (c) => inbound.cancelInboundShipment(c.db, c.partnerId, c.params.id) },
  {
    // Name / size / picture of a model, from a GTIN or a few words: what the depositor picks in the announcement form.
    method: "GET",
    path: "shipments/find",
    handler: async (c) => {
      const q = (str(c.query.get("q")) ?? "").trim();
      const digits = q.replace(/\s/g, "");
      if (/^\d{8,14}$/.test(digits)) {
        const r = await items.resolveGtin(c.db, digits);
        if (r.status === "ITEM") return [{ gtin: digits, itemId: r.item.id, name: r.item.name, brand: r.item.brand, sizeLabel: r.item.sizeLabel, imageUrl: r.item.imageUrl }];
        if (r.status === "CANDIDATES") return r.candidates.slice(0, 5).map((x) => ({ gtin: x.gtin, itemId: null, name: x.name, brand: x.brand, sizeLabel: x.sizeLabel, imageUrl: x.imageUrl }));
        if (r.status === "AMBIGUOUS_ITEMS") return r.items.slice(0, 5).map((i) => ({ gtin: digits, itemId: i.id, name: i.name, brand: i.brand, sizeLabel: i.sizeLabel, imageUrl: i.imageUrl }));
        return [];
      }
      const found = await items.searchCatalog(c.db, q, 12);
      return found.map((x) => ({ gtin: x.gtin, itemId: null, name: x.name, brand: x.brand, sizeLabel: x.sizeLabel, imageUrl: x.imageUrl }));
    },
  },
  { method: "GET", path: "requests", handler: (c) => pricing.listPartnerRequests(c.db, { partnerId: c.partnerId, status: str(c.query.get("status")) as any, limit: int(c.query.get("limit")) }) },
  {
    method: "POST",
    path: "requests",
    handler: async (c) => {
      const unitId = str(c.body.unitId) ?? null;
      // Ownership check before anything is stored: a foreign unit is "not found".
      if (unitId) await partnerView.getPartnerUnit(c.db, c.partnerId, unitId);
      return pricing.createPartnerRequest(c.db, {
        partnerId: c.partnerId,
        unitId,
        type: (pricing.PARTNER_REQUEST_TYPES.includes(String(c.body.type) as any) ? c.body.type : "OTHER") as any,
        message: reqStr(c.body.message, "Message"),
        requestedPublicPrice: str(c.body.requestedPublicPrice) ?? null,
      });
    },
  },
];

const compiled = compileRoutes(routes);

/** Entry point of `app/api/partners/warehouse/[...path]/route.ts`. */
export async function handlePartnerRequest(req: NextRequest, segments: string[]): Promise<NextResponse> {
  const label = `partner ${req.method} /${segments.join("/")}`;
  try {
    if (!isWarehouseModuleEnabled()) return moduleDisabledResponse();
    const session = await getPartnerSession(req);
    if (!session) throw new WarehouseError("UNAUTHORIZED", "Connexion requise.", 401);
    if (!isPartnerAllowedForWarehouse(session.partnerKey)) return moduleDisabledResponse();
    const matched = matchRoute(compiled, req.method, segments);
    if (!matched) throw new WarehouseError("NOT_FOUND", "Route inconnue.", 404);
    const db = await getWarehouseDb();
    // The session must still point at an active partner (a deactivated partner loses access).
    const partner = await db.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Partner" WHERE "id" = ${session.partnerId} AND "active" = true`;
    if (!partner[0]) throw new WarehouseError("UNAUTHORIZED", "Connexion requise.", 401);
    let body: Record<string, any> = {};
    if (req.method !== "GET") {
      try {
        const parsed = JSON.parse((await req.text()) || "{}");
        body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
      } catch {
        throw new WarehouseError("INVALID_INPUT", "Corps de requête JSON invalide.", 400);
      }
    }
    const result = await matched.route.handler({ db, partnerId: partner[0].id, params: matched.params, query: req.nextUrl.searchParams, body });
    if (result instanceof NextResponse) return result;
    return ok(result);
  } catch (err) {
    return fail(err, label);
  }
}
