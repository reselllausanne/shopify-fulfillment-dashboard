import { fetchSwissPostMailpiecesByIds } from "@/lib/swissPost";
import { toSwissPostMailpieceId } from "@/lib/swissPostTracking";

/**
 * Where the customer's return parcel is, read from La Poste's tracking (at most every 30 minutes per parcel):
 * arrived at ours, on the way (with La Poste's expected day), or not handed over yet. Never fails a list:
 * a tracking that cannot be read just leaves the parcel without a word.
 */

export type ReturnParcelPost = {
  state: "DELIVERED" | "ON_THE_WAY" | "NOT_POSTED";
  title: string | null;
  /** DELIVERED: when; otherwise La Poste's last news. */
  at: string | null;
  expectedFrom: string | null;
  expectedTo: string | null;
};

type Mailpiece = {
  mailpieceId?: string;
  lastUpdateTimestamp?: string;
  status?: { status?: string; title?: string; deliveredTimestamp?: string; expectedDelivery?: { expectedDeliveryDate?: { from?: string; to?: string } } };
};

const TTL_MS = 30 * 60_000;
const cache = new Map<string, { at: number; post: ReturnParcelPost | null }>();

/** One number may carry several mailpieces (a parcel delivered, then sent again): the latest news counts. */
export function postOfMailpieces(list: Mailpiece[]): ReturnParcelPost | null {
  if (!list.length) return null;
  const m = [...list].sort((a, b) => String(b.lastUpdateTimestamp ?? "").localeCompare(String(a.lastUpdateTimestamp ?? "")))[0];
  const s = String(m.status?.status ?? "").toUpperCase();
  const exp = m.status?.expectedDelivery?.expectedDeliveryDate;
  if (s === "DELIVERED") return { state: "DELIVERED", title: m.status?.title ?? null, at: m.status?.deliveredTimestamp ?? m.lastUpdateTimestamp ?? null, expectedFrom: null, expectedTo: null };
  return {
    state: s === "NOT_YET_SENT" || !s ? "NOT_POSTED" : "ON_THE_WAY",
    title: m.status?.title ?? null,
    at: m.lastUpdateTimestamp ?? null,
    expectedFrom: exp?.from ?? null,
    expectedTo: exp?.to ?? null,
  };
}

/** By the number as given (dotted or not). Unknown to La Poste → NOT_POSTED; unreadable → absent. */
export async function returnParcelPosts(numbers: Array<string | null | undefined>, now: number = Date.now()): Promise<Map<string, ReturnParcelPost>> {
  const out = new Map<string, ReturnParcelPost>();
  const byId = new Map<string, string[]>();
  for (const n of numbers) {
    const id = toSwissPostMailpieceId(n);
    if (!n || !id) continue;
    byId.set(id, [...(byId.get(id) ?? []), n]);
  }
  const ask: string[] = [];
  for (const id of byId.keys()) {
    const c = cache.get(id);
    if (c && now - c.at < TTL_MS) {
      if (c.post) for (const n of byId.get(id)!) out.set(n, c.post);
    } else ask.push(id);
  }
  for (let i = 0; i < ask.length; i += 50) {
    const batch = ask.slice(i, i + 50);
    try {
      const res = await fetchSwissPostMailpiecesByIds(batch);
      if (!res.ok && res.status !== 404) continue;
      const found = new Map<string, Mailpiece[]>();
      for (const m of ((res.data as { mailpieces?: Mailpiece[] } | null)?.mailpieces ?? [])) {
        const id = toSwissPostMailpieceId(m.mailpieceId);
        if (id) found.set(id, [...(found.get(id) ?? []), m]);
      }
      for (const id of batch) {
        const post = postOfMailpieces(found.get(id) ?? []) ?? { state: "NOT_POSTED" as const, title: null, at: null, expectedFrom: null, expectedTo: null };
        cache.set(id, { at: now, post });
        for (const n of byId.get(id)!) out.set(n, post);
      }
    } catch (err) {
      console.warn(`[OPS][RETURNS] La Poste: ${(err as Error)?.message ?? err}`);
    }
  }
  return out;
}
