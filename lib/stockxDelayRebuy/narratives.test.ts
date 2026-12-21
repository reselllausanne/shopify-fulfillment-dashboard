import { describe, expect, it } from "vitest";
import { buildClientPreviewHtml } from "@/lib/stockxDelayRebuy/emails";
import { buildCustomerNarrative } from "@/lib/stockxDelayRebuy/narratives";
import type { DelayRebuyCase } from "@/lib/stockxDelayRebuy/types";

function baseCase(over: Partial<DelayRebuyCase> = {}): DelayRebuyCase {
  const start = new Date("2026-11-10T12:00:00Z");
  const end = new Date("2026-11-18T12:00:00Z");
  return {
    orderMatchId: "m1",
    shopifyOrderName: "#9999",
    shopifyLineItemId: "li1",
    shopifyOrderId: "o1",
    productTitle: "Test Shoe",
    sku: "ABC",
    sizeEU: "42",
    saleChf: 199,
    imageUrl: null,
    customerFirstName: "Alex",
    customerEmail: "a@example.com",
    trackingToken: null,
    stockxOrderNumber: "03-XXX",
    stockxStatus: "ORDER_CREATED",
    checkoutType: "STANDARD",
    rebuyLane: "STANDARD",
    etaStart: null,
    etaEnd: null,
    daysPastEta: 2,
    precheck: {
      status: "buyable",
      stock: 1,
      expectedBuyChf: 100,
      marginPct: 0.3,
      detail: "ok",
      supplierVariantId: "sv1",
    } as any,
    slug: "test-shoe",
    sizeUS: "8.5",
    stockxCheckoutUrl: null,
    stockxPdpUrl: null,
    rebuyEtaStart: start,
    rebuyEtaEnd: end,
    announceEtaStart: start,
    announceEtaEnd: end,
    ...over,
  };
}

