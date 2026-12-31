/**
 * « Ce qui tourne et ce qui ne tourne pas » : the automatic parts of the business, each judged from one cheap
 * fact (a heartbeat file, the last run of a job, the last order received). Pure judgement here (tested);
 * the reads live in ./systemsRead.ts. Nothing here calls Shopify, StockX or Galaxus.
 */

export type SystemTone = "ok" | "warn" | "bad" | "off" | "unknown";

export type SystemCheck = {
  key: string;
  label: string;
  tone: SystemTone;
  /** One plain French line: what happened last and when. */
  fact: string;
  /** Where to go to fix or read more. */
  href?: string;
};

export type RunFact = { at: Date; success: boolean; error?: string | null } | null;

export type SystemFacts = {
  now: Date;
  buyer: { on: boolean; halted: string | null; heartbeatAt: Date | null; spentChf: number | null; spendCapChf: number | null } | null;
  /** Last price/stock run of the Galaxus feed and the last product-file upload. */
  galaxusFeed: RunFact;
  galaxusProductFileAt: Date | null;
  /** The portal's assortment error report (lib/galaxus/assortmentErrors). */
  galaxusErrors: { lastOkAt: Date | null; lastTryAt: Date | null; error: string | null; products: number | null; day: string | null } | null;
  /** The portal's backlog exports (lib/galaxus/portalDownload). */
  galaxusPortal: { lastOkAt: Date | null; error: string | null; sessionExpired: boolean } | null;
  /** Warehouse mirror and catalogue passes (WarehouseChannelStockMeta). */
  mirror: { lastOkAt: Date | null; lastRunAt: Date | null; lastError: string | null } | null;
  catalog: { lastOkAt: Date | null; lastRunAt: Date | null; lastError: string | null } | null;
  /** Hourly check « Galaxus is told the warehouse price » (lib/warehouseChannelStock/galaxusReadBack). */
  galaxusPrices: { lastOkAt: Date | null; lastRunAt: Date | null; lastError: string | null } | null;
  /** Decathlon loop (decathlon/stock): null = switched off or never passed. */
  decathlon: { lastOkAt: Date | null; lastError: string | null; offers: number | null; pairs: number | null; toLookAt: number } | null;
  /** Shopify price/express bulk feed (.data/shopify-bulk-feed.json). */
  shopifyPrices: { lastDriftAt: Date | null; lastResult: string | null } | null;
  /** Last order received per channel. */
  lastShopifyOrderAt: Date | null;
  lastGalaxusOrderAt: Date | null;
  /** GalaxusJobRun 'outbound-tracking' and 'ops-shopify-order-sync'. */
  tracking: RunFact;
  shopifySync: RunFact;
  /** SELECT 1 round trip, null when it failed. */
  dbMs: number | null;
  /** Phone alerts loop heartbeat (.data/alerts/tick.heartbeat). */
  alertsAt: Date | null | "missing";
};

const MIN = 60_000;
const HOUR = 3_600_000;

/** « il y a 12 min », « il y a 3 h », « il y a 2 j ». */
export function ago(from: Date | null | undefined, now: Date): string {
  if (!from) return "jamais";
  const ms = Math.max(0, now.getTime() - from.getTime());
  if (ms < MIN) return "à l'instant";
  if (ms < HOUR) return `il y a ${Math.round(ms / MIN)} min`;
  if (ms < 48 * HOUR) return `il y a ${Math.round(ms / HOUR)} h`;
  return `il y a ${Math.round(ms / (24 * HOUR))} j`;
}

const olderThan = (at: Date | null | undefined, now: Date, ms: number) => !at || now.getTime() - at.getTime() > ms;
const chf = (n: number) => `${Math.round(n)} CHF`;

