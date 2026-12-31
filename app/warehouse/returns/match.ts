/**
 * A barcode scanned on the returns desk names a model and a size, not a parcel. The announced customer returns are
 * matched on that model and size (the customer file only knows the shop's line title and variant).
 */
export type ReturnFileLike = { lineItems: { title: string | null; variantTitle: string | null; gtin?: string | null; sku?: string | null }[]; productTitle: string | null };
export type ScannedModel = { brand: string | null; name: string; sizeLabel: string | null; sizeEu?: string | null; gtin?: string | null; styleCode?: string | null };

const clean = (v: string | null | undefined) =>
  String(v ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, " ")
    .trim();

/** The words of a name, once each: « Nike » as brand and again in the name counted twice. */
const tokens = (v: string | null | undefined) => [...new Set(clean(v).split(" ").filter((t) => t.length >= 2))];
const barcode = (v: string | null | undefined) => (/^\d{8,14}$/.test(String(v ?? "").trim()) ? String(v).trim().replace(/^0+/, "") : null);
/** « STX_198727788049 », « NER_… »: a Galaxus SKU carries the barcode. */
const barcodeOf = (line: ReturnFileLike["lineItems"][number]) => barcode(line.gtin) ?? barcode(/^[A-Z]{3}_(\d{8,14})$/.exec(String(line.sku ?? "").trim())?.[1]);
const flat = (v: string | null | undefined) => String(v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
/** A Galaxus title ends with its size: « Nike Air Max Plus Italy (44) ». */
const titleSize = (v: string | null | undefined) => /\((?:EU )?(\d{2}(?:\.\d| \d\/\d)?)\)\s*$/.exec(String(v ?? ""))?.[1] ?? null;

/** Sizes written the same way: "42.5", "42 1/2" and "EU 42.5" all give 42.5. */
function sizeKey(v: string | null | undefined): string | null {
  const s = clean(v).replace(/\beu\b/g, "").trim();
  const half = s.match(/^(\d{2})\s*1\s*2$/);
  if (half) return `${half[1]}.5`;
  const m = s.match(/\d{1,2}(?:\.\d)?/);
  return m ? m[0] : null;
}

/**
 * True when the file's line is this article. Its barcode decides when the file has it, its style code when both have
 * one; else most of the model's words are in the title. Never another size.
 * 2026-12-30: an Air Max Plus leather 48.5 just delivered was announced as the return of an Air Max Plus Italy 44:
 * four words in common, and neither the barcode nor the size of the title was looked at.
 */
export function fileMatchesModel(file: ReturnFileLike, model: ScannedModel): boolean {
  const want = tokens(`${model.brand ?? ""} ${model.name}`);
  if (!want.length) return false;
  const wantSize = sizeKey(model.sizeEu ?? model.sizeLabel) ?? sizeKey(model.sizeLabel);
  const lines = file.lineItems.length ? file.lineItems : [{ title: file.productTitle, variantTitle: null }];
  return lines.some((line) => {
    const theirs = barcodeOf(line);
    const mine = barcode(model.gtin);
    if (theirs && mine && theirs === mine) return true;
    const title = line.title ?? file.productTitle;
    const haveSize = sizeKey(line.variantTitle) ?? sizeKey(titleSize(title));
    if (wantSize && haveSize && wantSize !== haveSize) return false;
    const style = flat(model.styleCode);
    const sku = flat(line.sku);
    if (style.length >= 6 && sku && !theirs) {
      if (sku.startsWith(style)) return true;
      // The shop's SKU starts with a style code too (« DM0032-106-42.5 »): another one is another model.
      if (/^[A-Z]{1,2}\d{4}\d{3}/.test(sku) && /^[A-Z]{1,2}\d{4}\d{3}$/.test(style)) return false;
    }
    const have = new Set(tokens(title));
    if (!have.size) return false;
    const hit = want.filter((t) => have.has(t)).length;
    // Two different barcodes: the same article only when every word says so (one article can have two barcodes).
    return hit / want.length >= (theirs && mine ? 1 : 0.6);
  });
}
