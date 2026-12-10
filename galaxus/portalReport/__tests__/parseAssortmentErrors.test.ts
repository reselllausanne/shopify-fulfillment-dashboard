import { describe, expect, it } from "vitest";
import {
  cleanGtin,
  mapHeaderRow,
  parseAssortmentErrorsXlsx,
  parsePortalDate,
  reportDateFromFileName,
  type PortalErrorRow,
} from "../parseAssortmentErrors";
import { EN_HEADERS, writeTempXlsx } from "./xlsxFixture";

function row(over: Record<number, string | null>): Array<string | null> {
  const base: Array<string | null> = EN_HEADERS.map(() => null);
  for (const [i, v] of Object.entries(over)) base[Number(i)] = v;
  return base;
}

const DATA = [
  row({ 0: "NER_000000001007", 1: "00000000001007", 3: "T-Shirt & Co", 4: "LeBram", 6: "GTIN not globally valid", 7: "GTIN must comply", 10: "00000000001007", 12: "Gtin", 13: "Add", 14: "25.11.2026 14:22:43", 18: "25.11.2026 14:03:55" }),
  row({ 0: "STX_198480965312", 1: "198480965312", 6: "Property value missing", 12: "SpecificationValue", 13: "Add", 14: "01.07.2026 09:00:00", 18: "26.11.2026 20:12:23" }),
  row({ 0: "STX_198480965312", 1: "198480965312", 6: "Image is missing", 13: "Add" }),
  row({ 0: null, 6: "orphan row without key" }),
];

describe("parseAssortmentErrorsXlsx", () => {
  it("parses the real layout (banner row 1, headers row 2, summary sheet first)", async () => {
    const path = writeTempXlsx("2026.11.26.191437_AssortmentErrors.xlsx", [
      { name: "Error summary", rows: [["Summary"], ["Property value missing", "29294"]] },
      { name: "Assortment errors", firstRow: 2, rows: [EN_HEADERS, ...DATA] },
    ]);
    const rows: PortalErrorRow[] = [];
    const res = await parseAssortmentErrorsXlsx(path, { onRow: (r) => void rows.push(r) });
    expect(res.sheetName).toBe("Assortment errors");
    expect(res.rowCount).toBe(3);
    expect(res.skippedRows).toBe(1);
    expect(rows[0]).toMatchObject({
      providerKey: "NER_000000001007",
      gtin: "00000000001007",
      supplierKey: "NER",
      productName: "T-Shirt & Co",
      errorCode: "GTIN_INVALID",
      actionType: "Add",
      feedField: "Gtin",
    });
    expect(rows[1].supplierKey).toBe("STX");
    expect(rows[1].errorCode).toBe("SPEC_MISSING");
    expect(rows[2].errorCode).toBe("IMAGE_MISSING");
    // 25.11.2026 14:22:43 Zurich (CET, UTC+1) = 13:22:43Z
    expect(rows[0].failureDate?.toISOString()).toBe("2026-11-25T13:22:43.000Z");
    // 01.07.2026 09:00 Zurich (CEST, UTC+2) = 07:00Z
    expect(rows[1].failureDate?.toISOString()).toBe("2026-07-01T07:00:00.000Z");
    // 26.11.2026 20:12:23 Zurich = 19:12:23Z
    expect(res.maxLastUpdated?.toISOString()).toBe("2026-11-26T19:12:23.000Z");
    expect(res.summary?.rows[1]).toEqual(["Property value missing", "29294"]);
  });

  it("is tolerant to column order and picks the errors sheet even when listed first", async () => {
    const headers = ["Error Title", "GTIN", "Partner Product Id", "Action Type"];
    const path = writeTempXlsx("x.xlsx", [
      { name: "Assortment errors", rows: [["noise"], headers, ["Image is missing", "123", "REI_4000000000001", "Add"]], inline: true },
      { name: "Error summary", rows: [["a"]] },
    ]);
    const out: PortalErrorRow[] = [];
    await parseAssortmentErrorsXlsx(path, { onRow: (r) => void out.push(r) });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ providerKey: "REI_4000000000001", gtin: "123", errorCode: "IMAGE_MISSING", supplierKey: "REI" });
  });

  it("maps German and French headers and sheet names", async () => {
    const de = ["Partner-Produkt-ID", "GTIN", "Fehlertitel", "Fehlerbeschreibung", "Aktionstyp", "Fehlerdatum"];
    const path = writeTempXlsx("de.xlsx", [
      { name: "Sortimentsfehler", rows: [de, ["WEL_4005556000001", "4005556000001", "GTIN nicht global gültig", "…", "Add", "02.03.2026 10:00:00"]] },
    ]);
    const out: PortalErrorRow[] = [];
    await parseAssortmentErrorsXlsx(path, { onRow: (r) => void out.push(r) });
    expect(out[0]).toMatchObject({ providerKey: "WEL_4005556000001", errorCode: "GTIN_INVALID", actionType: "Add" });
    const fr = mapHeaderRow(new Map([[0, "ID du produit partenaire"], [1, "Titre de l'erreur"]]));
    expect(fr).toEqual({ providerKey: 0, errorTitle: 1 });
  });

  it("fails loudly when no headers row exists", async () => {
    const path = writeTempXlsx("n.xlsx", [{ name: "Sheet1", rows: [["foo", "bar"], ["1", "2"]] }]);
    await expect(parseAssortmentErrorsXlsx(path, { onRow: () => undefined })).rejects.toThrow(/no sheet/);
  });
});

describe("helpers", () => {
  it("parsePortalDate handles portal, ISO and Excel serial formats", () => {
    expect(parsePortalDate("26.11.2026 19:12:23")?.toISOString()).toBe("2026-11-26T18:12:23.000Z");
    expect(parsePortalDate("2026-11-26 19:12:23")?.toISOString()).toBe("2026-11-26T18:12:23.000Z");
    expect(parsePortalDate("26.11.2026")?.toISOString()).toBe("2026-11-25T23:00:00.000Z");
    expect(parsePortalDate("46352.5")?.toISOString()).toBe("2026-11-26T12:00:00.000Z");
    expect(parsePortalDate("")).toBeNull();
    expect(parsePortalDate("garbage")).toBeNull();
  });

  it("reportDateFromFileName reads the portal file name as UTC", () => {
    expect(reportDateFromFileName("2026.11.26.191437_AssortmentErrors.xlsx")?.toISOString()).toBe("2026-11-26T19:14:37.000Z");
    expect(reportDateFromFileName("foo.xlsx")).toBeNull();
  });

  it("cleanGtin keeps digit strings and repairs Excel numbers", () => {
    expect(cleanGtin("00000000001007")).toBe("00000000001007");
    expect(cleanGtin("198480965312.0")).toBe("198480965312");
    expect(cleanGtin("1.98480965312E+11")).toBe("198480965312");
    expect(cleanGtin(null)).toBeNull();
  });
});
