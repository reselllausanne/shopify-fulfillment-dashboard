/**
 * Pure text helpers for Gorgias messages (no import, no network): a message body as plain text for a screen,
 * a typed reply as the HTML an e-mail carries, the order numbers a customer wrote, a channel in words.
 */

/** HTML longer than this is cut before it is read: the words of an e-mail fit well within it. */
export const HTML_MAX_CHARS = 50_000;
/** The last line of a message cut for the screen: the whole message stays in Gorgias. */
export const CUT_NOTE = "[…] Message trop long, coupé ici : la suite est dans Gorgias.";

/** `text` kept to `max` characters; when something is left out, it ends with CUT_NOTE, the note within the `max`. */
export function clipText(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = Math.max(0, max - CUT_NOTE.length - 2);
  // Never half of a character written in two code units (an emoji).
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  const head = text.slice(0, end).trimEnd();
  return head ? `${head}\n\n${CUT_NOTE}` : CUT_NOTE;
}

const NAMED_ENTITIES = new Map([
  ["nbsp", " "],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["amp", "&"],
]);
/**
 * Elements a reader never sees: dropped with what they hold. HTML requires each one's closing tag. Not the head: its
 * closing tag is optional, and what it holds out of sight (title, style, script) is already here, the rest being
 * tags (meta, link). So a "</head>" left out, cut away or met further down in a quoted message never hides the text.
 */
const HIDDEN = new Set(["script", "style", "title"]);
/** Closing one of these ends a line. */
const LINE_END = new Set(["p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote"]);

const isLetter = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isDigit = (c: number) => c >= 48 && c <= 57;
const isAlnum = (c: number) => isLetter(c) || isDigit(c);
/** Space, tab, line feed, form feed, carriage return: what ends a tag's name. */
const isTagSpace = (c: number) => c === 32 || c === 9 || c === 10 || c === 12 || c === 13;
/** "<" opens a tag only before a letter, "/", "!" or "?": "10 < 20" and "<3" are text. */
const opensTag = (s: string, i: number) => {
  const c = s.charCodeAt(i + 1);
  return isLetter(c) || c === 47 || c === 33 || c === 63;
};

/**
 * Where `needle` is next, asked from positions that only move forward. Each stretch is searched once: a thousand
 * "<" with no ">" after them cost one search, not a thousand.
 */
function forwardSearch(s: string, needle: string): (from: number) => number {
  let at = -2; // -2: not searched yet; -1: none left
  return (from) => {
    if (at === -1 || at >= from) return at;
    at = s.indexOf(needle, from);
    return at;
  };
}

/** The entity at `i` ("&amp;", "&#233;") decoded, and where the text goes on; null when this "&" is just "&". */
function entityAt(s: string, i: number): { text: string; next: number } | null {
  const numeric = s.charCodeAt(i + 1) === 35; // #
  const start = numeric ? i + 2 : i + 1;
  const max = numeric ? 6 : 8;
  let j = start;
  // Past the end, charCodeAt is NaN: neither a digit nor a letter.
  while (j - start < max && (numeric ? isDigit(s.charCodeAt(j)) : isAlnum(s.charCodeAt(j)))) j += 1;
  if (j === start || s.charCodeAt(j) !== 59) return null; // ;
  const body = s.slice(start, j);
  if (numeric) {
    const code = Number(body);
    return { text: code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "", next: j + 1 };
  }
  const named = NAMED_ENTITIES.get(body.toLowerCase());
  return named === undefined ? null : { text: named, next: j + 1 };
}

/**
 * The text as it is written out: "\r\n" and "\r" are line breaks, spaces and tabs before a line break are dropped,
 * three line breaks or more are two. In the same pass as the rest, without going back.
 */
function lineWriter() {
  const parts: string[] = [];
  let spaces = "";
  let breaks = 0;
  let afterCr = false;
  const put = (ch: string) => {
    if (ch === "\n" && afterCr) {
      afterCr = false;
      return;
    }
    afterCr = ch === "\r";
    if (ch === "\n" || ch === "\r") {
      spaces = "";
      breaks += 1;
    } else if (ch === " " || ch === "\t") {
      spaces += ch;
    } else {
      if (breaks) parts.push(breaks > 1 ? "\n\n" : "\n");
      if (spaces) parts.push(spaces);
      breaks = 0;
      spaces = "";
      parts.push(ch);
    }
  };
  return {
    put,
    write: (s: string) => {
      for (let k = 0; k < s.length; k++) put(s[k]);
    },
    lineBreak: () => {
      afterCr = false;
      spaces = "";
      breaks += 1;
    },
    // What waits at the end (spaces, line breaks) is never written.
    done: () => parts.join("").trim(),
  };
}

