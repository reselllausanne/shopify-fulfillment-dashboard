import { describe, expect, it } from "vitest";
import { euWithdrawalInstructions } from "@/lib/sav/returnAddress";
import { RETURNS_COPY, RETURNS_LOCALES, consentNeeded, deliveryCopy, fillAmount } from "./copy";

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

describe("what an order delivered in the EU is shown, once the order is known", () => {
  /** A Post label, a Post counter, "about CHF 7": none of it works from the EU. */
  const SWISS_POST = /étiquette|label|Etikett|\bPoste?\b|guichet|Schalter|counter|7 CHF|CHF 7/i;
  const texts = (shown: ReturnType<typeof deliveryCopy>) => Object.values(shown).flatMap((v) => (v === null ? [] : Array.isArray(v) ? v : [v]));

  it("nothing promises a free label, a Post drop-off or « env. 7 CHF », in the three languages", () => {
    for (const locale of RETURNS_LOCALES) {
      const shown = deliveryCopy(RETURNS_COPY[locale], true);
      expect(texts(shown).length, locale).toBeGreaterThan(3);
      for (const text of texts(shown)) expect(text, locale).not.toMatch(SWISS_POST);
      // The promo bar, the exchange badge and the Swiss "what next" lists are not shown at all.
      expect(shown).toMatchObject({ promoBanner: null, pathExchangeBadge: null, successNext: null, successNextExchange: null });
      // The withdrawal texts and the EU refund badges say nothing of the kind either.
      const copy = RETURNS_COPY[locale];
      for (const text of [copy.withdrawalNotice, copy.withdrawalReceivedBody, copy.withdrawalReceivedMail, copy.withdrawalReturnTitle, copy.refundChoiceCreditBadgeEu, copy.refundChoiceCardBadgeEu, copy.refundChoiceCardEu, ...euWithdrawalInstructions(locale, "#6141")]) {
        expect(text, locale).not.toMatch(SWISS_POST);
      }
    }
    expect(deliveryCopy(RETURNS_COPY.fr, true)).toMatchObject({
      pathReturnBadgeCredit: "Avoir : +10 CHF offerts",
      pathReturnBadgeCard: "Frais de renvoi à votre charge",
      problemBody: "Ce n'est pas normal, et c'est pour nous : votre dossier passe en priorité.",
    });
    expect(deliveryCopy(RETURNS_COPY.de, true).successRequestReceivedBody).toBe(
      "Ihre Anfrage ist registriert. Wir prüfen sie (meist in 1 bis 2 Werktagen), danach erhalten Sie die Anleitung für die Rücksendung per E-Mail. Vorher bitte nichts senden."
    );
  });
  it("a Swiss order, and the entry screen before the order is known, get every text as it was", () => {
    for (const locale of RETURNS_LOCALES) {
      const copy = RETURNS_COPY[locale];
      expect(deliveryCopy(copy, false), locale).toEqual({
        promoBanner: copy.promoBanner,
        pathExchangeBadge: copy.pathExchangeBadge,
        pathReturnBadgeCredit: copy.pathReturnBadgeCredit,
        pathReturnBadgeCard: copy.pathReturnBadgeCard,
        problemBody: copy.problemBody,
        successRequestReceivedBody: copy.successRequestReceivedBody,
        successNext: copy.successNext,
        successNextExchange: copy.successNextExchange,
      });
    }
    expect(RETURNS_COPY.fr.promoBanner).toBe("Échange ou avoir magasin : +10 CHF offerts sur votre avoir et étiquette de retour gratuite.");
    expect(RETURNS_COPY.fr.pathReturnBadgeCard).toBe("Carte : étiquette à votre charge (env. 7 CHF)");
    expect(RETURNS_COPY.fr.pathExchangeBadge).toBe("Étiquette de retour offerte");
    expect(RETURNS_COPY.fr.successNext).toHaveLength(4);
  });
  it("the confirmation no longer announces instructions for later: they are on the screen", () => {
    for (const locale of RETURNS_LOCALES) {
      expect(RETURNS_COPY[locale].withdrawalReceivedBody, locale).not.toMatch(/1 à 2 jours|1 to 2 working days|1 bis 2 Werktagen/);
      expect(RETURNS_COPY[locale].withdrawalReturnTitle.length, locale).toBeGreaterThan(5);
      expect(euWithdrawalInstructions(locale, "#6141").join(" "), locale).toContain("#6141");
    }
  });
});

describe("the consent box before the button", () => {
  it("gates every request but an EU withdrawal: that right is not tied to accepting the return conditions", () => {
    expect(consentNeeded(false)).toBe(true);
    expect(consentNeeded(true)).toBe(false);
    // The Swiss consent text is untouched.
    expect(RETURNS_COPY.fr.consentLabel).toBe("J'ai pris connaissance des conditions de retour et j'accepte de suivre la procédure en ligne.");
  });
});
