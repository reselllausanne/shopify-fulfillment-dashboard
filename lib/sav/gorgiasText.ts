/**
 * Pure text helpers for Gorgias messages (no import, no network): a message body as plain text for a screen,
 * a typed reply as the HTML an e-mail carries, the order numbers a customer wrote, a channel in words.
 */

const ENTITIES: Record<string, string> = { nbsp: " ", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'" };

/** An e-mail body in HTML → readable text. Only for showing: a screen prints it as text, never as HTML. */
export function htmlToText(html: string | null | undefined): string {
  return String(html ?? "")
    .replace(/<\s*(script|style|head)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, "")
    .replace(/<\s*br\s*\/?\s*>/gi, "\n")
    .replace(/<\s*\/\s*(p|div|li|tr|h[1-6]|blockquote)\s*>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&(nbsp|lt|gt|quot|apos|#39);/gi, (_, name: string) => ENTITIES[name.toLowerCase()] ?? "")
    .replace(/&#(\d{1,6});/g, (_, n: string) => {
      const code = Number(n);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    // Last, so "&amp;lt;" stays the text "&lt;".
    .replace(/&amp;/gi, "&")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** A reply typed as text → the HTML part of the e-mail: paragraphs on blank lines, line breaks kept, everything escaped. */
export function textToHtml(text: string): string {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .trim()
    .split(/\n{2,}/)
    .filter((p) => p.trim())
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br>")}</p>`)
    .join("");
}

/**
 * The shop's order numbers a text mentions, as order names ("#8101"): "#8101", "# 8101", "commande 8101",
 * "Bestellung Nr. 8101", "order number: 8101". Four to six digits only, so a price, a date, a size or a
 * Galaxus number (nine digits) is never taken for an order. At most ten, in the order they appear.
 */
export function orderNamesInText(...texts: (string | null | undefined)[]): string[] {
  const found: string[] = [];
  const add = (digits: string) => {
    const name = `#${digits}`;
    if (!found.includes(name)) found.push(name);
  };
  for (const t of texts) {
    const s = String(t ?? "");
    if (!s) continue;
    const hits: { at: number; digits: string }[] = [];
    // Not followed by another digit, nor by a decimal part ("1234.50"); a full stop ending the sentence is fine.
    for (const m of s.matchAll(/(?<![\w&])#\s?(\d{4,6})(?!\d|[.,]\d)/g)) hits.push({ at: m.index ?? 0, digits: m[1] });
    for (const m of s.matchAll(/\b(?:commande|order|bestellung|bestellnummer|bestellnr|auftrag|ordine|cmd)\b[^\d#\n]{0,20}#?\s?(\d{4,6})(?!\d|[.,]\d)/gi)) hits.push({ at: m.index ?? 0, digits: m[1] });
    for (const h of hits.sort((a, b) => a.at - b.at)) add(h.digits);
  }
  return found.slice(0, 10);
}

const CHANNEL_WORDS: Record<string, string> = {
  email: "e-mail",
  chat: "chat",
  "contact_form": "formulaire de contact",
  "contact-form": "formulaire de contact",
  "help-center": "centre d'aide",
  facebook: "Facebook",
  "facebook-messenger": "Messenger",
  "facebook-mention": "Facebook",
  "instagram-comment": "Instagram",
  "instagram-direct-message": "Instagram",
  "instagram-ad-comment": "Instagram",
  "instagram-mention": "Instagram",
  phone: "téléphone",
  sms: "SMS",
  whatsapp: "WhatsApp",
  api: "API",
  "internal-note": "note interne",
};

/** A Gorgias channel in words ("email" → "e-mail"); unknown channels as they are. */
export const channelWord = (channel: string | null | undefined): string => {
  const c = String(channel ?? "").trim().toLowerCase();
  return c ? (CHANNEL_WORDS[c] ?? c) : "canal inconnu";
};

/** The subject of a reply: the ticket's, with one "Re:" in front. */
export function replySubject(subject: string | null | undefined): string {
  const s = String(subject ?? "").trim();
  if (!s) return "Re: votre message";
  return /^(re|aw|sv|antw|r)\s*:/i.test(s) ? s : `Re: ${s}`;
}
