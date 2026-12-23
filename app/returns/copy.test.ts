import { describe, expect, it } from "vitest";
import { RETURNS_COPY, RETURNS_LOCALES, fillAmount } from "./copy";

/** Every text of a locale that carries an amount. */
const amountTexts = (locale: (typeof RETURNS_LOCALES)[number]) =>
  Object.entries(RETURNS_COPY[locale]).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].includes("{amount}"));

describe("fillAmount: the amount in the order's currency", () => {
  it("a CHF order reads exactly as before, in every language and every text", () => {
    for (const locale of RETURNS_LOCALES) {
      expect(amountTexts(locale).length, locale).toBeGreaterThan(5);
      for (const [key, text] of amountTexts(locale)) {
        const before = text.replace("{amount}", (159.9).toFixed(2));
        expect(fillAmount(text, 159.9, "CHF"), `${locale}.${key}`).toBe(before);
        expect(fillAmount(text, 159.9), `${locale}.${key}`).toBe(before);
        expect(fillAmount(text, 159.9, null), `${locale}.${key}`).toBe(before);
      }
    }
  });
  it("an order paid in EUR never shows its amount as CHF; a rule stated in CHF stays", () => {
    for (const locale of RETURNS_LOCALES) {
      for (const [key, text] of amountTexts(locale)) {
        const shown = fillAmount(text, 159.9, "eur");
        expect(shown, `${locale}.${key}`).toContain("EUR 159.90");
        expect(shown, `${locale}.${key}`).not.toContain("CHF 159.90");
      }
    }
    expect(fillAmount(RETURNS_COPY.fr.refundChoiceCard, 150, "EUR")).toBe("Remboursement carte / TWINT : EUR 150.00");
    expect(fillAmount(RETURNS_COPY.de.refundChoiceCredit, 150, "EUR")).toBe("Guthaben: EUR 150.00");
    expect(fillAmount(RETURNS_COPY.en.confirmRefundOriginal, 20, "EUR")).toBe("EUR 20.00 refunded to your original payment method (gap ≤ CHF 50).");
    // The flat bonus is a rule in CHF: its badge is not an amount of the order.
    expect(RETURNS_COPY.fr.refundChoiceCreditBadgeEu).toBe("+10 CHF offerts");
  });
});

describe("the EU withdrawal function", () => {
  it("the button reads as the law words it, in the three languages", () => {
    expect(RETURNS_COPY.fr.withdrawalConfirm).toBe("Confirmer la rétractation");
    expect(RETURNS_COPY.de.withdrawalConfirm).toBe("Widerruf bestätigen");
    expect(RETURNS_COPY.en.withdrawalConfirm).toBe("Confirm withdrawal");
    expect(RETURNS_COPY.fr.withdrawalEntryTitle).toBe("Se rétracter du contrat");
    expect(RETURNS_COPY.de.withdrawalEntryTitle).toBe("Vertrag widerrufen");
    expect(RETURNS_COPY.en.withdrawalEntryTitle).toBe("Withdraw from contract");
  });
  it("the sentence above the button names the button, and the confirmation has room for the date and time", () => {
    for (const locale of RETURNS_LOCALES) {
      const copy = RETURNS_COPY[locale];
      expect(copy.withdrawalNotice, locale).toContain(copy.withdrawalConfirm);
      expect(copy.withdrawalReceivedBody, locale).toContain("{at}");
    }
    // Formal address (vous / Sie).
    expect(RETURNS_COPY.fr.withdrawalNotice).not.toMatch(/\btu\b|\bton\b|\bta\b|\btes\b/i);
    expect(RETURNS_COPY.de.withdrawalNotice).not.toMatch(/\bdu\b|\bdein/i);
  });
  it("the Swiss buttons and badges are untouched", () => {
    expect(RETURNS_COPY.fr.validateReturn).toBe("Valider mon retour");
    expect(RETURNS_COPY.de.validateReturn).toBe("Retoure bestätigen");
    expect(RETURNS_COPY.en.validateReturn).toBe("Confirm my return");
    expect(RETURNS_COPY.fr.refundChoiceCreditBadge).toBe("+10 CHF offerts · étiquette de retour offerte");
    expect(RETURNS_COPY.fr.refundChoiceCardBadge).toBe("Étiquette de retour à votre charge (env. 7 CHF à la Poste)");
  });
});
