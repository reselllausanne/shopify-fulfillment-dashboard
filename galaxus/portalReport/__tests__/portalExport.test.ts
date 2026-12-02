import { describe, expect, it } from "vitest";
import {
  applyPlaceholders,
  buildDeferredReportUrl,
  buildTriggerRequest,
  extractPageTokens,
  extractReportFilePaths,
  isXlsxBuffer,
  parseReportFilePath,
  parseTriggerCapture,
  redactForLog,
  RENDER_ENDPOINT,
} from "../portalExport";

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

describe("page tokens + trigger capture", () => {
  const html = `<form><input type="hidden" name="__RequestVerificationToken" value="CfDJ8abc"/><input type="text" name="q" value="x"></form>
    <meta name="csrf-token" content="meta123"><meta name="viewport" content="x">
    <div data-component="DownloadButtonInteractive" data-state="eyJ..."></div>
    <script>var cfg = {"c":"Dg...DownloadButtonInteractive","s":"zzz"};</script>`;

  it("extracts hidden inputs, token metas and component snippets", () => {
    const t = extractPageTokens(html);
    expect(t.hidden).toEqual({ __RequestVerificationToken: "CfDJ8abc" });
    expect(t.meta).toEqual({ "csrf-token": "meta123" });
    expect(t.componentSnippets).toHaveLength(2);
  });

  it("applies placeholders and fails loudly on unknown ones", () => {
    const t = extractPageTokens(html);
    expect(applyPlaceholders('{"t":"{{hidden:__RequestVerificationToken}}","m":"{{meta:csrf-token}}"}', t)).toBe('{"t":"CfDJ8abc","m":"meta123"}');
    expect(() => applyPlaceholders("{{hidden:nope}}", t)).toThrow(/not found/);
  });

  it("parses a capture, drops cookie-like headers and builds the request", () => {
    const cap = parseTriggerCapture(
      JSON.stringify({ body: '{"a":"{{hidden:__RequestVerificationToken}}"}', headers: { Cookie: "SECRET", "X-Csrf": "{{meta:csrf-token}}" }, contentType: "application/json" })
    );
    expect(cap.headers).toEqual({ "X-Csrf": "{{meta:csrf-token}}" });
    const req = buildTriggerRequest(cap, extractPageTokens(html));
    expect(req.url).toBe("https://partner.galaxus.ch" + RENDER_ENDPOINT);
    expect(req.headers).toEqual({ "content-type": "application/json", "x-csrf": "meta123" });
    expect(req.body).toBe('{"a":"CfDJ8abc"}');
    expect(JSON.stringify(req)).not.toContain("SECRET");
  });

  it("rejects bad captures and foreign hosts", () => {
    expect(() => parseTriggerCapture("not json")).toThrow(/valid JSON/);
    expect(() => parseTriggerCapture(JSON.stringify({ headers: {} }))).toThrow(/body/);
    expect(() => parseTriggerCapture(JSON.stringify({ body: "x", url: "https://evil.example/x" }))).toThrow(/partner\.galaxus\.ch/);
    expect(() => buildTriggerRequest({ body: "x", url: "//evil.example/x" }, { hidden: {}, meta: {}, componentSnippets: [] })).toThrow(/partner/);
  });

  it("redacts long opaque values for logs", () => {
    expect(redactForLog("ok " + "A".repeat(80) + " end")).toMatch(/^ok AAAAAA…\[80\] end$/);
  });
});
