/**
 * Customer mail: item could not be sourced. Offers refund to original payment OR store
 * credit increased by N %. Never names the supplier. Does NOT cancel or refund anything:
 * the customer's answer decides which refund path to run.
 *
 * Usage:
 *   npx tsx scripts/send-unavailable-mail.ts --order=7333 [--creditPct=10] [--lang=fr|de|en] [--to=ops@x.ch] [--dry=1]
 *   --to sends to that address instead of the customer (test), subject prefixed [TEST].
 */
import "dotenv/config";
import { loadShopifyLine } from "@/lib/stockxCheckout";
import { getMailer } from "@/app/lib/mailer";
import { mailLanguageFromLocale, type MailLanguage } from "@/app/lib/mailer/language";
import { fetchShopifyCustomerLocale } from "@/app/lib/mailer/orderLocale";
import { buildUnavailableMail } from "@/app/lib/mailer/templates/unavailable";

function arg(name: string): string | undefined {
  const hit = process.argv.slice(2).find((a) => a.startsWith(`--${name}=`));
  return hit?.slice(`--${name}=`.length);
}

async function main() {
  const orderArg = arg("order");
  if (!orderArg) throw new Error("usage: --order=7333 [--creditPct=10] [--lang=fr] [--to=...] [--dry=1]");
  const creditPct = Number(arg("creditPct") ?? 10);
  const line = await loadShopifyLine(orderArg.startsWith("#") ? orderArg : `#${orderArg}`);
  const locale = await fetchShopifyCustomerLocale(line.shopifyOrderId ?? "").catch(() => null);
  const lang = ((arg("lang") as MailLanguage | undefined) ?? mailLanguageFromLocale(locale) ?? "fr") as MailLanguage;
  const mail = buildUnavailableMail({
    lang,
    name: line.customerFirstName ?? "",
    orderName: line.orderName,
    product: line.title,
    size: String(line.sizeEU ?? "").replace(/^EU\s*/i, ""),
    saleChf: Number(line.saleChf ?? 0),
    creditPct,
  });
  const override = (arg("to") ?? "").trim();
  const to = override || line.customerEmail || "";
  if (!to) throw new Error("no recipient");
  const subject = override ? `[TEST] ${mail.subject}` : mail.subject;
  console.log(`to=${to} lang=${lang} (customer=${line.customerEmail})\nsubject: ${subject}\n\n${mail.text}`);
  if (arg("dry") === "1") return;
  const res = await getMailer().sendRawEmail({ to, subject, textBody: mail.text, htmlBody: mail.html, ignoreOverride: true });
  console.log("RESULT", JSON.stringify(res).slice(0, 300));
}

main().catch((e) => {
  console.error("ERR", e?.message || e);
  process.exit(1);
});
