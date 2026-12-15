/**
 * Module switches (env, same convention as PARTNER_SELF_FULFILL_ENABLED / GALAXUS_*_DISABLED).
 *
 * WAREHOUSE_MODULE_ENABLED   off → nav hidden, every /api/warehouse and partner stock API answers 404.
 * WAREHOUSE_WRITES_ENABLED   off → read-only: lookups, lists and already-issued QR codes still resolve;
 *                            every mutation is refused (stop switch that keeps verified data readable).
 * WAREHOUSE_PARTNER_ALLOWLIST  comma-separated partner keys that see "Mon stock". Fail-closed: empty = no
 *                            partner; `*` = every partner (explicit choice once the pilot is over).
 * WAREHOUSE_PILOT_SITES      comma-separated site codes where stock may enter (empty = all).
 * WAREHOUSE_SHIP_LIVE        off (default) → « mode à blanc »: a label / shipment asked from the warehouse screens
 *                            (Emballage, Prélèvement) is answered by the channel route without any external write
 *                            (lib/warehouseShipGate.ts). On → those screens ship for real. The /scan screens are
 *                            never affected by this switch.
 *
 * Lot 1 has NO outbound connector: nothing in lib/warehouse imports Shopify / Galaxus / EDI /
 * Swiss Post / feed code (enforced by lib/warehouse/__tests__/isolation.test.ts).
 */

function flag(name: string, fallback: boolean): boolean {
  const raw = String(process.env[name] ?? "").trim().toLowerCase();
  if (!raw) return fallback;
  return ["1", "true", "yes", "on"].includes(raw);
}

function list(name: string): string[] {
  return String(process.env[name] ?? "")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
}

function int(name: string, fallback: number, min: number, max: number): number {
  const n = Number.parseInt(String(process.env[name] ?? ""), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function isWarehouseModuleEnabled(): boolean {
  return flag("WAREHOUSE_MODULE_ENABLED", false);
}

export function isWarehouseWritesEnabled(): boolean {
  return isWarehouseModuleEnabled() && flag("WAREHOUSE_WRITES_ENABLED", true);
}

/**
 * WAREHOUSE_SALES_LINK_ENABLED (lot 2, default off): the warehouse records the order lines the application
 * tells it to serve and which pair leaves for each. Off → the sales board is empty and nothing is recorded.
 */
export function isSalesLinkEnabled(): boolean {
  return isWarehouseModuleEnabled() && flag("WAREHOUSE_SALES_LINK_ENABLED", false);
}

/**
 * WAREHOUSE_SHIP_LIVE (default off): the warehouse screens may create real labels, shipments, customer e-mails and
 * channel stock pushes. Off = shadow mode: every channel route asked by them answers « à blanc ».
 */
export function isWarehouseShipLive(): boolean {
  return flag("WAREHOUSE_SHIP_LIVE", false);
}

export function isPartnerAllowedForWarehouse(partnerKey: string): boolean {
  if (!isWarehouseModuleEnabled()) return false;
  const allow = list("WAREHOUSE_PARTNER_ALLOWLIST");
  if (allow.includes("*")) return true;
  const key = String(partnerKey ?? "").trim().toUpperCase();
  return key.length > 0 && allow.includes(key);
}

export function isSiteInPilot(siteCode: string): boolean {
  const sites = list("WAREHOUSE_PILOT_SITES");
  if (sites.length === 0) return true;
  return sites.includes(String(siteCode ?? "").trim().toUpperCase());
}

/** How long a proposed destination holds capacity before it is released (minutes). */
export function reservationTtlMinutes(): number {
  return int("WAREHOUSE_RESERVATION_TTL_MINUTES", 8 * 60, 1, 7 * 24 * 60);
}

/** A claimed print job with no answer after this delay becomes UNCERTAIN (never auto-resent). */
export function printClaimTimeoutSeconds(): number {
  return int("WAREHOUSE_PRINT_CLAIM_TIMEOUT_SECONDS", 90, 5, 3600);
}

/**
 * When on, a pair label can only be queued for printing once its issuance journal entry has
 * reached the independent sink (protects QR codes issued after the last DB backup).
 */
export function isLabelJournalEnforced(): boolean {
  return flag("WAREHOUSE_LABEL_JOURNAL_ENFORCE", false);
}

export function labelJournalDir(): string | null {
  const dir = String(process.env.WAREHOUSE_LABEL_JOURNAL_DIR ?? "").trim();
  return dir || null;
}

/**
 * A level count left without any scan for this long must be resumed by scanning the level again
 * (an operator who comes back to a forgotten tab re-reads where they are) — minutes.
 */
export function countSessionIdleMinutes(): number {
  return int("WAREHOUSE_COUNT_SESSION_IDLE_MINUTES", 30, 1, 24 * 60);
}

/** Putaway tasks older than this are reported as stale on the overview (hours). */
export function staleTaskHours(): number {
  return int("WAREHOUSE_STALE_TASK_HOURS", 24, 1, 24 * 30);
}

export function warehouseFlagsSnapshot() {
  return {
    moduleEnabled: isWarehouseModuleEnabled(),
    writesEnabled: isWarehouseWritesEnabled(),
    salesLinkEnabled: isSalesLinkEnabled(),
    shipLive: isWarehouseShipLive(),
    partnerAllowlist: list("WAREHOUSE_PARTNER_ALLOWLIST"),
    pilotSites: list("WAREHOUSE_PILOT_SITES"),
    reservationTtlMinutes: reservationTtlMinutes(),
    printClaimTimeoutSeconds: printClaimTimeoutSeconds(),
    countSessionIdleMinutes: countSessionIdleMinutes(),
    labelJournalEnforced: isLabelJournalEnforced(),
    labelJournalDir: labelJournalDir(),
    /** Lot 1: there is no channel connector in this module. */
    outboundConnectors: "none" as const,
  };
}

/**
 * W-52: 3-letter code printed on the labels of the shop's OWN pairs (ownerKind OWN). Default STX (the owner's own
 * stock); WAREHOUSE_OWN_CODE overrides it (3 letters A-Z, otherwise ignored). A partner can never take this code.
 */
export function ownDepositorCode(): string {
  const raw = String(process.env.WAREHOUSE_OWN_CODE ?? "").trim().toUpperCase();
  return /^[A-Z]{3}$/.test(raw) ? raw : "STX";
}
