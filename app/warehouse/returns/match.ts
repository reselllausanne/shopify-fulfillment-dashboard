/**
 * A barcode scanned on the returns desk names a model and a size, not a parcel. The announced customer returns are
 * matched on that model and size (the customer file only knows the shop's line title and variant).
 */
export type ReturnFileLike = { lineItems: { title: string | null; variantTitle: string | null }[]; productTitle: string | null };
export type ScannedModel = { brand: string | null; name: string; sizeLabel: string | null; sizeEu?: string | null };

const clean = (v: string | null | undefined) =>
  String(v ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, " ")
    .trim();

const tokens = (v: string | null | undefined) => clean(v).split(" ").filter((t) => t.length >= 2);

/** Sizes written the same way: "42.5", "42 1/2" and "EU 42.5" all give 42.5. */
function sizeKey(v: string | null | undefined): string | null {
  const s = clean(v).replace(/\beu\b/g, "").trim();
  const half = s.match(/^(\d{2})\s*1\s*2$/);
  if (half) return `${half[1]}.5`;
  const m = s.match(/\d{1,2}(?:\.\d)?/);
  return m ? m[0] : null;
}

/** True when the file's line is this model (most of the model's words are in the title) and, when both say it, this size. */
export function fileMatchesModel(file: ReturnFileLike, model: ScannedModel): boolean {
  const want = tokens(`${model.brand ?? ""} ${model.name}`);
  if (!want.length) return false;
  const wantSize = sizeKey(model.sizeEu ?? model.sizeLabel) ?? sizeKey(model.sizeLabel);
  const lines = file.lineItems.length ? file.lineItems : [{ title: file.productTitle, variantTitle: null }];
  return lines.some((line) => {
    const have = new Set(tokens(line.title ?? file.productTitle));
    if (!have.size) return false;
    const hit = want.filter((t) => have.has(t)).length;
    if (hit / want.length < 0.6) return false;
    const haveSize = sizeKey(line.variantTitle);
    return !(wantSize && haveSize && wantSize !== haveSize);
  });
}
