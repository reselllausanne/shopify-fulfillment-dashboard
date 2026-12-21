import type { MailLanguage } from "@/app/lib/mailer/language";
import { brandAddressLine, faqUrl, mailBrand, type MailBrand } from "@/app/lib/mailer/templates/brand";
import { chromeCopy } from "@/app/lib/mailer/templates/copy";

/**
 * The one layout every customer mail of the app is rendered with. A mail is described as data (MailDoc);
 * the HTML and the plain-text version both come from that same description, so they never disagree.
 * No remote image apart from the logo and the product photo: the step tracker is drawn with table cells.
 */
export type MailDoc = {
  lang: MailLanguage;
  subject: string;
  /** Inbox preview line. */
  preheader: string;
  orderName?: string | null;
  greeting?: string | null;
  headline: string;
  /** One sentence under the headline. */
  lead?: string | null;
  /** Highlighted fact: delivery window, refunded amount. */
  band?: { label: string; value: string; hint?: string | null } | null;
  /** Four-step tracker; `active` is 1-based, steps before it are done. */
  tracker?: { steps: readonly string[]; active: number } | null;
  product?: {
    title: string;
    imageUrl?: string | null;
    rows: ReadonlyArray<readonly [label: string, value: string]>;
  } | null;
  paragraphs?: readonly string[];
  /** A code to copy (discount), shown in a box of its own. */
  code?: { label: string; value: string; hint?: string | null } | null;
  cta?: { label: string; href: string } | null;
  next?: { title: string; lines: readonly string[] } | null;
  /** Authenticity and returns block. Off for refunds and personal notes. */
  reassurance?: boolean;
  signature?: string | null;
  /** Small line above the address: why the customer gets this message. */
  footnote?: string | null;
  /** A personal note: no card, no tracker, reads like a written message. */
  plain?: boolean;
};

export type RenderedMail = { subject: string; html: string; text: string };

