import { describe, expect, it } from "vitest";
import { extractArchivedFileLinks, extractFeedDetailsLinks, looksLikeLoginPage, parseAssortmentOverviewRows } from "../portalHtml";

describe("extractArchivedFileLinks", () => {
  const href =
    "/ui/ProviderOfferIntegration/MyCatalogueFeeds/DownloadArchivedFile?dataSourceGuid=e6fc3db4&amp;filePath=resell%2FProductData%2FPriceData_resell_lausanne_assortment.csv&amp;versionId=2026-11-24T12%3A59%3A05&amp;containerName=provider-files&amp;timestampCet=2026.11.24.135905";
  it("parses and decodes archived file links, dedupes, pins the host", () => {
    const html = `<a href="${href}">Download</a><a href="${href}">again</a><a href="https://evil.example/DownloadArchivedFile?x=1">no</a>`;
    const links = extractArchivedFileLinks(html);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({
      dataSourceGuid: "e6fc3db4",
      filePath: "resell/ProductData/PriceData_resell_lausanne_assortment.csv",
      fileName: "PriceData_resell_lausanne_assortment.csv",
      containerName: "provider-files",
      timestampCet: "2026.11.24.135905",
    });
    expect(links[0].url.startsWith("https://partner.galaxus.ch/ui/")).toBe(true);
  });
  it("returns [] when there is nothing", () => {
    expect(extractArchivedFileLinks("<html></html>")).toEqual([]);
  });
});

describe("extractFeedDetailsLinks", () => {
  it("lists distinct DataSourceGuids", () => {
    const html = `<a href="https://partner.galaxus.ch/ui/ProviderOfferIntegration/MyCatalogueFeeds/ShowMyFeedDetails?DataSourceGuid=AAA">Details</a>
      <a href="/ui/ProviderOfferIntegration/MyCatalogueFeeds/ShowMyFeedDetails?DataSourceGuid=AAA">Details</a>
      <a href="/ui/ProviderOfferIntegration/MyCatalogueFeeds/ShowMyFeedDetails?DataSourceGuid=BBB">Details</a>`;
    expect(extractFeedDetailsLinks(html).map((l) => l.dataSourceGuid)).toEqual(["AAA", "BBB"]);
  });
});

describe("looksLikeLoginPage", () => {
  it("detects expired sessions", () => {
    expect(looksLikeLoginPage({ status: 401, url: "https://partner.galaxus.ch/x", contentType: "text/html", body: "" })).toBe(true);
    expect(looksLikeLoginPage({ status: 200, url: "https://partner.galaxus.ch/en/login", contentType: "text/html", body: "" })).toBe(true);
    expect(looksLikeLoginPage({ status: 200, url: "https://partner.galaxus.ch/x", contentType: "text/html", body: '<input type="password">' })).toBe(true);
    expect(looksLikeLoginPage({ status: 200, url: "https://partner.galaxus.ch/x", contentType: "text/html", body: "<table></table>" })).toBe(false);
    expect(looksLikeLoginPage({ status: 200, url: "https://partner.galaxus.ch/x", contentType: "text/csv", body: "a,b" })).toBe(false);
  });
});

describe("parseAssortmentOverviewRows", () => {
  it("reads the result table by header names", () => {
    const html = `<table><tr><th>Partner Product Id</th><th>GTIN</th><th>Manufacturer Key</th><th>Product Name</th><th>Brand</th><th>Category</th><th>Price</th><th>Stock</th><th>Assortment Error</th></tr>
      <tr><td><a href="#">STX_198480965312</a></td><td>198480965312</td><td>HM9965-010</td><td>Nike &amp; Co</td><td>Nike</td><td>Bags</td><td>33.00</td><td>1</td><td></td></tr>
      <tr><td>NER_000000001007</td><td>00000000001007</td><td></td><td></td><td></td><td></td><td>33.00</td><td>0</td><td>GTIN not globally valid</td></tr></table>`;
    const rows = parseAssortmentOverviewRows(html);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ providerKey: "STX_198480965312", productName: "Nike & Co", stock: "1", assortmentError: "" });
    expect(rows[1]).toMatchObject({ providerKey: "NER_000000001007", assortmentError: "GTIN not globally valid" });
  });
  it("returns [] without a table or headers", () => {
    expect(parseAssortmentOverviewRows("<p>none</p>")).toEqual([]);
    expect(parseAssortmentOverviewRows("<table><tr><th>Foo</th></tr><tr><td>1</td></tr></table>")).toEqual([]);
  });
});
