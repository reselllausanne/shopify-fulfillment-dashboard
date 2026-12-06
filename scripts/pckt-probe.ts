/**
 * pckt.sh probe: what does the CH market really return? Run before trusting the
 * cached catalog for express lanes, EAN codes, crawl page size and the change feed.
 *
 *   npx tsx scripts/pckt-probe.ts [slug] [--kdb]
 */
const BASE = (process.env.PCKT_API_BASE_URL ?? "https://api.pckt.sh").replace(/\/$/, "");
const KEY = (process.env.PCKT_API_KEY ?? "").trim();
if (!KEY) throw new Error("PCKT_API_KEY missing");

const slug = process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : "nike-dunk-low-retro-white-black-2021";
const WANT_KDB = process.argv.includes("--kdb");

async function get(path: string, params: Record<string, string>) {
  const url = new URL(`${BASE}${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  await new Promise((r) => setTimeout(r, 1200)); // free plan: 1 req/s
  const t0 = Date.now();
  const res = await fetch(url, { headers: { Authorization: `Bearer ${KEY}`, Accept: "application/json" } });
  const text = await res.text();
  const hdr: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    if (/credit|quota|ratelimit|limit|cache|age/i.test(k)) hdr[k] = v;
  });
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* keep text */ }
  console.log(`\n### GET ${path} ${JSON.stringify(params)} → ${res.status} in ${Date.now() - t0}ms`, hdr);
  if (!res.ok) console.log(text.slice(0, 600));
  return json;
}

function short(o: unknown, n = 1500) {
  return JSON.stringify(o ?? null, null, 1).replace(/\n\s*/g, " ").slice(0, n);
}

(async () => {
  // 1. cached product (CH)
  const prod = await get("/v1/catalog/stockx/product", { id: slug, market: "CH" });
  const p = prod?.product ?? prod?.data ?? prod;
  if (p) {
    console.log("keys:", Object.keys(p).join(","));
    console.log("id/sku/slug/updated_at:", p.id, p.sku, p.slug, p.updated_at, "| variants:", p.variants?.length);
    const vs: any[] = p.variants ?? [];
    const laneTypes = new Map<string, number>();
    const idTypes = new Map<string, number>();
    const markets = new Set<string>();
    for (const v of vs) {
      for (const pr of v.price ?? v.prices ?? []) { laneTypes.set(pr.type, (laneTypes.get(pr.type) ?? 0) + 1); markets.add(pr.market ?? "?"); }
      for (const b of v.barcodes ?? v.identifiers ?? []) idTypes.set(b.identifier_type, (idTypes.get(b.identifier_type) ?? 0) + 1);
    }
    console.log("lane types across sizes:", Object.fromEntries(laneTypes), "| markets:", [...markets], "| barcode types:", Object.fromEntries(idTypes));
    const sample = vs.find((v) => (v.price ?? v.prices ?? []).some((x: any) => /express/i.test(x.type))) ?? vs[0];
    console.log("sample variant:", short(sample, 2500));
  }

  // 2. batch prices (CH)
  if (p?.id) {
    const prices = await get("/v1/catalog/stockx/prices", { ids: p.id, market: "CH" });
    const items: any[] = Array.isArray(prices) ? prices : prices?.items ?? prices?.data ?? prices?.prices ?? [];
    console.log("items:", items.length, "| item keys:", items[0] ? Object.keys(items[0]).join(",") : "-");
    const byType = new Map<string, number>();
    for (const it of items) byType.set(it.type, (byType.get(it.type) ?? 0) + 1);
    console.log("types:", Object.fromEntries(byType));
    const us9 = items.filter((it) => String(it.variant?.base_size ?? "") === "9" || String(it.variant?.base_size ?? "") === "9.0");
    console.log("US 9 rows:", short(us9.length ? us9 : items.slice(0, 6), 2500));
  }

  // 3. crawl page size
  const page = await get("/v1/catalog/stockx/products", { market: "CH" });
  const list: any[] = page?.products ?? page?.data ?? [];
  console.log("products per page:", list.length, "| cursor:", page?.cursor, "| first keys:", list[0] ? Object.keys(list[0]).join(",") : "-");
  if (list[0]) {
    const v0 = list[0].variants?.[0];
    console.log("first product variants:", list[0].variants?.length, "| first variant:", short(v0, 800));
  }

  // 4. change feed (CH prices, last 10 min)
  const since = new Date(Date.now() - 10 * 60_000).toISOString();
  const feed = await get("/v1/changes", { source: "DATA_FEED_SOURCE_STOCKX_PRICE", market: "CH", cursor: since });
  const logs: any[] = feed?.logs ?? [];
  console.log("changes since", since, "→", logs.length, "| next cursor:", feed?.cursor, "| sample:", short(logs.slice(0, 3), 600));
  const feedP = await get("/v1/changes", { source: "DATA_FEED_SOURCE_STOCKX_PRODUCT", cursor: since });
  console.log("product changes:", (feedP?.logs ?? []).length, "| cursor:", feedP?.cursor);

  // 5. KDB compat (optional, 0.6 credit)
  if (WANT_KDB) {
    const kdb = await get(`/v1/kdb/stockx/products/${slug}`, {
      market: "CH", "display[variants]": "true", "display[prices]": "true", "display[identifiers]": "true", "display[traits]": "true",
    });
    const kp = kdb?.data ?? kdb?.response?.data ?? kdb;
    console.log("kdb keys:", kp ? Object.keys(kp).join(",") : "-", "| variants:", kp?.variants?.length);
    const kv = (kp?.variants ?? []).find((v: any) => (v.prices ?? []).some((x: any) => /express/i.test(x.type))) ?? kp?.variants?.[0];
    console.log("kdb sample variant:", short(kv, 1800));
  }
})().catch((e) => { console.error(e); process.exit(1); });
