/**
 * The single staff menu, in three views the owner switches between:
 *   Entrepôt  the logistics team: pick, pack, arrivals, putaway, returns, stock (warehouse module);
 *   SAV       customer service;
 *   Admin     open orders, buying, supplier orders, shop prices, warehouse settings, plus Legacy (folded).
 * Other roles keep their single view. Visibility only. Access control stays in proxy.ts.
 */

export type NavRole = "admin" | "logistics" | "sav";
export type NavView = "entrepot" | "sav" | "admin";
export type NavLink = { label: string; href: string };
/** warehouseOnly: listed only when the warehouse module is on. warehouseOffOnly: only while it is off (today's real tools). */
export type NavSection = { title: string; links: NavLink[]; warehouseOnly?: boolean; warehouseOffOnly?: boolean };
export type NavGroup = {
  key: NavView | "legacy";
  label: string;
  sections: NavSection[];
  roles: NavRole[];
  /** Where the view switch lands. */
  home: string;
  /** Folded until opened (Legacy). */
  collapsed?: boolean;
  /** Said in place of the links when none is left (warehouse module off). */
  emptyNote?: string;
};

export const WAREHOUSE_OFF_NOTE = "Module entrepôt éteint sur ce serveur";

/**
 * Entrepôt: everything the logistics team does, and only that: pick, pack, what comes in, where it goes, returns,
 * stock and its gaps. Until WAREHOUSE_SHIP_LIVE=1, Emballage runs « à blanc » (nothing ships).
 */
function entrepotGroup(shipLive: boolean): NavGroup {
  return {
    key: "entrepot",
    label: "Entrepôt",
    roles: ["admin", "logistics"],
    home: "/warehouse/emballage",
    emptyNote: WAREHOUSE_OFF_NOTE,
    sections: [
      {
        title: "Entrepôt",
        warehouseOnly: true,
        links: [
          { label: "Prélèvement", href: "/warehouse/prelevement" },
          { label: shipLive ? "Emballage" : "Emballage (à blanc)", href: "/warehouse/emballage" },
          { label: "Départ", href: "/warehouse/depart" },
          { label: "Réception", href: "/warehouse/reception" },
          { label: "Arrivages", href: "/warehouse/receiving" },
          { label: "Rangement", href: "/warehouse/putaway" },
          { label: "Retours", href: "/warehouse/returns" },
          { label: "Stock", href: "/warehouse/stock" },
          { label: "Emplacements", href: "/warehouse/locations" },
          { label: "Écarts", href: "/warehouse/exceptions" },
        ],
      },
      {
        // Production today: the warehouse module is off and the team ships with /scan around the clock.
        // These stay until the module is switched on, then the eight pages above replace them.
        title: "Expédition et retours",
        warehouseOffOnly: true,
        links: [
          { label: "Scan", href: "/scan" },
          { label: "Scan direct delivery", href: "/scan/direct-delivery" },
          { label: "Restock", href: "/restock" },
          { label: "Retours Shopify", href: "/ops/retours" },
          { label: "Retours Decathlon", href: "/decathlon/returns" },
        ],
      },
    ],
  };
}

const SAV: NavGroup = {
  key: "sav",
  label: "SAV",
  // The customer-service account only. The SAV works in Gorgias (docs/sav/CADRE-SAV.md): every task is a ticket there,
  // the card beside it says what to do. The app keeps what Gorgias cannot do: money with its locks (order file), returns,
  // the rules, and the read-only assistant. The day, tasks and questions screens stay reachable but are no longer in the menu.
  roles: ["sav"],
  home: "/sav/commande",
  sections: [
    {
      title: "Service client",
      links: [
        { label: "Fiche commande", href: "/sav/commande" },
        { label: "Retours", href: "/ops/retours" },
        { label: "Règles", href: "/ops/regles" },
        { label: "Assistant", href: "/sav/assistant" },
      ],
    },
  ],
};

