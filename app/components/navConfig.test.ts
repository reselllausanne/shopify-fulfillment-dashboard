import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { activeHref, navGroupsFor, resolveView, viewHome, viewOfPath, viewsFor, type NavRole, type NavView } from "./navConfig";

const hrefs = (role: NavRole, warehouse = true, view?: NavView) =>
  navGroupsFor(role, warehouse, view).flatMap((g) => g.sections.flatMap((s) => s.links.map((l) => l.href)));

describe("single staff menu", () => {
  it("links only to pages that exist", () => {
    for (const href of hrefs("admin")) {
      const page = join(process.cwd(), "app", href, "page.tsx");
      expect(existsSync(page), href).toBe(true);
    }
  });

  it("shows admin the three spaces and the folded Legacy group", () => {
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
    expect(activeHref("/sav", navGroupsFor("sav", true))).toBe("/sav");
  });

  it("keeps finance, health and Legacy away from logistics", () => {
    expect(navGroupsFor("logistics", true).map((g) => g.label)).toEqual(["Entrepôt"]);
    expect(hrefs("logistics").some((h) => h.startsWith("/finance") || h.startsWith("/health") || h === "/")).toBe(false);
  });

  it("hides the stock screens while the warehouse module is disabled", () => {
    expect(hrefs("admin", false).some((h) => h.startsWith("/warehouse"))).toBe(false);
    expect(hrefs("admin", true)).toContain("/warehouse/receiving");
  });

  it("keeps the purchasing tools in the Admin view with the warehouse module off", () => {
    const admin = hrefs("admin", false, "admin");
    expect(admin).toEqual(expect.arrayContaining(["/admin", "/admin/achats", "/admin/fournisseurs", "/admin/releve-prix", "/sav/demandes", "/galaxus/routing-issues"]));
  });

  it("highlights one entry, the most specific", () => {
    const groups = navGroupsFor("admin", true);
    expect(activeHref("/ops/retours/nouveau", groups)).toBe("/ops/retours/nouveau");
    expect(activeHref("/warehouse/stock/abc", groups)).toBe("/warehouse/stock");
    expect(activeHref("/scan", groups)).toBe("/scan");
    expect(activeHref("/admin/fournisseurs/abc", groups)).toBe("/admin/fournisseurs");
  });
});

describe("view switch", () => {
  it("gives the owner three views and every other role its single one", () => {
    expect(viewsFor("admin")).toEqual(["entrepot", "sav", "admin"]);
    expect(viewsFor("logistics")).toEqual(["entrepot"]);
    expect(viewsFor("sav")).toEqual(["sav"]);
  });

  it("shows only the chosen view's menu, Legacy under Admin only", () => {
    expect(navGroupsFor("admin", false, "entrepot").map((g) => g.label)).toEqual(["Entrepôt"]);
    expect(navGroupsFor("admin", false, "sav").map((g) => g.label)).toEqual(["SAV"]);
    expect(navGroupsFor("admin", false, "admin").map((g) => g.label)).toEqual(["Admin", "Legacy"]);
  });

  it("moves the old pages out of the daily views", () => {
    const daily = [...hrefs("admin", true, "entrepot"), ...hrefs("admin", true, "sav"), ...navGroupsFor("admin", true, "admin").filter((g) => g.key === "admin").flatMap((g) => g.sections.flatMap((s) => s.links.map((l) => l.href)))];
    for (const old of ["/", "/dashboard", "/galaxus/dashboard", "/galaxus/db", "/health", "/cash-flow", "/partners/dashboard", "/scraper", "/aubonne", "/tv"]) {
      expect(daily, old).not.toContain(old);
      expect(hrefs("admin", true, "admin"), old).toContain(old);
    }
  });

  it("remembers a valid choice and falls back to the role's own view", () => {
    expect(resolveView("admin", "sav")).toBe("sav");
    expect(resolveView("admin", null)).toBe("admin");
    expect(resolveView("admin", "legacy")).toBe("admin");
    expect(resolveView("logistics", "admin")).toBe("entrepot");
    expect(resolveView("sav", "entrepot")).toBe("sav");
  });

  it("lands each view on its home page", () => {
    expect(viewHome("entrepot")).toBe("/ops/a-traiter");
    expect(viewHome("sav")).toBe("/sav");
    expect(viewHome("admin")).toBe("/admin");
  });

  it("follows a page that only another view lists", () => {
    expect(viewOfPath("/scan", "admin", false, "admin")).toBe("entrepot");
    expect(viewOfPath("/sav/gorgias", "admin", false, "entrepot")).toBe("sav");
    expect(viewOfPath("/ops/retours", "admin", false, "sav")).toBeNull();
    expect(viewOfPath("/sav/demandes", "admin", false, "admin")).toBeNull();
    expect(viewOfPath("/nowhere", "admin", false, "admin")).toBeNull();
  });
});
