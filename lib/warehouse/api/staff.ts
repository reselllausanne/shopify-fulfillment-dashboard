import { Prisma } from "@prisma/client";
import * as batches from "../batches";
import * as boxRules from "../boxRules";
import * as cases from "../cases";
import * as heal from "../heal";
import * as inbound from "../inbound";
import { isSalesLinkEnabled, isWarehouseWritesEnabled, warehouseFlagsSnapshot } from "../config";
import { WarehouseError, invalid } from "../errors";
import * as exceptions from "../exceptions";
import * as imports from "../imports";
import * as items from "../items";
import * as gtinSecondOpinion from "../gtinSecondOpinion";
import * as journal from "../journal";
import { LABEL_PROFILES, renderLabelSvg, renderLabelsPdf, type LabelPayload } from "../labels";
import * as locations from "../locations";
import { getOperationResult } from "../operations";
import * as operators from "../operators";
import { getOverview, getStockReconciliation } from "../overview";
import * as pricing from "../pricing";
import * as printing from "../printing";
import * as putaway from "../putaway";
import * as receptionDesk from "../receptionDesk";
import * as saleLines from "../saleLines";
import * as ownPrices from "../ownPrices";
import * as returnIntake from "../returnIntake";
import * as sales from "../sales";
import { departure } from "../departureHook";
import { getShippingBoardSince, releaseCancelledHold, reserveForShipping, scanForShipping, searchShipping } from "../shipping";
import { getShopStockGaps, toStockScope } from "../shopStock";
import { surplusLookup } from "../surplus";
import * as transfers from "../transfers";
import * as units from "../units";
import { returnDeskSeen } from "../returnDesk";
import { openReturnTask } from "../returnHook";
import {
  bool,
  compileRoutes,
  fileResponse,
  int,
  list,
  reqInt,
  reqStr,
  resetOperatorCache,
  signOperatorToken,
  str,
  type StaffCall,
  type StaffRoute,
} from "./http";

/**
 * Staff API of the warehouse module — one table, one line per route.
 * Paths are relative to `/api/warehouse`. See docs/warehouse/CONTRACTS.md.
 *
 *  admin    : configuration and sensitive corrections (role admin only)
 *  operator : physical gesture; needs a named operator once operators exist
 *  station  : called by the print agent with the station credential
 */

// The station of a gesture is the one this browser is paired with; a request may also name another desk
// (printing a batch of level labels for a desk from the office). One staff level: logistics too.
const stationIdOf = (c: StaffCall): string | null => c.station?.id ?? str(c.body.stationId) ?? null;

const labelFile = (payloads: { payload: LabelPayload; widthMm: number; heightMm: number }[], format: string | undefined, name: string) => {
  if (payloads.length === 0) throw invalid("Aucune étiquette à produire.");
  if (format === "svg") {
    const l = payloads[0];
    return fileResponse(renderLabelSvg(l.payload, l.widthMm, l.heightMm), "image/svg+xml");
  }
  const pdf = renderLabelsPdf(payloads);
  const res = fileResponse(pdf, "application/pdf");
  res.headers.set("Content-Disposition", `inline; filename="${name}.pdf"`);
  return res;
};

/** Body of a box rule; only the keys present are changed (PATCH), `null` clears a criterion. */
function ruleBody(c: StaffCall) {
  const b = c.body;
  const has = (k: string) => Object.prototype.hasOwnProperty.call(b, k);
  const numOrNull = (v: unknown) => (v === null || v === "" || v === undefined ? null : Number(String(v).replace(",", ".")));
  const out: Record<string, unknown> = {};
  if (has("siteId")) out.siteId = str(b.siteId) ?? null;
  if (has("priority")) out.priority = Number(b.priority);
  if (has("label")) out.label = str(b.label) ?? null;
  if (has("brandContains")) out.brandContains = str(b.brandContains) ?? null;
  if (has("nameContains")) out.nameContains = str(b.nameContains) ?? null;
  if (has("sizeEuMin")) out.sizeEuMin = numOrNull(b.sizeEuMin);
  if (has("sizeEuMax")) out.sizeEuMax = numOrNull(b.sizeEuMax);
  if (has("sizeTokens")) out.sizeTokens = str(b.sizeTokens) ?? null;
  if (has("profile")) out.profile = str(b.profile);
  if (has("active")) out.active = bool(b.active);
  return out as import("../boxRules").RuleInput;
}

async function listWarehousePartners(c: StaffCall) {
  return c.db.$queryRaw<any[]>(Prisma.sql`
    SELECT p."id", p."key", p."name", p."active",
           coalesce(u."held", 0)::int AS "unitsHeld",
           coalesce(u."priced", 0)::int AS "unitsPriced",
           coalesce(u."proposed", 0)::int AS "pricesToValidate",
           coalesce(r."open", 0)::int AS "openRequests",
           a."id" AS "agreementId", a."version" AS "agreementVersion", a."saleAllowed", a."pricingMode", a."pricingFactor",
           a."pricingBasisIs", a."commissionRate", a."fixedFee", a."currency", a."channels",
           dc."code" AS "depositorCode"
    FROM "Partner" p
    LEFT JOIN "WarehouseDepositorCode" dc ON dc."partnerId" = p."id"
    LEFT JOIN LATERAL (
      SELECT count(*) FILTER (WHERE wu."presence" <> 'OUT') AS "held",
             count(*) FILTER (WHERE wu."presence" <> 'OUT' AND EXISTS (
               SELECT 1 FROM "WarehouseUnitPrice" pr WHERE pr."unitId" = wu."id" AND pr."status" = 'VALIDATED')) AS "priced",
             count(*) FILTER (WHERE wu."presence" <> 'OUT' AND EXISTS (
               SELECT 1 FROM "WarehouseUnitPrice" pr WHERE pr."unitId" = wu."id" AND pr."status" = 'PROPOSED')) AS "proposed"
      FROM "WarehouseUnit" wu WHERE wu."ownerPartnerId" = p."id" AND wu."ownerKind" = 'PARTNER'
    ) u ON true
    LEFT JOIN LATERAL (
      SELECT count(*) AS "open" FROM "WarehousePartnerRequest" pr WHERE pr."partnerId" = p."id" AND pr."status" = 'OPEN'
    ) r ON true
    LEFT JOIN "WarehouseDepositAgreement" a ON a."partnerId" = p."id" AND a."status" = 'ACTIVE'
    ORDER BY coalesce(u."held", 0) DESC, p."name"`);
}

