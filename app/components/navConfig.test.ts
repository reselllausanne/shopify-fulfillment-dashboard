import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { activeHref, navGroupsFor, type NavRole } from "./navConfig";

const hrefs = (role: NavRole, warehouse = true) =>
  navGroupsFor(role, warehouse).flatMap((g) => g.sections.flatMap((s) => s.links.map((l) => l.href)));

describe("single staff menu", () => {
  it("links only to pages that exist", () => {
    for (const href of hrefs("admin")) {
      const page = join(process.cwd(), "app", href, "page.tsx");
      expect(existsSync(page), href).toBe(true);
    }
  });

  it("shows admin the three spaces", () => {
    expect(navGroupsFor("admin", true).map((g) => g.label)).toEqual(["Entrepôt", "SAV", "Admin"]);
  });

  it("keeps SAV to its own pages", () => {
    expect(hrefs("sav")).toEqual(["/sav/commande", "/sav/demandes", "/sav/taches", "/sav", "/ops/retours", "/ops/retours/nouveau"]);
  });

  it("keeps finance and health away from logistics", () => {
    expect(navGroupsFor("logistics", true).map((g) => g.label)).toEqual(["Entrepôt"]);
    expect(hrefs("logistics").some((h) => h.startsWith("/finance") || h.startsWith("/health"))).toBe(false);
  });

  it("hides the stock screens while the warehouse module is disabled", () => {
    expect(hrefs("admin", false).some((h) => h.startsWith("/warehouse"))).toBe(false);
    expect(hrefs("admin", true)).toContain("/warehouse/receiving");
  });

  it("highlights one entry, the most specific", () => {
    const groups = navGroupsFor("admin", true);
    expect(activeHref("/ops/retours/nouveau", groups)).toBe("/ops/retours/nouveau");
    expect(activeHref("/warehouse/stock/abc", groups)).toBe("/warehouse/stock");
    expect(activeHref("/scan", groups)).toBe("/scan");
  });
});
