import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REDIRECTED_PAGES, WAREHOUSE_OFF_NOTE, activeHref, navGroupsFor, resolveView, viewHome, viewOfPath, viewsFor, type NavRole, type NavView } from "./navConfig";

const hrefs = (role: NavRole, warehouse = true, view?: NavView, shipLive = false) =>
  navGroupsFor(role, warehouse, view, shipLive).flatMap((g) => g.sections.flatMap((s) => s.links.map((l) => l.href)));
const groupHrefs = (key: string, warehouse = true, shipLive = false) =>
  navGroupsFor("admin", warehouse, null, shipLive)
    .filter((g) => g.key === key)
    .flatMap((g) => g.sections.flatMap((s) => s.links.map((l) => l.href)));

describe("single staff menu", () => {
  it("links only to pages that exist", () => {
    for (const href of hrefs("admin")) {
      const page = join(process.cwd(), "app", href.split("?")[0], "page.tsx");
      expect(existsSync(page), href).toBe(true);
    }
  });

  it("shows admin Entrepôt, Admin and the folded Legacy group, no SAV view (SAV works in Gorgias)", () => {
    const groups = navGroupsFor("admin", true);
    expect(groups.map((g) => g.label)).toEqual(["Entrepôt", "Admin", "Legacy"]);
    expect(groups.find((g) => g.key === "legacy")?.collapsed).toBe(true);
  });

  it("keeps SAV to what Gorgias cannot do: money, returns, rules, assistant (2026-12-15)", () => {
    expect(hrefs("sav")).toEqual(["/sav/commande", "/ops/retours", "/ops/regles", "/sav/assistant"]);
  });

  it("opens the SAV space on the order file", () => {
    expect(navGroupsFor("sav", true)[0]?.sections[0]?.links[0]).toEqual({ label: "Fiche commande", href: "/sav/commande" });
    expect(activeHref("/sav/commande", navGroupsFor("sav", true))).toBe("/sav/commande");
  });

  const ENTREPOT = ["/warehouse/prelevement", "/warehouse/emballage", "/warehouse/depart", "/warehouse/reception", "/warehouse/receiving", "/warehouse/putaway", "/warehouse/returns", "/warehouse/stock", "/warehouse/locations", "/warehouse/exceptions"];

  it("gives Entrepôt the logistics pages and nothing else (Théo, 2026-12-11; Départ and Réception added 2026-12-17)", () => {
    expect(groupHrefs("entrepot", true, true)).toEqual(ENTREPOT);
    expect(hrefs("logistics")).toEqual(ENTREPOT);
    expect(navGroupsFor("logistics", true, null, true)[0]?.sections[0]?.links[1]).toEqual({ label: "Emballage", href: "/warehouse/emballage" });
  });

  it("marks Emballage « à blanc » until the warehouse really ships, and never lists the old /scan", () => {
    const [entrepot] = navGroupsFor("logistics", true);
    expect(entrepot?.sections[0]?.links[1]).toEqual({ label: "Emballage (à blanc)", href: "/warehouse/emballage" });
    for (const live of [false, true]) expect(hrefs("logistics", true, undefined, live).some((h) => h.startsWith("/scan"))).toBe(false);
    // Module off (production today): the team keeps its real tools, /scan first.
    expect(hrefs("logistics", false)).toEqual(["/scan", "/scan/direct-delivery", "/restock", "/ops/retours", "/decathlon/returns"]);
    expect(viewHome("entrepot", false, false)).toBe("/scan");
  });

  it("never leaves the Entrepôt menu empty when the warehouse module is off", () => {
    const [entrepot] = navGroupsFor("logistics", false, null, true);
    expect(entrepot?.label).toBe("Entrepôt");
    expect(entrepot?.sections.map((s) => s.title)).toEqual(["Expédition et retours"]);
    expect(entrepot?.emptyNote).toBe(WAREHOUSE_OFF_NOTE);
    expect(navGroupsFor("admin", false, "entrepot", true).map((g) => g.label)).toEqual(["Entrepôt"]);
  });

  it("gives Admin the open orders, the SAV questions, the purchases and the warehouse settings", () => {
    expect(groupHrefs("admin")).toEqual(["/admin", "/admin/commandes", "/sav/demandes", "/sav/decisions", "/admin/achats", "/aubonne/scanner", "/admin/fournisseurs", "/admin/fournisseur-test", "/admin/releve-prix", "/admin/prix-stock", "/admin/canaux", "/admin/prix-stock?vue=ventes", "/admin/ads-analytics", "/warehouse/stations", "/warehouse/partners", "/warehouse/partners/accounts", "/warehouse/partners/applications"]);
    // Module off: the warehouse settings go away, the purchases stay.
    expect(groupHrefs("admin", false)).toEqual(["/admin", "/admin/commandes", "/sav/demandes", "/sav/decisions", "/admin/achats", "/aubonne/scanner", "/admin/fournisseurs", "/admin/fournisseur-test", "/admin/releve-prix", "/admin/prix-stock", "/admin/canaux", "/admin/prix-stock?vue=ventes", "/admin/ads-analytics"]);
  });

  it("keeps every older page in Legacy, nothing in the views", () => {
    const legacy = groupHrefs("legacy");
    // Once Emballage ships for real; before, /scan and /scan/direct-delivery are also in Entrepôt.
    const views = [...groupHrefs("entrepot", true, true), ...groupHrefs("admin")];
    const moved = [
      "/ops/a-traiter", "/", "/galaxus/direct-delivery", "/galaxus/warehouse", "/galaxus/warehouse-shipments", "/decathlon/orders",
      "/restock", "/decathlon/returns",
      "/admin/resume", "/galaxus/routing-issues", "/finance/admin",
      "/health", "/cash-flow", "/partners/dashboard", "/scraper", "/aubonne", "/tv",
    ];
    for (const href of moved) {
      expect(legacy, href).toContain(href);
      expect(views, href).not.toContain(href);
    }
    // Purchases and shop prices belong to Admin, never to Legacy (Théo, 2026-12-11).
    for (const href of ["/admin/achats", "/admin/fournisseurs", "/admin/fournisseur-test", "/admin/releve-prix", "/admin/prix-stock"]) {
      expect(legacy, href).not.toContain(href);
      expect(groupHrefs("admin"), href).toContain(href);
    }
    // A page is listed once: no view entry is repeated in Legacy.
    for (const href of views) expect(legacy, href).not.toContain(href);
  });

  it("never lists a page that only redirects to a new desk (lot 8), but keeps the old tools", () => {
    for (const live of [false, true]) {
      const all = hrefs("admin", true, undefined, live);
      for (const href of REDIRECTED_PAGES) expect(all, href).not.toContain(href);
    }
    const legacy = navGroupsFor("admin", true).find((g) => g.key === "legacy");
    const tools = legacy?.sections.find((s) => s.title === "Anciens écrans (outils)");
    expect(tools?.links.map((l) => l.href)).toEqual(["/ops/a-traiter", "/", "/galaxus", "/galaxus/direct-delivery", "/galaxus/warehouse", "/galaxus/warehouse-shipments", "/decathlon/orders", "/restock"]);
    expect(legacy?.sections.map((s) => s.title)).not.toContain("Scan");
    // Every redirect still has a page.tsx (the redirect itself), so old links never 404.
    for (const href of REDIRECTED_PAGES) expect(existsSync(join(process.cwd(), "app", href, "page.tsx")), href).toBe(true);
  });

  it("keeps Legacy, finance and health away from logistics and SAV", () => {
    for (const role of ["logistics", "sav"] as const) {
      expect(navGroupsFor(role, true).some((g) => g.key === "legacy")).toBe(false);
      expect(hrefs(role).some((h) => h.startsWith("/finance") || h.startsWith("/health") || h === "/")).toBe(false);
    }
  });

  it("keeps the old warehouse orders page (purchases) for the owner only", () => {
    expect(navGroupsFor("admin", true).find((g) => g.key === "legacy")?.sections.flatMap((s) => s.links)).toContainEqual({ label: "Commandes entrepôt (ancien)", href: "/warehouse/orders" });
    for (const live of [false, true]) expect(hrefs("logistics", true, undefined, live)).not.toContain("/warehouse/orders");
    // The warehouse side rail (logistics) no longer lists it, and the page sends non-admins away.
    const shell = readFileSync(join(process.cwd(), "app/warehouse/_components/Shell.tsx"), "utf8");
    expect(shell).not.toMatch(/href: "\/warehouse\/orders"/);
    const page = readFileSync(join(process.cwd(), "app/warehouse/orders/page.tsx"), "utf8");
    expect(page).toMatch(/<AdminOnly>/);
  });

  it("keeps the old shop stock comparison for the owner only", () => {
    expect(navGroupsFor("admin", true).find((g) => g.key === "legacy")?.sections.flatMap((s) => s.links)).toContainEqual({ label: "Entrepôt et boutique (ancien)", href: "/warehouse/shop-stock" });
    for (const live of [false, true]) expect(hrefs("logistics", true, undefined, live)).not.toContain("/warehouse/shop-stock");
    const shell = readFileSync(join(process.cwd(), "app/warehouse/_components/Shell.tsx"), "utf8");
    expect(shell).not.toMatch(/href: "\/warehouse\/shop-stock"/);
    const page = readFileSync(join(process.cwd(), "app/warehouse/shop-stock/page.tsx"), "utf8");
    expect(page).toMatch(/<AdminOnly>/);
  });

  it("hides the warehouse stock screens of Legacy while the module is off", () => {
    expect(groupHrefs("legacy", false).some((h) => h.startsWith("/warehouse"))).toBe(false);
    expect(groupHrefs("legacy", false)).toContain("/ops/a-traiter");
  });

  it("highlights one entry, the most specific", () => {
    const groups = navGroupsFor("admin", true);
    expect(activeHref("/ops/retours/nouveau", groups)).toBe("/ops/retours");
    expect(activeHref("/warehouse/stock/abc", groups)).toBe("/warehouse/stock");
    expect(activeHref("/admin/fournisseurs/abc", groups)).toBe("/admin/fournisseurs");
    expect(activeHref("/admin", groups)).toBe("/admin");
  });
});

