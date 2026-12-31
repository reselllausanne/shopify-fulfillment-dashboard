import { afterEach, describe, expect, it, vi } from "vitest";
import { assortmentErrorsDue, errorRowsOf, fetchAssortmentErrorReport, fragmentOf, reportUrlOf, stateOf, storedRows, summarize } from "./assortmentErrors";
import { CookieJar } from "./portalDownload";

const ROOT =
  '<div stl-fragment-root stl-fragment="InteractiveDownloadButton" hx-ext="morphdom-swap" hx-post="/ui/providerofferintegration/_framework/stateless/v1/render/X.DownloadButtonInteractive" ' +
  'hx-vals="{&quot;__context.current-url&quot;:&quot;br:abc\\u002Bd=&quot;,&quot;__param.PartnerId&quot;:&quot;1&quot;,&quot;__param.IncludeProductsWithUnknownAvailability&quot;:&quot;false&quot;}" hx-swap="morphdom"><div id="InteractiveDownloadButton"></div></div>';

const state = (generated: boolean, inProgress: boolean, extra = "") =>
  `<div id="InteractiveDownloadButton"><input type="hidden" stl-state name="__state.InteractiveDownloadButton.ExcelGenerated" value="${generated}" />` +
  `<input type="hidden" stl-state name="__state.InteractiveDownloadButton.ExcelGenerationFailed" value="false" />` +
  `<input type="hidden" stl-state name="__state.InteractiveDownloadButton.ExcelGenerationInProgress" value="${inProgress}" />` +
  `<input type="hidden" stl-state name="__state.InteractiveDownloadButton.CorrelationId" value="%22c1%22" />${extra}</div>`;

const READY_SCRIPT = `<script> $(document).ready(async () => { const url = "/ui/ProviderOfferIntegration/IssuesOverview/DownloadDeferredReport?filePath=CatalogueItemIssues%2F1%2F2026.12.20_AssortmentErrors.xlsx"; const response = await fetch(url); }); </script>`;

describe("portal page reading", () => {
  it("reads the button's post target and values", () => {
    const f = fragmentOf(ROOT)!;
    expect(f.post).toBe("/ui/providerofferintegration/_framework/stateless/v1/render/X.DownloadButtonInteractive");
    expect(f.vals["__param.PartnerId"]).toBe("1");
    expect(f.vals["__context.current-url"]).toBe("br:abc+d=");
    expect(fragmentOf("<div>nothing</div>")).toBeNull();
  });

  it("carries the hidden state back as written", () => {
    expect(stateOf(state(false, true))).toMatchObject({
      "__state.InteractiveDownloadButton.ExcelGenerated": "false",
      "__state.InteractiveDownloadButton.ExcelGenerationInProgress": "true",
      "__state.InteractiveDownloadButton.CorrelationId": "%22c1%22",
    });
  });

  it("finds the file link once ready", () => {
    expect(reportUrlOf(READY_SCRIPT)).toBe("/ui/ProviderOfferIntegration/IssuesOverview/DownloadDeferredReport?filePath=CatalogueItemIssues%2F1%2F2026.12.20_AssortmentErrors.xlsx");
    expect(reportUrlOf("<div></div>")).toBeNull();
  });
});

describe("report rows", () => {
  const head = ["Partner Product Id", "GTIN", "ManufacturerKey", "Product Name", "Brand", "Category", "Error Title", "Error Description", "Further information", "Affected Countries", "Error Value", "Link", "Partner Feed Field", "Action Type", "Failure Date"];
  const row = (key: string, title: string, further = "") => [key, "0123", "m", "Name", "Brand", "Mode > Schuhe", title, "desc", further, "", "", "", "SpecificationValue", "Add", "13.11.2026 20:53:14"];

  it("one line per product and error, duplicates dropped", () => {
    const rows = errorRowsOf([head, row("STX_1", "Image is missing"), row("STX_1", "Property value missing", "Shoe size (EU)"), row("STX_1", "Image is missing"), row("NER_2", "GTIN not globally valid")]);
    expect(rows).toHaveLength(3);
    expect(rows[1]).toMatchObject({ providerKey: "STX_1", errorTitle: "Property value missing", further: "Shoe size (EU)", gtin: "0123", failureDate: "13.11.2026 20:53:14" });
  });

  it("refuses a sheet without the key columns", () => {
    expect(() => errorRowsOf([["a", "b"], ["1", "2"]])).toThrow(/colonnes/);
  });

  it("summary counts products, suppliers and missing specifications", () => {
    const rows = errorRowsOf([head, row("STX_1", "Image is missing"), row("STX_1", "Property value missing", "Shoe size (EU)"), row("NER_2", "Property value missing", "Clothing size")]);
    const s = summarize(rows, new Date("2026-12-20T06:00:00Z"), "2026-12-20");
    expect(s).toMatchObject({ products: 2, lines: 3, bySupplier: { STX: 1, NER: 1 }, missingProperty: { "Shoe size (EU)": 1, "Clothing size": 1 } });
  });
});

