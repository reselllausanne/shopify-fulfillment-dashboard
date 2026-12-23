import { describe, expect, it } from "vitest";
import { euWithdrawalInstructions } from "./returnAddress";
import { buildReturnAcceptedMail, buildReturnRefundedMail, buildWithdrawalReceivedMail, returnMailCase, type ReturnAcceptedFacts } from "./returnMail";

const base: ReturnAcceptedFacts = {
  kind: "card",
  orderName: "#7994",
  firstName: "Julia",
  items: ["Nike Air Max 270, 38"],
  labelUrl: "https://solution.resell-lausanne.ch/api/shopify/returns/label/abc.pdf",
  trackingNumber: "990100025900000119",
  amount: 162,
  bonus: 0,
  currency: "CHF",
};

describe("returnMailCase", () => {
  it("picks the mail from the customer's choice and the reason", () => {
    expect(returnMailCase({ refundChoice: "original_payment", voluntary: true })).toBe("card");
    expect(returnMailCase({ refundChoice: null, voluntary: true })).toBe("card");
    expect(returnMailCase({ refundChoice: "store_credit", voluntary: true })).toBe("store_credit");
    expect(returnMailCase({ refundChoice: "store_credit", voluntary: false })).toBe("store_credit");
    expect(returnMailCase({ refundChoice: null, voluntary: false })).toBe("our_fault");
    expect(returnMailCase({ refundChoice: "store_credit", voluntary: true, exchange: true })).toBe("exchange");
  });
});

