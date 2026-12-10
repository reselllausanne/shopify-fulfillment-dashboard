import { describe, expect, it } from "vitest";
import { buildWhatsAppMessage, groupForMessage, sizeValue, whatsappLink, whatsappNumber } from "../message";

describe("the WhatsApp message", () => {
  it("lists each model once with its sizes in order and the quantities added up", () => {
    const text = buildWhatsAppMessage({
      reference: "CF-20261210-01",
      lines: [
        { productName: "Nike Dunk Low Retro White Black", sku: "DD1391-100", sizeLabel: "43", quantity: 1 },
        { productName: "Air Jordan 4 Retro Military Black", sizeLabel: "EU 44.5", quantity: 1 },
        { productName: "Nike Dunk Low Retro White Black", sku: "DD1391-100", sizeLabel: "42", quantity: 1 },
        { productName: "Nike  Dunk Low Retro White Black ", sku: "DD1391-100", sizeLabel: "42", quantity: 1 },
        { productName: "Nike Dunk Low Retro White Black", sku: "DD1391-100", sizeLabel: "42.5", quantity: 3 },
      ],
    });
    expect(text).toBe(
      [
        "Bonjour,",
        "",
        "Voici notre commande CF-20261210-01 :",
        "",
        "1. Air Jordan 4 Retro Military Black",
        "   - Taille EU 44.5 : 1 paire",
        "",
        "2. Nike Dunk Low Retro White Black (réf. DD1391-100)",
        "   - Taille 42 : 2 paires",
        "   - Taille 42.5 : 3 paires",
        "   - Taille 43 : 1 paire",
        "",
        "Total : 7 paires.",
        "",
        "Merci de nous confirmer la disponibilité, le prix et le délai d'envoi.",
      ].join("\n")
    );
  });

  it("leaves out cancelled lines and empty quantities, and says when the size is missing", () => {
    const text = buildWhatsAppMessage({
      reference: "CF-20261210-02",
      lines: [
        { productName: "Yeezy Slide Onyx", sizeLabel: null, quantity: 2 },
        { productName: "Yeezy Slide Onyx", sizeLabel: "40", quantity: 1, status: "CANCELLED" },
        { productName: "Samba OG", sizeLabel: "41", quantity: 0 },
        { productName: "   ", sizeLabel: "41", quantity: 1 },
      ],
    });
    expect(text).toContain("1. Yeezy Slide Onyx\n   - Taille non précisée : 2 paires\n");
    expect(text).not.toContain("Taille 40");
    expect(text).not.toContain("Samba");
    expect(text).toContain("Total : 2 paires.");
  });

  it("keeps the same model with two references apart", () => {
    const groups = groupForMessage([
      { productName: "Dunk Low", sku: "A-1", sizeLabel: "42", quantity: 1 },
      { productName: "Dunk Low", sku: "B-2", sizeLabel: "42", quantity: 1 },
    ]);
    expect(groups.map((g) => g.sku)).toEqual(["A-1", "B-2"]);
  });

  it("sorts sizes the way they are worn", () => {
    expect(["43", "42 2/3", "42.5", "42", "40", "EU 41"].sort((a, b) => sizeValue(a) - sizeValue(b))).toEqual(["40", "EU 41", "42", "42.5", "42 2/3", "43"]);
    expect(["XL", "S", "M", "L"].sort((a, b) => sizeValue(a) - sizeValue(b))).toEqual(["S", "M", "L", "XL"]);
    expect(sizeValue(null)).toBe(Number.POSITIVE_INFINITY);
    expect(sizeValue("42,5")).toBe(42.5);
  });

  it("writes one pair in the singular", () => {
    const text = buildWhatsAppMessage({ reference: "CF-1", lines: [{ productName: "Samba OG", sizeLabel: "41", quantity: 1 }] });
    expect(text).toContain("   - Taille 41 : 1 paire\n");
    expect(text).toContain("Total : 1 paire.");
  });
});

describe("the wa.me link", () => {
  it("takes a number written the international way", () => {
    expect(whatsappNumber("+86 138 0013 8000")).toBe("8613800138000");
    expect(whatsappNumber("+41 (0)79 123 45 67")).toBe("41791234567");
    expect(whatsappNumber("+41 79 123 45 67")).toBe("41791234567");
    expect(whatsappNumber("0086-138-0013-8000")).toBe("8613800138000");
    expect(whatsappNumber("86 138 0013 8000")).toBe("8613800138000");
  });

  it("refuses a national number (the country is unknown) or garbage", () => {
    expect(whatsappNumber("079 123 45 67")).toBeNull();
    expect(whatsappNumber("")).toBeNull();
    expect(whatsappNumber(null)).toBeNull();
    expect(whatsappNumber("+12")).toBeNull();
    expect(whatsappNumber("+1234567890123456")).toBeNull();
  });

  it("opens the supplier's chat with the message written, or lets WhatsApp ask whom to send it to", () => {
    const text = "Bonjour,\n\nVoici notre commande CF-1 :\n1. Dunk & Co — 42";
    const direct = whatsappLink("+86 138 0013 8000", text);
    expect(direct.direct).toBe(true);
    expect(direct.url).toBe(`https://wa.me/8613800138000?text=${encodeURIComponent(text)}`);
    expect(direct.url).toContain("%0A%0A");
    expect(direct.url).toContain("%26");
    expect(decodeURIComponent(direct.url.split("text=")[1])).toBe(text);
    const anyone = whatsappLink("079 123 45 67", text);
    expect(anyone.direct).toBe(false);
    expect(anyone.url.startsWith("https://wa.me/?text=")).toBe(true);
  });
});
