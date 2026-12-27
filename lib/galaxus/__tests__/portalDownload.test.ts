import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { autoPostForm, CookieJar, cookieMatches, downloadDue, exportUrl } from "../portalDownload";
import { xlsxRows, xmlPieces } from "../xlsxRows";

/** A minimal zip (deflated entries) for the Excel reader. */
function zip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = deflateRawSync(Buffer.from(text));
    const n = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt16LE(n.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt16LE(n.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, n, data);
    centrals.push(central, n);
    offset += 30 + n.length + data.length;
  }
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

describe("xmlPieces (sheets larger than Node's longest string)", () => {
  const xml = "<d>" + Array.from({ length: 50 }, (_, i) => `<row r="${i}"><c>é${i}</c></row>`).join("") + "</d>";
  it("loses nothing and never cuts a row, whatever the piece size", () => {
    for (const size of [1, 10, 37, 200, 10_000]) {
      const pieces = [...xmlPieces(Buffer.from(xml), "</row>", size)];
      expect(pieces.join("")).toBe(xml);
      for (const p of pieces.slice(0, -1)) expect(p.endsWith("</row>")).toBe(true);
    }
  });
});

describe("xlsxRows", () => {
  it("reads shared strings, inline strings, numbers and skipped cells", () => {
    const file = zip({
      "xl/sharedStrings.xml": `<sst><si><t>Order</t></si><si><t>Gtin</t></si><si><t>A &amp; B</t></si></sst>`,
      "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2"><v>200167953</v></c><c r="C2" t="inlineStr"><is><t>x</t></is></c></row><row r="3"><c r="B3" t="s"><v>2</v></c></row></sheetData></worksheet>`,
    });
    expect(xlsxRows(file)).toEqual([["Order", "Gtin"], ["200167953", "", "x"], ["", "A & B"]]);
  });
  it("refuses what is not a zip", () => {
    expect(() => xlsxRows(Buffer.from("<html>login</html>".padEnd(40)))).toThrow(/illisible/);
  });
});

describe("cookies", () => {
  it("a parent-domain cookie goes to the subdomain, not the other way", () => {
    expect(cookieMatches(".galaxus.ch", "partner.galaxus.ch")).toBe(true);
    expect(cookieMatches("partner.galaxus.ch", "partner.galaxus.ch")).toBe(true);
    expect(cookieMatches("partner.galaxus.ch", "www.galaxus.ch")).toBe(false);
    expect(cookieMatches("galaxus.ch", "evilgalaxus.ch")).toBe(false);
  });
  it("keeps renewed cookies and drops the deleted ones", () => {
    const jar = new CookieJar([{ name: ".at", value: "old", domain: "partner.galaxus.ch", path: "/" }, { name: "gone", value: "1", domain: "partner.galaxus.ch", path: "/" }]);
    const url = new URL("https://partner.galaxus.ch/en/x");
    jar.store(url, [".at=new; path=/; secure; httponly", "gone=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/"]);
    expect(jar.header(url)).toBe(".at=new");
  });
});

describe("autoPostForm", () => {
  it("finds the sign-in form posted back to the portal", () => {
    const html = `<form method="post" action="https://partner.galaxus.ch/signin-oidc"><input type="hidden" name="code" value="abc" /><input type="hidden" name="state" value="s&amp;t" /></form>`;
    const f = autoPostForm(html, new URL("https://id.digitecgalaxus.ch/connect/authorize"));
    expect(f?.action.href).toBe("https://partner.galaxus.ch/signin-oidc");
    expect(f?.body.get("state")).toBe("s&t");
  });
  it("a login page with a password field is not an auto-posted form", () => {
    expect(autoPostForm(`<form method="post" action="/login"><input name="Email"/><input name="Password"/></form>`, new URL("https://id.digitecgalaxus.ch/"))).toBeNull();
  });
});

describe("downloadDue", () => {
  const ok = { lastTryAt: null, lastOkAt: null, error: null, sessionExpired: false };
  it("once a day after the hour (Europe/Zurich)", () => {
    expect(downloadDue(new Date("2026-12-13T04:30:00Z"), "2026-12-12", ok, 6)).toBe(false); // 05:30 in Zurich
    expect(downloadDue(new Date("2026-12-13T05:30:00Z"), "2026-12-12", ok, 6)).toBe(true);
    expect(downloadDue(new Date("2026-12-13T09:00:00Z"), "2026-12-13", ok, 6)).toBe(false);
  });
  it("waits two hours after a failure", () => {
    const failed = { ...ok, error: "x", lastTryAt: "2026-12-13T08:00:00Z" };
    expect(downloadDue(new Date("2026-12-13T09:00:00Z"), "2026-12-12", failed, 6)).toBe(false);
    expect(downloadDue(new Date("2026-12-13T10:30:00Z"), "2026-12-12", failed, 6)).toBe(true);
  });
});

it("asks every open position, late or not", () => {
  expect(exportUrl("1", "Open")).toContain("EscalationStateFilter=EscalationStateIgnored");
  expect(exportUrl("1", "NotSent")).toContain("PositionStateFilter=NotSent");
});
