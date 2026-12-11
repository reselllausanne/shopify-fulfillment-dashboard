import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WAREHOUSE_OFF_NOTE, activeHref, navGroupsFor, resolveView, viewHome, viewOfPath, viewsFor, type NavRole, type NavView } from "./navConfig";

const hrefs = (role: NavRole, warehouse = true, view?: NavView, shipLive = false) =>
  navGroupsFor(role, warehouse, view, shipLive).flatMap((g) => g.sections.flatMap((s) => s.links.map((l) => l.href)));
const groupHrefs = (key: string, warehouse = true, shipLive = false) =>
  navGroupsFor("admin", warehouse, null, shipLive)
    .filter((g) => g.key === key)
    .flatMap((g) => g.sections.flatMap((s) => s.links.map((l) => l.href)));

describe("single staff menu", () => {
  it("links only to pages that exist", () => {
    for (const href of hrefs("admin")) {
      const page = join(process.cwd(), "app", href, "page.tsx");
      expect(existsSync(page), href).toBe(true);
    }
  });

  it("shows admin the three views and the folded Legacy group", () => {
    const groups = navGroupsFor("admin", true);
    expect(groups.map((g) => g.label)).toEqual(["Entrepôt", "SAV", "Admin", "Legacy"]);
    expect(groups.find((g) => g.key === "legacy")?.collapsed).toBe(true);
  });

  it("keeps SAV to its own pages", () => {
    expect(hrefs("sav")).toEqual(["/sav", "/sav/commande", "/sav/gorgias", "/sav/demandes", "/sav/taches", "/sav/assistant", "/ops/retours", "/ops/retours/nouveau"]);
  });

  it("opens the SAV space on its day screen", () => {
    expect(navGroupsFor("sav", true)[0]?.sections[0]?.links[0]).toEqual({ label: "Aujourd'hui", href: "/sav" });
    expect(activeHref("/sav/taches", navGroupsFor("sav", true))).toBe("/sav/taches");
  });

  it("gives Entrepôt only pick and pack once Emballage really ships", () => {
    expect(groupHrefs("entrepot", true, true)).toEqual(["/warehouse/prelevement", "/warehouse/emballage"]);
    expect(navGroupsFor("logistics", true, null, true).flatMap((g) => g.sections.flatMap((s) => s.links))).toEqual([
      { label: "Prélèvement", href: "/warehouse/prelevement" },
      { label: "Emballage", href: "/warehouse/emballage" },
    ]);
  });

  it("keeps the real shipping (/scan) in Entrepôt while Emballage runs à blanc", () => {
    const [entrepot] = navGroupsFor("logistics", true);
    expect(entrepot?.sections.map((s) => s.title)).toEqual(["Expédier", "Expédition réelle"]);
    expect(entrepot?.sections[0]?.links[1]).toEqual({ label: "Emballage (à blanc)", href: "/warehouse/emballage" });
    expect(hrefs("logistics")).toEqual(["/warehouse/prelevement", "/warehouse/emballage", "/scan", "/scan/direct-delivery"]);
    // Module off in production today: the real shipping stays listed.
    expect(hrefs("logistics", false)).toEqual(["/scan", "/scan/direct-delivery"]);
  });

  it("says the warehouse module is off instead of an empty Entrepôt menu", () => {
    const [entrepot] = navGroupsFor("logistics", false, null, true);
    expect(entrepot?.label).toBe("Entrepôt");
    expect(entrepot?.sections).toEqual([]);
    expect(entrepot?.emptyNote).toBe(WAREHOUSE_OFF_NOTE);
    expect(navGroupsFor("admin", false, "entrepot", true).map((g) => g.label)).toEqual(["Entrepôt"]);
  });

  it("gives Admin one entry, the open orders", () => {
    expect(groupHrefs("admin")).toEqual(["/admin"]);
  });

  it("keeps every older page in Legacy, nothing in the views", () => {
    const legacy = groupHrefs("legacy");
    // Once Emballage ships for real; before, /scan and /scan/direct-delivery are also in Entrepôt.
    const views = [...groupHrefs("entrepot", true, true), ...groupHrefs("admin")];
    const moved = [
      "/ops/a-traiter", "/", "/galaxus/direct-delivery", "/galaxus/warehouse", "/galaxus/warehouse-shipments", "/decathlon/orders",
      "/scan", "/scan/direct-delivery", "/scan/stats", "/restock", "/decathlon/returns", "/warehouse/receiving",
      "/admin/resume", "/admin/achats", "/admin/fournisseurs", "/admin/releve-prix", "/galaxus/routing-issues", "/finance/admin",
      "/dashboard", "/galaxus/dashboard", "/health", "/cash-flow", "/partners/dashboard", "/scraper", "/aubonne", "/tv",
    ];
    for (const href of moved) {
      expect(legacy, href).toContain(href);
      expect(views, href).not.toContain(href);
    }
    expect([...legacy, ...views]).not.toContain("/warehouse/returns");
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
    expect(groupHrefs("legacy", false)).toContain("/admin/fournisseurs");
  });

  it("highlights one entry, the most specific", () => {
    const groups = navGroupsFor("admin", true);
    expect(activeHref("/ops/retours/nouveau", groups)).toBe("/ops/retours/nouveau");
    expect(activeHref("/warehouse/stock/abc", groups)).toBe("/warehouse/stock");
    expect(activeHref("/admin/fournisseurs/abc", groups)).toBe("/admin/fournisseurs");
    expect(activeHref("/admin", groups)).toBe("/admin");
  });
});

describe("view switch", () => {
  it("gives the owner three views and every other role its single one", () => {
    expect(viewsFor("admin")).toEqual(["entrepot", "sav", "admin"]);
    expect(viewsFor("logistics")).toEqual(["entrepot"]);
    expect(viewsFor("sav")).toEqual(["sav"]);
  });

  it("shows only the chosen view's menu, Legacy under Admin only", () => {
    expect(navGroupsFor("admin", true, "entrepot").map((g) => g.label)).toEqual(["Entrepôt"]);
    expect(navGroupsFor("admin", true, "sav").map((g) => g.label)).toEqual(["SAV"]);
    expect(navGroupsFor("admin", true, "admin").map((g) => g.label)).toEqual(["Admin", "Legacy"]);
  });

  it("remembers a valid choice and falls back to the role's own view", () => {
    expect(resolveView("admin", "sav")).toBe("sav");
    expect(resolveView("admin", null)).toBe("admin");
    expect(resolveView("admin", "legacy")).toBe("admin");
    expect(resolveView("logistics", "admin")).toBe("entrepot");
    expect(resolveView("sav", "entrepot")).toBe("sav");
  });

  it("lands each view on its home page", () => {
    expect(viewHome("entrepot")).toBe("/scan");
    expect(viewHome("entrepot", true)).toBe("/warehouse/emballage");
    expect(viewHome("sav")).toBe("/sav");
    expect(viewHome("admin")).toBe("/admin");
  });

  it("follows a page that only another view lists", () => {
    expect(viewOfPath("/warehouse/emballage", "admin", true, "admin")).toBe("entrepot");
    expect(viewOfPath("/sav/gorgias", "admin", true, "entrepot")).toBe("sav");
    expect(viewOfPath("/scan", "admin", true, "sav")).toBe("entrepot");
    expect(viewOfPath("/scan", "admin", true, "sav", true)).toBe("admin");
    expect(viewOfPath("/scan", "admin", true, "admin")).toBeNull();
    expect(viewOfPath("/ops/retours", "admin", true, "sav")).toBeNull();
    expect(viewOfPath("/nowhere", "admin", true, "admin")).toBeNull();
  });
});
