import { DECATHLON_MIRAKL_API_BASE_URL, DECATHLON_MIRAKL_API_KEY } from "@/decathlon/mirakl/config";
import { detectDelimiter, parseDelimitedCsv } from "@/decathlon/mirakl/csvParse";
import type { MiraklTransaction } from "@/decathlon/payout/ledger";
import { gtinKey } from "@/lib/warehouse/pairChoice";
import { DECATHLON_LEAD_TIME_DAYS } from "./config";
import { eanForms, type OfferWrite } from "./plan";

/** The Mirakl calls of the stock mirror, behind an interface so that tests never reach the network. */
export type LiveOffer = { sku: string; ean: string | null; qty: number; price: number | null; active: boolean; inactivity: string[] };
export type ImportResult = { done: boolean; errors: Map<string, string>; importId: string; failed: boolean };
export interface DecathlonOfferApi {
  listOffers(): Promise<LiveOffer[]>;
  /** Barcode key → the EANs of its product pages at Decathlon, best first (two pages at most). Absent = unknown there. */
  findProducts(keys: string[]): Promise<Map<string, string[]>>;
  writeOffers(rows: OfferWrite[], removeSkus: string[]): Promise<ImportResult>;
}

async function call(path: string, init?: RequestInit): Promise<Response> {
  if (!DECATHLON_MIRAKL_API_BASE_URL || !DECATHLON_MIRAKL_API_KEY) throw new Error("Clé Decathlon (Mirakl) absente");
  const res = await fetch(`${DECATHLON_MIRAKL_API_BASE_URL}${path}`, {
    ...init,
    headers: { Authorization: DECATHLON_MIRAKL_API_KEY, accept: "application/json", ...(init?.headers as Record<string, string> | undefined) },
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`Mirakl ${res.status} ${path.split("?")[0]}: ${(await res.text()).slice(0, 300)}`);
  return res;
}

/** Families Decathlon retired still sell, but a live one is preferred when the same barcode has two product pages. */
const RETIRED = /do not use/i;

/** The pages of one barcode: a live family first, then the 13-digit EAN; two spellings of the same page count once. */
export function orderPages(found: { ean: string; category: string; page: string }[]): string[] {
  const sorted = [...found].sort((a, b) => Number(RETIRED.test(a.category)) - Number(RETIRED.test(b.category)) || b.ean.length - a.ean.length);
  return sorted.filter((f, i) => sorted.findIndex((x) => x.page === f.page) === i).map((f) => f.ean);
}

/** Offer code → reason, from Mirakl's error file. */
export function importErrors(csv: string): Map<string, string> {
  const rows = parseDelimitedCsv(csv, detectDelimiter(csv));
  const head = (rows[0] ?? []).map((h) => h.trim().toLowerCase());
  const sku = head.findIndex((h) => ["sku", "shop-sku", "shop_sku", "offer-sku"].includes(h));
  const message = head.findIndex((h) => /^error[-_ ]message/.test(h));
  const out = new Map<string, string>();
  for (const r of rows.slice(1)) {
    const code = String(r[sku] ?? "").trim();
    if (code) out.set(code, String(r[message] ?? "").trim() || "refusée sans raison");
  }
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function realDecathlonOfferApi(): DecathlonOfferApi {
  return {
    async listOffers() {
      const out: LiveOffer[] = [];
      for (let offset = 0; ; offset += 100) {
        const j = (await (await call(`/api/offers?max=100&offset=${offset}`)).json()) as { offers?: any[]; total_count?: number };
        const page = j.offers ?? [];
        for (const o of page) {
          out.push({
            sku: String(o.shop_sku ?? ""),
            ean: o.product_references?.find((r: any) => r?.reference_type === "EAN")?.reference ?? null,
            qty: Number(o.quantity ?? 0),
            price: o.price == null ? null : Number(o.price),
            active: o.active === true,
            inactivity: Array.isArray(o.inactivity_reasons) ? o.inactivity_reasons.map(String) : [],
          });
        }
        // A short page before the announced total is a broken read: the caller must not take it for « all gone ».
        if (out.length >= Number(j.total_count ?? 0)) return out;
        if (!page.length) throw new Error(`Liste des offres incomplète (${out.length} sur ${j.total_count})`);
      }
    },

    async findProducts(keys) {
      const refs = keys.flatMap((k) => eanForms(k));
      const found = new Map<string, { ean: string; category: string; page: string }[]>();
      for (let i = 0; i < refs.length; i += 90) {
        const list = refs.slice(i, i + 90).map((f) => `EAN%7C${f}`).join(",");
        const j = (await (await call(`/api/products?product_references=${list}`)).json()) as { products?: any[] };
        for (const p of j.products ?? []) {
          const ean = String(p.product_id ?? "");
          const key = gtinKey(ean);
          if (!key) continue;
          found.set(key, [...(found.get(key) ?? []), { ean, category: String(p.category_label ?? ""), page: String(p.product_sku ?? ean) }]);
        }
      }
      return new Map([...found].map(([k, v]) => [k, orderPages(v)] as const));
    },

    async writeOffers(rows, removeSkus) {
      const offers = [
        ...removeSkus.map((sku) => ({ shop_sku: sku, update_delete: "delete" })),
        ...rows.map((r) => ({
          shop_sku: r.sku,
          product_id: r.ean,
          product_id_type: "EAN",
          state_code: "11",
          price: r.priceChf,
          quantity: r.qty,
          leadtime_to_ship: DECATHLON_LEAD_TIME_DAYS,
          update_delete: "update",
        })),
      ];
      const posted = (await (await call("/api/offers", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ offers }) })).json()) as { import_id?: number | string };
      const importId = String(posted.import_id ?? "");
      if (!importId) throw new Error("Mirakl n'a pas donné de numéro d'import");
      for (let i = 0; i < 24; i += 1) {
        await sleep(i < 4 ? 2_500 : 10_000);
        const s = (await (await call(`/api/offers/imports/${importId}`)).json()) as { status?: string; has_error_report?: boolean; lines_in_error?: number };
        const status = String(s.status ?? "").toUpperCase();
        if (status !== "COMPLETE" && status !== "FAILED") continue;
        const errors = s.has_error_report ? importErrors(await (await call(`/api/offers/imports/${importId}/error_report`, { headers: { accept: "*/*" } })).text()) : new Map<string, string>();
        if (Number(s.lines_in_error ?? 0) > 0 && !errors.size) throw new Error(`Import ${importId} : ${s.lines_in_error} lignes refusées, rapport illisible`);
        return { done: true, errors, importId, failed: status === "FAILED" };
      }
      return { done: false, errors: new Map(), importId, failed: false };
    },
  };
}

/** Every line of the seller's transaction log since the shop opened (Mirakl TL02), newest first. */
export async function readTransactionLog(): Promise<MiraklTransaction[]> {
  const out: MiraklTransaction[] = [];
  for (let token = "", i = 0; i < 200; i += 1) {
    const j = (await (await call(`/api/sellerpayment/transactions_logs?limit=2000${token ? `&page_token=${encodeURIComponent(token)}` : ""}`)).json()) as { data?: MiraklTransaction[]; next_page_token?: string };
    out.push(...(j.data ?? []));
    if (!j.next_page_token || !j.data?.length) return out;
    token = j.next_page_token;
  }
  throw new Error("Journal des versements Decathlon trop long pour être lu en entier");
}
