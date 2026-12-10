import { describe, expect, it } from "vitest";
import { extractTracking, readMailEta, readMailStatus } from "../mailTracking";

describe("parcel numbers read in a supplier mail", () => {
  it("knows the carriers' own formats without the carrier being named", () => {
    expect(extractTracking("Votre colis UPS 1Z999AA10123456784 est en route.")).toEqual([{ tracking: "1Z999AA10123456784", carrier: "UPS", days: 3 }]);
    expect(extractTracking("Sendung 99.00.123456.12345678 wurde aufgegeben.")[0]).toMatchObject({ tracking: "99.00.123456.12345678", carrier: "Poste suisse" });
    expect(extractTracking("DHL Paket JJD000390007882633982")[0]).toMatchObject({ carrier: "DHL", tracking: "JJD000390007882633982" });
  });

  it("takes a plain number only when its carrier is named", () => {
    expect(extractTracking("Your order 1234567890 has shipped.")).toEqual([]);
    expect(extractTracking("DHL Express waybill 1234567890")).toEqual([{ tracking: "1234567890", carrier: "DHL Express", days: 3 }]);
    expect(extractTracking("Shipped with DPD: 01234567891234")[0]).toMatchObject({ carrier: "DPD" });
  });

  it("never mistakes the order number or the barcode for a parcel", () => {
    const text = "Commande 1234567890 (DHL). Article 0195866123456. Tracking: 1Z999AA10123456784";
    const got = extractTracking(text, ["1234567890", "0195866123456"]);
    expect(got.map((g) => g.tracking)).toEqual(["1Z999AA10123456784"]);
    // A bare 13-digit number next to "tracking" is a barcode, not a parcel.
    expect(extractTracking("Tracking number: 0195866123456")).toEqual([]);
  });

  it("trusts the carrier's tracking link first, whatever else the mail says", () => {
    const mail = "Commande 1738193358 expédiée par DHL. Suivre : https://www.dhl.com/ch-fr/home/tracking/tracking-express.html?submit=1&tracking-id=9228522236 ";
    expect(extractTracking(mail).map((g) => [g.tracking, g.carrier])).toEqual([
      ["9228522236", "DHL"],
      ["1738193358", "DHL Express"],
    ]);
    expect(extractTracking("https://www.ups.com/track?loc=fr_CH&tracknum=1Z999AA10123456784")[0]).toMatchObject({ tracking: "1Z999AA10123456784", carrier: "UPS" });
    expect(extractTracking("https://service.post.ch/ekp-web/ui/entry/search/99.00.123456.12345678?x=1 ou https://www.post.ch/fr/suivi?formattedParcelCodes=990012345612345678")[0]).toMatchObject({ carrier: "Poste suisse" });
  });

  it("falls back on the word tracking in four languages", () => {
    expect(extractTracking("Sendungsnummer: AB12345678CH")[0]).toMatchObject({ tracking: "AB12345678CH", carrier: "inconnu", days: 5 });
    expect(extractTracking("Numéro de colis : RR123456789CH.")[0]?.tracking).toBe("RR123456789CH");
    expect(extractTracking("Nothing here.")).toEqual([]);
  });
});

