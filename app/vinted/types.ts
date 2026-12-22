export type Watch = {
  id: string;
  name: string;
  category: string | null;
  query: string;
  region: string;
  enabled: boolean;
  matchMode: "ANY" | "SOME" | "ALL";
  notify: boolean;
  /** The Vinted searches this line stands for ("doudoune/puffer x" = 2). */
  variants: string[];
  excludeWords: string[];
  sizes: string[];
  conditions: string[];
  minPrice: number | null;
  maxPrice: number | null;
  resaleMode: "NONE" | "VINTED" | "MANUAL" | "STOCKX";
  resalePrice: number | null;
  resalePercent: number;
  minProfit: number | null;
  stockxId: string | null;
  stockxSlug: string | null;
  stockxTitle: string | null;
  stockxSku: string | null;
  stockxImage: string | null;
  refPrices: { market: string; currency: string; bySize: Record<string, number>; fallback: number | null; sample?: Array<[string, number]> } | null;
  sourceUrl: string | null;
  lastPolledAt: string | null;
  lastOkAt: string | null;
  lastError: string | null;
  openHits: number;
};

export type Hit = {
  id: string;
  watchId: string;
  watchName: string;
  category: string | null;
  itemId: string;
  title: string;
  brand: string | null;
  sizeLabel: string | null;
  conditionLabel: string | null;
  price: number;
  totalPrice: number;
  currency: string;
  photoUrl: string | null;
  sellerLogin: string | null;
  sellerBusiness: boolean;
  refPrice: number | null;
  refCurrency: string | null;
  refBySize: boolean;
  profit: number | null;
  status: "NEW" | "SAVED" | "HIDDEN" | "BOUGHT";
  firstSeenAt: string;
  /** Estimated upload time on Vinted. */
  listedAt: string;
  itemUrl: string;
  checkoutUrl: string;
};

export type Settings = { ntfyTopic: string | null; resaleMarket: string; resaleCurrency: string; shippingEur: number; eurChfRate: number | null };
export type Pace = { intervalSec: number; pollsToday: number; maxPollsPerDay: number; quiet: boolean; quietHours: { from: number; to: number } | null; historyHours: number };

export async function api<T = Record<string, unknown>>(url: string, init?: { method?: string; body?: unknown }): Promise<T & { ok: boolean; error?: string }> {
  try {
    const res = await fetch(url, {
      method: init?.method ?? "GET",
      cache: "no-store",
      headers: init?.body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    if (res.status === 401) {
      window.location.href = "/login?callbackUrl=/vinted";
      return { ok: false, error: "Connexion requise." } as T & { ok: boolean; error?: string };
    }
    const j = await res.json().catch(() => null);
    if (!j) return { ok: false, error: "Réponse illisible." } as T & { ok: boolean; error?: string };
    return j;
  } catch {
    return { ok: false, error: "Pas de connexion." } as T & { ok: boolean; error?: string };
  }
}

export function money(n: number | null | undefined, currency: string): string {
  if (n === null || n === undefined) return "";
  const v = Math.abs(n) >= 100 || Number.isInteger(n) ? Math.round(n).toString() : n.toFixed(2).replace(".", ",");
  return currency === "EUR" ? `${v} €` : `${v} ${currency}`;
}

export function ago(iso: string | null): string {
  if (!iso) return "jamais";
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return "à l'instant";
  if (s < 3600) return `il y a ${Math.floor(s / 60)} min`;
  if (s < 86_400) return `il y a ${Math.floor(s / 3600)} h`;
  return `il y a ${Math.floor(s / 86_400)} j`;
}

/** Upload time is estimated: "~" except for the last minutes. */
export function listedAgo(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 600) return "à l'instant";
  return `~${ago(iso).replace("il y a ", "")}`;
}
