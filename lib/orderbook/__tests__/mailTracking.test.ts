import { describe, expect, it } from "vitest";
import { extractTracking } from "../mailTracking";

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
