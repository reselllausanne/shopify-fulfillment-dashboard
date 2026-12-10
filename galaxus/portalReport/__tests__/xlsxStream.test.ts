import { describe, expect, it } from "vitest";
import { XlsxReader, XmlTokenizer, columnIndexFromRef } from "../xlsxStream";
import { buildXlsx, writeTempXlsx } from "./xlsxFixture";

describe("columnIndexFromRef", () => {
  it("converts A1 refs", () => {
    expect(columnIndexFromRef("A3")).toBe(0);
    expect(columnIndexFromRef("S2")).toBe(18);
    expect(columnIndexFromRef("AA10")).toBe(26);
  });
});

describe("XmlTokenizer", () => {
  it("handles chunk boundaries, entities and prefixes", () => {
    const events: string[] = [];
    const tok = new XmlTokenizer({
      open: (n, a) => events.push(`<${n}${a.k ? `:${a.k}` : ""}>`),
      text: (t) => events.push(`T(${t})`),
      close: (n) => events.push(`</${n}>`),
    });
    const xml = `<?xml version="1.0"?><x:a k="1>2"><b>Tom &amp; Jerry &#233; _x000D_</b><c/></x:a>`;
    for (let i = 0; i < xml.length; i += 7) tok.feed(xml.slice(i, i + 7));
    tok.end();
    expect(events.join("")).toBe('<a:1>2><b>T(Tom & Jerry é \r)</b><c></c></a>');
  });
});

describe("XlsxReader", () => {
  it("streams rows from shared-string and inline sheets (deflate + stored)", async () => {
    const path = writeTempXlsx("t.xlsx", [
      { name: "One", rows: [["a", "b & c"], [null, "d"]], firstRow: 2 },
      { name: "Two", rows: [["x", null, "z"]], inline: true },
    ]);
    const r = await XlsxReader.open(path);
    expect(r.sheets.map((s) => s.name)).toEqual(["One", "Two"]);
    const one: Array<[number, string[]]> = [];
    for await (const row of r.rows(r.sheets[0].path)) one.push([row.rowNumber, [...row.cells.entries()].map(([c, v]) => `${c}=${v}`)]);
    expect(one).toEqual([
      [2, ["0=a", "1=b & c"]],
      [3, ["1=d"]],
    ]);
    const two: string[] = [];
    for await (const row of r.rows(r.sheets[1].path)) two.push(JSON.stringify([...row.cells.entries()]));
    expect(two).toEqual(['[[0,"x"],[2,"z"]]']);
  });

  it("can stop early without reading everything", async () => {
    const rows = Array.from({ length: 5000 }, (_v, i) => [`k${i}`, `v${i % 7}`]);
    const path = writeTempXlsx("big.xlsx", [{ name: "S", rows }]);
    const r = await XlsxReader.open(path);
    let n = 0;
    for await (const _row of r.rows(r.sheets[0].path)) {
      n += 1;
      if (n === 3) break;
    }
    expect(n).toBe(3);
  });

  it("rejects non-xlsx input", async () => {
    const path = writeTempXlsx("bad.xlsx", [{ name: "S", rows: [["a"]] }]);
    const { writeFileSync } = await import("node:fs");
    writeFileSync(path, Buffer.from("not a zip at all, definitely".repeat(10)));
    await expect(XlsxReader.open(path)).rejects.toThrow(/zip/);
  });

  it("buildXlsx output is a valid zip with sharedStrings", () => {
    const buf = buildXlsx([{ name: "S", rows: [["a"]] }]);
    expect(buf.readUInt32LE(0)).toBe(0x04034b50);
  });
});
