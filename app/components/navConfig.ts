/**
 * The single staff menu: Entrepôt (stock, orders, returns, scan), SAV (restricted), Admin, and Legacy (old
 * screens, owner only, folded). The owner switches between the three views; other roles keep their own.
 * Visibility only. Access control stays in proxy.ts.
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
};

const ENTREPOT: NavGroup = {
  key: "entrepot",
  label: "Entrepôt",
  roles: ["admin", "logistics"],
  home: "/ops/a-traiter",
  sections: [
    {
      title: "Expédier",
      warehouseOnly: true,
      links: [
        { label: "Prélèvement", href: "/warehouse/prelevement" },
        { label: "Emballage", href: "/warehouse/emballage" },
      ],
    },
    {
      title: "Commandes",
      links: [
        { label: "À traiter", href: "/ops/a-traiter" },
        { label: "Galaxus direct delivery", href: "/galaxus/direct-delivery" },
        { label: "Galaxus entrepôt", href: "/galaxus/warehouse" },
        { label: "Galaxus expéditions", href: "/galaxus/warehouse-shipments" },
        { label: "Decathlon", href: "/decathlon/orders" },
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
      title: "Retours",
      links: [
        { label: "Retours Shopify", href: "/ops/retours" },
        { label: "Retours Decathlon", href: "/decathlon/returns" },
      ],
    },
    {
      title: "Stock",
      // Hidden while the warehouse module is disabled on this environment.
      warehouseOnly: true,
      links: [
        { label: "Vue d'ensemble", href: "/warehouse" },
        { label: "Commandes à servir", href: "/warehouse/orders" },
        { label: "Retours en stock", href: "/warehouse/returns" },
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
  ],
};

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

/** The owner's daily tools: cases to settle, purchases, orders, returns, prices, money. */
const ADMIN: NavGroup = {
  key: "admin",
  label: "Admin",
  roles: ["admin"],
  home: "/admin",
  sections: [
    {
      title: "Cas à résoudre",
      links: [
        { label: "Accueil admin", href: "/admin" },
        { label: "Demandes à Théo", href: "/sav/demandes" },
        { label: "Tâches SAV et colis bloqués", href: "/sav/taches" },
        { label: "Problèmes de routage Galaxus", href: "/galaxus/routing-issues" },
      ],
    },
    {
      title: "Achats",
      links: [
        { label: "À acheter et meilleure source", href: "/admin/achats" },
        { label: "Commandes fournisseur", href: "/admin/fournisseurs" },
        { label: "Réglages de l'acheteur", href: "/admin/stockx-checkout" },
      ],
    },
    {
      title: "Commandes",
      links: [
        { label: "À traiter", href: "/ops/a-traiter" },
        { label: "Commandes Galaxus", href: "/galaxus" },
        { label: "Commandes Decathlon", href: "/decathlon/orders" },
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
      title: "Prix",
      links: [
        { label: "Relevé de prix et observations", href: "/admin/releve-prix" },
        { label: "Prix Galaxus", href: "/galaxus/pricing" },
      ],
    },
    {
      title: "Finance",
      links: [
        { label: "Finance", href: "/finance/admin" },
        { label: "Résultats", href: "/financial" },
      ],
    },
  ],
};

/** Old screens, kept reachable for the owner but out of the daily menus. Nothing here is deleted. */
const LEGACY: NavGroup = {
  key: "legacy",
  label: "Legacy",
  roles: ["admin"],
  home: "/admin",
  collapsed: true,
  sections: [
    {
      title: "Anciens tableaux",
      links: [
        { label: "Ancien accueil Shopify (matching)", href: "/" },
        { label: "Dashboard", href: "/dashboard" },
        { label: "Decathlon (vue générale)", href: "/decathlon" },
        { label: "Revue du stock fournisseurs", href: "/supplier-stock" },
        { label: "Écran TV", href: "/tv" },
      ],
    },
    {
      title: "Galaxus",
      links: [
        { label: "Dashboard", href: "/galaxus/dashboard" },
        { label: "Gestion", href: "/galaxus/management" },
        { label: "Factures", href: "/galaxus/invoices" },
        { label: "Base de données", href: "/galaxus/db" },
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
      title: "Finance",
      links: [
        { label: "Trésorerie", href: "/cash-flow" },
        { label: "Dépenses", href: "/expenses" },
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

const GROUPS: NavGroup[] = [ENTREPOT, SAV, ADMIN, LEGACY];

/** The views a role can switch between: the owner has three, every other account its single one. */
export function viewsFor(role: NavRole): NavView[] {
  return GROUPS.filter((g) => g.key !== "legacy" && g.roles.includes(role)).map((g) => g.key as NavView);
}

/** The view to show: the remembered one when this role may use it, otherwise the role's own. */
export function resolveView(role: NavRole, stored: string | null | undefined): NavView {
  const views = viewsFor(role);
  if (stored && (views as string[]).includes(stored)) return stored as NavView;
  return role === "admin" ? "admin" : (views[0] ?? "entrepot");
}

/** The home page of a view (where the switch lands). */
export function viewHome(view: NavView): string {
  return GROUPS.find((g) => g.key === view)?.home ?? "/";
}

/**
 * The menu groups of a role. With a view, only that view's group (plus Legacy at the bottom under Admin);
 * without one, every group the role may see. Visibility only: proxy.ts guards access.
 */
export function navGroupsFor(role: NavRole, warehouseEnabled: boolean, view?: NavView | null): NavGroup[] {
  return GROUPS.filter((g) => g.roles.includes(role))
    .filter((g) => !view || g.key === view || (g.key === "legacy" && view === "admin"))
    .map((g) => ({ ...g, sections: g.sections.filter((s) => warehouseEnabled || !s.warehouseOnly) }))
    .filter((g) => g.sections.length > 0);
}

/**
 * The view a page belongs to when the current view does not list it (a link followed from another view):
 * the menu follows the page. Null when the current view lists it or no view does.
 */
export function viewOfPath(pathname: string, role: NavRole, warehouseEnabled: boolean, current: NavView): NavView | null {
  if (activeHref(pathname, navGroupsFor(role, warehouseEnabled, current))) return null;
  for (const view of viewsFor(role)) {
    if (view !== current && activeHref(pathname, navGroupsFor(role, warehouseEnabled, view))) return view;
  }
  return null;
}

/** Most specific menu href matching the path, so a single entry is highlighted. */
export function activeHref(pathname: string, groups: NavGroup[]): string | null {
  const matches = groups
    .flatMap((g) => g.sections.flatMap((s) => s.links.map((l) => l.href)))
    .filter((href) => pathname === href || (href !== "/" && pathname.startsWith(`${href}/`)))
    .sort((a, b) => b.length - a.length);
  return matches[0] ?? null;
}