describe("buildCustomerNarrative", () => {
  it("delay uses the StockX late-order wording, without the brand", () => {
    const n = buildCustomerNarrative(baseCase(), "SUPPLIER_CHANGE_DELAY");
    expect(n.subject).toContain("#9999");
    expect(n.greeting).toBe("Bonjour Alex,");
    expect(n.headline).toBe("Plus de temps que prévu");
    expect(n.etaLine).toBe("Peut changer");
    expect(n.bodyParagraphs.join(" ")).toMatch(/plus de temps que prévu/i);
    expect(n.bodyParagraphs.join(" ").toLowerCase()).not.toContain("stockx");
    expect(n.bodyParagraphs.join(" ")).not.toMatch(/autre vendeur|rembours/i);
    expect(n.shippingLabel).toBe("Standard");
  });

  it("cancel says the seller did not ship and a replacement or refund follows", () => {
    const n = buildCustomerNarrative(baseCase(), "ORDER_CANCELED");
    expect(n.headline).toBe("Le vendeur n'a pas pu expédier");
    expect(n.bodyParagraphs.join(" ")).toMatch(/annulé/i);
    expect(n.bodyParagraphs.join(" ")).toMatch(/remboursé/i);
    expect(n.bodyParagraphs.join(" ").toLowerCase()).not.toContain("stockx");
    const de = buildCustomerNarrative(baseCase(), "ORDER_CANCELED", "de");
    expect(de.headline).toBe("Verkäufer hat nicht verschickt");
    expect(de.bodyParagraphs.join(" ").toLowerCase()).not.toContain("stockx");
  });

  it("german delay mail uses the checkout language", () => {
    const n = buildCustomerNarrative(baseCase(), "SUPPLIER_CHANGE_DELAY", "de");
    expect(n.language).toBe("de");
    expect(n.headline).toBe("Dauert länger als geplant");
    expect(n.greeting).toBe("Guten Tag Alex,");
    expect(n.bodyParagraphs.join(" ").toLowerCase()).not.toContain("stockx");
    expect(buildClientPreviewHtml(baseCase(), n)).toContain("/de/pages/faq");
  });

  it("cancel-rebuy uses rebuy ETA window", () => {
    const n = buildCustomerNarrative(baseCase(), "CANCEL_REBUY_LEGIT");
    expect(n.headline).toBe("Article remplacé");
    expect(n.statusLine).toMatch(/Nouvelle date/i);
    expect(n.bodyParagraphs.join(" ")).toMatch(/désolés/i);
    expect(n.bodyParagraphs.join(" ").toLowerCase()).not.toContain("stockx");
    expect(n.greeting).toBe("Bonjour Alex,");
  });

  it("express lane is a summary label, not a sentence", () => {
    const n = buildCustomerNarrative(baseCase({ rebuyLane: "EXPRESS" }), "SUPPLIER_CHANGE_DELAY");
    expect(n.shippingLabel).toBe("Express, 2 à 5 jours ouvrés");
    expect(n.bodyParagraphs.join(" ")).not.toMatch(/express/i);
  });

  it("the line read on the order wins over the supplier lane: a 48 h pair is never called standard", () => {
    const n = buildCustomerNarrative(baseCase(), "SUPPLIER_CHANGE_DELAY", "fr", undefined, "h48");
    expect(n.shippingLabel).toBe("Express 48 h");
  });

  it("addresses the customer formally in French and German", () => {
    for (const kind of ["SUPPLIER_CHANGE_DELAY", "ORDER_CANCELED", "SELLER_REPLACED", "CANCEL_REBUY_LEGIT", "CANCEL_REFUNDED"] as const) {
      const fr = JSON.stringify(buildCustomerNarrative(baseCase(), kind, "fr", { amount: 1, currency: "CHF", orderContinues: true, promoCode: "X" }));
      const de = JSON.stringify(buildCustomerNarrative(baseCase(), kind, "de", { amount: 1, currency: "CHF", orderContinues: true, promoCode: "X" }));
      // Whole words only, accents included: "êtes" must not count as "tes".
      const words = (text: string) => new Set(text.toLowerCase().split(/[^\p{L}]+/u));
      for (const w of ["tu", "ta", "ton", "tes", "toi", "te"]) expect(words(fr).has(w), `${kind} fr "${w}"`).toBe(false);
      for (const w of ["du", "dir", "dich", "dein", "deine", "deiner", "deinem", "deinen"]) expect(words(de).has(w), `${kind} de "${w}"`).toBe(false);
    }
  });
});

