import { describe, expect, it } from "vitest";
import { buildDeferredReportUrl, extractReportFilePaths, isXlsxBuffer, parseReportFilePath, redactForLog } from "../portalExport";

const PATH = "CatalogueItemIssues/14206883/2026.12.02.112117_AssortmentErrors.xlsx";

describe("report file paths", () => {
  it("parses the captured path (UTC timestamp, provider id)", () => {
    const p = parseReportFilePath(PATH)!;
    expect(p).toMatchObject({ providerId: "14206883", fileName: "2026.12.02.112117_AssortmentErrors.xlsx" });
    expect(p.timestampUtc?.toISOString()).toBe("2026-12-02T11:21:17.000Z");
    expect(parseReportFilePath("CatalogueItemIssues%2F14206883%2F2026.12.02.112117_AssortmentErrors.xlsx")?.filePath).toBe(PATH);
    expect(parseReportFilePath("../etc/passwd")).toBeNull();
    expect(parseReportFilePath("CatalogueItemIssues/abc/x.xlsx")).toBeNull();
  });

  it("finds paths in HTML, JSON-escaped and URL-encoded responses, newest first, deduped", () => {
    const text = `<a href="/ui/ProviderOfferIntegration/IssuesOverview/DownloadDeferredReport?filePath=CatalogueItemIssues%2F14206883%2F2026.12.01.080000_AssortmentErrors.xlsx">x</a>
      {"filePath":"CatalogueItemIssues\\/14206883\\/2026.12.02.112117_AssortmentErrors.xlsx"} ${PATH}`;
    const found = extractReportFilePaths(text);
    expect(found.map((f) => f.fileName)).toEqual(["2026.12.02.112117_AssortmentErrors.xlsx", "2026.12.01.080000_AssortmentErrors.xlsx"]);
    expect(extractReportFilePaths("nothing here")).toEqual([]);
  });

  it("builds the deferred-report URL like the captured request", () => {
    expect(buildDeferredReportUrl(PATH)).toBe(
      "https://partner.galaxus.ch/ui/ProviderOfferIntegration/IssuesOverview/DownloadDeferredReport?filePath=CatalogueItemIssues%2F14206883%2F2026.12.02.112117_AssortmentErrors.xlsx"
    );
  });

  it("recognises xlsx (zip) bytes", () => {
    expect(isXlsxBuffer(Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0]))).toBe(true);
    expect(isXlsxBuffer(Buffer.from("<html>"))).toBe(false);
  });
});

describe("log redaction", () => {
  it("redacts long opaque values for logs", () => {
    expect(redactForLog("ok " + "A".repeat(80) + " end")).toMatch(/^ok AAAAAA…\[80\] end$/);
  });
});
