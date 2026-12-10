import { describe, expect, it } from "vitest";
import { channelWord, htmlToText, orderNamesInText, replySubject, textToHtml } from "../gorgiasText";

describe("an e-mail body as text", () => {
  it("keeps the lines and drops tags, scripts and styles", () => {
    expect(htmlToText("<div>Bonjour,<br>ligne 2</div><p>Para</p><script>alert(1)</script><style>p{}</style>")).toBe("Bonjour,\nligne 2\nPara");
  });

  it("decodes entities once: an escaped entity stays text", () => {
    expect(htmlToText("Prix&nbsp;: 10 &lt; 20 &amp; &quot;ok&quot; &#39;x&#39; &#233;t&#233;")).toBe("Prix : 10 < 20 & \"ok\" 'x' été");
    expect(htmlToText("&amp;lt;b&amp;gt;")).toBe("&lt;b&gt;");
    expect(htmlToText(null)).toBe("");
  });
});

describe("a typed reply as e-mail HTML", () => {
  it("escapes everything and keeps paragraphs and line breaks", () => {
    expect(textToHtml("Bonjour Ana,\n\nLigne 1\nLigne <2> & \"3\"\n\n\nFin")).toBe("<p>Bonjour Ana,</p><p>Ligne 1<br>Ligne &lt;2&gt; &amp; &quot;3&quot;</p><p>Fin</p>");
    expect(textToHtml("a\r\nb")).toBe("<p>a<br>b</p>");
  });
});

describe("the order numbers a customer wrote", () => {
  it("finds #8101, # 8101 and the words for order in FR, DE, EN", () => {
    expect(orderNamesInText("Bonjour, ma commande 8101.")).toEqual(["#8101"]);
    expect(orderNamesInText("Commande # 8102 et #8103")).toEqual(["#8102", "#8103"]);
    expect(orderNamesInText("Meine Bestellung Nr. 8104 ist nicht da")).toEqual(["#8104"]);
    expect(orderNamesInText("Order number: 8105, thanks")).toEqual(["#8105"]);
    expect(orderNamesInText("Bestellnummer 8106")).toEqual(["#8106"]);
  });

  it("never takes a price, a date, a size, a phone or a Galaxus number for an order", () => {
    expect(orderNamesInText("Payé CHF 1899.00 le 12.11.2026, taille 42, tel 079 123 45 67")).toEqual([]);
    expect(orderNamesInText("Commande Galaxus 205381212")).toEqual([]);
    expect(orderNamesInText("#1234.50 et border 8101")).toEqual([]);
    expect(orderNamesInText("commande du 12.11.2026")).toEqual([]);
  });

  it("keeps each order once, in reading order, ten at most, across texts", () => {
    expect(orderNamesInText("#8101", null, "commande 8101 puis #8100")).toEqual(["#8101", "#8100"]);
    const many = Array.from({ length: 12 }, (_, i) => `#${9000 + i}`).join(" ");
    expect(orderNamesInText(many)).toHaveLength(10);
  });
});

describe("words for the screen", () => {
  it("names the channels in French", () => {
    expect(channelWord("email")).toBe("e-mail");
    expect(channelWord("instagram-direct-message")).toBe("Instagram");
    expect(channelWord("something-new")).toBe("something-new");
    expect(channelWord(null)).toBe("canal inconnu");
  });

  it("puts one Re: in front of the subject", () => {
    expect(replySubject("Où est ma commande ?")).toBe("Re: Où est ma commande ?");
    expect(replySubject("Re: colis")).toBe("Re: colis");
    expect(replySubject("AW: Bestellung")).toBe("AW: Bestellung");
    expect(replySubject("")).toBe("Re: votre message");
  });
});