export function esc(s: string): string {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Shop photos are stored as WebP, which desktop Outlook does not show. The Shopify CDN converts on request:
 * ask for a JPEG at the size the mail displays (twice 168 px, for sharp screens).
 */
export function mailImageUrl(raw: string | null | undefined): string {
  const url = String(raw || "").trim();
  if (!url) return "";
  try {
    const u = new URL(url);
    if (u.hostname !== "cdn.shopify.com" && !u.pathname.startsWith("/cdn/shop/")) return url;
    if (!u.searchParams.has("width")) u.searchParams.set("width", "480");
    u.searchParams.set("format", "jpg");
    return u.toString();
  } catch {
    return url;
  }
}

export const MAIL_FONT = "-apple-system,BlinkMacSystemFont,'Helvetica Neue',Helvetica,Arial,sans-serif";

function spacer(px: number): string {
  return `<div style="height:${px}px;line-height:${px}px;font-size:${px}px;">&nbsp;</div>`;
}

function trackerHtml(t: NonNullable<MailDoc["tracker"]>, b: MailBrand): string {
  const width = Math.floor(100 / t.steps.length);
  const cells = t.steps
    .map((label, i) => {
      const n = i + 1;
      const done = n < t.active;
      const on = n === t.active;
      const fill = done || on ? b.colors.accent : b.colors.card;
      const border = done || on ? b.colors.accent : b.colors.line;
      const ink = done || on ? b.colors.onAccent : b.colors.muted;
      const text = on ? b.colors.ink : b.colors.muted;
      return `<td align="center" valign="top" width="${width}%" style="width:${width}%;padding:0 4px;">
        <table role="presentation" cellspacing="0" cellpadding="0" border="0" align="center"><tr>
          <td align="center" valign="middle" width="28" height="28" bgcolor="${fill}" style="width:28px;height:28px;border-radius:14px;border:1px solid ${border};font-family:${MAIL_FONT};font-size:13px;line-height:28px;font-weight:700;color:${ink};">${done ? "&#10003;" : n}</td>
        </tr></table>
        <div style="font-family:${MAIL_FONT};font-size:12px;line-height:16px;padding-top:8px;color:${text};font-weight:${on ? 700 : 400};">${esc(label)}</div>
      </td>`;
    })
    .join("");
  return `<tr><td class="px" style="padding:8px 20px 20px 20px;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr>${cells}</tr></table>
  </td></tr>`;
}

function productHtml(p: NonNullable<MailDoc["product"]>, b: MailBrand): string {
  const img = mailImageUrl(p.imageUrl);
  const rows = p.rows
    .filter(([, value]) => String(value || "").trim())
    .map(
      ([label, value], i, all) => `<tr>
        <td style="padding:9px 0;${i === all.length - 1 ? "" : `border-bottom:1px solid ${b.colors.line};`}font-family:${MAIL_FONT};font-size:13px;line-height:18px;color:${b.colors.muted};">${esc(label)}</td>
        <td align="right" style="padding:9px 0;${i === all.length - 1 ? "" : `border-bottom:1px solid ${b.colors.line};`}font-family:${MAIL_FONT};font-size:14px;line-height:18px;color:${b.colors.ink};font-weight:600;">${esc(value)}</td>
      </tr>`
    )
    .join("");
  const photo = img
    ? `<td class="stack" width="168" valign="top" style="width:168px;padding-right:18px;">
        <img class="prod" src="${esc(img)}" width="168" alt="${esc(p.title)}" style="display:block;width:168px;max-width:168px;height:auto;border-radius:10px;background:${b.colors.card};border:1px solid ${b.colors.line};" />
      </td>`
    : "";
  return `<tr><td class="px" style="padding:0 28px 22px 28px;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="${b.colors.soft}" style="background:${b.colors.soft};border-radius:12px;">
      <tr><td style="padding:18px;">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr>
          ${photo}
          <td class="stack" valign="top">
            <div style="font-family:${MAIL_FONT};font-size:17px;line-height:23px;color:${b.colors.ink};font-weight:700;padding-bottom:6px;">${esc(p.title)}</div>
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">${rows}</table>
          </td>
        </tr></table>
      </td></tr>
    </table>
  </td></tr>`;
}

export function mailFooterHtml(doc: Pick<MailDoc, "lang" | "footnote">, b: MailBrand): string {
  const c = chromeCopy(doc.lang);
  const support = b.supportEmail
    ? ` &middot; <a href="mailto:${esc(b.supportEmail)}" style="color:${b.colors.muted};text-decoration:underline;">${esc(b.supportEmail)}</a>`
    : "";
  return `<tr><td class="px" style="padding:20px 28px 8px 28px;font-family:${MAIL_FONT};font-size:12px;line-height:18px;color:${b.colors.muted};">
    ${doc.footnote ? `${esc(doc.footnote)}<br/>` : ""}<a href="${esc(faqUrl(b, doc.lang))}" style="color:${b.colors.muted};text-decoration:underline;">${esc(c.helpLink)}</a>${support}<br/>
    ${esc(brandAddressLine(b, doc.lang))}
  </td></tr>`;
}

/** Outer document. Subject and preheader may hold Liquid when the mail is a Shopify template. */
export function mailShellHtml(doc: Pick<MailDoc, "lang" | "subject" | "preheader">, b: MailBrand, inner: string): string {
  return `<!doctype html>
<html lang="${doc.lang}"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<meta name="color-scheme" content="light"/><meta name="supported-color-schemes" content="light"/>
<title>${esc(doc.subject)}</title>
<style type="text/css">
  html,body{margin:0!important;padding:0!important}
  img{border:0;outline:none;text-decoration:none}
  @media screen and (max-width:640px){
    .container{width:100%!important}
    .px{padding-left:18px!important;padding-right:18px!important}
    .stack{display:block!important;width:100%!important;padding-right:0!important}
    .half{display:block!important;width:auto!important}
    .prod{margin:0 0 14px 0!important}
    .h1{font-size:24px!important;line-height:30px!important}
  }
</style></head>
<body style="margin:0;padding:0;background:${b.colors.canvas};">
<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;">${esc(doc.preheader)}</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="${b.colors.canvas}" style="background:${b.colors.canvas};">
  <tr><td align="center" style="padding:24px 10px 32px 10px;">
    <table role="presentation" class="container" width="600" cellspacing="0" cellpadding="0" border="0" style="width:600px;max-width:600px;">
      ${inner}
    </table>
  </td></tr>
</table>
</body></html>`;
}

function paragraphsHtml(lines: readonly string[], b: MailBrand): string {
  return lines
    .map(
      (p) =>
        `<p style="margin:0 0 12px 0;font-family:${MAIL_FONT};font-size:15px;line-height:23px;color:${b.colors.ink};">${esc(p)}</p>`
    )
    .join("");
}

function plainHtml(doc: MailDoc, b: MailBrand): string {
  const body = [doc.greeting, doc.lead, ...(doc.paragraphs ?? [])].filter((p): p is string => Boolean(p && p.trim()));
  const sign = doc.signature ? `<p style="margin:18px 0 0 0;font-family:${MAIL_FONT};font-size:15px;line-height:23px;color:${b.colors.ink};white-space:pre-line;">${esc(doc.signature)}</p>` : "";
  return mailShellHtml(
    doc,
    b,
    `<tr><td class="px" bgcolor="${b.colors.card}" style="background:${b.colors.card};border-radius:14px;padding:30px 28px;">
      ${paragraphsHtml(body, b)}${sign}
    </td></tr>
    ${mailFooterHtml(doc, b)}`
  );
}

export function renderMailHtml(doc: MailDoc, brand: MailBrand = mailBrand()): string {
  if (doc.plain) return plainHtml(doc, brand);
  const b = brand;
  const c = chromeCopy(doc.lang);
  const order = doc.orderName
    ? `<td align="right" valign="middle" style="font-family:${MAIL_FONT};font-size:13px;line-height:18px;color:${b.colors.muted};">${esc(c.order)} <strong style="color:${b.colors.ink};">${esc(doc.orderName)}</strong></td>`
    : "";
  const header = `<tr><td class="px" style="padding:0 28px 16px 28px;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr>
      <td align="left" valign="middle"><a href="${esc(b.homeUrl)}" style="text-decoration:none;">${
        b.logoUrl
          ? `<img src="${esc(b.logoUrl)}" height="34" alt="${esc(b.name)}" style="display:block;height:34px;width:auto;max-width:220px;font-family:${MAIL_FONT};font-size:20px;font-weight:800;color:${b.colors.ink};" />`
          : `<span style="font-family:${MAIL_FONT};font-size:21px;line-height:28px;font-weight:800;letter-spacing:-.2px;color:${b.colors.ink};">${esc(b.name)}</span>`
      }</a></td>
      ${order}
    </tr></table>
  </td></tr>`;

  const band = doc.band
    ? `<tr><td class="px" style="padding:0 28px 20px 28px;">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border:1px solid ${b.colors.line};border-radius:12px;"><tr><td style="padding:14px 18px;">
          <div style="font-family:${MAIL_FONT};font-size:11px;line-height:14px;letter-spacing:.5px;text-transform:uppercase;color:${b.colors.muted};font-weight:700;">${esc(doc.band.label)}</div>
          <div style="font-family:${MAIL_FONT};font-size:18px;line-height:25px;color:${b.colors.ink};font-weight:700;padding-top:4px;">${esc(doc.band.value)}</div>
          ${doc.band.hint ? `<div style="font-family:${MAIL_FONT};font-size:13px;line-height:19px;color:${b.colors.muted};padding-top:2px;">${esc(doc.band.hint)}</div>` : ""}
        </td></tr></table>
      </td></tr>`
    : "";

  const code = doc.code
    ? `<tr><td class="px" style="padding:0 28px 20px 28px;">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="${b.colors.soft}" style="background:${b.colors.soft};border-radius:12px;"><tr><td align="center" style="padding:16px 18px;">
          <div style="font-family:${MAIL_FONT};font-size:12px;line-height:16px;color:${b.colors.muted};">${esc(doc.code.label)}</div>
          <div style="font-family:'SFMono-Regular',Menlo,Consolas,monospace;font-size:20px;line-height:28px;letter-spacing:1px;color:${b.colors.ink};font-weight:700;padding-top:4px;">${esc(doc.code.value)}</div>
          ${doc.code.hint ? `<div style="font-family:${MAIL_FONT};font-size:12px;line-height:17px;color:${b.colors.muted};padding-top:4px;">${esc(doc.code.hint)}</div>` : ""}
        </td></tr></table>
      </td></tr>`
    : "";

  const cta = doc.cta
    ? `<tr><td class="px" align="left" style="padding:0 28px 24px 28px;">
        <table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr>
          <td align="center" bgcolor="${b.colors.accent}" style="background:${b.colors.accent};border-radius:10px;">
            <a href="${esc(doc.cta.href)}" style="display:inline-block;padding:13px 24px;font-family:${MAIL_FONT};font-size:15px;line-height:20px;font-weight:700;color:${b.colors.onAccent};text-decoration:none;">${esc(doc.cta.label)}</a>
          </td>
        </tr></table>
      </td></tr>`
    : "";

  const body = doc.paragraphs?.length
    ? `<tr><td class="px" style="padding:0 28px 10px 28px;">${paragraphsHtml(doc.paragraphs, b)}</td></tr>`
    : "";

  const next = doc.next?.lines.length
    ? `<tr><td class="px" style="padding:6px 28px 20px 28px;">
        <div style="height:1px;line-height:1px;font-size:1px;background:${b.colors.line};">&nbsp;</div>
        <div style="font-family:${MAIL_FONT};font-size:15px;line-height:21px;color:${b.colors.ink};font-weight:700;padding:18px 0 8px 0;">${esc(doc.next.title)}</div>
        ${doc.next.lines
          .map(
            (line, i) => `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr>
              <td width="22" valign="top" style="width:22px;font-family:${MAIL_FONT};font-size:14px;line-height:22px;color:${b.colors.muted};font-weight:700;">${i + 1}.</td>
              <td valign="top" style="font-family:${MAIL_FONT};font-size:14px;line-height:22px;color:${b.colors.ink};">${esc(line)}</td>
            </tr></table>`
          )
          .join("")}
      </td></tr>`
    : "";

  const reassurance = doc.reassurance
    ? `<tr><td class="px" style="padding:0 28px 24px 28px;">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="${b.colors.soft}" style="background:${b.colors.soft};border-radius:12px;"><tr>
          ${c.reassurance
            .map(
              (r) => `<td class="half" valign="top" width="50%" style="width:50%;padding:14px 16px;">
                <div style="font-family:${MAIL_FONT};font-size:13px;line-height:18px;color:${b.colors.ink};font-weight:700;">${esc(r.title)}</div>
                <div style="font-family:${MAIL_FONT};font-size:13px;line-height:19px;color:${b.colors.muted};padding-top:2px;">${esc(r.text)}</div>
              </td>`
            )
            .join("")}
        </tr></table>
      </td></tr>`
    : "";

  const sign = doc.signature
    ? `<tr><td class="px" style="padding:0 28px 24px 28px;font-family:${MAIL_FONT};font-size:15px;line-height:23px;color:${b.colors.ink};white-space:pre-line;">${esc(doc.signature)}</td></tr>`
    : "";

  const card = `<tr><td bgcolor="${b.colors.card}" style="background:${b.colors.card};border-radius:16px;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
      <tr><td class="px" style="padding:30px 28px 18px 28px;">
        ${doc.greeting ? `<div style="font-family:${MAIL_FONT};font-size:15px;line-height:22px;color:${b.colors.ink};">${esc(doc.greeting)}</div>${spacer(12)}` : ""}
        <div class="h1" style="font-family:${MAIL_FONT};font-size:27px;line-height:33px;font-weight:800;color:${b.colors.ink};">${esc(doc.headline)}</div>
        ${doc.lead ? `${spacer(8)}<div style="font-family:${MAIL_FONT};font-size:15px;line-height:23px;color:#374151;">${esc(doc.lead)}</div>` : ""}
      </td></tr>
      ${band}
      ${doc.tracker ? trackerHtml(doc.tracker, b) : ""}
      ${doc.product ? productHtml(doc.product, b) : ""}
      ${body}
      ${code}
      ${cta}
      ${next}
      ${reassurance}
      ${sign}
    </table>
  </td></tr>`;

  return mailShellHtml(doc, b, `${header}${card}${mailFooterHtml(doc, b)}`);
}

export function renderMailText(doc: MailDoc, brand: MailBrand = mailBrand()): string {
  const c = chromeCopy(doc.lang);
  // French puts a space before the colon; German and English do not.
  const sep = doc.lang === "fr" ? " : " : ": ";
  const out: string[] = [];
  if (doc.greeting) out.push(doc.greeting, "");
  if (!doc.plain) out.push(doc.headline);
  if (doc.lead) out.push(doc.lead);
  if (!doc.plain || doc.lead) out.push("");
  if (doc.band) out.push(`${doc.band.label}${sep}${doc.band.value}${doc.band.hint ? ` (${doc.band.hint})` : ""}`, "");
  if (doc.tracker) {
    const step = doc.tracker.steps[doc.tracker.active - 1];
    if (step) out.push(`${c.status}${sep}${step} (${doc.tracker.active}/${doc.tracker.steps.length})`, "");
  }
  if (doc.product) {
    out.push(doc.product.title);
    for (const [label, value] of doc.product.rows) if (String(value || "").trim()) out.push(`${label}${sep}${value}`);
    out.push("");
  }
  for (const p of doc.paragraphs ?? []) out.push(p, "");
  if (doc.code) out.push(`${doc.code.label}${sep}${doc.code.value}${doc.code.hint ? ` (${doc.code.hint})` : ""}`, "");
  if (doc.cta) out.push(`${doc.cta.label}${sep}${doc.cta.href}`, "");
  if (doc.next?.lines.length) {
    out.push(doc.next.title);
    doc.next.lines.forEach((line, i) => out.push(`${i + 1}. ${line}`));
    out.push("");
  }
  if (doc.reassurance) {
    for (const r of c.reassurance) out.push(`${r.title}${sep}${r.text}`);
    out.push("");
  }
  out.push(doc.signature || `— ${brand.name}`);
  out.push("");
  if (doc.footnote) out.push(doc.footnote);
  out.push(`${c.helpLink}${sep}${faqUrl(brand, doc.lang)}`, brandAddressLine(brand, doc.lang));
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}

export function renderMail(doc: MailDoc, brand: MailBrand = mailBrand()): RenderedMail {
  return { subject: doc.subject, html: renderMailHtml(doc, brand), text: renderMailText(doc, brand) };
}