/** The owner: open orders, what to buy, supplier orders, shop prices, and the warehouse settings. */
const ADMIN: NavGroup = {
  key: "admin",
  label: "Admin",
  roles: ["admin"],
  home: "/admin",
  sections: [
    {
      title: "Commandes",
      links: [
        { label: "Accueil", href: "/admin" },
        { label: "Commandes ouvertes", href: "/admin/commandes" },
        { label: "Questions du SAV", href: "/sav/demandes" },
        { label: "Décisions du SAV", href: "/sav/decisions" },
      ],
    },
    {
      title: "Achats",
      links: [
        { label: "À acheter", href: "/admin/achats" },
        { label: "Scanner magasin", href: "/aubonne/scanner" },
        { label: "Commandes fournisseur", href: "/admin/fournisseurs" },
        { label: "Fournisseur test", href: "/admin/fournisseur-test" },
        { label: "Prix magasin", href: "/admin/releve-prix" },
        { label: "Prix du stock", href: "/admin/prix-stock" },
      ],
    },
    {
      title: "Ventes",
      links: [
        { label: "Où c'est en vente", href: "/admin/canaux" },
        { label: "Ventes du stock", href: "/admin/prix-stock?vue=ventes" },
        { label: "Publicités", href: "/admin/ads-analytics" },
      ],
    },
    {
      title: "Réglages entrepôt",
      warehouseOnly: true,
      links: [
        { label: "Postes et imprimantes", href: "/warehouse/stations" },
        { label: "Partenaires et tarifs", href: "/warehouse/partners" },
        { label: "Comptes partenaires", href: "/warehouse/partners/accounts" },
        { label: "Candidatures", href: "/warehouse/partners/applications" },
      ],
    },
  ],
};

/**
 * Every other screen, kept reachable for the owner but out of the views. Nothing here is deleted, but a page that
 * now redirects to a new desk is never listed (REDIRECTED_PAGES).
 */
const LEGACY: NavGroup = {
  key: "legacy",
  label: "Legacy",
  roles: ["admin"],
  home: "/admin",
  collapsed: true,
  sections: [
    {
      // Old screens kept for the tools nobody rebuilt: Shopify matching (Reconcile, manual costs), Galaxus EDI ingest /
      // DELR / SSCC, direct-delivery unship, Decathlon address edit, restock. The screens that only duplicated a new
      // desk (/scan, /scan/direct-delivery, /scan/stats, /dashboard, /galaxus/dashboard, /galaxus/management) now
      // redirect and are never listed here.
      title: "Anciens écrans (outils)",
      links: [
        { label: "À traiter", href: "/ops/a-traiter" },
        { label: "Ancien accueil Shopify (matching)", href: "/" },
        { label: "Commandes Galaxus", href: "/galaxus" },
        { label: "Galaxus direct delivery", href: "/galaxus/direct-delivery" },
        { label: "Galaxus entrepôt", href: "/galaxus/warehouse" },
        { label: "Galaxus expéditions", href: "/galaxus/warehouse-shipments" },
        { label: "Commandes Decathlon", href: "/decathlon/orders" },
        { label: "Restock", href: "/restock" },
      ],
    },
    {
      title: "Cas à résoudre",
      links: [
        { label: "Résumé admin", href: "/admin/resume" },
        { label: "Tâches SAV et colis bloqués", href: "/sav/taches" },
        { label: "Problèmes de routage Galaxus", href: "/galaxus/routing-issues" },
      ],
    },
    {
      title: "SAV (dans Gorgias maintenant)",
      links: [
        { label: "SAV aujourd'hui", href: "/sav" },
        { label: "Fiche commande", href: "/sav/commande" },
        { label: "Tickets Gorgias", href: "/sav/gorgias" },
        { label: "Carte Gorgias", href: "/sav/carte" },
        { label: "Assistant SAV", href: "/sav/assistant" },
      ],
    },
    {
      title: "Retours",
      links: [
        { label: "Retours Shopify", href: "/ops/retours" },
        { label: "Retours Decathlon", href: "/decathlon/returns" },
      ],
    },
    {
      title: "Achats",
      links: [
        { label: "Réglages de l'acheteur", href: "/admin/stockx-checkout" },
        { label: "Revue du stock fournisseurs", href: "/supplier-stock" },
      ],
    },
    {
      title: "Prix",
      links: [{ label: "Prix Galaxus", href: "/galaxus/pricing" }],
    },
    {
      title: "Finance",
      links: [
        { label: "Finance admin", href: "/finance/admin" },
        { label: "Financier", href: "/financial" },
        { label: "Trésorerie", href: "/cash-flow" },
        { label: "Dépenses", href: "/expenses" },
      ],
    },
    {
      title: "Anciens tableaux",
      links: [
        { label: "Decathlon", href: "/decathlon" },
        { label: "Galaxus factures", href: "/galaxus/invoices" },
        { label: "Galaxus base de données", href: "/galaxus/db" },
        { label: "Écran TV", href: "/tv" },
      ],
    },
    {
      title: "Sources",
      links: [
        { label: "Sites scrapés", href: "/scraper" },
        { label: "Nike Aubonne", href: "/aubonne" },
      ],
    },
    {
      title: "Outils",
      links: [
        { label: "Moniteur Vinted", href: "/vinted" },
        { label: "Session fournisseur", href: "/admin/stockx-login" },
        { label: "Rattrapage des suivis", href: "/admin/awb-backfill" },
      ],
    },
    {
      title: "Entrepôt (ancien)",
      // Hidden while the warehouse module is disabled on this environment. « Retours en stock » stays out for now.
      warehouseOnly: true,
      links: [
        { label: "Vue d'ensemble", href: "/warehouse" },
        { label: "Commandes entrepôt (ancien)", href: "/warehouse/orders" },
        { label: "Entrepôt et boutique (ancien)", href: "/warehouse/shop-stock" },
        { label: "Écran mural", href: "/warehouse/tv" },
      ],
    },
    {
      title: "Portail partenaire",
      links: [
        { label: "Dashboard", href: "/partners/dashboard" },
        { label: "Catalogue", href: "/partners/catalog" },
        { label: "Commandes", href: "/partners/orders" },
        { label: "Factures", href: "/partners/invoices" },
        { label: "GTIN à traiter", href: "/partners/gtin-inbox" },
        { label: "Produits alternatifs", href: "/partners/alternative-products" },
      ],
    },
    {
      title: "Santé",
      links: [
        { label: "Aujourd'hui", href: "/health" },
        { label: "Ops / WHOOP", href: "/health/ops" },
        { label: "Tendances", href: "/health/trends" },
        { label: "Séances", href: "/health/sessions" },
        { label: "Analyses", href: "/health/insights" },
      ],
    },
  ],
};

