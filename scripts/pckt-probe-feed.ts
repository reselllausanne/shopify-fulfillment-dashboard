/**
 * pckt.sh feed cadence probe: how often does the CH price cache refresh, and what
 * does the live endpoint return? ~14 credits.
 *   npx tsx scripts/pckt-probe-feed.ts
 */
const BASE = (process.env.PCKT_API_BASE_URL ?? "https://api.pckt.sh").replace(/\/$/, "");
const KEY = (process.env.PCKT_API_KEY ?? "").trim();
if (!KEY) throw new Error("PCKT_API_KEY missing");

async function get(path: string, params: Record<string, string>) {
  await new Promise((r) => setTimeout(r, 1200));
  const url = new URL(`${BASE}${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url, { headers: { Authorization: `Bearer ${KEY}`, Accept: "application/json" } });
  const text = await res.text();
  if (!res.ok) { console.log(`GET ${path} → ${res.status} ${text.slice(0, 200)}`); return null; }
  return JSON.parse(text);
}

(async () => {
  // 1. page back through CH price changes: group by minute to see refresh batches
  let cursor = new Date().toISOString();
  const byMinute = new Map<string, number>();
  const ids = new Set<string>();
  let pages = 0;
  let oldest = cursor;
  while (pages < 10) {
    const feed = await get("/v1/changes", { source: "DATA_FEED_SOURCE_STOCKX_PRICE", market: "CH", cursor });
    if (!feed?.logs?.length) break;
    pages += 1;
    for (const l of feed.logs) {
      byMinute.set(String(l.cursor).slice(0, 16), (byMinute.get(String(l.cursor).slice(0, 16)) ?? 0) + 1);
      ids.add(l.product_id);
      if (l.cursor < oldest) oldest = l.cursor;
    }
    if (!feed.cursor || feed.cursor === cursor) break;
    cursor = feed.cursor;
  }
  console.log(`pages=${pages} entries=${pages * 5000} distinctProducts=${ids.size} oldest=${oldest}`);
  const minutes = [...byMinute.entries()].sort();
  console.log("entries per minute (UTC):");
  for (const [m, n] of minutes) console.log("  ", m, n);

  // 2. live product (CH/CHF), 1 credit: shape + freshness
  const live = await get("/v1/stockx/product", {
    id: "5e6a1e57-1c7d-435a-82bd-5666a13560fe", country_code: "CH", currency_code: "CHF",
  });
  if (live) {
    const p = live.product ?? live;
    console.log("live keys:", Object.keys(p).join(","));
    const vs: any[] = p.variants ?? [];
    console.log("live variants:", vs.length, "| first:", JSON.stringify(vs[0] ?? null).slice(0, 900));
  }
  const asks = await get("/v1/stockx/asks", {
    id: "5e6a1e57-1c7d-435a-82bd-5666a13560fe", country_code: "CH", currency_code: "CHF", type: "ASK",
  });
  if (asks) console.log("live asks keys:", Object.keys(asks).join(","), "| body:", JSON.stringify(asks).slice(0, 1200));
})().catch((e) => { console.error(e); process.exit(1); });
