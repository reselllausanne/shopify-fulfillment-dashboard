import { LOCATIONS } from "@/shopify/inventory/locationConfig";
import { BUSSIGNY_LOCATION_NAME_MATCH } from "@/shopify/orders/physicalFulfillmentLocations";

/** Galaxus stock CSV country. Account warehouse address is Switzerland. */
export const GALAXUS_WAREHOUSE_COUNTRY = "Switzerland";

/** ISO country for the Bussigny route. Stage 1 stock spec wants a 2-letter code. */
export const GALAXUS_WAREHOUSE_COUNTRY_CH = "CH";

/**
 * Partner Portal shipping route for Bussigny (1030) on-hand stock.
 * Delivery time on that route is 2 working days (~48h).
 */
export const GALAXUS_DELIVERY_ROUTE_48H = "7609999696817";

/**
 * Off until every Bussigny pair has been rescanned. While false, no offer is
 * placed on the 2-day route. Bussigny qty is still published; the promise is
 * the slow default route. Flip to true to publish 7609999696817 again.
 */
export const GALAXUS_48H_ROUTE_ENABLED = false;

/**
 * GTINs allowed on the 48h route even while the global switch is off. These
 * pairs are counted and owned in Bussigny (user, 2026-12-01): Arc'teryx Bird Head
 * beanies, Nike Tech grey windrunner + joggers, Crocs McQueen 37-38 / 38-39,
 * Nike Pro Hyperwarm Hood Black/White, Nike Varsity Elite 32L HM9965-010.
 * Leading zeros are ignored.
 */
export const GALAXUS_48H_ROUTE_GTIN_ALLOWLIST: ReadonlySet<string> = new Set([
  "623555527589", // Arc'teryx Bird Head Eden/Black
  "623555572947", // Arc'teryx Bird Head Arctic Silk/Rune
  "196607413241", // Nike Tech windrunner S
  "196607413258", // Nike Tech windrunner M
  "196607413265", // Nike Tech windrunner L
  "196607415061", // Nike Tech joggers S
  "196607415078", // Nike Tech joggers M
  "196607415085", // Nike Tech joggers L
  "191448430914", // Crocs McQueen 37-38
  "191448430921", // Crocs McQueen 38-39
  "887791072221", // Nike Pro Hyperwarm Hood Black/White
  "198480965312", // Nike Varsity Elite 32L HM9965-010
  "19649518050", // NeeDoh Teenie Funky Pups Set of 3 (stock propre Bussigny)
  "19649507689", // NeeDoh Nice Ice Baby Set of 4 (dépôt XNT, Bussigny)
]);

function normalizeGtin(gtin: string | null | undefined): string {
  return String(gtin ?? "").trim().replace(/^0+/, "");
}

export function isGalaxus48hRouteGtin(gtin: string | null | undefined): boolean {
  const g = normalizeGtin(gtin);
  return g.length > 0 && GALAXUS_48H_ROUTE_GTIN_ALLOWLIST.has(g);
}

/**
 * Route id for every offer that is not Bussigny on-hand stock. Empty = the
 * default route in the Partner Portal (it has no id; it already holds all
 * offers we have ever sent without a route id). If the portal route gets an id,
 * put it here and every non-Bussigny offer follows.
 */
export const GALAXUS_DEFAULT_DELIVERY_ROUTE_ID = "";

/** Price file column carrying the route per ProviderKey. */
export const GALAXUS_OFFER_ROUTE_HEADER = "DeliveryRouteId";

/**
 * `scannedInWarehouse`: the quantity comes from pairs labelled and counted in the warehouse module
 * (lib/warehouseChannelStock, switch WAREHOUSE_GALAXUS_MIRROR). Those are exactly the "rescanned" pairs the
 * global switch above waits for, so they take the 2-day route without it.
 */
export type Galaxus48hRouteOptions = { scannedInWarehouse?: boolean };

/**
 * Route id for one offer row. Same Bussigny qty source as the stock file, so
 * price and stock files always agree on the route of a ProviderKey.
 */
export function galaxusDeliveryRouteIdForBussignyQty(
  bussignyQty: number,
  gtin?: string | null,
  opts?: Galaxus48hRouteOptions
): string {
  if (!GALAXUS_48H_ROUTE_ENABLED && !isGalaxus48hRouteGtin(gtin) && opts?.scannedInWarehouse !== true) {
    return GALAXUS_DEFAULT_DELIVERY_ROUTE_ID;
  }
  const qty = Math.floor(Number(bussignyQty));
  return Number.isFinite(qty) && qty > 0
    ? GALAXUS_DELIVERY_ROUTE_48H
    : GALAXUS_DEFAULT_DELIVERY_ROUTE_ID;
}

export function bussignyWarehouseLocationId(): string {
  return (
    LOCATIONS.find((location) => location.name === "Warehouse Bussigny")?.id ??
    "gid://shopify/Location/111267971458"
  );
}

export function isGalaxus48hShipLocation(
  input: { locationId?: string | null; locationName?: string | null } | null | undefined
): boolean {
  if (!input) return false;
  const id = String(input.locationId ?? "").trim();
  if (id && id === bussignyWarehouseLocationId()) return true;
  return BUSSIGNY_LOCATION_NAME_MATCH.test(String(input.locationName ?? ""));
}

/**
 * One ProviderKey = one Galaxus offer. Bussigny qty > 0 publishes that qty only
 * on the 48h route. Dropship depth comes back on the next feed once 1030 hits 0.
 */
export function galaxusStockWarehouseFields(
  bussignyQty: number,
  gtin?: string | null,
  opts?: Galaxus48hRouteOptions
): {
  warehouseCountry: string;
  warehouseId: string;
  deliveryRouteId: string;
  ship48h: boolean;
  quantity: number | null;
} {
  const qty = Math.floor(Number(bussignyQty));
  const ship48h = Number.isFinite(qty) && qty > 0;
  return {
    warehouseCountry: ship48h ? GALAXUS_WAREHOUSE_COUNTRY_CH : GALAXUS_WAREHOUSE_COUNTRY,
    // WarehouseId is a GLN/postcode per the wiki. Both routes share one warehouse, so blank.
    warehouseId: "",
    deliveryRouteId: galaxusDeliveryRouteIdForBussignyQty(qty, gtin, opts),
    ship48h,
    quantity: ship48h ? qty : null,
  };
}