export const VIEW_STORAGE_KEY = "staff_nav_view_v1";

/** Old pages that only send to a new desk (lot 8): /scan* once the warehouse ships for real, the rest always. */
export const REDIRECTED_PAGES = ["/scan", "/scan/direct-delivery", "/scan/stats", "/dashboard", "/galaxus/dashboard", "/galaxus/management"] as const;

const groups = (shipLive: boolean): NavGroup[] => [entrepotGroup(shipLive), SAV, ADMIN, LEGACY];

/** The views a role can switch between: the owner has three, every other account its single one. */
export function viewsFor(role: NavRole): NavView[] {
  return groups(false).filter((g) => g.key !== "legacy" && g.roles.includes(role)).map((g) => g.key as NavView);
}

/** The view to show: the remembered one when this role may use it, otherwise the role's own. */
export function resolveView(role: NavRole, stored: string | null | undefined): NavView {
  const views = viewsFor(role);
  if (stored && (views as string[]).includes(stored)) return stored as NavView;
  return role === "admin" ? "admin" : (views[0] ?? "entrepot");
}

/** The home page of a view (where the switch lands). */
export function viewHome(view: NavView, shipLive = false, warehouseEnabled = true): string {
  if (view === "entrepot" && !warehouseEnabled) return "/scan";
  return groups(shipLive).find((g) => g.key === view)?.home ?? "/";
}

/**
 * The menu groups of a role. With a view, only that view's group (plus Legacy at the bottom under Admin);
 * without one, every group the role may see. A group left without links keeps its note (never hidden
 * silently); one without a note disappears. Visibility only: proxy.ts guards access.
 */
export function navGroupsFor(role: NavRole, warehouseEnabled: boolean, view?: NavView | null, shipLive = false): NavGroup[] {
  return groups(shipLive).filter((g) => g.roles.includes(role))
    .filter((g) => !view || g.key === view || (g.key === "legacy" && view === "admin"))
    .map((g) => ({ ...g, sections: g.sections.filter((s) => (warehouseEnabled ? !s.warehouseOffOnly : !s.warehouseOnly)) }))
    .filter((g) => g.sections.length > 0 || Boolean(g.emptyNote));
}

/**
 * The view a page belongs to when the current view does not list it (a link followed from another view):
 * the menu follows the page. Null when the current view lists it or no view does.
 */
export function viewOfPath(pathname: string, role: NavRole, warehouseEnabled: boolean, current: NavView, shipLive = false): NavView | null {
  // The view with the most specific entry wins (/warehouse/emballage beats Legacy's /warehouse); a tie keeps the current one.
  const depth = (view: NavView) => activeHref(pathname, navGroupsFor(role, warehouseEnabled, view, shipLive))?.length ?? -1;
  let best: NavView = current;
  let bestDepth = depth(current);
  for (const view of viewsFor(role)) {
    const d = depth(view);
    if (d > bestDepth) {
      best = view;
      bestDepth = d;
    }
  }
  return best === current || bestDepth < 0 ? null : best;
}

/** Most specific menu href matching the path, so a single entry is highlighted. */
export function activeHref(pathname: string, groups: NavGroup[]): string | null {
  const matches = groups
    .flatMap((g) => g.sections.flatMap((s) => s.links.map((l) => l.href)))
    .filter((href) => pathname === href || (href !== "/" && pathname.startsWith(`${href}/`)))
    .sort((a, b) => b.length - a.length);
  return matches[0] ?? null;
}
