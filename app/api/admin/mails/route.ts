import { NextResponse, type NextRequest } from "next/server";
import { getMailer } from "@/app/lib/mailer";
import type { MailLanguage } from "@/app/lib/mailer/language";
import { MAIL_CATALOG, catalogMail } from "@/app/lib/mailer/templates/catalog";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const LANGS: MailLanguage[] = ["fr", "de", "en"];
const asLang = (v: string | null): MailLanguage => (LANGS.includes(v as MailLanguage) ? (v as MailLanguage) : "fr");

/** Where a test goes: the shop's own inbox, never an address typed in the page. */
function testRecipient(): string {
  return (process.env.MAIL_PREVIEW_TO || process.env.STOCKX_ALERT_EMAIL || process.env.POSTMARK_OVERRIDE_TO || "").trim();
}

async function adminOnly(req: NextRequest): Promise<NextResponse | null> {
  const role = await getStaffRoleFromRequest(req);
  if (role === "admin") return null;
  return NextResponse.json({ ok: false, error: "Réservé à l'admin." }, { status: role ? 403 : 401 });
}

/**
 * Preview of every customer mail (app/lib/mailer/templates/catalog.ts), with made-up orders.
 * GET            → the list.
 * GET ?id=&lang= → one mail: subject, HTML and plain text.
 */
export async function GET(req: NextRequest) {
  const denied = await adminOnly(req);
  if (denied) return denied;
  const id = req.nextUrl.searchParams.get("id");
  if (!id) {
    return NextResponse.json({
      ok: true,
      testTo: testRecipient() || null,
      mails: MAIL_CATALOG.map(({ id, title, group, when }) => ({ id, title, group, when })),
    });
  }
  const mail = catalogMail(id);
  if (!mail) return NextResponse.json({ ok: false, error: "Mail inconnu." }, { status: 404 });
  const rendered = mail.render(asLang(req.nextUrl.searchParams.get("lang")));
  return NextResponse.json({ ok: true, ...rendered });
}

/** POST { id, lang } → sends that sample to the shop's own inbox, subject prefixed [TEST]. */
export async function POST(req: NextRequest) {
  const denied = await adminOnly(req);
  if (denied) return denied;
  const body = (await req.json().catch(() => null)) as { id?: string; lang?: string } | null;
  const mail = catalogMail(String(body?.id || ""));
  if (!mail) return NextResponse.json({ ok: false, error: "Mail inconnu." }, { status: 404 });
  const to = testRecipient();
  if (!to) {
    return NextResponse.json({ ok: false, error: "Aucune adresse de test (MAIL_PREVIEW_TO)." }, { status: 400 });
  }
  const rendered = mail.render(asLang(body?.lang ?? null));
  const res = await getMailer().sendRawEmail({
    to,
    subject: `[TEST] ${rendered.subject}`,
    textBody: rendered.text,
    htmlBody: rendered.html,
    ignoreOverride: true,
  });
  if (!res.ok) return NextResponse.json({ ok: false, error: res.error }, { status: 502 });
  return NextResponse.json({ ok: true, to });
}
