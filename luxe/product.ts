import { createHash } from "node:crypto";
import { COLORS, MATERIALS, PAGE, type Term } from "./dictionary";
import type { Fiche } from "./supplier";

export type Piece = {
  /** Supplier side: kept in a metafield no page prints. */
  source: { id: number; handle: string; sku: string; costEur: number; location: string; checkedAt: string };
  house: string;
  name: { fr: string; de: string; en: string };
  type: string;
  photos: string[];
  fiche: Fiche;
};

export const LUXE_MARGIN = 1.3;

/** Cost × margin in francs, on a round ten. */
export function luxePrice(costEur: number, eurChf: number, margin = LUXE_MARGIN): number {
  return Math.round((costEur * eurChf * margin) / 10) * 10;
}

/** Our own reference: the supplier's one is searchable and would show on the page. */
export const luxeRef = (supplierSku: string) => createHash("sha256").update(supplierSku).digest("hex").slice(0, 8).toUpperCase();

const slug = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

const word = (table: Record<string, Term>, code: string | null) => Object.values(table).find((t) => t[0] === code)?.[1] ?? null;
const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function productSetInput(piece: Piece, opts: { priceChf: number; locationId: string }): Record<string, unknown> {
  const ref = luxeRef(piece.source.sku);
  const title = `${piece.house} ${piece.name.fr}`;
  const materials = piece.fiche.materials.map((m) => word(MATERIALS, m)).filter(Boolean).join(", ");
  const color = word(COLORS, piece.fiche.color);
  const condition = PAGE[`c_${piece.fiche.condition}`]![0];
  const facts = [
    materials && `Matière : ${materials.toLowerCase()}.`,
    color && `Couleur : ${color.toLowerCase()}.`,
    piece.fiche.year && `Année : ${piece.fiche.year}.`,
    `État : ${condition.toLowerCase()}.`,
  ].filter(Boolean);
  return {
    title,
    handle: `${slug(`luxe ${piece.house} ${piece.name.fr}`)}-${ref.toLowerCase()}`,
    vendor: piece.house,
    productType: piece.type,
    // `noel10-exclu` keeps the piece out of « noel-10-hors-soldes », the collection behind the 10 % Christmas offer.
    tags: ["luxe", "noel10-exclu"],
    status: "DRAFT",
    templateSuffix: "luxe",
    descriptionHtml: `<p>${escapeHtml(title)}. Pièce unique, de seconde main.</p><p>${escapeHtml(facts.join(" "))}</p>`,
    seo: { title: `${title} | Seconde main`, description: `${title}, pièce unique de seconde main. ${facts.join(" ")}`.slice(0, 160) },
    metafields: [
      { namespace: "luxe", key: "fiche", type: "json", value: JSON.stringify(piece.fiche) },
      { namespace: "luxe", key: "source", type: "json", value: JSON.stringify(piece.source) },
      // The theme's product data for search engines reads this label to say « used ».
      { namespace: "custom", key: "condition_label", type: "single_line_text_field", value: "Occasion" },
      { namespace: "mm-google-shopping", key: "condition", type: "single_line_text_field", value: "used" },
    ],
    productOptions: [{ name: "Title", position: 1, values: [{ name: "Default Title" }] }],
    variants: [
      {
        optionValues: [{ optionName: "Title", name: "Default Title" }],
        price: opts.priceChf.toFixed(2),
        inventoryPolicy: "DENY",
        inventoryItem: { sku: `LUX-${ref}`, tracked: true },
        inventoryQuantities: [{ locationId: opts.locationId, name: "available", quantity: 1 }],
      },
    ],
    files: piece.photos.map((url, i) => ({
      originalSource: url,
      filename: `luxe-${ref.toLowerCase()}-${i + 1}.jpg`,
      alt: `${title}, photo ${i + 1}`,
      contentType: "IMAGE",
    })),
  };
}
