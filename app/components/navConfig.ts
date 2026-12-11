/**
 * The single staff menu, in three views the owner switches between:
 *   Entrepôt  pick and pack (warehouse module), plus /scan until Emballage really ships (WAREHOUSE_SHIP_LIVE);
 *   SAV       customer service;
 *   Admin     one home, the open orders, plus Legacy (every older screen, folded, owner only).
 * Other roles keep their single view. Visibility only. Access control stays in proxy.ts.
 */

export type NavRole = "admin" | "logistics" | "sav";
export type NavView = "entrepot" | "sav" | "admin";
export type NavLink = { label: string; href: string };
export type NavSection = { title: string; links: NavLink[]; warehouseOnly?: boolean };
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
 * Entrepôt: pick and pack (warehouse module). Until WAREHOUSE_SHIP_LIVE=1, Emballage runs « à blanc » (nothing
 * ships) and the real shipping still goes through /scan, listed here as « Expédition réelle ».
 */
function entrepotGroup(shipLive: boolean): NavGroup {
  const sections: NavSection[] = [
    {
      title: "Expédier",
      warehouseOnly: true,
      links: [
        { label: "Prélèvement", href: "/warehouse/prelevement" },
        { label: shipLive ? "Emballage" : "Emballage (à blanc)", href: "/warehouse/emballage" },
      ],
    },
  ];
  if (!shipLive) {
    sections.push({
      title: "Expédition réelle",
      links: [
        { label: "Scan", href: "/scan" },
        { label: "Scan direct delivery", href: "/scan/direct-delivery" },
      ],
    });
  }
  return {
    key: "entrepot",
    label: "Entrepôt",
    roles: ["admin", "logistics"],
    home: shipLive ? "/warehouse/emballage" : "/scan",
    emptyNote: WAREHOUSE_OFF_NOTE,
    sections,
  };
}

const SAV: NavGroup = {
  key: "sav",
  label: "SAV",
  roles: ["admin", "sav"],
  home: "/sav",
  sections: [
    {
      title: "Service client",
      links: [
        { label: "Aujourd'hui", href: "/sav" },
        { label: "Fiche commande", href: "/sav/commande" },
        { label: "Tickets Gorgias", href: "/sav/gorgias" },
        { label: "Demandes à Théo", href: "/sav/demandes" },
        { label: "Tâches SAV", href: "/sav/taches" },
        { label: "Assistant SAV", href: "/sav/assistant" },
        { label: "Suivi des retours", href: "/ops/retours" },
        { label: "Ouvrir un retour", href: "/ops/retours/nouveau" },
      ],
    },
  ],
};

/** The owner's one screen: every open order, all channels. */
const ADMIN: NavGroup = {
  key: "admin",
  label: "Admin",
  roles: ["admin"],
  home: "/admin",
  sections: [{ title: "Admin", links: [{ label: "Commandes ouvertes", href: "/admin" }] }],
};

/** Every other screen, kept reachable for the owner but out of the views. Nothing here is deleted. */
const LEGACY: NavGroup = {
  key: "legacy",
  label: "Legacy",
  roles: ["admin"],
  home: "/admin",
  collapsed: true,
  sections: [
    {
      title: "Commandes",
      links: [
        { label: "À traiter", href: "/ops/a-traiter" },
        { label: "Ancien accueil Shopify (matching)", href: "/" },
        { label: "Commandes Galaxus", href: "/galaxus" },
        { label: "Galaxus direct delivery", href: "/galaxus/direct-delivery" },
        { label: "Galaxus entrepôt", href: "/galaxus/warehouse" },
        { label: "Galaxus expéditions", href: "/galaxus/warehouse-shipments" },
        { label: "Commandes Decathlon", href: "/decathlon/orders" },
      ],
    },
    {
      title: "Scan",
      links: [
        { label: "Scan", href: "/scan" },
        { label: "Scan direct delivery", href: "/scan/direct-delivery" },
        { label: "Statistiques de scan", href: "/scan/stats" },
        { label: "Restock", href: "/restock" },
      ],
    },
    {
      title: "Cas à résoudre",
      links: [
        { label: "Résumé admin", href: "/admin/resume" },
        { label: "Demandes à Théo", href: "/sav/demandes" },
        { label: "Tâches SAV et colis bloqués", href: "/sav/taches" },
        { label: "Problèmes de routage Galaxus", href: "/galaxus/routing-issues" },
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
        { label: "À acheter et meilleure source", href: "/admin/achats" },
        { label: "Commandes fournisseur", href: "/admin/fournisseurs" },
        { label: "Réglages de l'acheteur", href: "/admin/stockx-checkout" },
        { label: "Revue du stock fournisseurs", href: "/supplier-stock" },
      ],
    },
    {
      title: "Prix",
      links: [
        { label: "Relevé de prix et observations", href: "/admin/releve-prix" },
        { label: "Prix Galaxus", href: "/galaxus/pricing" },
      ],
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
        { label: "Dashboard", href: "/dashboard" },
        { label: "Decathlon (vue générale)", href: "/decathlon" },
        { label: "Galaxus dashboard", href: "/galaxus/dashboard" },
        { label: "Galaxus gestion", href: "/galaxus/management" },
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
        { label: "Scanner Aubonne", href: "/aubonne/scanner" },
      ],
    },
    {
      title: "Outils",
      links: [
        { label: "Publicités", href: "/admin/ads-analytics" },
        { label: "Session fournisseur", href: "/admin/stockx-login" },
        { label: "Rattrapage des suivis", href: "/admin/awb-backfill" },
      ],
    },
    {
      title: "Stock (module entrepôt)",
      // Hidden while the warehouse module is disabled on this environment. « Retours en stock » stays out for now.
      warehouseOnly: true,
      links: [
        { label: "Vue d'ensemble", href: "/warehouse" },
        { label: "Commandes entrepôt (ancien)", href: "/warehouse/orders" },
        { label: "Commandes fournisseur", href: "/warehouse/fournisseurs" },
        { label: "Réception et reprise", href: "/warehouse/receiving" },
        { label: "Rangement", href: "/warehouse/putaway" },
        { label: "Stock", href: "/warehouse/stock" },
        { label: "Emplacements", href: "/warehouse/locations" },
        { label: "Écarts et contrôles", href: "/warehouse/exceptions" },
        { label: "Entrepôt et boutique", href: "/warehouse/shop-stock" },
        { label: "Relevé de prix magasin", href: "/warehouse/releve-prix" },
        { label: "Postes et imprimantes", href: "/warehouse/stations" },
        { label: "Partenaires et tarifs", href: "/warehouse/partners" },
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

/** The home page of a view (where the switch lands). Entrepôt: Emballage once it really ships, /scan before. */
export function viewHome(view: NavView, shipLive = false): string {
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
    .map((g) => ({ ...g, sections: g.sections.filter((s) => warehouseEnabled || !s.warehouseOnly) }))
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
