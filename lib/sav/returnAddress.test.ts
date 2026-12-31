import { describe, expect, it } from "vitest";
import { RETURN_ADDRESS, euParcelNotes, euWithdrawalInstructions, returnAddressLine } from "./returnAddress";

describe("the return address, in one place", () => {
  it("is the one of the shop's return policy, with the country in the reader's language", () => {
    expect(returnAddressLine("fr")).toBe("Resell Lausanne – Solutions Manzinali, Chemin de Bas-de-Plan 6, 1030 Bussigny, Suisse");
    expect(returnAddressLine("de")).toBe("Resell Lausanne – Solutions Manzinali, Chemin de Bas-de-Plan 6, 1030 Bussigny, Schweiz");
    expect(returnAddressLine("en")).toBe("Resell Lausanne – Solutions Manzinali, Chemin de Bas-de-Plan 6, 1030 Bussigny, Switzerland");
  });
  it("every instruction that names the address reads it from the constant", () => {
    for (const lang of ["fr", "de", "en"] as const) {
      const text = euWithdrawalInstructions(lang, "#7994").join(" ");
      for (const part of [RETURN_ADDRESS.name, RETURN_ADDRESS.street, RETURN_ADDRESS.city, RETURN_ADDRESS.country[lang]]) expect(text, lang).toContain(part);
    }
  });
});

describe("how to send the articles back after an EU withdrawal", () => {
  it("French: where and by when, the order number, customs, who pays, the proof, the refund", () => {
    expect(euWithdrawalInstructions("fr", "#7994")).toEqual([
      "Renvoyez les articles dans les 14 jours suivant cette rétractation à : Resell Lausanne – Solutions Manzinali, Chemin de Bas-de-Plan 6, 1030 Bussigny, Suisse.",
      "Glissez le numéro de commande #7994 dans le colis.",
      "Sur la déclaration en douane, indiquez « retour de marchandise ».",
      "Les frais de renvoi sont à votre charge.",
      "Conservez la preuve de dépôt du colis.",
      "Le remboursement (les articles, plus les frais de livraison standard si vous vous rétractez de toute la commande) est effectué dans les 14 jours suivant la rétractation ; nous pouvons le différer jusqu'à la réception des articles ou jusqu'à ce que vous nous ayez fourni une preuve d'expédition.",
    ]);
  });
  it("German and English say the same, formally", () => {
    const de = euWithdrawalInstructions("de", "#7994");
    expect(de).toHaveLength(6);
    expect(de[0]).toBe("Senden Sie die Artikel innerhalb von 14 Tagen nach diesem Widerruf zurück an: Resell Lausanne – Solutions Manzinali, Chemin de Bas-de-Plan 6, 1030 Bussigny, Schweiz.");
    expect(de[1]).toBe("Legen Sie die Bestellnummer #7994 in das Paket.");
    expect(de[2]).toContain("Rücksendung – Retourware");
    expect(de[3]).toBe("Die Kosten der Rücksendung tragen Sie.");
    expect(de[5]).toMatch(/innerhalb von 14 Tagen nach dem Widerruf.*bis die Artikel bei uns eingetroffen sind oder Sie den Nachweis der Rücksendung erbracht haben/);
    expect(de.join(" ")).not.toMatch(/\bdu\b|\bdein|\bdir\b/i);
    const en = euWithdrawalInstructions("en", "#7994");
    expect(en[0]).toBe("Send the items back within 14 days of this withdrawal to: Resell Lausanne – Solutions Manzinali, Chemin de Bas-de-Plan 6, 1030 Bussigny, Switzerland.");
    expect(en[2]).toContain('"returned goods"');
    expect(en[3]).toBe("The cost of sending the items back is yours.");
    expect(en[4]).toBe("Keep the proof of dispatch.");
    expect(en[5]).toMatch(/within 14 days of the withdrawal.*until the items have arrived or until you have provided proof of dispatch/);
    expect(euWithdrawalInstructions("fr", "#7994").join(" ")).not.toMatch(/\btu\b|\bton\b|\bta\b|\btes\b/i);
  });
  it("nothing waits for an approval, and no Post label is promised", () => {
    for (const lang of ["fr", "de", "en"] as const) {
      const text = euWithdrawalInstructions(lang, "#7994").join(" ");
      expect(text, lang).not.toMatch(/jours ouvrés|Werktag|working day|étiquette|Etikett|label|Poste|Poststelle|post office/i);
    }
  });
  it("an unknown order number leaves a sentence that still reads", () => {
    expect(euParcelNotes("fr", null)[0]).toBe("Glissez le numéro de commande dans le colis.");
    expect(euParcelNotes("en", "  ")[0]).toBe("Put the order number inside the parcel.");
  });
});
