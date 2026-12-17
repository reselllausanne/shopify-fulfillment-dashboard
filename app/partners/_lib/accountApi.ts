/**
 * Typed client of the partner account API (`/api/partners/accounts/*` and the public `/api/partners/auth/*`,
 * `/api/partners/apply`). Same envelope as the stock API: `{ ok, data }` or `{ ok: false, error: { code, message } }`.
 * Types only are imported from `lib/partnerAccounts` (erased at build time).
 */
import type { ApplicationInput } from "@/lib/partnerAccounts/applications";
import type { InvitationResult } from "@/lib/partnerAccounts/invitations";
import type { Profile, UserRow } from "@/lib/partnerAccounts/members";
import type { AgreementSummary, TermsStatus } from "@/lib/partnerAccounts/terms";
import { PartnerApiError, redirectToPartnerLogin } from "./api";

export type { AgreementSummary, ApplicationInput, InvitationResult, Profile, TermsStatus, UserRow };
export type TermsView = TermsStatus & { canAccept: boolean };

async function call<T>(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown, redirectOn401 = true): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      cache: "no-store",
      credentials: "same-origin",
      headers: { Accept: "application/json", ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new PartnerApiError("NETWORK", "Connexion impossible. Vérifiez votre réseau puis réessayez.", 0);
  }
  const payload = (await res.json().catch(() => null)) as
    | { ok?: boolean; data?: T; error?: { code?: string; message?: string; details?: unknown } | string }
    | null;
  if (res.ok && payload && payload.ok === true) return payload.data as T;
  if (res.status === 401 && redirectOn401) {
    redirectToPartnerLogin();
    throw new PartnerApiError("UNAUTHORIZED", "Connexion requise.", 401);
  }
  const error = payload && typeof payload.error === "object" ? payload.error : null;
  const message = error?.message ?? (payload && typeof payload.error === "string" ? payload.error : null);
  throw new PartnerApiError(
    error?.code ?? `HTTP_${res.status}`,
    message ?? "Le service ne répond pas correctement. Réessayez dans un instant.",
    res.status,
    error?.details ?? null
  );
}

export const accountApi = {
  profile: () => call<Profile>("GET", "/api/partners/accounts/profile"),
  updateProfile: (patch: { name?: string | null; notifyOnSale?: boolean; notifyOnPayout?: boolean }) =>
    call<Profile>("PATCH", "/api/partners/accounts/profile", patch),
  changePassword: (current: string, next: string) =>
    call<{ changed: true }>("POST", "/api/partners/accounts/password", { current, next }),
  users: () => call<{ users: UserRow[] }>("GET", "/api/partners/accounts/users"),
  inviteMember: (email: string, name?: string) => call<InvitationResult>("POST", "/api/partners/accounts/users", { email, name }),
  removeUser: (userId: string) => call<{ removed: true }>("DELETE", `/api/partners/accounts/users/${encodeURIComponent(userId)}`),
  terms: () => call<TermsView>("GET", "/api/partners/accounts/terms"),
  acceptTerms: (agreementId: string) => call<TermsView>("POST", "/api/partners/accounts/terms", { agreementId }),
};

/** Pages visited before signing in: a 401 here is an answer, not a reason to redirect. */
export const publicAuthApi = {
  /** Self sign-up from the invitation link. Answers where to go once signed in. */
  signup: async (input: { name: string; contactName: string; email: string; password: string; code: string; website: string }): Promise<{ redirect: string }> => {
    let res: Response;
    try {
      res = await fetch("/api/partners/auth/signup", { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin", body: JSON.stringify(input) });
    } catch {
      throw new PartnerApiError("NETWORK", "Connexion impossible. Vérifiez votre réseau puis réessayez.", 0);
    }
    const data = (await res.json().catch(() => null)) as { ok?: boolean; redirect?: string; error?: string; code?: string } | null;
    if (!res.ok || !data?.ok) throw new PartnerApiError(data?.code ?? "SIGNUP_FAILED", data?.error ?? "Inscription impossible.", res.status);
    return { redirect: data.redirect ?? "/partners/dashboard" };
  },
  signupOpen: async (): Promise<boolean> => {
    try {
      const res = await fetch("/api/partners/auth/signup", { cache: "no-store" });
      const data = (await res.json().catch(() => null)) as { open?: boolean } | null;
      return Boolean(data?.open);
    } catch {
      return false;
    }
  },
  login: async (email: string, password: string): Promise<{ redirect: string }> => {
    let res: Response;
    try {
      res = await fetch("/api/partners/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ email, password }),
      });
    } catch {
      throw new PartnerApiError("NETWORK", "Connexion impossible. Vérifiez votre réseau puis réessayez.", 0);
    }
    const data = (await res.json().catch(() => null)) as { ok?: boolean; redirect?: string; error?: string } | null;
    if (!res.ok || !data?.ok) {
      throw new PartnerApiError(res.status === 429 ? "RATE_LIMITED" : "LOGIN_FAILED", data?.error ?? "Connexion impossible. Réessayez dans un instant.", res.status);
    }
    return { redirect: data.redirect ?? "/partners/dashboard" };
  },
  forgot: (email: string) => call<{ accepted: true }>("POST", "/api/partners/auth/forgot", { email }, false),
  previewToken: (token: string) =>
    call<{ kind: "INVITE" | "RESET"; email: string; partnerName: string }>("GET", `/api/partners/auth/set-password?token=${encodeURIComponent(token)}`, undefined, false),
  setPassword: (token: string, password: string) => call<{ done: true }>("POST", "/api/partners/auth/set-password", { token, password }, false),
  apply: (input: ApplicationInput) => call<{ accepted: true }>("POST", "/api/partners/apply", input, false),
};
