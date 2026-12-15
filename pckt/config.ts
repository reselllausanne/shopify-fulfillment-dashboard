/**
 * pckt.sh (successor of KicksDB) — configuration.
 *
 * Env:
 *   PCKT_API_KEY        Bearer key (dashboard → API keys).
 *   PCKT_API_BASE_URL   default https://api.pckt.sh
 *   PCKT_MARKET         default CH (prices in CHF)
 *   PCKT_RPS            requests per second allowed by the plan (Free 1, Developer 4,
 *                       Business 10, Scale 25). Default 4; the client also obeys 429 + reset.
 *   STX_DATA_SOURCE     "pckt" switches every StockX market-data read to pckt.sh;
 *                       anything else keeps the legacy KicksDB client (see legacy/kickdb).
 */
export const PCKT_API_BASE_URL = (process.env.PCKT_API_BASE_URL ?? "https://api.pckt.sh").replace(/\/$/, "");
export const PCKT_API_KEY = (process.env.PCKT_API_KEY ?? "").trim();
export const PCKT_MARKET = (process.env.PCKT_MARKET ?? "CH").trim().toUpperCase() || "CH";

export function pcktRequestsPerSecond(): number {
  const n = Number(process.env.PCKT_RPS ?? 4);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 50) : 4;
}

/** ISO-4217 currency of each pckt market (prices come back in the market currency). */
export const PCKT_CURRENCY_BY_MARKET: Record<string, string> = {
  CH: "CHF",
  DE: "EUR",
  FR: "EUR",
  IT: "EUR",
  NL: "EUR",
  FI: "EUR",
  DK: "DKK",
  PL: "PLN",
  GB: "GBP",
  UK: "GBP",
  US: "USD",
};

export function pcktCurrencyForMarket(market: string): string {
  return PCKT_CURRENCY_BY_MARKET[market.toUpperCase()] ?? "USD";
}

export type StxDataSource = "pckt" | "kickdb";

/** Explicit opt-in: a key in .env must not switch production on its own. */
export function stxDataSource(): StxDataSource {
  const raw = (process.env.STX_DATA_SOURCE ?? "").trim().toLowerCase();
  return raw === "pckt" ? "pckt" : "kickdb";
}