describe("buildReturnAcceptedMail", () => {
  it("card: the customer pays the postage, the price comes back on the payment method (German, Sie)", () => {
    const m = buildReturnAcceptedMail(base, "de");
    expect(m.subject).toBe("Ihre Rücksendung ist genehmigt – Bestellung #7994");
    expect(m.textBody).toContain("Guten Tag Julia,");
    expect(m.textBody).toContain("Sie bezahlen sie am Schalter");
    expect(m.textBody).toContain("erstatten wir Ihnen CHF 162.00 auf das Zahlungsmittel der Bestellung");
    expect(m.textBody).toContain(base.labelUrl!);
    expect(m.textBody).toContain("990100025900000119");
    expect(m.textBody).not.toMatch(/\bdu\b|\bdein/i);
    expect(m.htmlBody).toContain(`href="${base.labelUrl}"`);
  });

  it("store credit: prepaid label, the credit with its bonus, said before the parcel leaves", () => {
    const m = buildReturnAcceptedMail({ ...base, kind: "store_credit", bonus: 10 }, "fr");
    expect(m.textBody).toContain("étiquette prépayée");
    expect(m.textBody).toContain("l'envoi est gratuit pour vous");
    expect(m.textBody).toContain("un avoir de CHF 172.00 : CHF 162.00 pour votre article et CHF 10.00 offerts");
    expect(m.textBody).not.toContain("guichet");
    expect(m.textBody).not.toMatch(/\bton\b|\bta\b|\btu\b/i);
  });

  it("exchange: prepaid label and what the new size costs", () => {
    const due = buildReturnAcceptedMail({ ...base, kind: "exchange", exchange: { due: 43.2, offered: 0, credit: 0 } }, "en");
    expect(due.subject).toBe("Your exchange – order #7994");
    expect(due.textBody).toContain("prepaid label");
    expect(due.textBody).toContain("costs CHF 43.20 more");
    const offered = buildReturnAcceptedMail({ ...base, kind: "exchange", exchange: { due: 0, offered: 8.2, credit: 0 } }, "fr");
    expect(offered.textBody).toContain("nous vous offrons la différence de CHF 8.20");
    const plain = buildReturnAcceptedMail({ ...base, kind: "exchange" }, "fr");
    expect(plain.textBody).toContain("nous vous envoyons la nouvelle taille");
  });

  it("our fault: prepaid, no cost, we write after the check", () => {
    const m = buildReturnAcceptedMail({ ...base, kind: "our_fault" }, "fr");
    expect(m.textBody).toContain("étiquette prépayée");
    expect(m.textBody).toContain("sans aucun frais pour vous");
  });

  it("no label: our address is written out", () => {
    const m = buildReturnAcceptedMail({ ...base, labelUrl: null, trackingNumber: null, address: "Solutions Manzinali, Chemin de bas de plan 6, 1030 Bussigny" }, "fr");
    expect(m.textBody).toContain("1030 Bussigny");
    expect(m.htmlBody).not.toContain("<a ");
  });

  it("delivered in the EU: never a Post label, our address, the postage is the customer's, the customs note", () => {
    const eu = { ...base, labelUrl: null, trackingNumber: null, euReturn: true };
    const fr = buildReturnAcceptedMail(eu, "fr");
    expect(fr.textBody).toContain("Envoyez le colis à vos frais à l'adresse suivante : Resell Lausanne – Solutions Manzinali, Chemin de Bas-de-Plan 6, 1030 Bussigny, Suisse.");
    expect(fr.textBody).toContain("Glissez le numéro de commande #7994 dans le colis. Sur la déclaration en douane, indiquez « retour de marchandise ».");
    expect(fr.textBody).toContain("nous vous remboursons CHF 162.00");
    const de = buildReturnAcceptedMail({ ...eu, kind: "store_credit", bonus: 10 }, "de");
    expect(de.textBody).toContain("Senden Sie das Paket auf eigene Kosten an folgende Adresse: Resell Lausanne – Solutions Manzinali, Chemin de Bas-de-Plan 6, 1030 Bussigny, Schweiz.");
    expect(de.textBody).toContain("«Rücksendung – Retourware»");
    const en = buildReturnAcceptedMail({ ...eu, amount: null }, "en");
    expect(en.textBody).toContain("Send the parcel at your expense to this address: Resell Lausanne – Solutions Manzinali, Chemin de Bas-de-Plan 6, 1030 Bussigny, Switzerland.");
    expect(en.textBody).toContain("we refund the price of the item");
    for (const m of [fr, de, en]) {
      expect(m.textBody).not.toMatch(/étiquette|Etikett|label|office de poste|Poststelle|post office|guichet|Schalter|counter/i);
      expect(m.htmlBody).not.toContain("<a ");
    }
  });

  it("delivered in the EU, our fault: the address, never « at your expense », still at no cost", () => {
    const m = buildReturnAcceptedMail({ ...base, kind: "our_fault", labelUrl: null, trackingNumber: null, euReturn: true }, "fr");
    expect(m.textBody).toContain("Envoyez le colis à l'adresse suivante : Resell Lausanne – Solutions Manzinali, Chemin de Bas-de-Plan 6, 1030 Bussigny, Suisse. Gardez le récépissé de l'envoi.");
    expect(m.textBody).not.toContain("à vos frais");
    expect(m.textBody).toContain("sans aucun frais pour vous");
    expect(m.textBody).not.toMatch(/étiquette|office de poste/);
  });

  it("escapes what comes from the order in the HTML", () => {
    const m = buildReturnAcceptedMail({ ...base, firstName: "<b>x</b>", items: ['Tee "A&B"'] }, "fr");
    expect(m.htmlBody).not.toContain("<b>x</b>");
    expect(m.htmlBody).toContain("A&amp;B");
  });
});

describe("buildReturnRefundedMail", () => {
  it("card: the amount and the bank delay", () => {
    const m = buildReturnRefundedMail({ kind: "card", orderName: "#7994", firstName: null, amount: 162, bonus: 0, currency: "CHF" }, "fr");
    expect(m.subject).toBe("Votre retour est remboursé – commande #7994");
    expect(m.textBody).toContain("Nous avons remboursé CHF 162.00");
    expect(m.textBody).toContain("3 à 10 jours ouvrables");
  });

  it("store credit: the total, its bonus and how to use it", () => {
    const m = buildReturnRefundedMail({ kind: "store_credit", orderName: "#7994", firstName: "Julia", amount: 172, bonus: 10, currency: "CHF" }, "de");
    expect(m.subject).toBe("Ihr Guthaben ist verfügbar – Bestellung #7994");
    expect(m.textBody).toContain("Shop-Guthaben von CHF 172.00");
    expect(m.textBody).toContain("CHF 162.00 für Ihren Artikel und CHF 10.00 geschenkt");
    expect(m.textBody).toContain("Kundenkonto");
  });

  it("store credit without the bonus (not credited): only what is really on the account", () => {
    const m = buildReturnRefundedMail({ kind: "store_credit", orderName: "#7994", firstName: null, amount: 162, bonus: 0, currency: "CHF" }, "fr");
    expect(m.textBody).toContain("avoir de CHF 162.00");
    expect(m.textBody).not.toContain("offerts");
  });
});

