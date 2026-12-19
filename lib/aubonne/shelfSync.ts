/**
 * Finds sold Galaxus pairs that are on the Aubonne shelf, opens a check for each one (once) and
 * sends a phone notification. Runs from the buyer loop and from the Aubonne page, so the
 * notification does not depend on the buyer being on.
 */
import { notifyNtfy } from "@/lib/notify/ntfy";
import { loadOpenOrders } from "@/lib/aubonne/opportunity";
import { shelfSetFor } from "@/lib/aubonne/buyerWait";
import { CHECK_CAP_DAYS, readShelfChecks, writeShelfChecks } from "@/lib/aubonne/shelfStore";
import { stripGtinLeadingZeros } from "@/lib/aubonne/gtinLeadingZeros";

export type SyncResult = { opened: number; pending: number };

export async function syncShelfChecks(log: (msg: string) => void = () => undefined): Promise<SyncResult> {
  const open = (await loadOpenOrders()).filter((o) => o.channel === "GALAXUS" && o.lineId);
  if (!open.length) return { opened: 0, pending: 0 };
  const shelf = await shelfSetFor(open.map((o) => o.gtin));
  const checks = await readShelfChecks();
  const fresh: Array<{ lineId: string; ref: string; name: string; size: string | null; price: number | null }> = [];
  const now = new Date().toISOString();
  // Only recent sales: an older pair is already past its wait and the buyer handles it as before.
  const since = Date.now() - CHECK_CAP_DAYS * 86_400_000;
  for (const o of open) {
    if (new Date(o.at).getTime() < since) continue;
    if (!shelf.has(stripGtinLeadingZeros(o.gtin)) || checks[o.lineId!]) continue;
    checks[o.lineId!] = {
      lineId: o.lineId!,
      status: "pending",
      orderRef: o.ref,
      title: o.name ?? o.gtin,
      size: o.size,
      priceChf: o.priceChf,
      orderedAt: o.at,
      deadline: o.deadline,
      at: now,
      answeredAt: null,
    };
    fresh.push({ lineId: o.lineId!, ref: o.ref, name: o.name ?? o.gtin, size: o.size, price: o.priceChf });
  }
  if (!fresh.length) return { opened: 0, pending: Object.values(checks).filter((c) => c.status === "pending").length };
  await writeShelfChecks(checks);
  const base = String(process.env.NEXT_PUBLIC_BASE_URL ?? "").trim().replace(/\/$/, "");
  for (const f of fresh) {
    log(`aubonne check opened galaxus ${f.ref} ${f.name}`);
    await notifyNtfy({
      title: "Vendue : peut-être en rayon à Aubonne",
      message: `${f.name}${f.size ? ` · EU ${f.size}` : ""} · Galaxus ${f.ref}${f.price != null ? ` · vendue ${Math.round(f.price)} CHF` : ""}. Demande à ton contact, puis réponds dans « À traiter » : Acheté à Aubonne ou Pas dispo. L'acheteur attend ta réponse (5 jours max).`,
      priority: "high",
      tags: ["shopping_bags"],
      ...(base ? { click: `${base}/ops/a-traiter` } : {}),
      dedupeKey: `aubonne-check:${f.lineId}`,
    }).catch(() => false);
  }
  return { opened: fresh.length, pending: Object.values(checks).filter((c) => c.status === "pending").length };
}
