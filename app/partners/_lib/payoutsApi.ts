/**
 * Typed client of the partner payouts API (`/api/partners/payouts/...`).
 * Types only come from `lib/partnerPayouts` (erased at build time). The partner is decided by the session
 * cookie: no function here accepts or sends a partner identifier.
 */
import type { PartnerBalanceView, PartnerSaleLine, PartnerStatementItem } from "@/lib/partnerPayouts/partnerView";
import type { ProfileView } from "@/lib/partnerPayouts/profileDb";
import { PartnerApiError, redirectToPartnerLogin } from "./api";

export type { PartnerBalanceView, PartnerSaleLine, PartnerStatementItem, ProfileView };

const BASE = "/api/partners/payouts";

export type ProfileForm = {
  accountHolder: string;
  /** Empty keeps the current IBAN. */
  iban: string;
  bic: string;
  addressLine1: string;
  addressLine2: string;
  postalCode: string;
  city: string;
  country: string;
  vatNumber: string;
};

export type ProfileSaved = { view: ProfileView; kind: "CREATED" | "CHANGE_HELD" | "DETAILS_ONLY" };

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${BASE}/${path}`, { cache: "no-store", credentials: "same-origin", ...init, headers: { Accept: "application/json", ...(init?.headers ?? {}) } });
  } catch {
    throw new PartnerApiError("NETWORK", "Connexion impossible. Vérifiez votre réseau puis réessayez.", 0);
  }
  if (res.status === 401) {
    redirectToPartnerLogin();
    throw new PartnerApiError("UNAUTHORIZED", "Connexion requise.", 401);
  }
  const body = await res.json().catch(() => null);
  if (res.ok && body && typeof body === "object" && body.ok === true) return body.data as T;
  const err = body && typeof body === "object" ? body.error : null;
  throw new PartnerApiError(err?.code ?? `HTTP_${res.status}`, err?.message ?? "Le service ne répond pas correctement. Réessayez dans un instant.", res.status, err?.details ?? null);
}

const page = (limit: number, offset: number) => `limit=${limit}&offset=${offset}`;

export const payoutsApi = {
  /** The menu asks this once: is the area open for me? Never throws on a closed area. */
  enabled: async (): Promise<boolean> => {
    try {
      // Plain fetch: a missing session here must not redirect (the menu only wants a yes or a no).
      const res = await fetch(`${BASE}/status`, { cache: "no-store", credentials: "same-origin", headers: { Accept: "application/json" } });
      const body = await res.json().catch(() => null);
      return res.ok && body?.ok === true && body.data?.enabled === true;
    } catch {
      return false;
    }
  },
  balance: () => request<PartnerBalanceView>("balance"),
  statements: (limit = 25, offset = 0) => request<{ items: PartnerStatementItem[]; total: number }>(`statements?${page(limit, offset)}`),
  sales: (limit = 25, offset = 0) => request<{ items: PartnerSaleLine[]; total: number }>(`sales?${page(limit, offset)}`),
  profile: () => request<ProfileView>("profile"),
  saveProfile: (form: ProfileForm) => request<ProfileSaved>("profile", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(form) }),
  statementHtmlUrl: (id: string) => `${BASE}/statements/${encodeURIComponent(id)}/html`,
  statementCsvUrl: (id: string) => `${BASE}/statements/${encodeURIComponent(id)}/csv`,
  statementInvoiceUrl: (id: string) => `${BASE}/statements/${encodeURIComponent(id)}/invoice`,
  accountUrl: (kind: "html" | "csv", from: string, to: string) => `${BASE}/account/${kind}?from=${from}&to=${to}`,
};

/** CHF from integer rappen, in the Swiss format used by the portal. */
export function formatRappen(rappen: number | null | undefined): string {
  if (rappen === null || rappen === undefined) return "—";
  return `CHF ${new Intl.NumberFormat("fr-CH", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(rappen / 100)}`;
}
