import { NextRequest, NextResponse } from "next/server";
import { getOpsRoleFromRequest } from "@/app/lib/opsActor";
import { notifyNtfy } from "@/lib/notify/ntfy";
import { SavRequestError, countOpenSavRequests, createSavRequest, listSavRequests } from "@/lib/sav/requests";
import { countOpenSavTasks } from "@/lib/sav/tasks";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Questions asked to the owner. GET ?status=open|all (&order=#8101). */
export async function GET(req: NextRequest) {
  const role = await getOpsRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Connexion requise." }, { status: 401 });
  // The menu only needs the number waiting: questions to the owner and tasks for customer service together.
  if (req.nextUrl.searchParams.get("count") === "1") {
    const [requests, tasks] = await Promise.all([countOpenSavRequests().catch(() => 0), countOpenSavTasks().catch(() => 0)]);
    return NextResponse.json({ ok: true, open: requests + tasks, requests, tasks }, { headers: { "Cache-Control": "no-store" } });
  }
  const order = req.nextUrl.searchParams.get("order");
  const status = req.nextUrl.searchParams.get("status") === "open" ? "OPEN" : "ALL";
  const [items, open] = await Promise.all([listSavRequests({ status, orderNames: order ? [order] : undefined }), countOpenSavRequests()]);
  return NextResponse.json({ ok: true, items, open, role }, { headers: { "Cache-Control": "no-store" } });
}

/**
 * "Demander à Théo": the question is recorded (it stays visible until answered) and the owner gets a push.
 * The push carries the order number and the question, never customer details.
 */
export async function POST(req: NextRequest) {
  const role = await getOpsRoleFromRequest(req);
  if (!role) return NextResponse.json({ ok: false, error: "Connexion requise." }, { status: 401 });
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ ok: false, error: "JSON invalide" }, { status: 400 });
  }
  try {
    const item = await createSavRequest({
      orderName: String(body.order ?? ""),
      lineId: body.lineId ? String(body.lineId) : null,
      action: body.action ? String(body.action) : null,
      text: String(body.text ?? ""),
      amount: body.amount === null || body.amount === undefined || body.amount === "" ? null : Number(body.amount),
      urgent: body.urgent === true,
      askedBy: role,
    });
    const base = String(process.env.NEXT_PUBLIC_BASE_URL ?? "").trim().replace(/\/$/, "");
    const pushed = await notifyNtfy({
      title: item.urgent ? `SAV urgent ${item.orderName}` : `SAV : accord demandé ${item.orderName}`,
      message: item.amount !== null ? `${item.text} (${item.amount.toFixed(2)})` : item.text,
      priority: item.urgent ? "high" : "default",
      tags: [item.urgent ? "rotating_light" : "question"],
      ...(base ? { click: `${base}/sav/demandes` } : {}),
    });
    return NextResponse.json({ ok: true, item, pushed });
  } catch (err) {
    if (err instanceof SavRequestError) return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    console.error("[sav] request:", (err as Error)?.message ?? err);
    return NextResponse.json({ ok: false, error: "La demande n'a pas pu être enregistrée : prévenir Théo directement." }, { status: 500 });
  }
}
