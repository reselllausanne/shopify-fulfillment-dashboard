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
        "Hello,",
        "",
        "Here is our order CF-20261210-01:",
        "",
        "1. Air Jordan 4 Retro Military Black",
        "   - Size EU 44.5: 1 pair",
        "",
        "2. Nike Dunk Low Retro White Black (ref. DD1391-100)",
        "   - Size 42: 2 pairs",
        "   - Size 42.5: 3 pairs",
        "   - Size 43: 1 pair",
        "",
        "Total: 7 pairs.",
        "",
        "Please confirm availability, price and shipping time. Thank you.",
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
    expect(text).toContain("1. Yeezy Slide Onyx\n   - Size not specified: 2 pairs\n");
    expect(text).not.toContain("Size 40");
    expect(text).not.toContain("Samba");
    expect(text).toContain("Total: 2 pairs.");
  });

  it("keeps the same model with two references apart", () => {
    const groups = groupForMessage([
      { productName: "Dunk Low", sku: "A-1", sizeLabel: "42", quantity: 1 },
      { productName: "Dunk Low", sku: "B-2", sizeLabel: "42", quantity: 1 },
    ]);
    expect(groups.map((g) => g.sku)).toEqual(["A-1", "B-2"]);
  });

  it("adds the pairs sold and the ones for the stock: one model, one total per size (CF-20261228-01)", () => {
    const sold = Array.from({ length: 6 }, () => ({ productName: "Nike Dunk Low Retro", sku: "IM6687-262", sizeLabel: "39", gtin: "198486346405", quantity: 1 }));
    const name = "Nike Dunk Low Retro Khaki Team Red Pearl White (Women's)";
    const stock = ["36.5", "37.5", "38", "38.5", "39", "40"].map((z) => ({ productName: name, sku: `IM6687-262-${z}`, sizeLabel: z, quantity: 5 }));
    const groups = groupForMessage([...sold, ...stock, { productName: name, sku: "IM6687-262", sizeLabel: "EU 40.5", quantity: 5 }]);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ productName: name, sku: "IM6687-262", quantity: 41 });
    expect(groups[0].sizes.map((s) => `${s.sizeLabel}×${s.quantity}`)).toEqual(["36.5×5", "37.5×5", "38×5", "38.5×5", "39×11", "40×5", "40.5×5"]);
  });

  it("a line without reference joins the model with its barcode; two colours stay apart", () => {
    const groups = groupForMessage([
      { productName: "Dunk Low Panda", sku: "DD1391-100", sizeLabel: "42", gtin: "0195866137035", quantity: 2 },
      { productName: "Nike Dunk (42)", gtin: "195866137035", quantity: 1 },
      { productName: "Dunk Low Panda", sku: "DD1391-103", sizeLabel: "42", quantity: 1 },
    ]);
    expect(groups.map((g) => [g.sku, g.quantity])).toEqual([["DD1391-100", 3], ["DD1391-103", 1]]);
  });

  it("sorts sizes the way they are worn", () => {
    expect(["43", "42 2/3", "42.5", "42", "40", "EU 41"].sort((a, b) => sizeValue(a) - sizeValue(b))).toEqual(["40", "EU 41", "42", "42.5", "42 2/3", "43"]);
    expect(["XL", "S", "M", "L"].sort((a, b) => sizeValue(a) - sizeValue(b))).toEqual(["S", "M", "L", "XL"]);
    expect(sizeValue(null)).toBe(Number.POSITIVE_INFINITY);
    expect(sizeValue("42,5")).toBe(42.5);
  });

  it("writes one pair in the singular", () => {
    const text = buildWhatsAppMessage({ reference: "CF-1", lines: [{ productName: "Samba OG", sizeLabel: "41", quantity: 1 }] });
    expect(text).toContain("   - Size 41: 1 pair\n");
    expect(text).toContain("Total: 1 pair.");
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
    const text = "Hello,\n\nHere is our order CF-1:\n1. Dunk & Co — 42";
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
