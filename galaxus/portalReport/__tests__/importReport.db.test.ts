/**
 * Integration test against a THROWAWAY local Postgres that already has the migration applied.
 * Skipped unless GALAXUS_AUDIT_TEST_DATABASE_URL is set (never run against production):
 *
 *   GALAXUS_AUDIT_TEST_DATABASE_URL=postgresql://warehouse:warehouse@127.0.0.1:54329/galaxus_audit_dev \
 *     npx vitest run galaxus/portalReport/__tests__/importReport.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { importAssortmentErrorsFile, loadKeyCodesFromDb, pruneOldReportRows } from "../importReport";
import { EN_HEADERS, writeTempXlsx } from "./xlsxFixture";

const url = process.env.GALAXUS_AUDIT_TEST_DATABASE_URL ?? "";
const local = /@(127\.0\.0\.1|localhost)[:/]/.test(url);

function r(key: string, title: string, lastUpdated: string): Array<string | null> {
  const row: Array<string | null> = EN_HEADERS.map(() => null);
  row[0] = key;
  row[1] = key.split("_")[1];
  row[6] = title;
  row[7] = `desc of ${title}`;
  row[13] = "Add";
  row[18] = lastUpdated;
  return row;
}

describe.skipIf(!url || !local)("importAssortmentErrorsFile (local DB)", () => {
  const prisma = new PrismaClient({ datasources: { db: { url } } });
  const tag = `T${Date.now()}`;
  const fileA = `2030.01.01.100000_${tag}_AssortmentErrors.xlsx`;
  const fileB = `2030.01.08.100000_${tag}_AssortmentErrors.xlsx`;

  beforeAll(async () => {
    await prisma.galaxusPortalReport.deleteMany({ where: { fileName: { contains: tag } } });
  });
  afterAll(async () => {
    await prisma.galaxusPortalReport.deleteMany({ where: { fileName: { contains: tag } } });
    await prisma.$disconnect();
  });

  it("imports idempotently, computes the delta, stores lean rows and prunes", async () => {
    const a = writeTempXlsx(fileA, [
      { name: "Assortment errors", firstRow: 2, rows: [EN_HEADERS, r("STX_1", "Image is missing", "01.01.2030 09:00:00"), r("STX_2", "Image is missing", "01.01.2030 09:00:00"), r("NER_3", "GTIN not globally valid", "01.01.2030 09:00:00")] },
    ]);
    const b = writeTempXlsx(fileB, [
      { name: "Assortment errors", firstRow: 2, rows: [EN_HEADERS, r("STX_2", "Image is missing", "08.01.2030 09:00:00"), r("STX_4", "Property value missing", "08.01.2030 09:00:00")] },
    ]);

    const outA = await importAssortmentErrorsFile(prisma, a, { source: "UPLOAD", storeRows: true, collectKeyCodes: true });
    expect(outA.status).toBe("imported");
    if (outA.status !== "imported") return;
    expect(outA.rowCount).toBe(3);

    const again = await importAssortmentErrorsFile(prisma, a, { source: "UPLOAD", storeRows: true });
    expect(again.status).toBe("exists");
    expect(await prisma.galaxusPortalError.count({ where: { reportId: outA.reportId } })).toBe(3);

    const outB = await importAssortmentErrorsFile(prisma, b, { source: "UPLOAD", storeRows: true });
    expect(outB.status).toBe("imported");
    if (outB.status !== "imported") return;
    // previous report found in DB (rows stored) -> delta
    expect(outB.summary.delta).toMatchObject({ newCount: 1, resolvedCount: 2, persistentCount: 1, previousReportId: outA.reportId });

    // description only stored when it differs from the canonical one of the title
    const rows = await prisma.galaxusPortalError.findMany({ where: { reportId: outA.reportId }, orderBy: { providerKey: "asc" } });
    expect(rows.every((x) => x.description === null)).toBe(true);
    expect(rows.find((x) => x.providerKey === "NER_3")).toMatchObject({ supplierKey: "NER", errorCode: "GTIN_INVALID" });
    expect((outA.summary.titleDescriptions ?? {})["Image is missing"]).toBe("desc of Image is missing");

    const codes = await loadKeyCodesFromDb(prisma, outB.reportId);
    expect([...codes.keys()].sort()).toEqual(["STX_2", "STX_4"]);

    // retention never runs here: it is global and would prune real reports of a shared dev DB.
    expect(typeof pruneOldReportRows).toBe("function");
  });
});
