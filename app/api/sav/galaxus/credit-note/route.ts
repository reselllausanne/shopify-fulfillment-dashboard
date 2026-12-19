import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";
import { renderPdfFromHtml } from "@/galaxus/documents/renderers/playwrightRenderer";
import { GALAXUS_SUPPLIER_ADDRESS_LINES, GALAXUS_SUPPLIER_EMAIL, GALAXUS_SUPPLIER_NAME, GALAXUS_SUPPLIER_PHONE, GALAXUS_SUPPLIER_VAT_ID, GALAXUS_SUPPLIER_WEBSITE } from "@/galaxus/config";
import { CREDIT_NOTE_ACTION, SETTLED_MODE, creditNoteHtml, creditNoteNumber, creditNoteRequestText } from "@/lib/sav/galaxusCreditNote";
import { forgetCreditDue } from "@/lib/sav/galaxusCreditDue";
import { loadGalaxusFiles } from "@/lib/sav/galaxusFile";
import type { CreditNoteQuote } from "@/lib/sav/galaxusRules";
import { SavRequestError, changeSavRequest, createSavRequest, listSavRequests } from "@/lib/sav/requests";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Galaxus credit notes from the SAV order file. Théo's decision of 2026-12-17: the SAV makes them herself (no
 * agreement to wait for). What stays: the amount is computed here, never typed; one note per amount owed; and a
 * way to say "already settled" (a credit made outside this tool, which no database knows).
 *   POST {order}                  makes the credit note owed now (journalled as an agreement given by the standing
 *                                 decision, so the document, its number and its journal row work as before)
 *   POST {order, settled: true}   notes what is owed as already settled: nothing more is owed on this order
 *   POST {order, unsettle: true}  takes that note back (the journal row is kept, marked UNDONE)
 *   GET ?order=&request=          the PDF; the same number at every download, logged once in the SAV journal
 * Auth: proxy.ts (/api/sav/* for admin, sav, logistics); making or settling a credit note: admin and sav only.
 */

/** What the journal says in place of an answer: who decided, and that it was general. */
const STANDING_ANSWER = "Décision de Théo du 17.12.2026 : le SAV fait elle-même les notes de crédit Galaxus.";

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
  if (role !== "admin" && role !== "sav") return NextResponse.json({ ok: false, error: "Les notes de crédit sont réservées au SAV et à Théo." }, { status: 403 });
  try {
    const body = (await req.json().catch(() => ({}))) as { order?: unknown; settled?: unknown; unsettle?: unknown };
    const file = await fileOf(String(body.order ?? ""));

    if (body.unsettle === true) {
      const undone = await prisma.savAction.updateMany({ where: { shopifyOrderId: file.galaxusOrderId, action: CREDIT_NOTE_ACTION, mode: SETTLED_MODE, status: "DONE" }, data: { status: "UNDONE" } });
      if (undone.count === 0) throw new SavRequestError("Aucune mention « déjà réglée » à retirer sur cette commande.", 409);
      forgetCreditDue();
      return NextResponse.json({ ok: true, undone: undone.count });
    }

    const quote = file.assessment.creditNote;
    if (!quote) throw new SavRequestError("Rien à créditer sur cette commande : rien de ce qui a été facturé n'est annulé ni revenu, ou la note est déjà faite.");

    if (body.settled === true) {
      // Already credited outside this tool: a journal row that counts as a credit note without a document.
      await prisma.savAction.upsert({
        where: { opKey: `gcn-settled:${file.galaxusOrderId}:${Math.round(quote.gross * 100)}` },
        create: {
          opKey: `gcn-settled:${file.galaxusOrderId}:${Math.round(quote.gross * 100)}`,
          orderName: file.orderNumber,
          shopifyOrderId: file.galaxusOrderId,
          action: CREDIT_NOTE_ACTION,
          mode: SETTLED_MODE,
          amount: quote.gross,
          currency: "CHF",
          note: "Déjà réglée",
          status: "DONE",
          result: { lines: quote.lines.map((l) => ({ lineId: l.lineId, quantity: l.quantity })), shipping: Boolean(quote.shipping), invoices: quote.invoices, quote },
          by: role,
        },
        update: { status: "DONE" },
      });
      forgetCreditDue();
      return NextResponse.json({ ok: true, settled: true });
    }

    // A refusal of Théo on this very amount stands.
    const refused = file.requests.find((r) => r.action === CREDIT_NOTE_ACTION && r.status === "REFUSED" && r.amount !== null && Math.abs(r.amount - quote.gross) < 0.005);
    if (refused) throw new SavRequestError(`Théo a refusé cette note de crédit${refused.answer ? ` : ${refused.answer}` : ""}. Ne pas la faire.`, 409);
    // The same credit already made (same amount): no second one. A question left open before the decision is answered now.
    let item = file.requests.find((r) => r.action === CREDIT_NOTE_ACTION && (r.status === "OPEN" || r.status === "APPROVED") && r.amount !== null && Math.abs(r.amount - quote.gross) < 0.005) ?? null;
    if (!item) item = await createSavRequest({ orderName: file.galaxusOrderId, action: CREDIT_NOTE_ACTION, text: creditNoteRequestText(file, quote), amount: quote.gross, askedBy: role });
    if (item.status === "OPEN") item = await changeSavRequest(item.id, { action: "approve", answer: STANDING_ANSWER, by: role });
    forgetCreditDue();
    return NextResponse.json({ ok: true, item });
  } catch (err) {
    if (err instanceof SavRequestError) return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    console.error("[sav] galaxus credit note:", (err as Error)?.message ?? err);
    return NextResponse.json({ ok: false, error: "La note de crédit n'a pas pu être enregistrée : réessayer ou prévenir Théo." }, { status: 500 });
  }
}

export async function GET(req: NextRequest) {
  const role = await getOpsRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Connexion requise." }, { status: 401 });
  if (role !== "admin" && role !== "sav") return NextResponse.json({ ok: false, error: "Les notes de crédit sont réservées au SAV et à Théo." }, { status: 403 });
  try {
    const file = await fileOf(req.nextUrl.searchParams.get("order") ?? "");
    const requestId = String(req.nextUrl.searchParams.get("request") ?? "");
    const [agreement] = (await listSavRequests({ orderNames: [file.galaxusOrderId, file.orderNumber], limit: 100 })).filter((r) => r.id === requestId && r.action === CREDIT_NOTE_ACTION);
    if (!agreement) throw new SavRequestError("Note de crédit introuvable pour cette commande.", 404);
    if (agreement.status !== "APPROVED" || !agreement.answeredAt) throw new SavRequestError("Cette note de crédit n'est pas encore faite : la faire depuis la fiche de la commande.", 409);
    // Already made once: the same document again, from what the journal kept (the order no longer owes it).
    const made = await prisma.savAction.findUnique({ where: { opKey: `gcn:${agreement.id}` }, select: { result: true } });
    const kept = (made?.result as { quote?: CreditNoteQuote } | null)?.quote ?? null;
    const quote = kept ?? file.assessment.creditNote;
    if (!kept && (!quote || agreement.amount === null || Math.abs(agreement.amount - quote.gross) >= 0.005)) {
      throw new SavRequestError("Le montant dû a changé depuis la demande : refaire la note de crédit depuis la fiche de la commande.", 409);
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
