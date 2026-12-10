import { describe, expect, it } from "vitest";
import { CUT_NOTE, HTML_MAX_CHARS, channelWord, clipText, htmlToText, orderNamesInText, replySubject, textToHtml } from "../gorgiasText";

describe("an e-mail body as text", () => {
  it("keeps the lines and drops tags, scripts and styles", () => {
    expect(htmlToText("<div>Bonjour,<br>ligne 2</div><p>Para</p><script>alert(1)</script><style>p{}</style>")).toBe("Bonjour,\nligne 2\nPara");
  });

  it("decodes entities once: an escaped entity stays text", () => {
    expect(htmlToText("Prix&nbsp;: 10 &lt; 20 &amp; &quot;ok&quot; &#39;x&#39; &#233;t&#233;")).toBe("Prix : 10 < 20 & \"ok\" 'x' été");
    expect(htmlToText("&amp;lt;b&amp;gt;")).toBe("&lt;b&gt;");
    expect(htmlToText("&#38;amp; x&NBSP;y &eacute; a&b")).toBe("&amp; x y &eacute; a&b");
    expect(htmlToText(null)).toBe("");
  });

  it("drops comments (Outlook's hidden blocks too), the head and the title; a « < » that opens no tag stays text", () => {
    expect(htmlToText("<!--[if mso]><table><tr><td>MSO</td></tr></table><![endif]-->Bonjour<!-- a > b -->")).toBe("Bonjour");
    expect(htmlToText("<!--[if !mso]><!-->Visible<!--<![endif]-->")).toBe("Visible");
    expect(htmlToText("<html><head><meta charset=utf-8><title>Re: colis</title><style>p{}</style></head><body>Merci</body></html>")).toBe("Merci");
    expect(htmlToText("<p>Taille < 42, prix <3 CHF</p><header>Fin</header>")).toBe("Taille < 42, prix <3 CHF\nFin");
    expect(htmlToText("a<BR clear=all>b</P >c\r\nd  \n\n\n\ne")).toBe("a\nb\nc\nd\n\ne");
    // A tag or a style never closed is text, not a reason to drop the rest.
    expect(htmlToText("Bonjour <b et rien")).toBe("Bonjour <b et rien");
    expect(htmlToText("Bonjour <style>p{} merci")).toBe("Bonjour p{} merci");
  });

  it("reads any HTML in one straight pass: a message full of unclosed « < » takes milliseconds, not seconds", () => {
    const pathological = [
      "<".repeat(200_000),
      "<a".repeat(100_000),
      "<style>".repeat(30_000),
      "<!--".repeat(50_000),
      "&#".repeat(100_000),
      `<p${" ".repeat(200_000)}`,
      `${" ".repeat(200_000)}x`,
      `<script>${"</scripts".repeat(20_000)}`,
      // At the limit, nothing cut: the whole of it is read.
      "<".repeat(HTML_MAX_CHARS),
      "<a".repeat(HTML_MAX_CHARS / 2),
      "<!--".repeat(HTML_MAX_CHARS / 4),
      `${" ".repeat(HTML_MAX_CHARS - 1)}x`,
    ];
    for (const html of pathological) {
      const started = performance.now();
      const text = htmlToText(html);
      expect(performance.now() - started).toBeLessThan(50);
      expect(text.length).toBeLessThanOrEqual(HTML_MAX_CHARS + CUT_NOTE.length + 2);
    }
  });

  it("cuts the HTML past 50 000 characters and says so at the end; a tag, a style or a comment cut in two is not text", () => {
    const text = htmlToText(`<p>${"mot ".repeat(20_000)}</p>`);
    expect(text.endsWith(`mot m\n\n${CUT_NOTE}`)).toBe(true);
    expect(htmlToText(`<p>${"mot ".repeat(1_000)}</p>`)).not.toContain(CUT_NOTE);
    const x = "x".repeat(HTML_MAX_CHARS - 10);
    expect(htmlToText(`${x}<a href="https://example.com/long">lien</a>`)).toBe(`${x}\n\n${CUT_NOTE}`);
    expect(htmlToText(`Bonjour<style>${"p{}".repeat(20_000)}</style>Merci`)).toBe(`Bonjour\n\n${CUT_NOTE}`);
    expect(htmlToText(`Avant<!--${"c".repeat(60_000)}-->Après`)).toBe(`Avant\n\n${CUT_NOTE}`);
  });

  it("keeps the customer's words and order number when the head is never closed (« </head> » is optional in HTML), cut or not", () => {
    const head = '<html><head><meta charset="utf-8"><title>Re: colis</title><style>p{margin:0}</style>';
    const words = "<body><p>Bonjour, ma commande #8101 n'est pas arrivée.</p>";
    // An HTML-only e-mail of 70 000 characters: the cut goes through the quoted thread, far from any "</head>".
    const long = `${head}${words}<blockquote>${"<p>Le message précédent, cité en entier.</p>".repeat(1_600)}</blockquote></body></html>`;
    expect(long.length).toBeGreaterThan(HTML_MAX_CHARS);
    const started = performance.now();
    const text = htmlToText(long);
    expect(performance.now() - started).toBeLessThan(50);
    expect(text.startsWith("Bonjour, ma commande #8101 n'est pas arrivée.\nLe message précédent, cité en entier.\n")).toBe(true);
    expect(text.endsWith(`\n\n${CUT_NOTE}`)).toBe(true);
    expect(text).not.toMatch(/Re: colis|margin/);
    expect(orderNamesInText(text)).toEqual(["#8101"]);
    // Not cut: the "</head>" of an older message quoted below takes nothing above it away.
    const quotedHead = '<blockquote><html><head><style>p{}</style></head><body><p>Ancien message</p></body></html></blockquote>';
    expect(htmlToText(`${head}${words}${quotedHead}</body></html>`)).toBe("Bonjour, ma commande #8101 n'est pas arrivée.\nAncien message");
  });

  it("keeps a text to its length, the note about the cut included, never half an emoji", () => {
    expect(clipText("court", 6_000)).toBe("court");
    const clipped = clipText("a".repeat(10_000), 6_000);
    expect(clipped.length).toBeLessThanOrEqual(6_000);
    expect(clipped.endsWith(`a\n\n${CUT_NOTE}`)).toBe(true);
    const emoji = clipText("😀".repeat(100), 100);
    expect(emoji.endsWith(CUT_NOTE)).toBe(true);
    expect(emoji).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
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