describe("buildWithdrawalReceivedMail (EU withdrawal acknowledgement)", () => {
  const facts = { orderName: "#7994", firstName: "Julia", items: ["Nike Air Max 270, 38", "adidas Samba OG, 40 × 2"], receivedAt: "2026-12-23T13:05:40Z" };

  it("says the withdrawal reached us, the articles it covers, and the date and time with the time zone (German, Sie)", () => {
    const m = buildWithdrawalReceivedMail(facts, "de");
    expect(m.subject).toBe("Eingangsbestätigung Ihres Widerrufs – Bestellung #7994");
    expect(m.textBody).toContain("Guten Tag Julia,");
    expect(m.textBody).toContain("Wir haben Ihren Widerruf für die Bestellung #7994 am 23.12.2026 um 14:05 Uhr (Schweizer Zeit, UTC+1) erhalten.");
    expect(m.textBody).toContain("Vom Widerruf betroffene Artikel: Nike Air Max 270, 38; adidas Samba OG, 40 × 2.");
    expect(m.textBody).not.toMatch(/\bdu\b|\bdein/i);
    expect(m.htmlBody).toContain("Schweizer Zeit, UTC+1");
  });

  it("French and English, summer time said as UTC+2", () => {
    const fr = buildWithdrawalReceivedMail({ ...facts, receivedAt: "2026-07-01T22:30:00Z" }, "fr");
    expect(fr.subject).toBe("Accusé de réception de votre rétractation – commande #7994");
    expect(fr.textBody).toContain("Nous avons bien reçu votre rétractation pour la commande #7994 le 02.07.2026 à 00:30 (heure suisse, UTC+2).");
    expect(fr.textBody).toContain("Articles concernés par la rétractation : Nike Air Max 270, 38 ; adidas Samba OG, 40 × 2.");
    expect(fr.textBody).not.toMatch(/\bton\b|\bta\b|\btu\b/i);
    const en = buildWithdrawalReceivedMail(facts, "en");
    expect(en.subject).toBe("Acknowledgement of your withdrawal – order #7994");
    expect(en.textBody).toContain("We received your withdrawal for order #7994 on 23.12.2026 at 14:05 (Swiss time, UTC+1).");
    expect(en.textBody).toContain("Items covered by the withdrawal: Nike Air Max 270, 38; adidas Samba OG, 40 × 2.");
  });

  it("gives the return instructions itself: nothing follows later, no approval is waited for", () => {
    const fr = buildWithdrawalReceivedMail(facts, "fr").textBody;
    for (const line of euWithdrawalInstructions("fr", "#7994")) expect(fr).toContain(line);
    expect(fr).toContain("Chemin de Bas-de-Plan 6, 1030 Bussigny, Suisse");
    expect(fr).toContain("« retour de marchandise »");
    expect(fr).toContain("Les frais de renvoi sont à votre charge.");
    const de = buildWithdrawalReceivedMail(facts, "de");
    for (const line of euWithdrawalInstructions("de", "#7994")) expect(de.textBody).toContain(line);
    // The HTML mail carries the same lines (quotes escaped).
    expect(de.htmlBody).toContain("1030 Bussigny, Schweiz");
    const en = buildWithdrawalReceivedMail(facts, "en").textBody;
    for (const line of euWithdrawalInstructions("en", "#7994")) expect(en).toContain(line);
    for (const text of [fr, de.textBody, en]) expect(text).not.toMatch(/1 à 2 jours|1 bis 2 Werktagen|1 to 2 working days|suivent par e-mail|follow by email/);
  });
});
