import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { buildBestSource, type SupplierRow } from "@/lib/orderbook/bestSource";
import { BestSourceDrawer, BestSourceWord, type BestSourceState } from "./BestSource";

const at = new Date(Date.now() - 2 * 3_600_000);
const row = (patch: Partial<SupplierRow> & Pick<SupplierRow, "supplierVariantId">): SupplierRow => ({
  id: patch.supplierVariantId,
  providerKey: null,
  gtin: "0194513902217",
  price: 100,
  stock: 1,
  sizeRaw: "42.5",
  sizeNormalized: null,
  supplierBrand: "Nike",
  supplierProductName: "Nike Dunk Low Panda",
  manualLock: false,
  manualStock: null,
  manualNote: null,
  deliveryType: null,
  standardBuyPrice: null,
  expressBuyPrice: null,
  lastSyncAt: at,
  updatedAt: at,
  ...patch,
});

const line = { unitId: "u1", channel: "SHOPIFY" as const, orderRef: "#8101", lineRef: "gid://shopify/LineItem/1", unitIndex: 0, productName: "Nike Dunk Low Panda", sizeLabel: "42.5", gtin: "0194513902217", express: true, state: "ORDERED" };
const result = buildBestSource({
  rows: [
    row({ supplierVariantId: "stx_1", price: 250, deliveryType: "express_standard", standardBuyPrice: 150, expressBuyPrice: 250, stock: 4 }),
    row({ supplierVariantId: "ner:1", price: 190, stock: 1 }),
    row({ supplierVariantId: "ner:2", price: 120, sizeRaw: "44", stock: 2 }),
  ],
  gtin: "0194513902217",
  sizeLabel: "42.5",
  line,
  sale: { channel: "SHOPIFY", saleChf: 300, source: "prix relevé par l'acheteur automatique", express: true },
  live: null,
});

const drawer = (state: BestSourceState | undefined) =>
  renderToStaticMarkup(<BestSourceDrawer title="#8101 · Nike Dunk Low Panda 42.5" subtitle="0194513902217" state={state} onClose={() => undefined} onRetry={() => undefined} onGoogle={() => undefined} onBought={() => undefined} />);

describe("Meilleure source", () => {
  it("shows the best offer, what it saves against StockX and the margin, with every other offer", () => {
    const html = drawer(result);
    expect(html).toContain("Meilleure source");
    expect(html).toContain("NER");
    expect(html).toContain("de moins que StockX");
    expect(html).toContain("Marge nette");
    expect(html).toContain("Référence StockX");
    // StockX row: standard (150), expedited express (expressBuyPrice 250) and the seller-ships lane it is listed on
    // (express_standard, 250) are three distinct lanes since #756, plus the two NER offers.
    expect(html).toContain("Toutes les offres en stock (5)");
    expect(html).toContain("StockX · express vendeur");
    expect(html).toContain("taille 44 à vérifier");
    expect(html).toContain("trop lent pour l&#x27;express");
    expect(html).toContain("Comment c&#x27;est calculé");
    expect(html).toContain("Acheté ici");
  });

  it("sends to Google when no supplier has the pair, and says why a read failed", () => {
    const empty = buildBestSource({ rows: [], gtin: "0194513902217", sizeLabel: "42.5", line, sale: null, live: null });
    const none = drawer(empty);
    expect(none).toContain("Aucun fournisseur connu n&#x27;a cette paire en stock.");
    expect(none).toContain("Où acheter ailleurs (Google)");
    const failed = drawer({ ok: false, error: "Ligne inconnue dans le carnet de commandes." });
    expect(failed).toContain("Ligne inconnue dans le carnet de commandes.");
    expect(failed).toContain("Réessayer");
    expect(drawer("loading")).toContain("Lecture des fournisseurs");
  });

  it("sums the answer up in one line of the list", () => {
    expect(renderToStaticMarkup(<BestSourceWord state={undefined} />)).toBe("");
    const word = renderToStaticMarkup(<BestSourceWord state={result} />);
    expect(word).toContain("Meilleure source : NER");
    expect(word).toContain("de moins que StockX");
    expect(word).toContain("marge");
    expect(renderToStaticMarkup(<BestSourceWord state={buildBestSource({ rows: [], gtin: null, sizeLabel: null, line: null, sale: null, live: null })} />)).toContain("aucun fournisseur en stock");
  });
});
