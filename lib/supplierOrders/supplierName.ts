/**
 * The supplier a reception batch names is typed freely at the warehouse (field « Fournisseur » of a new batch). It is
 * compared with our suppliers loosely, the same way by the reception (lib/supplierOrders/autoReceive.ts) and by the
 * batch form that offers the list (app/warehouse/receiving/page.tsx). Pure: no database, safe in the browser.
 *
 * The Supplier table has no list of other names (aliases): only its name is compared.
 */

/**
 * Lower case, without accents, punctuation or extra spaces, letters of any script kept:
 * « Fournisseur  Chiné ! » → « fournisseur chine », « ＣＨＩＮＡ » → « china », « 广州鞋业 » stays itself.
 */
export function foldName(s: string | null | undefined): string {
  return String(s ?? "")
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/œ/g, "oe")
    .replace(/æ/g, "ae")
    .replace(/ß/g, "ss")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** The batch names a supplier at all (spaces or punctuation alone name none). */
export const namesSupplier = (batchSupplier: string | null | undefined): boolean => foldName(batchSupplier) !== "";

/**
 * The supplier the batch names is this supplier: the same name once folded (case, accents, spaces), the same name
 * written without its spaces (« FournisseurChine »), or one name holding the other as whole words (« Chine » typed
 * for « Fournisseur Chine »). A batch that names no supplier accepts any.
 */
export function sameSupplier(batchSupplier: string | null | undefined, supplierName: string | null | undefined): boolean {
  const a = foldName(batchSupplier);
  if (!a) return true;
  const b = foldName(supplierName);
  if (!b) return false;
  if (a === b || a.replace(/ /g, "") === b.replace(/ /g, "")) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 3 && ` ${long} `.includes(` ${short} `);
}
