/**
 * The single staff menu: Entrepôt (stock, orders, returns, scan), SAV (restricted), Admin.
 * Visibility only. Access control stays in proxy.ts.
 */

export type NavRole = "admin" | "logistics" | "sav";
export type NavLink = { label: string; href: string };
export type NavSection = { title: string; links: NavLink[]; warehouseOnly?: boolean };
export type NavGroup = { label: string; sections: NavSection[]; roles: NavRole[] };

const ENTREPOT: NavGroup = {
  label: "Entrepôt",
  roles: ["admin", "logistics"],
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
        { label: "Shopify", href: "/" },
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
  label: "SAV",
  roles: ["admin", "sav"],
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

const ADMIN: NavGroup = {
  label: "Admin",
  roles: ["admin"],
  sections: [
    {
      title: "Vue générale",
      links: [
        { label: "Dashboard", href: "/dashboard" },
        { label: "Sites scrapés", href: "/scraper" },
        { label: "Nike Aubonne", href: "/aubonne" },
        { label: "Scanner Aubonne", href: "/aubonne/scanner" },
        { label: "Revue du stock fournisseurs", href: "/supplier-stock" },
        { label: "Decathlon", href: "/decathlon" },
      ],
    },
    {
      title: "Galaxus",
      links: [
        { label: "Commandes", href: "/galaxus" },
        { label: "Dashboard", href: "/galaxus/dashboard" },
        { label: "Gestion", href: "/galaxus/management" },
        { label: "Prix", href: "/galaxus/pricing" },
        { label: "Factures", href: "/galaxus/invoices" },
        { label: "Base de données", href: "/galaxus/db" },
        { label: "Problèmes de routage", href: "/galaxus/routing-issues" },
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

export function navGroupsFor(role: NavRole, warehouseEnabled: boolean): NavGroup[] {
  return [ENTREPOT, SAV, ADMIN]
    .filter((g) => g.roles.includes(role))
    .map((g) => ({ ...g, sections: g.sections.filter((s) => warehouseEnabled || !s.warehouseOnly) }));
}

/** Most specific menu href matching the path, so a single entry is highlighted. */
export function activeHref(pathname: string, groups: NavGroup[]): string | null {
  const matches = groups
    .flatMap((g) => g.sections.flatMap((s) => s.links.map((l) => l.href)))
    .filter((href) => pathname === href || (href !== "/" && pathname.startsWith(`${href}/`)))
    .sort((a, b) => b.length - a.length);
  return matches[0] ?? null;
}