describe("when to download", () => {
  const empty = { lastTryAt: null, lastOkAt: null, error: null, summary: null };
  it("once a day, retry two hours after a failure", () => {
    const now = new Date("2026-12-20T07:00:00Z");
    expect(assortmentErrorsDue(now, empty)).toBe(true);
    expect(assortmentErrorsDue(now, { ...empty, lastOkAt: "2026-12-20T05:30:00Z" })).toBe(false);
    expect(assortmentErrorsDue(now, { ...empty, lastOkAt: "2026-12-19T05:30:00Z" })).toBe(true);
    expect(assortmentErrorsDue(now, { ...empty, error: "x", lastTryAt: "2026-12-20T06:00:00Z" })).toBe(false);
    expect(assortmentErrorsDue(now, { ...empty, error: "x", lastTryAt: "2026-12-20T04:00:00Z" })).toBe(true);
  });
});

describe("fetchAssortmentErrorReport", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("asks, waits, then downloads the file like the page does", async () => {
    const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);
    const posts: URLSearchParams[] = [];
    let polls = 0;
    const html = (t: string) => new Response(t, { status: 200, headers: { "content-type": "text/html" } });
    const fake = vi.fn(async (input: URL | string, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST") {
        const body = new URLSearchParams(String(init.body));
        posts.push(body);
        if (body.get("__event") === "click") return html(state(false, true));
        if (body.get("__trigger")?.endsWith("PollTimer")) {
          polls += 1;
          return html(polls < 2 ? state(false, true) : state(true, false) + READY_SCRIPT);
        }
        return html(state(false, false));
      }
      if (url.includes("DownloadDeferredReport")) return new Response(zip, { status: 200, headers: { "content-type": "application/octet-stream" } });
      return html(ROOT);
    });
    vi.stubGlobal("fetch", fake);
    const file = await fetchAssortmentErrorReport(new CookieJar([]), { fetch: fake as unknown as typeof fetch, sleep: async () => {} });
    expect(file.equals(zip)).toBe(true);
    expect(posts.map((p) => p.get("__event"))).toEqual(["load", "click", "load", "load"]);
    expect(posts[1].get("__trigger")).toBe("InteractiveDownloadButton.DownloadReportButton");
    expect(posts[2].get("__state.InteractiveDownloadButton.CorrelationId")).toBe("%22c1%22");
    expect(posts[2].get("__fragment")).toBe("InteractiveDownloadButton");
  });

  it("a failed generation is an error, never an empty report", async () => {
    const failed = state(false, false).replace('ExcelGenerationFailed" value="false"', 'ExcelGenerationFailed" value="true"');
    const fake = vi.fn(async (_input: URL | string, init?: RequestInit) =>
      new Response(init?.method === "POST" ? (new URLSearchParams(String(init.body)).get("__event") === "click" ? failed : state(false, false)) : ROOT, { status: 200, headers: { "content-type": "text/html" } })
    );
    vi.stubGlobal("fetch", fake);
    await expect(fetchAssortmentErrorReport(new CookieJar([]), { fetch: fake as unknown as typeof fetch, sleep: async () => {} })).rejects.toThrow(/pas pu générer/);
  });
});

describe("storedRows", () => {
  it("leaves out of the table only the errors with too many lines", () => {
    const row = (providerKey: string, errorTitle: string) => ({ providerKey, errorTitle }) as Parameters<typeof storedRows>[0][number];
    const rows = [row("A", "mass"), row("B", "mass"), row("C", "mass"), row("A", "image")];
    expect(storedRows(rows, 2)).toEqual([row("A", "image")]);
    expect(storedRows(rows, 3)).toEqual(rows);
  });
});