describe("view switch", () => {
  it("gives the owner two views and every other role its single one", () => {
    expect(viewsFor("admin")).toEqual(["entrepot", "admin"]);
    expect(viewsFor("logistics")).toEqual(["entrepot"]);
    expect(viewsFor("sav")).toEqual(["sav"]);
  });

  it("shows only the chosen view's menu, Legacy under Admin only", () => {
    expect(navGroupsFor("admin", true, "entrepot").map((g) => g.label)).toEqual(["Entrepôt"]);
    expect(navGroupsFor("sav", true, "sav").map((g) => g.label)).toEqual(["SAV"]);
    expect(navGroupsFor("admin", true, "admin").map((g) => g.label)).toEqual(["Admin", "Legacy"]);
  });

  it("remembers a valid choice and falls back to the role's own view", () => {
    // A browser that remembered the removed SAV view falls back to Admin.
    expect(resolveView("admin", "sav")).toBe("admin");
    expect(resolveView("admin", null)).toBe("admin");
    expect(resolveView("admin", "legacy")).toBe("admin");
    expect(resolveView("logistics", "admin")).toBe("entrepot");
    expect(resolveView("sav", "entrepot")).toBe("sav");
  });

  it("lands each view on its home page", () => {
    for (const live of [false, true]) expect(viewHome("entrepot", live)).toBe("/warehouse/emballage");
    expect(viewHome("sav")).toBe("/sav/commande");
    expect(viewHome("admin")).toBe("/admin");
  });

  it("follows a page that only another view lists", () => {
    expect(viewOfPath("/warehouse/emballage", "admin", true, "admin")).toBe("entrepot");
    expect(viewOfPath("/sav/gorgias", "admin", true, "entrepot")).toBe("admin");
    // The old /restock is only in Legacy, under Admin.
    for (const live of [false, true]) expect(viewOfPath("/restock", "admin", true, "entrepot", live)).toBe("admin");
    expect(viewOfPath("/restock", "admin", true, "admin")).toBeNull();
    // /scan is a redirect now: no view lists it.
    expect(viewOfPath("/scan", "admin", true, "entrepot", true)).toBeNull();
    expect(viewOfPath("/ops/retours", "admin", true, "admin")).toBeNull();
    expect(viewOfPath("/nowhere", "admin", true, "admin")).toBeNull();
  });
});