function runCheck(key: string, label: string, run: RunFact, now: Date, staleMs: number, href?: string): SystemCheck {
  if (!run) return { key, label, tone: "unknown", fact: "aucun passage enregistré", href };
  const when = ago(run.at, now);
  if (!run.success) return { key, label, tone: "bad", fact: `dernier passage en échec ${when}${run.error ? ` : ${run.error.slice(0, 80)}` : ""}`, href };
  if (olderThan(run.at, now, staleMs)) return { key, label, tone: "warn", fact: `dernier passage réussi ${when}, il devrait être passé depuis`, href };
  return { key, label, tone: "ok", fact: `dernier passage réussi ${when}`, href };
}

export function judgeSystems(f: SystemFacts): SystemCheck[] {
  const now = f.now;
  const out: SystemCheck[] = [];

  // 1. The StockX buyer.
  {
    const key = "buyer";
    const label = "Acheteur StockX";
    const href = "/admin/achats";
    const b = f.buyer;
    if (!b) out.push({ key, label, tone: "unknown", fact: "état illisible", href });
    else if (b.halted) out.push({ key, label, tone: "bad", fact: `arrêté : ${b.halted.slice(0, 100)}`, href });
    else if (!b.on) out.push({ key, label, tone: "off", fact: "éteint (personne n'achète automatiquement)", href });
    else {
      const spent = b.spentChf != null ? ` · dépensé ${chf(b.spentChf)}${b.spendCapChf != null ? ` sur ${chf(b.spendCapChf)}` : ""}` : "";
      if (olderThan(b.heartbeatAt, now, 10 * MIN)) out.push({ key, label, tone: "warn", fact: `en marche mais sans signe de vie (${ago(b.heartbeatAt, now)})${spent}`, href });
      else out.push({ key, label, tone: "ok", fact: `en marche, signe de vie ${ago(b.heartbeatAt, now)}${spent}`, href });
    }
  }

  // 2. Galaxus price and stock feed.
  out.push(runCheck("galaxusFeed", "Prix et stock Galaxus", f.galaxusFeed, now, 3 * HOUR));

  // 3. Galaxus product file.
  {
    const key = "galaxusProducts";
    const label = "Fiches produits Galaxus";
    const at = f.galaxusProductFileAt;
    if (!at) out.push({ key, label, tone: "unknown", fact: "aucun envoi enregistré" });
    else if (olderThan(at, now, 72 * HOUR)) out.push({ key, label, tone: "bad", fact: `dernier envoi ${ago(at, now)} (prévu chaque jour)` });
    else if (olderThan(at, now, 36 * HOUR)) out.push({ key, label, tone: "warn", fact: `dernier envoi ${ago(at, now)} (prévu chaque jour)` });
    else out.push({ key, label, tone: "ok", fact: `dernier envoi ${ago(at, now)}` });
  }

  // 4. Galaxus error report.
  {
    const key = "galaxusErrors";
    const label = "Rapport d'erreurs Galaxus";
    const e = f.galaxusErrors;
    if (!e) out.push({ key, label, tone: "off", fact: "jamais téléchargé" });
    else {
      const count = e.products != null ? `${e.products.toLocaleString("fr-CH")} produits refusés par Galaxus` : "nombre inconnu";
      const day = e.day ? ` (rapport du ${e.day})` : "";
      if (!e.lastOkAt) out.push({ key, label, tone: "bad", fact: `jamais réussi${e.error ? ` : ${e.error.slice(0, 80)}` : ""}` });
      else if (e.error && e.lastTryAt && e.lastTryAt > e.lastOkAt) out.push({ key, label, tone: "warn", fact: `dernier essai en échec, ${count}${day}` });
      else if (olderThan(e.lastOkAt, now, 36 * HOUR)) out.push({ key, label, tone: "warn", fact: `pas de rapport depuis ${ago(e.lastOkAt, now).replace("il y a ", "")}, ${count}${day}` });
      else out.push({ key, label, tone: "ok", fact: `${count}${day}` });
    }
  }

  // 5. Galaxus portal exports (order backlog).
  {
    const key = "galaxusPortal";
    const label = "Écarts commandes Galaxus";
    const p = f.galaxusPortal;
    if (!p) out.push({ key, label, tone: "off", fact: "jamais lu" });
    else if (p.sessionExpired) out.push({ key, label, tone: "bad", fact: "session du portail expirée : relancer le script de session" });
    else if (!p.lastOkAt) out.push({ key, label, tone: "bad", fact: `jamais réussi${p.error ? ` : ${p.error.slice(0, 80)}` : ""}` });
    else if (olderThan(p.lastOkAt, now, 36 * HOUR)) out.push({ key, label, tone: "warn", fact: `dernière lecture ${ago(p.lastOkAt, now)} (prévue chaque jour)` });
    else out.push({ key, label, tone: "ok", fact: `dernière lecture ${ago(p.lastOkAt, now)}` });
  }

  // 6. Warehouse stock mirror and catalogue.
  {
    const key = "mirror";
    const label = "Stock entrepôt → Galaxus";
    const m = f.mirror;
    const href = "/admin/prix-stock";
    if (!m) out.push({ key, label, tone: "off", fact: "miroir jamais passé", href });
    else if (m.lastError && olderThan(m.lastOkAt, now, HOUR)) out.push({ key, label, tone: "bad", fact: `en échec depuis ${ago(m.lastOkAt, now).replace("il y a ", "")} : ${m.lastError.slice(0, 80)}`, href });
    else if (olderThan(m.lastOkAt, now, 30 * MIN)) out.push({ key, label, tone: "warn", fact: `dernier passage réussi ${ago(m.lastOkAt, now)}`, href });
    else out.push({ key, label, tone: "ok", fact: `dernier passage ${ago(m.lastOkAt, now)}`, href });
  }
  {
    const key = "catalog";
    const label = "Fiches entrepôt → Galaxus";
    const c = f.catalog;
    if (!c) out.push({ key, label, tone: "off", fact: "pas encore passé (nouveau)" });
    else if (c.lastError && olderThan(c.lastOkAt, now, 3 * HOUR)) out.push({ key, label, tone: "bad", fact: `en échec : ${c.lastError.slice(0, 100)}` });
    else if (olderThan(c.lastOkAt, now, 3 * HOUR)) out.push({ key, label, tone: "warn", fact: `dernier passage réussi ${ago(c.lastOkAt, now)}` });
    else out.push({ key, label, tone: "ok", fact: `dernier passage ${ago(c.lastOkAt, now)}` });
  }

  {
    const key = "galaxusPrices";
    const label = "Prix Galaxus = prix entrepôt";
    const href = "/admin/prix-stock";
    const c = f.galaxusPrices;
    if (!c) out.push({ key, label, tone: "off", fact: "pas encore passé (nouveau)", href });
    else if (c.lastError) out.push({ key, label, tone: "bad", fact: c.lastError.slice(0, 160), href });
    else if (olderThan(c.lastOkAt, now, 3 * HOUR)) out.push({ key, label, tone: "warn", fact: `dernier contrôle réussi ${ago(c.lastOkAt, now)}`, href });
    else out.push({ key, label, tone: "ok", fact: `dernier contrôle ${ago(c.lastOkAt, now)}`, href });
  }

  {
    const key = "decathlon";
    const label = "Stock entrepôt → Decathlon";
    const href = "/decathlon";
    const d = f.decathlon;
    const sells = d?.offers != null ? ` · ${d.offers} articles, ${d.pairs ?? 0} paires en vente` : "";
    if (!d) out.push({ key, label, tone: "off", fact: "éteint", href });
    else if (d.lastError && olderThan(d.lastOkAt, now, HOUR)) out.push({ key, label, tone: "bad", fact: `en échec : ${d.lastError.slice(0, 100)}`, href });
    else if (olderThan(d.lastOkAt, now, 30 * MIN)) out.push({ key, label, tone: "warn", fact: `dernier passage réussi ${ago(d.lastOkAt, now)}`, href });
    else if (d.toLookAt > 0) out.push({ key, label, tone: "warn", fact: `${d.toLookAt} point${d.toLookAt > 1 ? "s" : ""} à regarder (versements, retours)${sells}`, href });
    else out.push({ key, label, tone: "ok", fact: `dernier passage ${ago(d.lastOkAt, now)}${sells}`, href });
  }

  // 7. Shopify prices.
  {
    const key = "shopifyPrices";
    const label = "Prix du site (Shopify)";
    const s = f.shopifyPrices;
    const errors = s?.lastResult?.match(/productErrors=(\d+)/)?.[1];
    const tail = errors && Number(errors) > 0 ? ` · ${errors} produits en erreur au dernier passage` : "";
    if (!s || !s.lastDriftAt) out.push({ key, label, tone: "unknown", fact: "aucun passage enregistré" });
    else if (olderThan(s.lastDriftAt, now, 24 * HOUR)) out.push({ key, label, tone: "bad", fact: `dernier passage ${ago(s.lastDriftAt, now)}${tail}` });
    else if (olderThan(s.lastDriftAt, now, 6 * HOUR)) out.push({ key, label, tone: "warn", fact: `dernier passage ${ago(s.lastDriftAt, now)}${tail}` });
    else out.push({ key, label, tone: "ok", fact: `dernier passage ${ago(s.lastDriftAt, now)}${tail}` });
  }

  // 8. Orders still arrive.
  {
    const key = "orders";
    const label = "Arrivée des commandes";
    const parts = [`Shopify ${ago(f.lastShopifyOrderAt, now)}`, `Galaxus ${ago(f.lastGalaxusOrderAt, now)}`];
    const worst = Math.max(...[f.lastShopifyOrderAt, f.lastGalaxusOrderAt].map((d) => (d ? now.getTime() - d.getTime() : Infinity)));
    const tone: SystemTone = worst > 24 * HOUR ? "bad" : worst > 12 * HOUR ? "warn" : "ok";
    out.push({ key, label, tone, fact: `dernière commande : ${parts.join(" · ")}`, href: "/admin/commandes" });
  }

  // 9. StockX tracking and Shopify order sync.
  out.push(runCheck("tracking", "Suivi des colis StockX", f.tracking, now, 3 * HOUR));
  out.push(runCheck("shopifySync", "Synchro commandes Shopify", f.shopifySync, now, HOUR));

  // 10. Database.
  {
    const key = "database";
    const label = "Base de données";
    if (f.dbMs == null) out.push({ key, label, tone: "bad", fact: "ne répond pas" });
    else if (f.dbMs > 800) out.push({ key, label, tone: "warn", fact: `lente : ${f.dbMs} ms pour une requête simple` });
    else out.push({ key, label, tone: "ok", fact: `répond en ${f.dbMs} ms` });
  }

  // 11. Phone alerts.
  {
    const key = "alerts";
    const label = "Alertes téléphone";
    if (f.alertsAt === "missing") out.push({ key, label, tone: "off", fact: "éteintes (aucun passage enregistré)" });
    else if (olderThan(f.alertsAt ?? null, now, 30 * MIN)) out.push({ key, label, tone: "warn", fact: `dernier passage ${ago(f.alertsAt ?? null, now)}` });
    else out.push({ key, label, tone: "ok", fact: `dernier passage ${ago(f.alertsAt ?? null, now)}` });
  }

  return out;
}

export const TONE_ORDER: Record<SystemTone, number> = { bad: 0, warn: 1, unknown: 2, off: 3, ok: 4 };

/** Worst first; within a tone, the order above. */
export function sortChecks(checks: SystemCheck[]): SystemCheck[] {
  return checks.map((c, i) => [c, i] as const).sort((a, b) => TONE_ORDER[a[0].tone] - TONE_ORDER[b[0].tone] || a[1] - b[1]).map(([c]) => c);
}