/**
 * An e-mail body in HTML → readable text. Only for showing: a screen prints it as text, never as HTML.
 *
 * One pass from left to right, never back, so any HTML costs time in proportion to its length (no regular
 * expression that can backtrack: a message full of unclosed "<" used to block the server for seconds). Past
 * `maxChars` the HTML is cut and the text ends with CUT_NOTE. Tags are dropped; `<br>` and the end of a paragraph,
 * a block, a list item, a table row or a heading end a line; comments, scripts, styles and the title are dropped
 * with what they hold, which empties the head without waiting for its optional "</head>"; the common entities and
 * the numeric ones are decoded once ("&amp;lt;" stays "&lt;").
 */
export function htmlToText(html: string | null | undefined, maxChars: number = HTML_MAX_CHARS): string {
  const whole = String(html ?? "");
  const cut = whole.length > maxChars;
  const src = cut ? whole.slice(0, maxChars) : whole;
  // Tag names compared without case; ASCII only, so every position stays the same.
  const lower = src.replace(/[A-Z]+/g, (s) => s.toLowerCase());
  const nextGt = forwardSearch(src, ">");
  const nextCommentEnd = forwardSearch(src, "-->");
  const closers = new Map([...HIDDEN].map((name) => [name, forwardSearch(lower, `</${name}`)] as const));
  const out = lineWriter();
  const n = src.length;

  /** After the closing tag of a hidden element opened before `from`: where the text goes on, or -1 without one. */
  const afterCloser = (name: string, from: number): number => {
    const find = closers.get(name)!;
    let at = find(from);
    // "</styles" does not close "<style>".
    while (at >= 0) {
      const c = lower.charCodeAt(at + 2 + name.length);
      if (Number.isNaN(c) || isTagSpace(c) || c === 47 || c === 62) break;
      at = find(at + 1);
    }
    if (at < 0) return -1;
    const gt = nextGt(at + 2 + name.length);
    return gt < 0 ? n : gt + 1;
  };

  let i = 0;
  while (i < n) {
    const c = src.charCodeAt(i);
    if (c === 38) {
      // &
      const entity = entityAt(src, i);
      if (entity) {
        out.write(entity.text);
        i = entity.next;
        continue;
      }
    } else if (c === 60 && opensTag(src, i)) {
      // A comment runs to "-->" (Outlook hides whole blocks in them; "<!-->" is one already); any other tag to
      // the next ">".
      const comment = src.startsWith("<!--", i);
      const commentEnd = comment ? nextCommentEnd(i + 2) : -1;
      if (comment && commentEnd < 0 && cut) break;
      const gt = commentEnd >= 0 ? commentEnd + 2 : nextGt(i + 1);
      if (gt < 0) {
        // No ">" anywhere after it: the tag the cut went through, or a "<" written as text.
        if (cut) break;
        out.put("<");
        i += 1;
        continue;
      }
      const closing = src.charCodeAt(i + 1) === 47; // /
      let name = "";
      if (!comment) {
        const start = closing ? i + 2 : i + 1;
        let end = start;
        while (end < gt && !isTagSpace(lower.charCodeAt(end)) && lower.charCodeAt(end) !== 47) end += 1;
        name = lower.slice(start, end);
      }
      i = gt + 1;
      if (name === "br" || (closing && LINE_END.has(name))) out.lineBreak();
      else if (!closing && HIDDEN.has(name)) {
        const next = afterCloser(name, i);
        // Without its closing tag, the content stays text, unless the cut took the closing tag away.
        if (next >= 0) i = next;
        else if (cut) break;
      }
      continue;
    }
    out.put(src[i]);
    i += 1;
  }

  const text = out.done();
  return cut ? (text ? `${text}\n\n${CUT_NOTE}` : CUT_NOTE) : text;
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
