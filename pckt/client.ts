/**
 * pckt.sh HTTP client.
 *
 * - Bearer auth, JSON.
 * - Plan-aware pacing: at most PCKT_RPS request starts per second, shared by the process.
 * - 429 → wait `x-pckt-rate-limit-reset` seconds and retry; 5xx / network → short backoff.
 * - 426 (no credits left) → PcktCreditsExhaustedError, never retried here.
 * - 404 → PcktNotFoundError so callers can mark a product delisted.
 * - Tracks `x-pckt-credits-remaining` and request counts for logs and the watchdog.
 */
import {
  PCKT_API_BASE_URL,
  PCKT_API_KEY,
  PCKT_MARKET,
  pcktCurrencyForMarket,
  pcktRequestsPerSecond,
} from "./config";
import type {
  PcktCatalogPriceItem,
  PcktCatalogProduct,
  PcktCatalogProductsPage,
  PcktChangeSource,
  PcktChangesResponse,
  PcktSearchResponse,
} from "./types";

export class PcktHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly path: string,
    body: string
  ) {
    super(`pckt request failed (${status}) ${path}: ${body.slice(0, 300)}`);
    this.name = "PcktHttpError";
  }
}
export class PcktNotFoundError extends PcktHttpError {
  constructor(path: string, body: string) {
    super(404, path, body);
    this.name = "PcktNotFoundError";
  }
}
export class PcktCreditsExhaustedError extends PcktHttpError {
  constructor(path: string, body: string) {
    super(426, path, body);
    this.name = "PcktCreditsExhaustedError";
  }
}

