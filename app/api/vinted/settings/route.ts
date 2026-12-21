import { randomBytes } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { getSettings } from "@/lib/vintedMonitor/service";

export const dynamic = "force-dynamic";

/**
 * Settings of the monitor. `notifications: true` creates the private ntfy topic of the phone (a random name nobody
 * can guess), `false` removes it. Changing the resale market makes every watch re-read its reference prices.
 */
export async function PATCH(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const current = await getSettings();
  const data: Record<string, unknown> = {};
  if ("notifications" in body) {
    data.ntfyTopic = body.notifications === true ? current.ntfyTopic ?? `vinted-${randomBytes(9).toString("base64url")}` : null;
  }
  if ("resaleMarket" in body) {
    data.resaleMarket = String(body.resaleMarket ?? "").toUpperCase() === "CH" ? "CH" : "FR";
  }
  if ("shippingEur" in body) {
    const n = Number(String(body.shippingEur ?? "").replace(",", "."));
    if (Number.isFinite(n) && n >= 0 && n <= 100) data.shippingEur = Math.round(n * 100) / 100;
  }
  await prisma.vintedMonitorSettings.update({ where: { id: "default" }, data });
  if (data.resaleMarket && data.resaleMarket !== current.resaleMarket) {
    // Reference prices are per market: forget them, the next poll of each watch reads the new market.
    await prisma.$executeRaw`UPDATE "VintedWatch" SET "refPrices" = NULL WHERE "resaleMode" = 'STOCKX'`;
  }
  if (data.ntfyTopic && !current.ntfyTopic) {
    await fetch(`https://ntfy.sh/${encodeURIComponent(String(data.ntfyTopic))}`, {
      method: "POST",
      headers: { Title: "Notifications activees", Tags: "white_check_mark" },
      body: "Tu recevras ici les nouvelles trouvailles Vinted.",
      signal: AbortSignal.timeout(8000),
    }).catch(() => undefined);
  }
  return NextResponse.json({ ok: true });
}