describe("the supplier's word on the parcel", () => {
  it("reads delivered, shipped and cancelled in three languages, subject first", () => {
    expect(readMailStatus("Votre commande a été livrée", "")).toBe("DELIVERED");
    expect(readMailStatus("Your order has been delivered!", "Shipped on Nov 19")).toBe("DELIVERED");
    expect(readMailStatus("Deine Bestellung wurde zugestellt", null)).toBe("DELIVERED");
    expect(readMailStatus("Ta commande est en route", "")).toBe("SHIPPED");
    // StockX, 2026-11: the purchase ends with a refund mail, after "finding a new seller".
    expect(readMailStatus("Refund Issued: New Balance 574 Black Coffee (Women's)", "Order number: 03-RAY5KVXV79")).toBe("CANCELLED");
    expect(readMailStatus("We're Finding a New Seller for Your Order: New Balance 574", "did not pass verification, so we've started looking")).toBeNull();
    expect(readMailStatus("📦 Your New Balance 574 is On Its Way to Be StockX Verified", "")).toBe("SHIPPED");
    expect(readMailStatus("Order 01-ABC shipped", "")).toBe("SHIPPED");
    expect(readMailStatus("Deine Bestellung wurde versandt", "")).toBe("SHIPPED");
    expect(readMailStatus("Commande annulée", "")).toBe("CANCELLED");
    expect(readMailStatus("Your order has been cancelled", "")).toBe("CANCELLED");
    expect(readMailStatus("Bestellung storniert", "")).toBe("CANCELLED");
  });

  it("falls back to the start of the body, and lets a delivery win over the shipping it recalls", () => {
    expect(readMailStatus("Mise à jour de ta commande 01-X", "Bonne nouvelle : ton colis a été livré aujourd'hui. Il avait été expédié le 19 novembre.")).toBe("DELIVERED");
    expect(readMailStatus("StockX", "Ton article a été expédié par le vendeur.")).toBe("SHIPPED");
    expect(readMailStatus("Ton code de vérification", "Voici ton code : 123456")).toBeNull();
  });

  it("reads StockX's own subjects: delivered, arrived, verified and shipped; a confirmation says nothing", () => {
    expect(readMailStatus("🎉 Commande en livraison Xpress livrée : Puma Speedcat Wedge (Women's)", "Ta commande StockX en livraison Xpress vient d'être livrée.")).toBe("DELIVERED");
    expect(readMailStatus("🎉 Les articles commandés auprès de unvendeur sont arrivés !", "Merci d'avoir fait tes achats chez nous.")).toBe("DELIVERED");
    expect(readMailStatus("✅ Vérifié et expédié : Saucony Grid Ride Millennium", "")).toBe("SHIPPED");
    expect(readMailStatus("👍 Commande en livraison Xpress confirmée : UGG Classic Mini II", "Your order is expected to arrive to you by November 26, 2026.")).toBeNull();
    expect(readMailStatus("👍 Xpress Order Confirmed: Puma Speedcat Wedge", "")).toBeNull();
    expect(readMailStatus("👀 New Lowest Ask! UGG Tasman II", "")).toBeNull();
  });

  it("does not take a refund mentioned in passing for a cancellation", () => {
    expect(readMailStatus("Ta commande 01-X", "Si tu as une question sur un remboursement ou une annulation, écris-nous.")).toBeNull();
    expect(readMailStatus("Ta commande 01-X", "Ta commande a été annulée par le vendeur.")).toBe("CANCELLED");
  });
});

describe("the delivery date a supplier promises", () => {
  it("reads StockX's English confirmation and French forms, as a UTC noon date", () => {
    expect(readMailEta("Your order is expected to arrive to you by November 26, 2026. StockX")?.toISOString()).toBe("2026-11-26T12:00:00.000Z");
    expect(readMailEta("Livraison prévue le 3 décembre 2026.")?.toISOString()).toBe("2026-12-03T12:00:00.000Z");
    expect(readMailEta("Ta commande arrivera d'ici le 1er janvier 2027")?.toISOString()).toBe("2027-01-01T12:00:00.000Z");
    expect(readMailEta("Livraison estimée : 15.12.2026")?.toISOString()).toBe("2026-12-15T12:00:00.000Z");
  });
  it("reads nothing from a mail that promises nothing", () => {
    expect(readMailEta("Ta commande StockX en livraison Xpress vient d'être livrée.")).toBeNull();
    expect(readMailEta("")).toBeNull();
    expect(readMailEta(null)).toBeNull();
  });
});

describe("what is not a delivery and not a parcel number", () => {
  it("ignores the arrival at StockX's verification centre", () => {
    expect(readMailStatus("🔊 Vérification en cours : Nike Dunk Low", "Les articles commandés sont arrivés dans notre centre de vérification.")).toBeNull();
    expect(readMailStatus("Mise à jour", "Ta commande est arrivée chez StockX pour vérification.")).toBeNull();
    expect(readMailStatus("Your item is being verified", "")).toBeNull();
    expect(readMailStatus("🎉 Ta commande est arrivée ! New Balance 574", "Bonne nouvelle, ta commande est arrivée.")).toBe("DELIVERED");
  });
  it("never takes a word for a parcel number", () => {
    expect(extractTracking("Tracking details: follow the link below")).toEqual([]);
    expect(extractTracking("Numéro de colis : VOIRLELIEN")).toEqual([]);
  });
});
