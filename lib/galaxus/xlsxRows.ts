import { inflateRawSync } from "node:zlib";

/**
 * The first sheet of an .xlsx file as rows of text, without a library: enough for the Galaxus portal exports
 * (one sheet, text cells, shared strings). Numbers are kept as written; dates stored as numbers are not turned
 * into dates (the portal writes its dates as text).
 */

function entries(zip: Buffer): Map<string, Buffer> {
  // End of central directory: the last 22+ bytes, signature 0x06054b50.
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 65_535); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Fichier Excel illisible (pas une archive zip).");
  const count = zip.readUInt16LE(eocd + 10);
  let at = zip.readUInt32LE(eocd + 16);
  const out = new Map<string, Buffer>();
  for (let n = 0; n < count; n++) {
    if (zip.readUInt32LE(at) !== 0x02014b50) throw new Error("Fichier Excel illisible (répertoire zip).");
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLen = zip.readUInt16LE(at + 28);
    const extraLen = zip.readUInt16LE(at + 30);
    const commentLen = zip.readUInt16LE(at + 32);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.toString("utf8", at + 46, at + 46 + nameLen);
    const dataAt = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const raw = zip.subarray(dataAt, dataAt + size);
    out.set(name, method === 8 ? inflateRawSync(raw) : Buffer.from(raw));
    at += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

const decode = (s: string) =>
  s.replace(/&(lt|gt|quot|apos|amp|#x?[0-9a-f]+);/gi, (_, e: string) => {
    const k = e.toLowerCase();
    if (k === "lt") return "<";
    if (k === "gt") return ">";
    if (k === "quot") return '"';
    if (k === "apos") return "'";
    if (k === "amp") return "&";
    return String.fromCodePoint(k.startsWith("#x") ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10));
  });

const texts = (xml: string) => [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => decode(m[1])).join("");

/** Column letters → index (A → 0, AA → 26). */
const colIndex = (ref: string) => [...ref.replace(/\d+/g, "")].reduce((a, ch) => a * 26 + (ch.charCodeAt(0) - 64), 0) - 1;

/**
 * The XML as text, piece by piece, each piece ending after a closing tag: a sheet can be larger than the longest
 * string Node accepts (512 MB; the Galaxus error report has been since 2026-12-26).
 */
export function* xmlPieces(xml: Buffer, closing: string, pieceBytes = 32 * 1024 * 1024): Generator<string> {
  let from = 0;
  while (from < xml.length) {
    let to = Math.min(from + pieceBytes, xml.length);
    if (to < xml.length) {
      const last = xml.lastIndexOf(closing, to - closing.length);
      const cut = last >= from ? last : xml.indexOf(closing, from);
      to = cut < 0 ? xml.length : cut + closing.length;
    }
    yield xml.toString("utf8", from, to);
    from = to;
  }
}

/** Rows one at a time, for the large reports. */
export function* xlsxRowIter(file: Buffer): Generator<string[]> {
  const zip = entries(file);
  const shared: string[] = [];
  const sharedXml = zip.get("xl/sharedStrings.xml");
  if (sharedXml) for (const xml of xmlPieces(sharedXml, "</si>")) for (const m of xml.matchAll(/<si>([\s\S]*?)<\/si>/g)) shared.push(texts(m[1]));
  const sheetName = [...zip.keys()].filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k)).sort()[0];
  if (!sheetName) throw new Error("Fichier Excel sans feuille.");
  for (const xml of xmlPieces(zip.get(sheetName)!, "</row>")) {
    for (const r of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const row: string[] = [];
      for (const c of r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = c[1];
        const inner = c[2] ?? "";
        const ref = /\br="([A-Z]+\d+)"/.exec(attrs)?.[1];
        const type = /\bt="([^"]+)"/.exec(attrs)?.[1];
        const v = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1];
        const value = type === "s" ? (shared[Number(v)] ?? "") : type === "inlineStr" ? texts(inner) : v != null ? decode(v) : "";
        const at = ref ? colIndex(ref) : row.length;
        while (row.length < at) row.push("");
        row[at] = value;
      }
      if (row.some((x) => x.trim() !== "")) yield row;
    }
  }
}

export function xlsxRows(file: Buffer): string[][] {
  return [...xlsxRowIter(file)];
}