describe("delay mail HTML placement", () => {
  it("puts greeting, ETA band, product image, then short body", () => {
    const c = baseCase({
      imageUrl: "https://cdn.example/shoe.jpg",
      productTitle: "Nike Dunk Low",
    });
    const n = buildCustomerNarrative(c, "SUPPLIER_CHANGE_DELAY");
    const html = buildClientPreviewHtml(c, n);
    const greetingAt = html.indexOf("Bonjour Alex,");
    const etaAt = html.indexOf(">Peut changer</div>");
    const imgAt = html.indexOf('width="168"');
    const bodyAt = html.indexOf("Nous suivons le dossier");
    expect(greetingAt).toBeGreaterThan(0);
    expect(etaAt).toBeGreaterThan(greetingAt);
    expect(imgAt).toBeGreaterThan(etaAt);
    expect(bodyAt).toBeGreaterThan(imgAt);
    expect(html).toContain("Nike Dunk Low");
    expect(html).toContain("#9999");
    expect(html.toLowerCase()).not.toContain("petit souci");
    expect(html).not.toMatch(/background:rgba\(0,0,0/);
  });
});

describe("CANCEL_REFUNDED (no seller found, the pair is refunded)", () => {
  const refund = { amount: 238, currency: "CHF", orderContinues: true };

  it("says what was refunded, never the supplier, and promises nothing else", () => {
    const n = buildCustomerNarrative(baseCase(), "CANCEL_REFUNDED", "fr", refund);
    expect(n.subject).toBe("Commande #9999 — votre article est remboursé");
    expect(n.etaLabel).toBe("Remboursement");
    expect(n.etaLine).toBe("CHF 238.00 · jusqu'à 10 jours ouvrés");
    expect(n.activeStepLabel).toBe("Remboursée");
    const all = n.bodyParagraphs.join(" ");
    expect(all).toContain("CHF 238.00");
    expect(all).toContain("Le reste de votre commande suit son cours");
    expect(all.toLowerCase()).not.toContain("stockx");
    expect(all).not.toMatch(/nouvelle date|autre vendeur pour toi/i);
  });

  it("does not say the order goes on when the last line was refunded", () => {
    const n = buildCustomerNarrative(baseCase(), "CANCEL_REFUNDED", "fr", { ...refund, orderContinues: false });
    expect(n.bodyParagraphs.join(" ")).not.toContain("suit son cours");
  });

  it("gives the 10 % code when there is one, in each language", () => {
    const fr = buildCustomerNarrative(baseCase(), "CANCEL_REFUNDED", "fr", { ...refund, promoCode: "EXCUSE-ABCDEFGH" });
    expect(fr.promo).toEqual({
      label: "Pour nous excuser : 10 % sur votre prochaine commande",
      code: "EXCUSE-ABCDEFGH",
      hint: "Utilisable une fois, valable 6 mois",
    });
    const html = buildClientPreviewHtml(baseCase(), fr);
    expect(html).toContain("EXCUSE-ABCDEFGH");
    expect(html).toContain("10 % sur votre prochaine commande");
    expect(buildCustomerNarrative(baseCase(), "CANCEL_REFUNDED", "de", { ...refund, promoCode: "EXCUSE-X" }).promo?.label).toContain("10 % auf Ihre nächste Bestellung");
    expect(buildCustomerNarrative(baseCase(), "CANCEL_REFUNDED", "fr", refund).promo).toBeNull();
  });

  it("exists in German and English", () => {
    expect(buildCustomerNarrative(baseCase(), "CANCEL_REFUNDED", "de", refund).headline).toBe("Wir haben Ihnen diesen Artikel zurückerstattet");
    expect(buildCustomerNarrative(baseCase(), "CANCEL_REFUNDED", "en", refund).etaLine).toBe("CHF 238.00 · up to 10 working days");
  });

  it("the page has no parcel tracker (nothing to follow), the delay page keeps it", () => {
    const refunded = buildClientPreviewHtml(baseCase(), buildCustomerNarrative(baseCase(), "CANCEL_REFUNDED", "fr", refund));
    const delayed = buildClientPreviewHtml(baseCase(), buildCustomerNarrative(baseCase(), "ORDER_CANCELED", "fr"));
    expect(refunded).not.toContain("Contrôle d&#39;authenticité");
    expect(refunded).not.toContain("Contrôle d'authenticité");
    expect(refunded).toContain("CHF 238.00 · jusqu'à 10 jours ouvrés");
    expect(delayed).toContain("Contrôle d'authenticité");
    // No picture is loaded from the supplier's servers any more.
    expect(delayed.toLowerCase()).not.toContain("stockx");
  });
  it("tells the customer a new seller took over, with the new latest date, never naming the supplier", () => {
    const fr = buildCustomerNarrative(baseCase({ etaEnd: new Date("2026-12-28T12:00:00Z") }), "SELLER_REPLACED");
    expect(fr.headline).toBe("Nouveau vendeur trouvé");
    expect(fr.etaLine).toContain("au plus tard le 28 décembre 2026");
    const all = [fr, buildCustomerNarrative(baseCase(), "SELLER_REPLACED", "de"), buildCustomerNarrative(baseCase(), "SELLER_REPLACED", "en")];
    for (const n of all) expect(JSON.stringify(n)).not.toMatch(/stockx/i);
    expect(buildCustomerNarrative(baseCase({ etaEnd: null }), "SELLER_REPLACED", "en").etaLine).toBe("Date to be confirmed");
  });
});