export type PcktMetrics = {
  requests: number;
  retries429: number;
  transportRetries: number;
  creditsRemaining: number | null;
  lastRequestAt: string | null;
  startedAtMs: number;
};

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export class PcktClient {
  private readonly metrics: PcktMetrics = {
    requests: 0,
    retries429: 0,
    transportRetries: 0,
    creditsRemaining: null,
    lastRequestAt: null,
    startedAtMs: Date.now(),
  };
  /** Start times of the requests sent in the current 1s window (pacing). */
  private starts: number[] = [];
  private pacing: Promise<void> = Promise.resolve();

  constructor(
    private readonly options: {
      baseUrl?: string;
      apiKey?: string;
      rps?: number;
      market?: string;
      fetchImpl?: typeof fetch;
    } = {}
  ) {}

  get market(): string {
    return (this.options.market ?? PCKT_MARKET).toUpperCase();
  }

  get currency(): string {
    return pcktCurrencyForMarket(this.market);
  }

  getMetrics(): PcktMetrics {
    return { ...this.metrics };
  }

  private lastMetricsLogAt = Date.now();
  private lastMetricsLogRequests = 0;
  /** One line per process every 10 min of activity or 500 requests: who spends the credits. */
  private maybeLogMetrics(): void {
    const sinceLog = this.metrics.requests - this.lastMetricsLogRequests;
    if (sinceLog < 500 && Date.now() - this.lastMetricsLogAt < 600_000) return;
    if (sinceLog === 0) return;
    this.lastMetricsLogAt = Date.now();
    this.lastMetricsLogRequests = this.metrics.requests;
    console.info("[pckt] metrics", {
      process: process.env.WORKER_LABEL ?? (process.argv[1] ?? "").split("/").slice(-2).join("/"),
      requests: this.metrics.requests,
      sinceLastLog: sinceLog,
      retries429: this.metrics.retries429,
      credits: this.metrics.creditsRemaining,
    });
  }

  private async admit(): Promise<void> {
    const rps = this.options.rps ?? pcktRequestsPerSecond();
    const run = this.pacing.then(async () => {
      for (;;) {
        const now = Date.now();
        this.starts = this.starts.filter((t) => now - t < 1000);
        if (this.starts.length < rps) {
          this.starts.push(now);
          return;
        }
        await sleep(Math.max(5, 1000 - (now - this.starts[0]!) + 5));
      }
    });
    this.pacing = run.catch(() => undefined);
    return run;
  }

  async get<T>(path: string, params: Record<string, string | number | undefined> = {}): Promise<T> {
    const key = this.options.apiKey ?? PCKT_API_KEY;
    if (!key) throw new Error("Missing PCKT_API_KEY");
    const url = new URL(`${this.options.baseUrl ?? PCKT_API_BASE_URL}${path}`);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && String(v) !== "") url.searchParams.set(k, String(v));
    }
    const doFetch = this.options.fetchImpl ?? fetch;

    let attempt = 0;
    for (;;) {
      attempt += 1;
      await this.admit();
      this.metrics.requests += 1;
      this.metrics.lastRequestAt = new Date().toISOString();
      let res: Response;
      try {
        res = await doFetch(url.toString(), {
          headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
        });
      } catch (err) {
        if (attempt >= 4) throw err;
        this.metrics.transportRetries += 1;
        await sleep(500 * attempt);
        continue;
      }
      const credits = Number(res.headers.get("x-pckt-credits-remaining"));
      if (Number.isFinite(credits)) this.metrics.creditsRemaining = credits;
      this.maybeLogMetrics();

      if (res.status === 429) {
        if (attempt >= 8) throw new PcktHttpError(429, path, await res.text());
        this.metrics.retries429 += 1;
        const reset = Number(res.headers.get("x-pckt-rate-limit-reset"));
        await sleep((Number.isFinite(reset) && reset > 0 ? reset * 1000 : 1000) + 200);
        continue;
      }
      if (res.status === 426) throw new PcktCreditsExhaustedError(path, await res.text());
      if (res.status === 404) throw new PcktNotFoundError(path, await res.text());
      if (res.status >= 500) {
        const body = await res.text();
        if (attempt >= 4) throw new PcktHttpError(res.status, path, body);
        this.metrics.transportRetries += 1;
        await sleep(800 * attempt);
        continue;
      }
      const text = await res.text();
      if (!res.ok) throw new PcktHttpError(res.status, path, text);
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new PcktHttpError(res.status, path, `not JSON: ${text.slice(0, 120)}`);
      }
    }
  }

  // ---- Cached StockX catalog (0.4 credit, data refreshed by pckt jobs; CH prices every ~2h) ----

  /** Full product with sizes, barcodes and lanes. `idOrSlug` = StockX UUID or slug. */
  getCatalogProduct(idOrSlug: string, market = this.market): Promise<PcktCatalogProduct> {
    return this.get<PcktCatalogProduct>("/v1/catalog/stockx/product", { id: idOrSlug, market });
  }

  /** Lanes for up to 20 products in one call. Products unknown to pckt are simply absent. */
  async getCatalogPrices(ids: string[], market = this.market): Promise<PcktCatalogPriceItem[]> {
    const clean = Array.from(new Set(ids.map((s) => s.trim()).filter(Boolean)));
    if (clean.length === 0) return [];
    if (clean.length > 20) throw new Error(`getCatalogPrices: max 20 ids, got ${clean.length}`);
    const res = await this.get<PcktCatalogPriceItem[] | { items?: PcktCatalogPriceItem[] }>(
      "/v1/catalog/stockx/prices",
      { ids: clean.join(","), market }
    );
    return Array.isArray(res) ? res : res?.items ?? [];
  }

  /** Catalog crawl, ascending UUID, ~15 products per page. */
  listCatalogProducts(cursor?: string | null, market = this.market): Promise<PcktCatalogProductsPage> {
    return this.get<PcktCatalogProductsPage>("/v1/catalog/stockx/products", {
      cursor: cursor ?? undefined,
      market,
    });
  }

  /** Meilisearch-style search; `filter` e.g. `barcodes = "197862948651"` or `sku = "DD1391-100"`. */
  searchCatalog(
    query: string,
    opts: { filter?: string; page?: number; market?: string } = {}
  ): Promise<PcktSearchResponse> {
    return this.get<PcktSearchResponse>("/v1/catalog/stockx/search", {
      query,
      filter: opts.filter,
      page: opts.page,
      market: opts.market ?? this.market,
    });
  }

  // ---- Change feed (1 credit per page, newest first, 5 000 entries per page) ----

  getChanges(
    source: PcktChangeSource,
    opts: { cursor?: string | null; market?: string } = {}
  ): Promise<PcktChangesResponse> {
    const isPrice = source.endsWith("_PRICE");
    return this.get<PcktChangesResponse>("/v1/changes", {
      source,
      cursor: opts.cursor ?? undefined,
      market: isPrice ? opts.market ?? this.market : undefined,
    });
  }

  // ---- Live StockX (1 credit, ≤5 min cache) — pre-buy checks only ----

  getLiveAsks(productId: string, opts: { countryCode?: string; currencyCode?: string } = {}): Promise<unknown> {
    return this.get<unknown>("/v1/stockx/asks", {
      id: productId,
      country_code: opts.countryCode ?? this.market,
      currency_code: opts.currencyCode ?? this.currency,
      type: "ASK",
    });
  }

  // ---- Vinted (0.8 credit a call, live) — used by the Vinted monitor (lib/vintedMonitor) ----

  /** Listings of one storefront, newest first by default. `region` and `language` are two letters ("FR"). */
  searchVinted(
    query: string,
    opts: { region?: string; language?: string; page?: number; perPage?: number; sort?: string } = {}
  ): Promise<{ items?: Array<Record<string, unknown>>; pagination?: Record<string, unknown> }> {
    return this.get("/v1/vinted/search", {
      query,
      region: `VINTED_REGION_${(opts.region ?? "FR").toUpperCase()}`,
      language: `VINTED_LANGUAGE_${(opts.language ?? "FR").toUpperCase()}`,
      page: opts.page,
      per_page: opts.perPage ?? 50,
      sort: opts.sort ?? "VINTED_SORT_NEWEST_FIRST",
    });
  }

  /** One listing by its id (title, brand, condition, price, seller). */
  getVintedListing(
    id: string,
    opts: { region?: string; language?: string } = {}
  ): Promise<{ item?: Record<string, unknown> }> {
    return this.get("/v1/vinted/product", {
      id,
      region: `VINTED_REGION_${(opts.region ?? "FR").toUpperCase()}`,
      language: `VINTED_LANGUAGE_${(opts.language ?? "FR").toUpperCase()}`,
    });
  }

  // ---- KicksDB-compatible bridge (0.6 credit, marked deprecated by pckt) ----

  /** Same JSON as KicksDB `GET /v3/stockx/products/{id}`; used where callers still need that shape. */
  getKdbProduct(idOrSlug: string, market = this.market): Promise<{ data: Record<string, unknown> }> {
    return this.get("/v1/kdb/stockx/products/" + encodeURIComponent(idOrSlug), {
      market,
      "display[variants]": "true",
      "display[traits]": "true",
      "display[identifiers]": "true",
      "display[prices]": "true",
    });
  }

  searchKdb(
    query: string,
    opts: { includeVariants?: boolean; market?: string; limit?: number } = {}
  ): Promise<{ data: Array<Record<string, unknown>>; meta?: { total?: number } }> {
    return this.get("/v1/kdb/stockx/products", {
      query,
      market: opts.market ?? this.market,
      limit: opts.limit,
      ...(opts.includeVariants ? { "display[variants]": "true", "display[identifiers]": "true" } : {}),
    });
  }
}

let shared: PcktClient | null = null;

/** Process-wide client (one pacing window per process). */
export function pcktClient(): PcktClient {
  if (!shared) shared = new PcktClient();
  return shared;
}
