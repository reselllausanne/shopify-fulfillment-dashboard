import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { widgetCaller } from "@/lib/gorgias/widgetAuth";
import { notifyNtfy } from "@/lib/notify/ntfy";
import { markLateInformed } from "@/lib/sav/late";
import { SUGGESTION_ACTION, SUGGESTION_ORDER, SavRequestError, createSavRequest } from "@/lib/sav/requests";
import { widgetBaseUrl } from "@/lib/sav/gorgiasWidget";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The buttons of the Gorgias card (POST; Gorgias sends a form, the in-app preview sends JSON). Two actions, both internal, none touches the shop or the customer:
 *   ask_theo       { action, order, text, urgent?, agent?, ticket? }  a question to the owner (push + /sav/demandes)
 *   late_informed  { action, order, agent?, ticket? }                 "client prévenu": the order's late pairs leave the list 7 days
 *   suggest        { action, text, agent?, ticket? }                  « Proposer une amélioration »: an idea for the tools, to Théo (Admin, Questions du SAV)
 * Gorgias shows the returned `message` and keeps a record in the ticket. The agent id comes from {{action_performer_id}}.
 */
export async function POST(req: NextRequest) {
  const caller = await widgetCaller(req);
  if (!caller) return NextResponse.json({ ok: false, error: "Non autorisé." }, { status: 401 });
  let body: Record<string, unknown>;
  try {
    body = (req.headers.get("content-type") ?? "").includes("application/x-www-form-urlencoded")
      ? Object.fromEntries(new URLSearchParams(await req.text()))
      : ((await req.json()) as Record<string, unknown>);
  } catch {
    return NextResponse.json({ ok: false, error: "Contenu illisible." }, { status: 400 });
  }
  const action = String(body.action ?? "").trim();
  const order = String(body.order ?? "").trim();
  const agent = String(body.agent ?? "").trim();
  const ticket = String(body.ticket ?? "").trim();
  const by = caller.kind === "staff" ? caller.role : `gorgias${agent ? `:${agent}` : ""}`;
  if (!order && action !== "suggest") return NextResponse.json({ ok: false, error: "Numéro de commande manquant." }, { status: 400 });

  try {
    if (action === "ask_theo") {
      const text = String(body.text ?? "").trim();
      const item = await createSavRequest({ orderName: order, text: ticket ? `${text} (ticket Gorgias ${ticket})` : text, urgent: body.urgent === true || body.urgent === "true", askedBy: by });
      const base = widgetBaseUrl();
      await notifyNtfy({
        title: item.urgent ? `SAV urgent ${item.orderName}` : `SAV : question depuis Gorgias ${item.orderName}`,
        message: item.text,
        priority: item.urgent ? "high" : "default",
        tags: [item.urgent ? "rotating_light" : "question"],
        ...(base ? { click: `${base}/sav/demandes` } : {}),
      });
      return NextResponse.json({ ok: true, message: `Question envoyée à Théo pour ${item.orderName}. La réponse arrive dans la carte et sur /sav/demandes.` });
    }
    if (action === "suggest") {
      const text = String(body.text ?? "").trim();
      const item = await createSavRequest({ orderName: SUGGESTION_ORDER, action: SUGGESTION_ACTION, text: ticket ? `${text} (ticket Gorgias ${ticket})` : text, askedBy: by });
      const base = widgetBaseUrl();
      await notifyNtfy({ title: "SAV : idée d'amélioration", message: item.text, priority: "low", tags: ["bulb"], ...(base ? { click: `${base}/sav/demandes` } : {}) });
      return NextResponse.json({ ok: true, message: "Idée envoyée à Théo. Merci : elle est relue chaque semaine." });
    }
    if (action === "late_informed") {
      await markLateInformed(prisma, { orderName: order }, by);
      return NextResponse.json({ ok: true, message: `Client prévenu noté pour ${order}. Le retard réapparaît dans 7 jours si rien n'est arrivé.` });
    }
    return NextResponse.json({ ok: false, error: `Action inconnue : ${action || "(vide)"}.` }, { status: 400 });
  } catch (err) {
    if (err instanceof SavRequestError) return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    console.error("[gorgias widget action]", (err as Error)?.message ?? err);
    return NextResponse.json({ ok: false, error: "L'action n'a pas pu être enregistrée." }, { status: 500 });
  }
}
