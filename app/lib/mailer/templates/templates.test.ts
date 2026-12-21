import { afterEach, describe, expect, it } from "vitest";
import type { MailLanguage } from "@/app/lib/mailer/language";
import { MAIL_CATALOG, catalogMail } from "@/app/lib/mailer/templates/catalog";
import { buildFounderNoteMail } from "@/app/lib/mailer/templates/founderNote";
import { mailImageUrl, renderMail } from "@/app/lib/mailer/templates/mailLayout";
import { buildRefundMail } from "@/app/lib/mailer/templates/refund";

const LANGS: MailLanguage[] = ["fr", "de", "en"];
const words = (text: string) => new Set(text.toLowerCase().split(/[^\p{L}]+/u));

afterEach(() => {
  delete process.env.BRAND_NAME;
  delete process.env.BRAND_LOGO_URL;
});

describe("every customer mail, in the three languages", () => {
  for (const mail of MAIL_CATALOG) {
    for (const lang of LANGS) {
      it(`${mail.id} (${lang}) renders whole, formal, and never names the supplier`, () => {
        const r = mail.render(lang);
        expect(r.subject.trim().length).toBeGreaterThan(8);
        expect(r.html).toContain("<!doctype html>");
        expect(r.html).toContain(`lang="${lang}"`);
        for (const out of [r.subject, r.html, r.text]) {
          expect(out).not.toMatch(/undefined|\bnull\b|NaN|\[object/);
          expect(out.toLowerCase()).not.toContain("stockx");
        }
        // Formal address everywhere (decision of 2026-12-22).
        const w = words(`${r.subject}\n${r.text}`);
        if (lang === "fr") for (const t of ["tu", "ta", "ton", "tes", "toi", "te"]) expect(w.has(t), `"${t}"`).toBe(false);
        if (lang === "de") for (const t of ["du", "dir", "dich", "dein", "deine", "deiner", "deinem", "deinen"]) expect(w.has(t), `"${t}"`).toBe(false);
        // The sender's postal address is in every mail.
        expect(r.text).toContain("1030 Bussigny");
        expect(r.html).toContain("1030 Bussigny");
      });
    }
  }

  it("each mail has its own subject: an inbox never shows two identical lines for one order", () => {
    for (const lang of LANGS) {
      const subjects = MAIL_CATALOG.filter(
        (m) => !m.id.startsWith("step-confirmed") && !m.id.startsWith("exchange") && !m.id.startsWith("shopify-order-confirmation-")
      ).map((m) => m.render(lang).subject);
      expect(new Set(subjects).size).toBe(subjects.length);
    }
  });
});

describe("the shop name lives in one place", () => {
  it("a new name reaches every mail and the old one is gone", () => {
    process.env.BRAND_NAME = "Maison Nouvelle";
    for (const mail of MAIL_CATALOG) {
      const r = mail.render("fr");
      expect(r.html, mail.id).toContain("Maison Nouvelle");
      expect(`${r.subject}${r.html}${r.text}`, mail.id).not.toContain("Resell Lausanne");
    }
  });

  it("the header shows the name as text until a logo is configured", () => {
    const text = catalogMail("delay")!.render("fr").html;
    expect(text).not.toContain("<img src=\"https://example.com/logo.png\"");
    process.env.BRAND_LOGO_URL = "https://example.com/logo.png";
    expect(catalogMail("delay")!.render("fr").html).toContain('src="https://example.com/logo.png"');
  });
});

describe("order-step mails", () => {
  it("say what just happened in the subject, per step", () => {
    expect(catalogMail("step-confirmed-standard")!.render("fr").subject).toBe("Commande #8123 — votre article est commandé");
    expect(catalogMail("step-verified")!.render("de").subject).toBe("Bestellung #8123 — Echtheit bestätigt");
    expect(catalogMail("step-posted")!.render("en").subject).toBe("Order #8123 — your parcel is with Swiss Post");
  });

  it("the first mail no longer claims the pair has arrived at the check", () => {
    const r = catalogMail("step-confirmed-standard")!.render("fr");
    expect(r.text).toContain("Nous l'avons commandé auprès d'un vendeur vérifié");
    expect(r.text).not.toMatch(/arriv/i);
  });

  it("show the promise the customer paid for: 48 h is not express, express is not standard", () => {
    expect(catalogMail("step-posted")!.render("fr").text).toContain("Livraison : Express 48 h");
    expect(catalogMail("step-confirmed-express")!.render("fr").text).toContain("Livraison : Express, 2 à 5 jours ouvrés");
    expect(catalogMail("step-confirmed-standard")!.render("de").text).toContain("Lieferung: Standard");
  });

  it("the posted mail carries the Swiss Post button and number, and no date band", () => {
    const r = catalogMail("step-posted")!.render("fr");
    // The link is the current Swiss Post one, rebuilt from the number (older stored links are dead).
    expect(r.html).toContain('href="https://www.post.ch/swisspost-tracking?formattedParcelCodes=99.60.123456.12345678"');
    expect(r.text).toContain("Numéro de suivi : 99.60.123456.12345678");
    expect(r.text).not.toContain("Livraison estimée");
  });
});

describe("refund mails", () => {
  it("state the amount, the payment method and the bank delay", () => {
    const r = buildRefundMail({ kind: "RETURN_REFUNDED", lang: "fr", firstName: "Camille", orderName: "#8123", amount: 149 });
    expect(r.text).toContain("CHF 149.00");
    expect(r.text).toContain("moyen de paiement d'origine");
    expect(r.text).toContain("10 jours ouvrés");
  });

  it("store credit promises no bank delay", () => {
    const r = buildRefundMail({ kind: "RETURN_STORE_CREDIT", lang: "en", firstName: null, orderName: "#8123", amount: 159 });
    expect(r.text).toContain("CHF 159.00");
    expect(r.text).not.toMatch(/working days/);
  });
});

describe("founder note", () => {
  it("is a written message: no tracker, no button, signed, and says why it was sent", () => {
    const r = buildFounderNoteMail({ lang: "fr", firstName: "Camille", orderName: "#8123" });
    expect(r.subject).toBe("Un mot de Théo, fondateur de Resell Lausanne");
    expect(r.text).toContain("Bonjour Camille,");
    expect(r.text).toContain("Théo\nFondateur, Resell Lausanne");
    expect(r.text).toContain("parce que vous avez commandé chez nous");
    expect(r.html).not.toContain("border-radius:14px;border:1px solid");
  });
});

describe("layout", () => {
  it("asks the shop CDN for a JPEG at display size, and leaves other pictures alone", () => {
    expect(mailImageUrl("https://cdn.shopify.com/s/files/1/1/files/a.webp?v=3")).toBe(
      "https://cdn.shopify.com/s/files/1/1/files/a.webp?v=3&width=480&format=jpg"
    );
    expect(mailImageUrl("https://example.com/a.webp")).toBe("https://example.com/a.webp");
    expect(mailImageUrl(null)).toBe("");
  });

  it("escapes what comes from the order", () => {
    const r = renderMail({ lang: "fr", subject: "s", preheader: "p", headline: "<b>x</b>", paragraphs: ['a "quote" & <script>'] });
    expect(r.html).toContain("&lt;b&gt;x&lt;/b&gt;");
    expect(r.html).not.toContain("<script>");
  });
});