const routes: StaffRoute[] = [
  // ---- context ----
  {
    method: "GET",
    path: "config",
    handler: async (c) => ({
      role: c.role,
      flags: warehouseFlagsSnapshot(),
      sites: await locations.listSites(c.db),
      operators: await operators.listOperators(c.db, { activeOnly: true }),
      operatorId: c.ctx.operatorId ?? null,
      station: c.station,
      // Kinds this browser's station prints by itself (a route to an active printer): the packing screen then sends
      // shipping labels and delivery notes to the queue instead of opening them.
      stationPrintKinds: c.station
        ? (await printing.getStation(c.db, c.station.id)).routes.filter((r) => r.printerStatus === "ACTIVE").map((r) => r.labelKind)
        : [],
      labelProfiles: LABEL_PROFILES,
    }),
  },
  {
    method: "POST",
    path: "print/file",
    handler: (c) =>
      printing.enqueueFilePrint(
        c.db,
        {
          opKey: reqStr(c.body.opKey, "opKey"),
          stationId: c.station?.id ?? null,
          kind: reqStr(c.body.kind, "Type") as "SHIPPING" | "DOCUMENT",
          title: str(c.body.title) ?? "",
          pdfBase64: reqStr(c.body.pdfBase64, "Document"),
          objectId: str(c.body.objectId) ?? "",
        },
        c.ctx
      ),
  },
  {
    method: "GET",
    path: "overview",
    handler: async (c) => {
      // C10: a claimed job whose station went silent must surface even when no print agent is open.
      await sweepStalePrints(c.db);
      return getOverview(c.db, reqStr(c.query.get("site"), "Site"));
    },
  },
  { method: "GET", path: "reconciliation", handler: (c) => getStockReconciliation(c.db, str(c.query.get("siteId"))) },
  // Read only: sellable pairs on the shelves against the physical stock the shop shows (lib/warehouse/shopStock.ts).
  { method: "GET", path: "shipping/board", handler: (c) => getShippingBoardSince(c.db, { fresh: c.query.get("fresh") === "1", since: c.query.get("v") }) },
  { method: "GET", path: "shipping/scan", handler: (c) => scanForShipping(c.db, c.query.get("code") ?? "", { shared: true }) },
  { method: "GET", path: "shipping/search", handler: (c) => searchShipping(c.query.get("q") ?? "") },
  // The order book's side of the surplus verdict (lib/warehouse/surplus.ts): every unit the code ever named, and the
  // catalogue barcode of a StockX SKU + size when the parcel carries none.
  { method: "GET", path: "shipping/surplus", handler: (c) => surplusLookup({ code: c.query.get("code") ?? "", sku: str(c.query.get("sku")), size: str(c.query.get("size")) }) },
  // ---- reception desk ----
  { method: "GET", path: "reception/today", handler: (c) => receptionDesk.listReceivedToday(c.db, reqStr(c.query.get("siteId"), "Site")) },
  {
    method: "POST",
    path: "reception/receive",
    operator: true,
    handler: (c) =>
      afterIssue(
        c,
        receptionDesk.deskReceive(
          c.db,
          {
            opKey: reqStr(c.body.opKey, "opKey"),
            siteId: reqStr(c.body.siteId, "Site"),
            itemId: reqStr(c.body.itemId, "Variante"),
            ownerKind: c.body.ownerKind === "PARTNER" ? "PARTNER" : "OWN",
            ownerPartnerId: str(c.body.ownerPartnerId) ?? null,
            grade: reqStr(c.body.grade, "Grade") as receptionDesk.DeskGrade,
            boxCondition: (str(c.body.boxCondition) as any) ?? null,
            note: str(c.body.note) ?? null,
            boxProfile: str(c.body.boxProfile) ?? null,
            print: c.body.print === undefined ? true : bool(c.body.print),
          },
          c.ctx
        )
      ),
  },
  // The door: what left today and what is still here (lib/warehouse/departure.ts).
  { method: "GET", path: "shipping/depart", handler: () => departure.board() },
  { method: "POST", path: "shipping/depart", operator: true, handler: (c) => departure.scan(c.db, { code: reqStr(c.body.code, "Code") }, c.ctx) },
  {
    method: "POST",
    path: "shipping/reserve",
    operator: true,
    handler: (c) =>
      reserveForShipping(
        c.db,
        { opKey: reqStr(c.body.opKey, "opKey"), unitId: reqStr(c.body.unitId, "Paire"), channel: reqStr(c.body.channel, "Canal"), lineRef: reqStr(c.body.lineRef, "Ligne de commande") },
        c.ctx
      ),
  },
  {
    method: "POST",
    path: "shipping/release-cancelled",
    operator: true,
    handler: (c) => releaseCancelledHold(c.db, { opKey: reqStr(c.body.opKey, "opKey"), unitId: reqStr(c.body.unitId, "Paire") }, c.ctx),
  },
  { method: "GET", path: "shop-stock/gaps", handler: (c) => getShopStockGaps(c.db, { scope: toStockScope(c.query.get("scope")), location: str(c.query.get("location")) }) },
  { method: "GET", path: "operations/:opKey", handler: (c) => getOperationResult(c.db, c.params.opKey) },
  { method: "GET", path: "scan", handler: (c) => units.resolveScan(c.db, c.query.get("code") ?? "") },

  // ---- sites ----
  { method: "GET", path: "sites", handler: (c) => locations.listSites(c.db, { includeRetired: bool(c.query.get("all")) }) },
  {
    method: "POST",
    path: "sites",
    handler: (c) =>
      locations.createSite(c.db, {
        code: reqStr(c.body.code, "Code du site"),
        name: reqStr(c.body.name, "Nom du site"),
        countryCode: reqStr(c.body.countryCode, "Pays"),
        timezone: str(c.body.timezone),
        isTest: bool(c.body.isTest),
      }),
  },
  { method: "POST", path: "sites/:id/status", handler: (c) => locations.setSiteStatus(c.db, c.params.id, c.body.status === "RETIRED" ? "RETIRED" : "ACTIVE") },

  // ---- locations ----
  {
    method: "GET",
    path: "locations",
    handler: (c) =>
      locations.listLocations(c.db, {
        siteId: reqStr(c.query.get("siteId"), "Site"),
        kinds: list(c.query.get("kinds")) as any,
        holdsUnits: c.query.has("holdsUnits") ? bool(c.query.get("holdsUnits")) : undefined,
        status: str(c.query.get("status")) as any,
        hideRetired: bool(c.query.get("hideRetired")),
        sector: str(c.query.get("sector")),
        rowNo: int(c.query.get("rowNo")),
        rackNo: int(c.query.get("rackNo")),
        search: str(c.query.get("search")),
        onlyFree: bool(c.query.get("onlyFree")),
        limit: int(c.query.get("limit")),
        cursor: str(c.query.get("cursor")) ?? null,
      }),
  },
  { method: "GET", path: "locations/structure", handler: (c) => locations.getSiteStructure(c.db, reqStr(c.query.get("siteId"), "Site")) },
  {
    method: "GET",
    path: "locations/labels",
    handler: async (c) => {
      const ids = list(c.query.get("ids")) ?? [];
      if (ids.length > 500) throw invalid("500 étiquettes au maximum par fichier.");
      const payloads = [];
      for (const id of ids) {
        const { siteId: _siteId, ...payload } = await printing.buildLocationLabelPayload(c.db, id);
        payloads.push({ payload: payload as LabelPayload, widthMm: LABEL_PROFILES.LOCATION.widthMm, heightMm: LABEL_PROFILES.LOCATION.heightMm });
      }
      return labelFile(payloads, str(c.query.get("format")), "etiquettes-emplacements");
    },
  },
  {
    method: "GET",
    path: "locations/:id",
    handler: async (c) => {
      const location = await locations.getLocation(c.db, c.params.id);
      const inside = await units.listUnits(c.db, { locationId: location.id, presence: "PRESENT", limit: 200 });
      return { location, units: inside.items, hasMore: Boolean(inside.nextCursor) };
    },
  },
  {
    method: "POST",
    path: "locations/generate",
    handler: (c) =>
      locations.generateRacks(c.db, {
        siteId: reqStr(c.body.siteId, "Site"),
        sector: reqStr(c.body.sector, "Secteur"),
        rowFrom: reqInt(c.body.rowFrom, "Première rangée"),
        rowTo: reqInt(c.body.rowTo, "Dernière rangée"),
        racksPerRow: reqInt(c.body.racksPerRow, "Racks par rangée"),
        levelsPerRack: reqInt(c.body.levelsPerRack, "Niveaux par rack"),
        capacityPerLevel: c.body.capacityPerLevel === null || c.body.capacityPerLevel === undefined || c.body.capacityPerLevel === "" ? null : reqInt(c.body.capacityPerLevel, "Paires par niveau"),
        sizeProfile: str(c.body.sizeProfile),
        productFamily: str(c.body.productFamily),
        serpentine: c.body.serpentine === undefined ? undefined : bool(c.body.serpentine),
        sectorIndex: int(c.body.sectorIndex),
      }),
  },
  {
    method: "POST",
    path: "locations/retire",
    handler: (c) => locations.retireLevels(c.db, { ids: list(c.body.ids) ?? [], reason: reqStr(c.body.reason, "Motif") }, c.ctx),
  },
  {
    method: "POST",
    path: "locations/delete-rack",
    handler: (c) =>
      locations.deleteEmptyRack(c.db, {
        siteId: reqStr(c.body.siteId, "Site"),
        sector: reqStr(c.body.sector, "Secteur"),
        rowNo: reqInt(c.body.rowNo, "Rangée"),
        rackNo: reqInt(c.body.rackNo, "Rack"),
      }),
  },
  {
    method: "POST",
    path: "locations/level",
    handler: (c) =>
      locations.createLevel(c.db, {
        siteId: reqStr(c.body.siteId, "Site"),
        sector: reqStr(c.body.sector, "Secteur"),
        rowNo: reqInt(c.body.rowNo, "Rangée"),
        rackNo: reqInt(c.body.rackNo, "Rack"),
        levelNo: reqInt(c.body.levelNo, "Niveau"),
        capacity: reqInt(c.body.capacity, "Capacité"),
        sizeProfile: str(c.body.sizeProfile),
      }),
  },
  {
    method: "POST",
    path: "locations/special",
    handler: (c) =>
      locations.createSpecialLocation(c.db, {
        siteId: reqStr(c.body.siteId, "Site"),
        kind: reqStr(c.body.kind, "Type") as any,
        number: int(c.body.number),
        capacity: c.body.capacity === null ? null : int(c.body.capacity),
        label: str(c.body.label),
      }),
  },
  {
    method: "POST",
    path: "locations/capacity",
    handler: (c) => locations.setLevelsCapacity(c.db, { ids: list(c.body.ids) ?? [], capacity: c.body.capacity === null ? null : reqInt(c.body.capacity, "Capacité") }),
  },
  {
    method: "POST",
    path: "locations/full",
    operator: true,
    handler: (c) => putaway.setLevelFull(c.db, { opKey: reqStr(c.body.opKey, "opKey"), locationIds: list(c.body.ids) ?? [], full: c.body.full === undefined ? true : bool(c.body.full), reason: str(c.body.reason) ?? null }, c.ctx),
  },
  {
    method: "POST",
    path: "locations/reconcile",
    // W-50: counters AND putaway tasks / boxes left on a cart (same shape as before, plus `taskIssues`).
    handler: async (c) => {
      const r = await heal.healSite(c.db, { siteId: reqStr(c.body.siteId, "Site"), fix: bool(c.body.fix), propose: false }, c.ctx);
      return { ...r.counters, taskIssues: r.issues, taskIssuesByType: r.byType, tasksFixed: r.fixed };
    },
  },
  {
    method: "POST",
    path: "locations/format",
    handler: (c) => locations.setLevelsProfile(c.db, { ids: list(c.body.ids) ?? [], sizeProfile: reqStr(c.body.sizeProfile, "Format") }),
  },
  {
    method: "POST",
    path: "locations/family",
    handler: (c) => locations.setLevelsFamily(c.db, { ids: list(c.body.ids) ?? [], productFamily: reqStr(c.body.productFamily, "Type de rack") }),
  },
  {
    method: "POST",
    path: "items/:id/family",
    operator: true,
    handler: (c) => items.setItemFamily(c.db, c.params.id, str(c.body.productFamily) ?? null),
  },
  // ---- box formats (W-50) ----
  { method: "GET", path: "box-rules", handler: (c) => boxRules.listBoxRules(c.db, { siteId: str(c.query.get("siteId")) ?? null }) },
  {
    method: "GET",
    path: "box-rules/resolve",
    handler: (c) =>
      boxRules.suggestBoxProfile(c.db, {
        siteId: str(c.query.get("siteId")) ?? null,
        itemId: str(c.query.get("itemId")) ?? null,
        facts: {
          brand: str(c.query.get("brand")) ?? null,
          name: str(c.query.get("name")) ?? null,
          styleCode: str(c.query.get("styleCode")) ?? null,
          colorway: str(c.query.get("colorway")) ?? null,
          sizeSystem: str(c.query.get("sizeSystem")) ?? null,
          sizeLabel: str(c.query.get("sizeLabel")) ?? null,
          sizeEu: str(c.query.get("sizeEu")) ?? null,
          sizeUs: str(c.query.get("sizeUs")) ?? null,
        },
      }),
  },
  {
    method: "POST",
    path: "box-rules",
    handler: (c) => boxRules.createBoxRule(c.db, ruleBody(c)),
  },
  { method: "POST", path: "box-rules/defaults", handler: (c) => boxRules.restoreDefaultBoxRules(c.db) },
  { method: "POST", path: "box-rules/reapply", handler: (c) => boxRules.reapplyBoxRules(c.db, { siteId: reqStr(c.body.siteId, "Site") }) },
  { method: "PATCH", path: "box-rules/:id", handler: (c) => boxRules.updateBoxRule(c.db, c.params.id, ruleBody(c)) },
  { method: "POST", path: "box-rules/:id/delete", handler: (c) => boxRules.deleteBoxRule(c.db, c.params.id) },
  { method: "GET", path: "putaway/backlog", handler: (c) => boxRules.getPutawayBacklog(c.db, reqStr(c.query.get("siteId"), "Site")) },
  {
    method: "POST",
    path: "putaway/heal",
    operator: true,
    handler: (c) => heal.healSite(c.db, { siteId: reqStr(c.body.siteId, "Site"), fix: true }, c.ctx),
  },
  {
    method: "POST",
    path: "locations/print-labels",
    handler: (c) =>
      printing.enqueueLocationLabels(c.db, { opKey: reqStr(c.body.opKey, "opKey"), stationId: stationIdOf(c), locationIds: list(c.body.locationIds) ?? [] }, c.ctx),
  },
  {
    method: "PATCH",
    path: "locations/:id",
    handler: (c) =>
      locations.updateLocation(c.db, c.params.id, {
        capacity: c.body.capacity === null ? null : int(c.body.capacity),
        sizeProfile: str(c.body.sizeProfile),
        walkSequence: int(c.body.walkSequence),
        shortCode: str(c.body.shortCode),
      }),
  },
  {
    method: "POST",
    path: "locations/:id/rename",
    handler: (c) => locations.renameLocation(c.db, c.params.id, { newCode: reqStr(c.body.newCode, "Nouveau code"), newShortCode: str(c.body.newShortCode) }),
  },
  {
    method: "POST",
    path: "locations/:id/status",
    operator: true,
    handler: (c) => {
      const status = reqStr(c.body.status, "Statut");
      // Blocking, unblocking and retiring are floor gestures (one staff level); retiring cannot be undone.
      return locations.setLocationStatus(c.db, c.params.id, { status: status as any, reason: str(c.body.reason) }, c.ctx);
    },
  },

  // ---- catalog / items ----
  { method: "GET", path: "items/search", handler: (c) => items.searchItems(c.db, c.query.get("q") ?? "", int(c.query.get("limit")) ?? 25) },
  { method: "GET", path: "items/catalog", handler: (c) => items.searchCatalog(c.db, c.query.get("q") ?? "", int(c.query.get("limit")) ?? 80) },
  {
    // Second opinion (Google) on a barcode the catalogue names: read-only, asked by the scan screen in the background.
    method: "GET",
    path: "items/gtin-check",
    handler: (c) =>
      gtinSecondOpinion.secondOpinion(c.query.get("gtin") ?? "", {
        name: c.query.get("name") ?? "",
        styleCode: c.query.get("style"),
        brand: c.query.get("brand"),
      }),
  },
  {
    method: "POST",
    path: "items/:id/remember-gtin",
    operator: true,
    handler: (c) => items.rememberScannedGtin(c.db, { itemId: c.params.id, gtin: reqStr(c.body.gtin, "GTIN") }),
  },
  { method: "GET", path: "items/gtin", handler: (c) => items.resolveGtin(c.db, c.query.get("gtin") ?? "") },
  { method: "GET", path: "items/:id/gtins", handler: (c) => items.listItemGtins(c.db, c.params.id) },
  { method: "GET", path: "items/:id", handler: (c) => items.getItem(c.db, c.params.id) },
  {
    method: "POST",
    path: "items",
    operator: true,
    handler: (c) =>
      items.createItem(c.db, {
        gtin: str(c.body.gtin) ?? null,
        brand: str(c.body.brand) ?? null,
        name: reqStr(c.body.name, "Nom du modèle"),
        styleCode: str(c.body.styleCode) ?? null,
        colorway: str(c.body.colorway) ?? null,
        sizeSystem: str(c.body.sizeSystem) ?? null,
        sizeLabel: str(c.body.sizeLabel) ?? null,
        sizeEu: str(c.body.sizeEu) ?? null,
        sizeUs: str(c.body.sizeUs) ?? null,
        imageUrl: str(c.body.imageUrl) ?? null,
        catalogSource: "MANUAL",
        provisional: bool(c.body.provisional),
      }, c.ctx),
  },
  {
    method: "POST",
    path: "items/from-candidate",
    operator: true,
    handler: (c) => {
      if (!c.body.candidate || typeof c.body.candidate !== "object") throw invalid("Candidat catalogue requis.");
      return items.createItemFromCandidate(c.db, c.body.candidate, str(c.body.scannedGtin) ?? null, c.ctx);
    },
  },
  {
    // A10: a provisional article (box without usable GTIN) is confirmed once identified for certain.
    method: "POST",
    path: "items/:id/confirm",
    handler: (c) =>
      items.confirmItem(
        c.db,
        {
          opKey: reqStr(c.body.opKey, "opKey"),
          itemId: c.params.id,
          gtin: str(c.body.gtin) ?? null,
          brand: str(c.body.brand) ?? null,
          name: str(c.body.name) ?? null,
          styleCode: str(c.body.styleCode) ?? null,
          colorway: str(c.body.colorway) ?? null,
          sizeLabel: str(c.body.sizeLabel) ?? null,
          sizeEu: str(c.body.sizeEu) ?? null,
          sizeUs: str(c.body.sizeUs) ?? null,
          note: reqStr(c.body.note, "Preuve d'identification"),
        },
        c.ctx
      ),
  },
  {
    method: "POST",
    path: "items/:id/gtin",
    operator: true,
    handler: (c) => items.linkItemGtin(c.db, { opKey: reqStr(c.body.opKey, "Clé d'opération"), itemId: c.params.id, gtin: reqStr(c.body.gtin, "GTIN") }, c.ctx),
  },
  {
    method: "POST",
    path: "items/:id/alias",
    handler: (c) => items.addItemAlias(c.db, { itemId: c.params.id, namespace: reqStr(c.body.namespace, "Type d'alias"), value: reqStr(c.body.value, "Valeur") }),
  },

  // ---- units ----
  {
    method: "GET",
    path: "units",
    handler: (c) => {
      const input: units.ListUnitsInput = {
        siteId: str(c.query.get("siteId")),
        ownerKind: str(c.query.get("ownerKind")) as any,
        ownerPartnerId: str(c.query.get("ownerPartnerId")),
        presence: (list(c.query.get("presence")) as any) ?? undefined,
        qcState: str(c.query.get("qcState")) as any,
        saleState: str(c.query.get("saleState")) as any,
        itemId: str(c.query.get("itemId")),
        locationId: str(c.query.get("locationId")),
        batchId: str(c.query.get("batchId")),
        search: str(c.query.get("search")),
        limit: int(c.query.get("limit")),
        cursor: str(c.query.get("cursor")) ?? null,
      };
      return c.query.get("group") === "item"
        ? units.aggregateUnitsByItem(c.db, { ...input, offset: int(c.query.get("offset")) })
        : units.listUnits(c.db, input);
    },
  },
  {
    method: "GET",
    path: "units/export",
    handler: async (c) => {
      const { csv } = await units.exportStockCsv(c.db, {
        siteId: str(c.query.get("siteId")),
        ownerKind: str(c.query.get("ownerKind")) as any,
        ownerPartnerId: str(c.query.get("ownerPartnerId")),
        presence: (list(c.query.get("presence")) as any) ?? undefined,
        qcState: str(c.query.get("qcState")) as any,
        saleState: str(c.query.get("saleState")) as any,
        itemId: str(c.query.get("itemId")),
        locationId: str(c.query.get("locationId")),
        batchId: str(c.query.get("batchId")),
        search: str(c.query.get("search")),
      });
      return fileResponse(csv, "text/csv; charset=utf-8", "stock-entrepot.csv");
    },
  },
  { method: "GET", path: "units/:id", handler: (c) => units.getUnitDetail(c.db, c.params.id) },
  {
    method: "GET",
    path: "units/:id/label",
    handler: async (c) => {
      const payload = await printing.buildPairLabelPayload(c.db, c.params.id, bool(c.query.get("reprint")));
      // The fallback PDF follows the same rule as the station queue (C01). A box label names the box, not a pair identity.
      if (payload.kind === "PAIR") await journal.assertLabelProtected(c.db, payload.code);
      return labelFile([{ payload, widthMm: LABEL_PROFILES.PAIR.widthMm, heightMm: LABEL_PROFILES.PAIR.heightMm }], str(c.query.get("format")), `etiquette-${payload.code.slice(0, 8)}`);
    },
  },
  {
    method: "POST",
    path: "units/:id/:action",
    operator: true,
    handler: async (c) => {
      const base = {
        opKey: reqStr(c.body.opKey, "opKey"),
        unitId: c.params.id,
        expectedVersion: int(c.body.expectedVersion) ?? null,
        reason: str(c.body.reason) ?? null,
        note: str(c.body.note) ?? null,
      };
      switch (c.params.action) {
        case "qc":
          return units.setUnitQcState(c.db, { ...base, qcState: reqStr(c.body.qcState, "État de contrôle") as any }, c.ctx);
        case "sale":
          return units.setUnitSaleState(c.db, { ...base, saleState: reqStr(c.body.saleState, "Droit de vente") as any }, c.ctx);
        case "condition":
          return units.setUnitCondition(
            c.db,
            { ...base, condition: str(c.body.condition) as any, boxCondition: str(c.body.boxCondition) as any, boxProfile: str(c.body.boxProfile) ?? null, conditionNote: str(c.body.conditionNote) ?? null },
            c.ctx
          );
        case "owner":
          return units.changeUnitOwner(c.db, { ...base, ownerKind: reqStr(c.body.ownerKind, "Propriétaire") as any, ownerPartnerId: str(c.body.ownerPartnerId) ?? null }, c.ctx);
        case "item":
          return units.correctUnitItem(c.db, { ...base, itemId: reqStr(c.body.itemId, "Variante") }, c.ctx);
        case "missing":
          return units.markUnitMissing(c.db, base, c.ctx);
        case "out":
          return units.markUnitOut(c.db, { ...base, outReason: reqStr(c.body.outReason, "Motif de sortie") as any }, c.ctx);
        case "void-scan":
          return batches.voidReceivedScan(c.db, base, c.ctx);
        case "relocate":
          return putaway.relocateUnit(
            c.db,
            { ...base, toLocationId: reqStr(c.body.toLocationId, "Destination"), force: bool(c.body.force), acceptProfileMismatch: bool(c.body.acceptProfileMismatch), acceptManualFull: bool(c.body.acceptManualFull), pieceOnly: bool(c.body.pieceOnly) },
            c.ctx
          );
        case "duplicate-label":
          return units.reportDuplicateLabel(c.db, { ...base, seenAtLocationId: str(c.body.seenAtLocationId) ?? null }, c.ctx);
        case "reprint":
          return printing.reprintUnitLabel(c.db, { opKey: base.opKey, unitId: base.unitId, stationId: stationIdOf(c), reason: reqStr(c.body.reason, "Motif de réimpression") }, c.ctx);
        case "confirm-label":
          return printing.confirmUnitLabelScan(c.db, { opKey: base.opKey, unitId: base.unitId }, c.ctx);
        case "external-ref":
          return units.addUnitExternalRef(c.db, { unitId: base.unitId, namespace: reqStr(c.body.namespace, "Type de référence"), value: reqStr(c.body.value, "Valeur"), note: base.note });
        default:
          throw new WarehouseError("NOT_FOUND", "Geste inconnu.", 404);
      }
    },
  },

  // ---- boxes of identical pieces (« Boîtes ») ----
  {
    method: "GET",
    path: "cases",
    handler: (c) =>
      cases.listCases(c.db, {
        siteId: str(c.query.get("siteId")) ?? null,
        search: str(c.query.get("search")) ?? null,
        status: (str(c.query.get("status")) as any) ?? null,
        limit: int(c.query.get("limit")) ?? null,
      }),
  },
  {
    method: "POST",
    path: "cases",
    operator: true,
    handler: (c) =>
      afterIssue(
        c,
        cases.createCase(
          c.db,
          {
            opKey: reqStr(c.body.opKey, "opKey"),
            siteId: reqStr(c.body.siteId, "Site"),
            itemId: reqStr(c.body.itemId, "Article"),
            locationId: reqStr(c.body.locationId, "Emplacement"),
            quantity: reqInt(c.body.quantity, "Pièces dans la boîte"),
            ownerKind: (str(c.body.ownerKind) as any) ?? null,
            ownerPartnerId: str(c.body.ownerPartnerId) ?? null,
            condition: (str(c.body.condition) as any) ?? null,
            note: str(c.body.note) ?? null,
            print: c.body.print === undefined ? true : bool(c.body.print),
            acceptManualFull: bool(c.body.acceptManualFull),
          },
          c.ctx
        )
      ),
  },
  { method: "GET", path: "cases/:code", handler: (c) => cases.getCaseDetail(c.db, c.params.code) },
  {
    method: "GET",
    path: "cases/:code/label",
    handler: async (c) => {
      const box = await cases.getCaseDetail(c.db, c.params.code);
      // A box label names the box, not a pair identity: no journal rule (its pieces are journaled one by one).
      const { siteId: _site, ...payload } = await printing.buildCaseLabelPayload(c.db, box.id, bool(c.query.get("reprint")));
      return labelFile([{ payload, widthMm: LABEL_PROFILES.PAIR.widthMm, heightMm: LABEL_PROFILES.PAIR.heightMm }], str(c.query.get("format")), `etiquette-${box.code}`);
    },
  },
  {
    method: "POST",
    path: "cases/:code/:action",
    operator: true,
    handler: async (c) => {
      const opKey = reqStr(c.body.opKey, "opKey");
      const code = c.params.code;
      const note = str(c.body.note) ?? null;
      switch (c.params.action) {
        case "add":
          return afterIssue(c, cases.addToCase(c.db, { opKey, code, quantity: reqInt(c.body.quantity, "Pièces ajoutées"), condition: (str(c.body.condition) as any) ?? null, note }, c.ctx));
        case "remove":
          return cases.removeFromCase(
            c.db,
            { opKey, code, quantity: reqInt(c.body.quantity, "Pièces retirées"), outReason: reqStr(c.body.outReason, "Motif de sortie") as any, reason: reqStr(c.body.reason, "Motif"), note },
            c.ctx
          );
        case "count":
          return afterIssue(c, cases.countCase(c.db, { opKey, code, counted: reqInt(c.body.counted, "Nombre compté"), reason: str(c.body.reason) ?? null, note }, c.ctx));
        case "move":
          return cases.moveCase(
            c.db,
            { opKey, code, toLocationId: reqStr(c.body.toLocationId, "Destination"), reason: str(c.body.reason) ?? null, acceptManualFull: bool(c.body.acceptManualFull), force: bool(c.body.force) },
            c.ctx
          );
        case "print":
          return cases.reprintCaseLabel(c.db, { opKey, code, reason: reqStr(c.body.reason, "Motif de réimpression") }, c.ctx);
        case "retire":
          return cases.retireCase(c.db, { opKey, code, reason: reqStr(c.body.reason, "Motif") }, c.ctx);
        default:
          throw new WarehouseError("NOT_FOUND", "Geste inconnu.", 404);
      }
    },
  },

  // ---- batches: receiving and stock-take ----
  {
    method: "GET",
    path: "batches",
    handler: (c) =>
      batches.listBatches(c.db, {
        siteId: str(c.query.get("siteId")),
        status: list(c.query.get("status")) as any,
        kind: str(c.query.get("kind")) as any,
        ownerPartnerId: str(c.query.get("ownerPartnerId")),
        limit: int(c.query.get("limit")),
      }),
  },
  {
    method: "POST",
    path: "batches",
    operator: true,
    handler: (c) =>
      batches.createBatch(
        c.db,
        {
          siteId: reqStr(c.body.siteId, "Site"),
          kind: reqStr(c.body.kind, "Type de lot") as any,
          flow: reqStr(c.body.flow, "Flux") as any,
          title: str(c.body.title) ?? null,
          ownerKind: reqStr(c.body.ownerKind, "Propriétaire") as any,
          ownerPartnerId: str(c.body.ownerPartnerId) ?? null,
          supplierName: str(c.body.supplierName) ?? null,
          sourceDocType: str(c.body.sourceDocType) ?? null,
          sourceDocRef: str(c.body.sourceDocRef) ?? null,
          receivingLocationId: str(c.body.receivingLocationId) ?? null,
          countedAt: str(c.body.countedAt) ?? null,
          notes: str(c.body.notes) ?? null,
        },
        c.ctx
      ),
  },
  // Shipments announced by depositors: the warehouse opens the reception from one.
  {
    method: "GET",
    path: "shipments",
    handler: (c) => inbound.listInboundShipments(c.db, { staff: true, siteId: str(c.query.get("siteId")) ?? undefined, status: (str(c.query.get("status")) as any) ?? undefined }),
  },
  { method: "POST", path: "shipments/:id/open", operator: true, handler: (c) => inbound.openInboundReception(c.db, c.params.id, c.ctx, str(c.body.receivingLocationId) ?? null) },
  { method: "GET", path: "batches/:id", handler: (c) => batches.getBatchDetail(c.db, c.params.id) },
  {
    method: "POST",
    path: "batches/:id/lines",
    operator: true,
    handler: (c) => {
      if (!Array.isArray(c.body.lines) || c.body.lines.length === 0) throw invalid("Lignes requises.");
      return batches.addBatchLines(
        c.db,
        c.params.id,
        c.body.lines.slice(0, 2000).map((l: any) => ({
          gtin: str(l?.gtin) ?? null,
          itemId: str(l?.itemId) ?? null,
          description: str(l?.description) ?? null,
          sizeLabel: str(l?.sizeLabel) ?? null,
          expectedQty: int(l?.expectedQty) ?? null,
          externalRef: str(l?.externalRef) ?? null,
        }))
      );
    },
  },
  { method: "POST", path: "batches/:id/status", operator: true, handler: (c) => batches.setBatchStatus(c.db, { batchId: c.params.id, action: reqStr(c.body.action, "Action") as any }) },
  { method: "POST", path: "batches/:id/close", operator: true, handler: (c) => batches.closeBatch(c.db, { batchId: c.params.id, reason: str(c.body.reason) ?? null }, c.ctx) },
  {
    method: "POST",
    path: "batches/:id/receive",
    operator: true,
    handler: (c) =>
      afterIssue(
        c,
        batches.receiveUnit(
          c.db,
          {
            opKey: reqStr(c.body.opKey, "opKey"),
            batchId: c.params.id,
            itemId: str(c.body.caseCode) ? str(c.body.itemId) ?? null : reqStr(c.body.itemId, "Variante"),
            lineId: str(c.body.lineId) ?? null,
            locationId: str(c.body.locationId) ?? null,
            condition: str(c.body.condition) as any,
            boxCondition: str(c.body.boxCondition) as any,
            conditionNote: str(c.body.conditionNote) ?? null,
            boxProfile: str(c.body.boxProfile) ?? null,
            hold: bool(c.body.hold),
            print: c.body.print === undefined ? true : bool(c.body.print),
            quantity: int(c.body.quantity) ?? null,
            asBox: bool(c.body.asBox),
            caseCode: str(c.body.caseCode) ?? null,
          },
          c.ctx
        )
      ),
  },
  {
    method: "POST",
    path: "batches/:id/sessions",
    operator: true,
    handler: (c) => batches.openCountSession(c.db, { batchId: c.params.id, locationId: reqStr(c.body.locationId, "Niveau"), takeOver: bool(c.body.takeOver) }, c.ctx),
  },
  { method: "GET", path: "sessions/:id", handler: (c) => batches.getCountSession(c.db, c.params.id) },
  {
    method: "POST",
    path: "sessions/:id/create-unit",
    operator: true,
    handler: (c) =>
      afterIssue(
        c,
        batches.stockTakeCreateUnit(
          c.db,
          {
            opKey: reqStr(c.body.opKey, "opKey"),
            sessionId: c.params.id,
            itemId: str(c.body.caseCode) ? str(c.body.itemId) ?? null : reqStr(c.body.itemId, "Variante"),
            condition: str(c.body.condition) as any,
            boxCondition: str(c.body.boxCondition) as any,
            conditionNote: str(c.body.conditionNote) ?? null,
            boxProfile: str(c.body.boxProfile) ?? null,
            ownerUncertain: bool(c.body.ownerUncertain),
            print: c.body.print === undefined ? true : bool(c.body.print),
            quantity: int(c.body.quantity) ?? null,
            asBox: bool(c.body.asBox),
            caseCode: str(c.body.caseCode) ?? null,
          },
          c.ctx
        )
      ),
  },
  {
    method: "POST",
    path: "sessions/:id/scan-unit",
    operator: true,
    handler: (c) =>
      batches.stockTakeScanUnit(
        c.db,
        { opKey: reqStr(c.body.opKey, "opKey"), sessionId: c.params.id, unitId: reqStr(c.body.unitId, "Paire"), confirmMove: bool(c.body.confirmMove), acknowledgeOwner: bool(c.body.acknowledgeOwner) },
        c.ctx
      ),
  },
  { method: "POST", path: "sessions/:id/close", operator: true, handler: (c) => batches.closeCountSession(c.db, { sessionId: c.params.id }, c.ctx) },
  {
    method: "POST",
    path: "sessions/:id/reprint-labels",
    operator: true,
    handler: (c) => printing.reprintSessionLabels(c.db, { opKey: reqStr(c.body.opKey, "opKey"), sessionId: c.params.id, reason: str(c.body.reason) }, c.ctx),
  },

  // ---- putaway ----
  {
    method: "GET",
    path: "putaway",
    handler: (c) =>
      putaway.listPutawayQueue(c.db, {
        siteId: reqStr(c.query.get("siteId"), "Site"),
        batchId: str(c.query.get("batchId")) ?? null,
        cartLocationId: str(c.query.get("cartLocationId")) ?? null,
        fromLocationId: str(c.query.get("fromLocationId")) ?? null,
        limit: int(c.query.get("limit")),
      }),
  },
  {
    method: "POST",
    path: "putaway/propose",
    operator: true,
    handler: (c) =>
      putaway.proposeDestinations(
        c.db,
        {
          siteId: reqStr(c.body.siteId, "Site"),
          batchId: str(c.body.batchId) ?? null,
          cartLocationId: str(c.body.cartLocationId) ?? null,
          fromLocationId: str(c.body.fromLocationId) ?? null,
          unitIds: list(c.body.unitIds),
          limit: int(c.body.limit),
        },
        c.ctx
      ),
  },
  {
    method: "POST",
    path: "putaway/confirm",
    operator: true,
    handler: (c) =>
      putaway.confirmPutaway(
        c.db,
        {
          opKey: reqStr(c.body.opKey, "opKey"),
          unitId: reqStr(c.body.unitId, "Paire"),
          locationId: reqStr(c.body.locationId, "Niveau"),
          acceptMismatch: bool(c.body.acceptMismatch),
          acceptProfileMismatch: bool(c.body.acceptProfileMismatch),
          acceptManualFull: bool(c.body.acceptManualFull),
          expectedVersion: int(c.body.expectedVersion) ?? null,
          note: str(c.body.note) ?? null,
        },
        c.ctx
      ),
  },
  {
    method: "POST",
    path: "putaway/no-room",
    operator: true,
    handler: (c) =>
      putaway.noRoomHere(
        c.db,
        { opKey: reqStr(c.body.opKey, "opKey"), unitId: reqStr(c.body.unitId, "Paire"), locationId: str(c.body.locationId) ?? null, reason: str(c.body.reason) ?? null },
        c.ctx
      ),
  },
  {
    method: "POST",
    path: "putaway/reassign",
    operator: true,
    handler: (c) =>
      putaway.reassignPutaway(c.db, { opKey: reqStr(c.body.opKey, "opKey"), unitId: reqStr(c.body.unitId, "Paire"), reason: reqStr(c.body.reason, "Motif") }, c.ctx),
  },
  {
    method: "POST",
    path: "putaway/cancel",
    operator: true,
    handler: (c) => putaway.cancelPutawayTask(c.db, { opKey: reqStr(c.body.opKey, "opKey"), unitId: reqStr(c.body.unitId, "Paire"), reason: reqStr(c.body.reason, "Motif") }, c.ctx),
  },
  {
    method: "POST",
    path: "putaway/level-full",
    operator: true,
    handler: (c) => putaway.reportLevelFull(c.db, { opKey: reqStr(c.body.opKey, "opKey"), locationId: reqStr(c.body.locationId, "Niveau"), note: str(c.body.note) ?? null }, c.ctx),
  },
  {
    method: "POST",
    path: "putaway/level-room",
    operator: true,
    handler: (c) => putaway.setLevelRoom(c.db, { opKey: reqStr(c.body.opKey, "opKey"), locationId: reqStr(c.body.locationId, "Niveau"), free: reqInt(c.body.free, "Places libres") }, c.ctx),
  },
  { method: "POST", path: "putaway/expire", handler: (c) => putaway.expireReservations(c.db, str(c.body.siteId)) },

  // ---- discrepancies ----
  {
    method: "GET",
    path: "exceptions",
    handler: (c) =>
      exceptions.listExceptions(c.db, {
        siteId: str(c.query.get("siteId")),
        status: (str(c.query.get("status")) as any) ?? "OPEN",
        type: str(c.query.get("type")) as any,
        batchId: str(c.query.get("batchId")),
        unitId: str(c.query.get("unitId")),
        limit: int(c.query.get("limit")),
        cursor: str(c.query.get("cursor")) ?? null,
      }),
  },
  {
    method: "POST",
    path: "exceptions",
    operator: true,
    handler: (c) =>
      exceptions.openException(
        c.db,
        {
          siteId: str(c.body.siteId) ?? null,
          type: reqStr(c.body.type, "Type d'écart") as any,
          unitId: str(c.body.unitId) ?? null,
          locationId: str(c.body.locationId) ?? null,
          batchId: str(c.body.batchId) ?? null,
          rawCode: str(c.body.rawCode)?.slice(0, 200) ?? null,
          details: c.body.details && typeof c.body.details === "object" ? c.body.details : null,
          opKey: str(c.body.opKey) ?? null,
        },
        c.ctx
      ),
  },
  {
    method: "POST",
    path: "exceptions/:id/resolve",
    operator: true,
    handler: (c) =>
      exceptions.resolveException(
        c.db,
        {
          id: c.params.id,
          status: c.body.status === "DISMISSED" ? "DISMISSED" : "RESOLVED",
          resolution: reqStr(c.body.resolution, "Résolution"),
          reason: reqStr(c.body.reason, "Motif"),
          proofRef: str(c.body.proofRef) ?? null,
        },
        c.ctx
      ),
  },

  // ---- stations, printers, print jobs ----
  {
    method: "GET",
    path: "stations",
    handler: async (c) => {
      const siteId = str(c.query.get("siteId"));
      await sweepStalePrints(c.db);
      const [stations, printers, journalStatus] = await Promise.all([printing.listStations(c.db, siteId), printing.listPrinters(c.db, siteId), journal.getJournalStatus(c.db)]);
      return { stations, printers, journal: journalStatus };
    },
  },
  {
    method: "POST",
    path: "stations",
    handler: (c) => printing.createStation(c.db, { siteId: reqStr(c.body.siteId, "Site"), code: str(c.body.code), name: reqStr(c.body.name, "Nom du poste") }),
  },
  {
    method: "PATCH",
    path: "stations/:id",
    handler: (c) => printing.updateStation(c.db, c.params.id, { name: str(c.body.name), status: str(c.body.status) as any }),
  },
  {
    // A desk and its printer in one gesture (creates both, routes them, optionally pairs this browser).
    method: "POST",
    path: "stations/quick-setup",
    handler: (c) => {
      const p = (c.body.printer ?? {}) as Record<string, unknown>;
      return printing.quickSetup(c.db, {
        siteId: reqStr(c.body.siteId, "Site"),
        stationName: reqStr(c.body.stationName, "Nom du poste"),
        pair: c.body.pair === undefined ? false : bool(c.body.pair),
        printer: {
          siteId: reqStr(c.body.siteId, "Site"),
          name: reqStr(p.name, "Nom de l'imprimante"),
          adapter: (str(p.adapter) as any) ?? "CUPS_LOCAL",
          systemName: str(p.systemName) ?? null,
          mediaWidthMm: Number(p.mediaWidthMm ?? 50),
          mediaHeightMm: Number(p.mediaHeightMm ?? 30),
          supportedKinds: list(p.supportedKinds),
        },
      });
    },
  },
  { method: "GET", path: "printers/cups-queues", handler: () => printing.listCupsQueueNames() },
  { method: "POST", path: "stations/:id/delete", handler: (c) => printing.removeStation(c.db, c.params.id) },
  { method: "POST", path: "printers/:id/delete", handler: (c) => printing.removePrinter(c.db, c.params.id) },
  { method: "POST", path: "stations/:id/pair", handler: (c) => printing.pairStation(c.db, c.params.id) },
  { method: "POST", path: "stations/:id/unpair", handler: (c) => printing.unpairStation(c.db, c.params.id) },
  {
    method: "POST",
    path: "stations/:id/route",
    handler: (c) =>
      printing.setStationRoute(c.db, {
        stationId: c.params.id,
        labelKind: reqStr(c.body.labelKind, "Type d'étiquette") as any,
        printerId: str(c.body.printerId) ?? null,
        fallbackPrinterId: str(c.body.fallbackPrinterId) ?? null,
      }),
  },
  {
    method: "POST",
    path: "stations/:id/test-print",
    handler: (c) => printing.enqueueTestPrint(c.db, { opKey: reqStr(c.body.opKey, "opKey"), stationId: c.params.id, printerId: reqStr(c.body.printerId, "Imprimante") }, c.ctx),
  },
  { method: "GET", path: "printers", handler: (c) => printing.listPrinters(c.db, str(c.query.get("siteId"))) },
  {
    method: "POST",
    path: "printers",
    handler: (c) =>
      printing.createPrinter(c.db, {
        siteId: reqStr(c.body.siteId, "Site"),
        name: reqStr(c.body.name, "Nom de l'imprimante"),
        adapter: (str(c.body.adapter) as any) ?? "QZ_TRAY",
        systemName: str(c.body.systemName) ?? null,
        mediaWidthMm: Number(c.body.mediaWidthMm),
        mediaHeightMm: Number(c.body.mediaHeightMm),
        dpi: int(c.body.dpi) ?? null,
        orientation: str(c.body.orientation) as any,
        marginMm: c.body.marginMm === undefined ? undefined : Number(c.body.marginMm),
        useDriverPaperSize: c.body.useDriverPaperSize === undefined ? undefined : bool(c.body.useDriverPaperSize),
        supportedKinds: list(c.body.supportedKinds),
      }),
  },
  {
    method: "PATCH",
    path: "printers/:id",
    handler: (c) => {
      const b = c.body;
      const patch: Record<string, unknown> = {};
      if (b.name !== undefined) patch.name = reqStr(b.name, "Nom");
      if (b.adapter !== undefined) patch.adapter = str(b.adapter);
      if (b.systemName !== undefined) patch.systemName = str(b.systemName) ?? null;
      if (b.mediaWidthMm !== undefined) patch.mediaWidthMm = Number(b.mediaWidthMm);
      if (b.mediaHeightMm !== undefined) patch.mediaHeightMm = Number(b.mediaHeightMm);
      if (b.dpi !== undefined) patch.dpi = int(b.dpi) ?? null;
      if (b.orientation !== undefined) patch.orientation = str(b.orientation);
      if (b.marginMm !== undefined) patch.marginMm = Number(b.marginMm);
      if (b.useDriverPaperSize !== undefined) patch.useDriverPaperSize = bool(b.useDriverPaperSize);
      if (b.supportedKinds !== undefined) patch.supportedKinds = list(b.supportedKinds) ?? [];
      if (b.status !== undefined) patch.status = str(b.status);
      return printing.updatePrinter(c.db, c.params.id, patch as any);
    },
  },
  { method: "POST", path: "printers/:id/verified", handler: (c) => printing.markPrinterVerified(c.db, c.params.id, str(c.body.note) ?? null) },
  {
    method: "GET",
    path: "print-jobs",
    handler: async (c) => {
      await sweepStalePrints(c.db);
      return printing.listPrintJobs(c.db, {
        siteId: str(c.query.get("siteId")),
        stationId: str(c.query.get("stationId")),
        status: list(c.query.get("status")) as any,
        objectId: str(c.query.get("objectId")),
        limit: int(c.query.get("limit")),
      });
    },
  },
  {
    method: "GET",
    path: "print-jobs/:id/label",
    handler: async (c) => {
      const job = await printing.getPrintJob(c.db, c.params.id);
      if (job.labelKind === "PAIR") await journal.assertLabelProtected(c.db, job.labelCode);
      return labelFile([{ payload: job.payload, widthMm: job.widthMm, heightMm: job.heightMm }], str(c.query.get("format")), `etiquette-${job.id.slice(0, 8)}`);
    },
  },
  {
    method: "POST",
    path: "print-jobs/:id/action",
    operator: true,
    handler: (c) =>
      printing.actOnPrintJob(c.db, {
        jobId: c.params.id,
        action: reqStr(c.body.action, "Action") as any,
        printerId: str(c.body.printerId) ?? null,
        stationId: str(c.body.stationId) ?? null,
      }, c.ctx),
  },

  // ---- print agent (station credential) ----
  { method: "GET", path: "agent/me", station: true, handler: async (c) => ({ station: await printing.getStation(c.db, c.station!.id) }) },
  {
    method: "POST",
    path: "agent/claim",
    station: true,
    handler: async (c) => {
      const stationId = c.station!.id;
      // `qz: false` = the agent has no QZ Tray up (and never connects to it unless it is needed).
      const qzUp = c.body.qz === undefined ? true : bool(c.body.qz);
      // Side by side, not one after the other: each database round trip costs ~160 ms from the server, and a label
      // waited for all of them. Jobs for a CUPS queue of this server print right here, whatever the browser bridge
      // is doing; the journal flush still comes before the QZ claim (a PAIR job may wait for its exported code).
      const [local, job] = await Promise.all([
        printing.runLocalPrintJobs(c.db, { stationId }, c.ctx),
        (async () => {
          await journal.flushJournalAfterIssue(c.db);
          return qzUp ? printing.claimNextPrintJob(c.db, { stationId }) : null;
        })(),
      ]);
      if (!job) return { job: null, local, qzWaiting: !qzUp && (await printing.hasQueuedJobs(c.db, { stationId, adapter: "QZ_TRAY" })) };
      const pdf = renderLabelsPdf([{ payload: job.payload, widthMm: job.widthMm, heightMm: job.heightMm }]);
      return { job: { ...job, pdfBase64: pdf.toString("base64") }, local, qzWaiting: false };
    },
  },
  {
    method: "POST",
    path: "agent/report",
    station: true,
    handler: async (c) => {
      const job = await printing.getPrintJob(c.db, reqStr(c.body.jobId, "Tâche"));
      // A station can only report on its own jobs.
      if (job.stationId !== c.station!.id) throw new WarehouseError("NOT_FOUND", "Tâche d'impression introuvable", 404);
      return printing.reportPrintJob(
        c.db,
        { jobId: job.id, claimToken: reqStr(c.body.claimToken, "Jeton"), outcome: c.body.outcome === "SENT" ? "SENT" : "FAILED", error: str(c.body.error)?.slice(0, 300) ?? null },
        c.ctx
      );
    },
  },

  // ---- operators ----
  { method: "GET", path: "operators", handler: (c) => operators.listOperators(c.db, { activeOnly: !bool(c.query.get("all")) }) },
  {
    method: "POST",
    path: "operators",
    handler: async (c) => {
      const op = await operators.createOperator(c.db, { code: str(c.body.code), name: reqStr(c.body.name, "Nom"), pin: str(c.body.pin) ?? null });
      resetOperatorCache();
      return op;
    },
  },
  {
    method: "PATCH",
    path: "operators/:id",
    handler: async (c) => {
      const patch: { name?: string; active?: boolean; pin?: string | null } = {};
      if (c.body.name !== undefined) patch.name = reqStr(c.body.name, "Nom");
      if (c.body.active !== undefined) patch.active = bool(c.body.active);
      if (c.body.pin !== undefined) patch.pin = str(c.body.pin) ?? null;
      const op = await operators.updateOperator(c.db, c.params.id, patch);
      resetOperatorCache();
      return op;
    },
  },
  {
    method: "POST",
    path: "operators/login",
    handler: async (c) => {
      const op = await operators.verifyOperator(c.db, { operatorId: reqStr(c.body.operatorId, "Opérateur"), pin: str(c.body.pin) ?? null });
      if (!op) throw new WarehouseError("UNAUTHORIZED", "Opérateur inactif ou code PIN incorrect.", 401);
      return { operator: op, token: await signOperatorToken(op) };
    },
  },

  // ---- sales: which pair leaves for which order line (lot 2, WAREHOUSE_SALES_LINK_ENABLED) ----
  { method: "GET", path: "sales/board", handler: async (c) => ({ board: await saleLines.getSaleBoard(c.db), lastSync: lastSaleSync }) },
  {
    method: "POST",
    path: "sales/sync",
    handler: async (c) => {
      // One pass at a time and not more than every 20 s: every open page asks, the answer is the same.
      if (!saleSyncRunning && (!lastSaleSync || Date.now() - Date.parse(lastSaleSync.at) > 20_000 || bool(c.body.force))) {
        saleSyncRunning = saleLines.syncSaleLines(c.db).then((r) => (lastSaleSync = r));
        try {
          await saleSyncRunning;
        } finally {
          saleSyncRunning = null;
        }
      } else if (saleSyncRunning) {
        await saleSyncRunning.catch(() => undefined);
      }
      return { board: await saleLines.getSaleBoard(c.db), lastSync: lastSaleSync };
    },
  },
  {
    method: "GET",
    path: "sales/scan",
    handler: async (c) => {
      const scan = await units.resolveScan(c.db, c.query.get("code") ?? "");
      if (scan.kind !== "UNIT") return { scan, sale: null };
      return { scan, sale: await sales.getUnitSaleContext(c.db, scan.unit.id) };
    },
  },
  {
    method: "POST",
    path: "sales/reserve",
    operator: true,
    handler: async (c) => {
      assertSalesLink();
      const line = await saleLines.getSaleLine(c.db, reqStr(c.body.channel, "Canal"), reqStr(c.body.lineRef, "Ligne de commande"));
      return sales.reserveUnitForLine(
        c.db,
        { opKey: reqStr(c.body.opKey, "opKey"), unitId: reqStr(c.body.unitId, "Paire"), channel: line.channel, orderRef: line.orderRef, lineRef: line.lineRef, allowStorageOnly: true, terms: { orderDate: line.orderDate } },
        c.ctx
      );
    },
  },
  {
    method: "POST",
    path: "sales/ship-direct",
    operator: true,
    handler: async (c) => {
      assertSalesLink();
      const line = await saleLines.getSaleLine(c.db, reqStr(c.body.channel, "Canal"), reqStr(c.body.lineRef, "Ligne de commande"));
      return sales.shipUnitForLine(
        c.db,
        { opKey: reqStr(c.body.opKey, "opKey"), unitId: reqStr(c.body.unitId, "Paire"), channel: line.channel, orderRef: line.orderRef, lineRef: line.lineRef, allowStorageOnly: true, terms: { orderDate: line.orderDate }, note: str(c.body.note) ?? null },
        c.ctx
      );
    },
  },
  {
    method: "POST",
    path: "sales/allocations/:id/:action",
    operator: true,
    handler: async (c) => {
      assertSalesLink();
      const opKey = reqStr(c.body.opKey, "opKey");
      switch (c.params.action) {
        case "release":
          return sales.releaseReservation(c.db, { opKey, allocationId: c.params.id, reason: reqStr(c.body.reason, "Motif") }, c.ctx);
        case "ship":
          return sales.shipReservation(c.db, { opKey, allocationId: c.params.id, note: str(c.body.note) ?? null }, c.ctx);
        case "cancel-shipment":
          return sales.cancelShipment(c.db, { opKey, allocationId: c.params.id, reason: reqStr(c.body.reason, "Motif"), locationId: str(c.body.locationId) ?? null }, c.ctx);
        default:
          throw new WarehouseError("NOT_FOUND", "Geste inconnu.", 404);
      }
    },
  },
  {
    method: "POST",
    path: "sales/return",
    operator: true,
    handler: async (c) => {
      assertSalesLink();
      const kind = c.body.kind === "SHIPMENT_CANCELLED" ? "SHIPMENT_CANCELLED" : "CUSTOMER_RETURN";
      const returnRef = str(c.body.returnRef) ?? null;
      const note = str(c.body.note) ?? null;
      // The desk says what it saw in the four words of the return file (ok / worn / damaged / wrong_item); the older
      // callers still send a control state.
      const seen = returnDeskSeen(str(c.body.condition) ?? null, str(c.body.qcState) ?? null, c.body.boxOk);
      const r = await sales.returnUnitToStock(
        c.db,
        {
          opKey: reqStr(c.body.opKey, "opKey"),
          unitId: reqStr(c.body.unitId, "Paire"),
          locationId: reqStr(c.body.locationId, "Emplacement"),
          kind,
          qcState: seen.qcState,
          condition: seen.condition,
          boxCondition: seen.boxCondition,
          returnRef,
          note,
        },
        c.ctx
      );
      // The scan unlocks customer service: a task says the pair is back, the person decides the refund.
      // A failure here never undoes the return itself (it comes back as `savTaskError`).
      const terms = r.sale && r.sale.terms && typeof r.sale.terms === "object" ? (r.sale.terms as Record<string, unknown>) : null;
      const soldChf = terms ? [terms.priceChf, terms.unitPriceChf, terms.price, terms.amountChf].map((v) => Number(v)).find((n) => Number.isFinite(n) && n > 0) ?? null : null;
      const opened = await openReturnTask({
        channel: r.sale?.channel ?? null,
        orderRef: r.sale?.orderRef ?? null,
        lineId: r.sale?.lineRef ?? null,
        details: {
          seenBy: "WAREHOUSE",
          productName: r.pair.name,
          sizeLabel: r.pair.sizeLabel,
          gtin: r.pair.gtin,
          returnKind: kind,
          qcState: r.qcState,
          condition: r.pair.condition,
          boxCondition: r.pair.boxCondition,
          location: r.location.code,
          returnRef,
          note,
          labelCode: r.pair.labelCode,
          warehouseUnitId: r.unitId,
          soldChf,
          ...(seen.inspection ? { inspection: { ...seen.inspection, note, by: c.ctx.operatorId ?? c.ctx.role, at: new Date().toISOString(), restocked: seen.qcState === "PASSED" } } : {}),
        },
        by: c.ctx.role,
      });
      const savTask = opened.task;
      // Back at the receiving zone and checked: its rack level is reserved now (its family, same model first), or
      // the answer says no level of its family has room (a rack has to be added).
      let placed: Awaited<ReturnType<typeof returnIntake.placeReturnedPair>> | null = null;
      if (r.putawayTaskId) {
        try {
          const u = await units.getUnitSummary(c.db, r.unitId);
          placed = await returnIntake.placeReturnedPair(c.db, { siteId: u.currentSiteId!, unitId: r.unitId, itemId: u.itemId }, c.ctx);
        } catch {
          placed = null;
        }
      }
      return { ...r, savTask, savTaskError: opened.error, place: placed?.place ?? null, noRoom: placed?.noRoom ?? null };
    },
  },
  {
    method: "POST",
    path: "sales/return-intake",
    operator: true,
    handler: async (c) => {
      const returnRef = str(c.body.returnRef) ?? null;
      const orderRef = str(c.body.orderRef) ?? null;
      const r = await returnIntake.intakeCustomerReturn(
        c.db,
        {
          opKey: reqStr(c.body.opKey, "opKey"),
          gtin: reqStr(c.body.gtin, "Code-barres"),
          name: reqStr(c.body.name, "Article"),
          brand: str(c.body.brand) ?? null,
          styleCode: str(c.body.styleCode) ?? null,
          sizeLabel: str(c.body.sizeLabel) ?? null,
          imageUrl: str(c.body.imageUrl) ?? null,
          ok: c.body.ok === true,
          orderRef,
          returnRef,
          note: str(c.body.note) ?? null,
          origin: c.body.origin === "NO_ORDER" ? "NO_ORDER" : "CUSTOMER_RETURN",
          externalRefs: Array.isArray(c.body.externalRefs)
            ? c.body.externalRefs.slice(0, 10).map((r: any) => ({ namespace: String(r?.namespace ?? ""), value: String(r?.value ?? ""), note: str(r?.note) ?? null }))
            : [],
        },
        c.ctx
      );
      // The pair now has its label and its place: the task of the return file (opened at the control) learns it.
      const opened = returnRef
        ? await openReturnTask({
            channel: str(c.body.channel) ?? null,
            orderRef,
            orderName: orderRef,
            lineId: null,
            marketplaceReturnId: returnRef,
            details: {
              seenBy: "WAREHOUSE",
              productName: r.unit.itemName,
              sizeLabel: r.unit.itemSizeLabel,
              gtin: r.unit.itemGtin,
              returnKind: "CUSTOMER_RETURN",
              qcState: r.unit.qcState,
              condition: r.unit.condition,
              boxCondition: r.unit.boxCondition,
              location: r.place?.code ?? r.receivingCode,
              returnRef,
              labelCode: r.unit.labelCode,
              warehouseUnitId: r.unit.id,
            },
            by: c.ctx.role,
          })
        : { task: null, error: null };
      return { ...r, savTask: opened.task, savTaskError: opened.error };
    },
  },
  {
    method: "POST",
    path: "sales/lines/dismiss",
    operator: true,
    handler: (c) => {
      assertSalesLink();
      return saleLines.dismissLine(c.db, { channel: reqStr(c.body.channel, "Canal"), lineRef: reqStr(c.body.lineRef, "Ligne de commande"), reason: reqStr(c.body.reason, "Motif") });
    },
  },
  {
    method: "POST",
    path: "sales/lines/restore",
    operator: true,
    handler: (c) => {
      assertSalesLink();
      return saleLines.restoreLine(c.db, { channel: reqStr(c.body.channel, "Canal"), lineRef: reqStr(c.body.lineRef, "Ligne de commande") });
    },
  },
  { method: "GET", path: "sales/recent", handler: async (c) => ({ items: await sales.listRecentSales(c.db, { limit: int(c.query.get("limit")) ?? 50, search: c.query.get("q") }) }) },
  { method: "GET", path: "sales/returns", handler: async (c) => ({ items: await sales.listRecentReturns(c.db, { limit: int(c.query.get("limit")) ?? 50 }) }) },
  { method: "GET", path: "sales/return-locations", handler: async (c) => ({ items: await sales.listReturnLocations(c.db, str(c.query.get("siteId")) ?? null) }) },

  // ---- partners, agreements, prices, requests ----
  { method: "GET", path: "partners", handler: (c) => listWarehousePartners(c) },
  { method: "GET", path: "partners/:id/agreements", handler: (c) => pricing.listAgreements(c.db, c.params.id) },
  {
    method: "POST",
    path: "partners/:id/agreements",
    handler: (c) =>
      pricing.saveAgreement(
        c.db,
        {
          partnerId: c.params.id,
          saleAllowed: bool(c.body.saleAllowed),
          channels: list(c.body.channels),
          pricingMode: str(c.body.pricingMode) as any,
          pricingFactor: c.body.pricingFactor ?? null,
          pricingBasisIs: str(c.body.pricingBasisIs) as any,
          commissionRate: c.body.commissionRate ?? null,
          fixedFee: c.body.fixedFee ?? null,
          currency: str(c.body.currency),
          notes: str(c.body.notes) ?? null,
          // Payout terms: undefined = keep the previous active version's value (pricing.saveAgreement).
          commissionMinRappen: c.body.commissionMinRappen,
          handlingFeeRappen: c.body.handlingFeeRappen,
          returnWindowDays: c.body.returnWindowDays,
          minPayoutRappen: c.body.minPayoutRappen,
          payoutFrequency: c.body.payoutFrequency,
          refundFeesOnReturn: typeof c.body.refundFeesOnReturn === "boolean" ? c.body.refundFeesOnReturn : undefined,
          priceBasis: c.body.priceBasis,
          commissionVatRateBp: c.body.commissionVatRateBp,
        },
        c.ctx
      ),
  },
  {
    method: "GET",
    path: "prices",
    handler: (c) =>
      pricing.listPartnerPrices(c.db, {
        partnerId: reqStr(c.query.get("partnerId"), "Partenaire"),
        itemId: str(c.query.get("itemId")),
        only: str(c.query.get("only")) as any,
        limit: int(c.query.get("limit")),
        cursor: str(c.query.get("cursor")) ?? null,
      }),
  },
  {
    // Our own pairs: one line per model and size, with the market and the automatic rule (admin).
    method: "GET",
    path: "own-prices",
    handler: async (c) => {
      // In the background: the list must not wait for the market to be read again. The auto-prices loop does the same
      // every 30 min and logs its errors.
      void ownPrices
        .refreshOwnAutoPrices(c.db)
        .then(() => ownPrices.priceNewOwnPairs(c.db))
        .catch(() => undefined);
      return ownPrices.listOwnPrices(c.db, {
        search: str(c.query.get("search")),
        only: str(c.query.get("only")) as any,
        limit: int(c.query.get("limit")),
        offset: int(c.query.get("offset")),
      });
    },
  },
  {
    // Sold pairs of our own stock, with the price recorded at the sale (admin).
    method: "GET",
    path: "own-sales",
    handler: (c) => ownPrices.listOwnSales(c.db, { limit: int(c.query.get("limit")), offset: int(c.query.get("offset")) }),
  },
  {
    // Fixed price, automatic rule (under the lowest price) or back to the catalogue price, for one or several models.
    method: "POST",
    path: "own-prices/apply",
    handler: (c) =>
      ownPrices.applyOwnPricing(
        c.db,
        {
          opKey: reqStr(c.body.opKey, "opKey"),
          itemIds: Array.isArray(c.body.itemIds) ? c.body.itemIds.map(String) : [],
          mode: reqStr(c.body.mode, "Méthode") as any,
          value: c.body.value ?? null,
        },
        c.ctx
      ),
  },
  {
    method: "POST",
    path: "prices/unit",
    handler: (c) =>
      pricing.setUnitPrice(
        c.db,
        {
          opKey: reqStr(c.body.opKey, "opKey"),
          unitId: reqStr(c.body.unitId, "Paire"),
          publicPrice: reqStr(c.body.publicPrice, "Prix public"),
          sellerNet: str(c.body.sellerNet) ?? null,
          currency: str(c.body.currency),
          note: str(c.body.note) ?? null,
        },
        c.ctx
      ),
  },
  {
    method: "POST",
    path: "prices/stockx-proposal",
    handler: (c) =>
      pricing.proposeStockxPrices(
        c.db,
        {
          opKey: reqStr(c.body.opKey, "opKey"),
          partnerId: reqStr(c.body.partnerId, "Partenaire"),
          itemId: reqStr(c.body.itemId, "Variante"),
          basisAmount: reqStr(c.body.basisAmount, "Prix StockX de référence"),
          basisCurrency: reqStr(c.body.basisCurrency, "Devise"),
          basisRef: reqStr(c.body.basisRef, "Référence de l'annonce"),
          basisIncludesFees: c.body.basisIncludesFees === null || c.body.basisIncludesFees === undefined ? null : bool(c.body.basisIncludesFees),
          basisObservedAt: reqStr(c.body.basisObservedAt, "Date d'observation"),
          factor: c.body.factor ?? null,
          note: str(c.body.note) ?? null,
        },
        c.ctx
      ),
  },
  {
    method: "POST",
    path: "prices/:id/decide",
    handler: (c) => pricing.decidePrice(c.db, { priceId: c.params.id, decision: c.body.decision === "REJECT" ? "REJECT" : "VALIDATE", note: str(c.body.note) ?? null }, c.ctx),
  },
  {
    method: "GET",
    path: "requests",
    handler: (c) => pricing.listPartnerRequests(c.db, { partnerId: str(c.query.get("partnerId")), status: str(c.query.get("status")) as any, limit: int(c.query.get("limit")) }),
  },
  {
    method: "POST",
    path: "requests/:id/answer",
    handler: (c) => pricing.answerPartnerRequest(c.db, { id: c.params.id, response: reqStr(c.body.response, "Réponse"), status: c.body.status === "CLOSED" ? "CLOSED" : "ANSWERED" }, c.ctx),
  },

  // ---- inter-site transfers ----
  { method: "GET", path: "transfers", handler: (c) => transfers.listTransfers(c.db, { siteId: str(c.query.get("siteId")), limit: int(c.query.get("limit")) }) },
  {
    method: "POST",
    path: "transfers",
    handler: (c) => transfers.createTransfer(c.db, { fromSiteId: reqStr(c.body.fromSiteId, "Site de départ"), toSiteId: reqStr(c.body.toSiteId, "Site d'arrivée"), note: str(c.body.note) ?? null }),
  },
  { method: "GET", path: "transfers/:id", handler: (c) => transfers.getTransfer(c.db, c.params.id) },
  {
    method: "POST",
    path: "transfers/:id/ship",
    operator: true,
    handler: (c) => transfers.shipTransferUnit(c.db, { opKey: reqStr(c.body.opKey, "opKey"), transferId: c.params.id, unitId: reqStr(c.body.unitId, "Paire") }, c.ctx),
  },
  {
    method: "POST",
    path: "transfers/receive",
    operator: true,
    handler: (c) =>
      transfers.receiveTransferUnit(
        c.db,
        { opKey: reqStr(c.body.opKey, "opKey"), unitId: reqStr(c.body.unitId, "Paire"), toLocationId: reqStr(c.body.toLocationId, "Emplacement"), acceptOtherSite: bool(c.body.acceptOtherSite) },
        c.ctx
      ),
  },
  {
    method: "POST",
    path: "transfers/missing",
    operator: true,
    handler: (c) => transfers.markTransferUnitMissing(c.db, { opKey: reqStr(c.body.opKey, "opKey"), unitId: reqStr(c.body.unitId, "Paire"), reason: reqStr(c.body.reason, "Motif") }, c.ctx),
  },

  // ---- assisted imports ----
  {
    method: "POST",
    path: "imports/preview",
    handler: (c) => {
      const kind = reqStr(c.body.kind, "Type d'import") as imports.ImportKind;
      return imports.previewImport(c.db, { kind, targetId: reqStr(c.body.targetId, "Cible"), filename: str(c.body.filename) ?? "import.csv", csv: String(c.body.csv ?? "") });
    },
  },
  { method: "GET", path: "imports/:id", handler: (c) => imports.getImport(c.db, c.params.id) },
  {
    method: "POST",
    path: "imports/:id/apply",
    handler: async (c) => {
      // Applying a file of addresses creates racks: same right as creating them by hand (staff).
      return imports.applyImport(c.db, { importId: c.params.id, maxRows: int(c.body.maxRows) });
    },
  },

  // ---- label issuance journal ----
  { method: "GET", path: "journal", handler: (c) => journal.getJournalStatus(c.db) },
  { method: "POST", path: "journal/export", handler: (c) => journal.exportLabelJournal(c.db, { limit: int(c.body.limit) }) },
  { method: "POST", path: "journal/reconcile", handler: (c) => journal.reconcileJournalFromSink(c.db, { dryRun: c.body.dryRun === undefined ? true : bool(c.body.dryRun) }) },
];

let lastSaleSync: saleLines.SyncResult | null = null;
let saleSyncRunning: Promise<saleLines.SyncResult> | null = null;

function assertSalesLink(): void {
  if (!isSalesLinkEnabled()) {
    throw new WarehouseError("MODULE_DISABLED", "Le lien ventes ↔ stock n'est pas activé (WAREHOUSE_SALES_LINK_ENABLED).", 404);
  }
}

/** Reads never fail because of this housekeeping; with writes stopped nothing is swept. */
async function sweepStalePrints(db: any): Promise<void> {
  if (!isWarehouseWritesEnabled()) return;
  await printing.sweepPrintTimeouts(db).catch(() => undefined);
}

/** A gesture that issued a pair code: push the issuance journal to its independent sink before answering. */
async function afterIssue<T>(c: { db: any }, result: Promise<T>): Promise<T> {
  const value = await result;
  await journal.flushJournalAfterIssue(c.db);
  return value;
}

export const staffRoutes = compileRoutes(routes);
