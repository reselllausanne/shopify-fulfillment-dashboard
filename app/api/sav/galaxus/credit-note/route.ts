import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";
import { renderPdfFromHtml } from "@/galaxus/documents/renderers/playwrightRenderer";
import { GALAXUS_SUPPLIER_ADDRESS_LINES, GALAXUS_SUPPLIER_EMAIL, GALAXUS_SUPPLIER_NAME, GALAXUS_SUPPLIER_PHONE, GALAXUS_SUPPLIER_VAT_ID, GALAXUS_SUPPLIER_WEBSITE } from "@/galaxus/config";
import { notifyNtfy } from "@/lib/notify/ntfy";
import { CREDIT_NOTE_ACTION, creditNoteHtml, creditNoteNumber, creditNoteRequestText } from "@/lib/sav/galaxusCreditNote";
import { loadGalaxusFiles } from "@/lib/sav/galaxusFile";
import type { CreditNoteQuote } from "@/lib/sav/galaxusRules";
import { SavRequestError, createSavRequest, listSavRequests } from "@/lib/sav/requests";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Galaxus credit notes from the SAV order file. Théo's rule: never sent without him (some may already be settled).
 *   POST {order}          asks his agreement for what is owed now (amount computed here, never typed)
 *   GET ?order=&request=  the PDF, once he approved; the same number at every download, logged once in the SAV journal
 * Auth: proxy.ts (/api/sav/* for admin, sav, logistics).
 */

const isRef = (s: string) => /^\d{5,14}$/.test(s);

async function fileOf(order: string) {
  const ref = String(order ?? "").trim().replace(/^#/, "");
  if (!isRef(ref)) throw new SavRequestError("Numéro de commande Galaxus invalide.");
  const [file] = await loadGalaxusFiles([ref]);
  if (!file) throw new SavRequestError("Commande Galaxus introuvable.", 404);
  return file;
}

export async function POST(req: NextRequest) {
  const role = await getOpsRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Connexion requise." }, { status: 401 });
  try {
    const body = (await req.json().catch(() => ({}))) as { order?: unknown };
    const file = await fileOf(String(body.order ?? ""));
    const quote = file.assessment.creditNote;
    if (!quote) throw new SavRequestError("Rien à créditer sur cette commande : rien de ce qui a été facturé n'est annulé ni revenu.");
    // The same credit already asked (waiting or approved, same amount): no second question.
    const same = file.requests.find((r) => r.action === CREDIT_NOTE_ACTION && (r.status === "OPEN" || r.status === "APPROVED") && r.amount !== null && Math.abs(r.amount - quote.gross) < 0.005);
    if (same) return NextResponse.json({ ok: true, item: same, already: true });
    const item = await createSavRequest({ orderName: file.galaxusOrderId, action: CREDIT_NOTE_ACTION, text: creditNoteRequestText(file, quote), amount: quote.gross, askedBy: role });
    const base = String(process.env.NEXT_PUBLIC_BASE_URL ?? "").trim().replace(/\/$/, "");
    const pushed = await notifyNtfy({
      title: `SAV : note de crédit Galaxus ${file.galaxusOrderId}`,
      message: `${quote.gross.toFixed(2)} CHF TTC à créditer, accord demandé.`,
      priority: "default",
      tags: ["receipt"],
      ...(base ? { click: `${base.startsWith("http") ? base : `https://${base}`}/sav/demandes` } : {}),
    });
    return NextResponse.json({ ok: true, item, pushed });
  } catch (err) {
    if (err instanceof SavRequestError) return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    console.error("[sav] galaxus credit note ask:", (err as Error)?.message ?? err);
    return NextResponse.json({ ok: false, error: "La demande n'a pas pu être enregistrée : prévenir Théo directement." }, { status: 500 });
  }
}

export async function GET(req: NextRequest) {
  const role = await getOpsRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Connexion requise." }, { status: 401 });
  try {
    const file = await fileOf(req.nextUrl.searchParams.get("order") ?? "");
    const requestId = String(req.nextUrl.searchParams.get("request") ?? "");
    const [agreement] = (await listSavRequests({ orderNames: [file.galaxusOrderId, file.orderNumber], limit: 100 })).filter((r) => r.id === requestId && r.action === CREDIT_NOTE_ACTION);
    if (!agreement) throw new SavRequestError("Accord introuvable pour cette commande.", 404);
    if (agreement.status !== "APPROVED" || !agreement.answeredAt) throw new SavRequestError("Théo n'a pas encore accordé cette note de crédit.", 409);
    // Already made once: the same document again, from what the journal kept (the order no longer owes it).
    const made = await prisma.savAction.findUnique({ where: { opKey: `gcn:${agreement.id}` }, select: { result: true } });
    const kept = (made?.result as { quote?: CreditNoteQuote } | null)?.quote ?? null;
    const quote = kept ?? file.assessment.creditNote;
    if (!kept && (!quote || agreement.amount === null || Math.abs(agreement.amount - quote.gross) >= 0.005)) {
      throw new SavRequestError("Le montant dû a changé depuis l'accord de Théo : redemander son accord.", 409);
    }
    if (!quote) throw new SavRequestError("Rien à créditer sur cette commande.", 409);
    // Without the company's own details (server settings) the document would carry placeholders: never sent like that.
    if (GALAXUS_SUPPLIER_NAME === "Supplier Name" || !GALAXUS_SUPPLIER_VAT_ID.trim()) throw new SavRequestError("Coordonnées de l'entreprise absentes sur le serveur : prévenir Théo.", 503);
    const approvedAt = new Date(agreement.answeredAt);
    const number = creditNoteNumber(file.galaxusOrderId, approvedAt);
    const html = creditNoteHtml({
      number,
      date: approvedAt,
      facts: file,
      quote,
      supplier: { name: GALAXUS_SUPPLIER_NAME, addressLines: GALAXUS_SUPPLIER_ADDRESS_LINES, phone: GALAXUS_SUPPLIER_PHONE, email: GALAXUS_SUPPLIER_EMAIL, website: GALAXUS_SUPPLIER_WEBSITE, vatId: GALAXUS_SUPPLIER_VAT_ID },
    });
    const pdf = await renderPdfFromHtml({ html, format: "A4" });
    // One journal row per agreement: who made the credit note, its number and amount.
    await prisma.savAction
      .upsert({
        where: { opKey: `gcn:${agreement.id}` },
        create: {
          opKey: `gcn:${agreement.id}`,
          orderName: agreement.orderName,
          shopifyOrderId: file.galaxusOrderId,
          action: CREDIT_NOTE_ACTION,
          mode: "CREDIT_NOTE",
          amount: quote.gross,
          currency: "CHF",
          note: number,
          status: "DONE",
          result: { number, lines: quote.lines.map((l) => ({ lineId: l.lineId, quantity: l.quantity })), shipping: Boolean(quote.shipping), invoices: quote.invoices, quote },
          by: role,
          requestId: agreement.id,
        },
        update: {},
      })
      .catch((err) => console.error("[sav] credit note journal:", (err as Error)?.message ?? err));
    return new NextResponse(new Uint8Array(pdf), {
      headers: { "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="${number}.pdf"`, "Cache-Control": "no-store" },
    });
  } catch (err) {
    if (err instanceof SavRequestError) return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    console.error("[sav] galaxus credit note pdf:", (err as Error)?.message ?? err);
    return NextResponse.json({ ok: false, error: "La note de crédit n'a pas pu être faite : réessayer ou prévenir Théo." }, { status: 500 });
  }
}
