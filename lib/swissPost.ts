import {
  formatSwissPostNetworkError,
  isSwissPostConnectTimeout,
  swissPostHttpsJsonWithRetry,
} from "@/lib/swissPostHttp";
import {
  healSwissPostPayloadRecipient,
  parseSwissPostValidationErrors,
  type SwissPostValidationError,
} from "@/lib/swissPostRecipientHeal";
import { toSwissPostMailpieceId } from "@/lib/swissPostTracking";

type SwissPostToken = {
  access_token: string;
  token_type: string;
  expires_in: number;
  scope?: string;
};

type CachedToken = {
  token: string;
  expiresAt: number;
};

type TokenOptions = {
  scope?: string;
  clientId?: string;
  clientSecret?: string;
  tokenUrl?: string;
  cacheKey?: string;
};

const tokenCache = new Map<string, CachedToken>();

const DEFAULT_SCOPE = "DCAPI_BARCODE_READ";
const DEFAULT_TRACKING_SCOPE = "MYSB_MAILPIECE_TRACKING_B2B_READ";
const E164_PHONE_REGEX = /^\+[1-9]\d{7,14}$/;
const COUNTRY_DIAL_CODES: Record<string, string> = {
  CH: "41",
  DE: "49",
  FR: "33",
  IT: "39",
  AT: "43",
};

/**
 * Swiss Post only accepts a recipient phone from Switzerland or Liechtenstein (error E2042: it must start with 0, +41,
 * 0041, +423 or 00423, 10 to 20 characters). A foreign mobile (+44…, +33…) makes it answer WITHOUT a parcel number.
 * The phone is optional on a label: any other country is left out.
 */
const SWISS_POST_PHONE_PREFIXES = ["+41", "+423"];
export function isSwissPostAcceptedPhone(phone: string | null | undefined): boolean {
  const p = String(phone ?? "").trim();
  return SWISS_POST_PHONE_PREFIXES.some((prefix) => p.startsWith(prefix)) && p.length >= 10 && p.length <= 20;
}

export { formatSwissPostNetworkError, isSwissPostConnectTimeout };

export function normalizeSwissPostRecipientPhone(
  rawPhone: unknown,
  rawCountry?: unknown
): string | null {
  const source = String(rawPhone ?? "").trim();
  if (!source) return null;

  let compact = source.replace(/[^\d+]/g, "");
  if (!compact) return null;
  if (compact.startsWith("00")) {
    compact = `+${compact.slice(2)}`;
  }

  if (compact.startsWith("+")) {
    const normalized = `+${compact.slice(1).replace(/\D/g, "")}`;
    return E164_PHONE_REGEX.test(normalized) && isSwissPostAcceptedPhone(normalized) ? normalized : null;
  }

  const digits = compact.replace(/\D/g, "");
  if (!digits) return null;
  const country = String(rawCountry ?? "").trim().toUpperCase();
  const dialCode = COUNTRY_DIAL_CODES[country];
  if (!dialCode) return null;

  const local = digits.startsWith("0") ? digits.slice(1) : digits;
  if (!local) return null;
  const normalized = `+${dialCode}${local}`;
  return E164_PHONE_REGEX.test(normalized) && isSwissPostAcceptedPhone(normalized) ? normalized : null;
}

/** Swiss Post sometimes answers 200 with `item.errors` and no parcel number: nothing was created. */
export function swissPostItemErrors(data: any): { code: string; message: string }[] {
  const item = Array.isArray(data?.item) ? data.item[0] : data?.item;
  if (!item || item.identCode) return [];
  const list = Array.isArray(item.errors) ? item.errors : [];
  return list.map((e: any) => ({ code: String(e?.code ?? "").trim(), message: String(e?.message ?? "").trim() })).filter((e: { code: string; message: string }) => e.code || e.message);
}

const isPhoneItemError = (e: { code: string; message: string }) => e.code === "E2042" || /telefon|téléphone|telephone|phone/i.test(e.message);

function getTokenEndpoint() {
  return process.env.SWISS_POST_TOKEN_URL || "https://api.post.ch/OAuth/token";
}

function getLabelEndpoint() {
  return process.env.SWISS_POST_LABEL_ENDPOINT || "";
}

function getScope() {
  return process.env.SWISS_POST_SCOPE || DEFAULT_SCOPE;
}

function resolveTrackingEndpoint() {
  return (
    process.env.SWISS_POST_TRACKING_ENDPOINT ||
    "https://mysb.apis.post.ch/logistics/mailpiece/tracking/business/v1"
  );
}

function resolveTrackingScope() {
  return process.env.SWISS_POST_TRACKING_SCOPE || DEFAULT_TRACKING_SCOPE;
}

function resolveTrackingClientId() {
  return process.env.SWISS_POST_TRACKING_CLIENT_ID || process.env.SWISS_POST_CLIENT_ID;
}

function resolveTrackingClientSecret() {
  return process.env.SWISS_POST_TRACKING_CLIENT_SECRET || process.env.SWISS_POST_CLIENT_SECRET;
}

function resolveCacheKey({
  cacheKey,
  scope,
  clientId,
  tokenUrl,
}: {
  cacheKey?: string;
  scope: string;
  clientId: string;
  tokenUrl: string;
}) {
  if (cacheKey) return cacheKey;
  return `${clientId}|${scope}|${tokenUrl}`;
}

export async function getSwissPostToken(options: TokenOptions = {}) {
  const scope = options.scope || getScope();
  const tokenUrl = options.tokenUrl || getTokenEndpoint();
  const clientId = options.clientId || process.env.SWISS_POST_CLIENT_ID;
  const clientSecret = options.clientSecret || process.env.SWISS_POST_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    throw new Error("Missing SWISS_POST_CLIENT_ID or SWISS_POST_CLIENT_SECRET");
  }

  const cacheKey = resolveCacheKey({ cacheKey: options.cacheKey, scope, clientId, tokenUrl });
  const cachedToken = tokenCache.get(cacheKey);
  if (cachedToken && cachedToken.expiresAt > Date.now() + 30_000) {
    return cachedToken.token;
  }

  const body = new URLSearchParams();
  body.set("grant_type", "client_credentials");
  body.set("scope", scope);
  body.set("client_id", clientId);
  body.set("client_secret", clientSecret);

  let result;
  try {
    result = await swissPostHttpsJsonWithRetry({
      url: tokenUrl,
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: body.toString(),
      timeoutMs: 12_000,
      attempts: 2,
      label: "token",
    });
  } catch (err) {
    throw new Error(formatSwissPostNetworkError(err));
  }

  if (!result.ok) {
    throw new Error(`Swiss Post token error ${result.status}: ${JSON.stringify(result.data)}`);
  }

  const token = (result.data as SwissPostToken)?.access_token;
  const expiresIn = (result.data as SwissPostToken)?.expires_in || 300;
  if (!token) {
    throw new Error("Swiss Post token missing access_token");
  }

  tokenCache.set(cacheKey, {
    token,
    expiresAt: Date.now() + expiresIn * 1000,
  });

  return token;
}

async function postSwissPostLabelOnce(endpoint: string, token: string, payload: Record<string, any>) {
  try {
    const result = await swissPostHttpsJsonWithRetry({
      url: endpoint,
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
      timeoutMs: 15_000,
      attempts: 2,
      label: "label",
    });
    return {
      ok: result.ok,
      status: result.status,
      data: result.data,
    };
  } catch (err) {
    throw new Error(formatSwissPostNetworkError(err));
  }
}

/**
 * Create a Swiss Post label. A 400 means Swiss Post rejected the payload before
 * creating an item, so recipient-field rejections are auto-healed (re-sanitized
 * fields) and retried ONCE with the same itemID. Other 400s are returned as-is.
 */
export async function requestSwissPostLabel(payload: Record<string, any>) {
  const endpoint = getLabelEndpoint();
  if (!endpoint) {
    throw new Error("Missing SWISS_POST_LABEL_ENDPOINT");
  }

  const token = await getSwissPostToken();
  let first = await postSwissPostLabelOnce(endpoint, token, payload);

  // 200 without a parcel number: Swiss Post refused a field (no label was made). A phone it does not accept is left
  // out and the label asked once more with the same itemID; anything else is reported as a refusal the desk can read.
  if (first.ok) {
    const itemErrors = swissPostItemErrors(first.data);
    if (itemErrors.length > 0) {
      const recipient = payload?.item?.recipient;
      if (itemErrors.every(isPhoneItemError) && recipient && recipient.phone) {
        const { phone: _dropped, ...rest } = recipient;
        const retryPayload = { ...payload, item: { ...payload.item, recipient: rest } };
        console.warn("[SWISS POST] phone refused, retrying once without it", { codes: itemErrors.map((e) => e.code) });
        const second = await postSwissPostLabelOnce(endpoint, token, retryPayload);
        if (!second.ok || swissPostItemErrors(second.data).length === 0) {
          return { ...second, healedFields: ["phone"], validationErrors: [] as SwissPostValidationError[] };
        }
        first = second;
      }
      const errors = swissPostItemErrors(first.data);
      return {
        ok: false,
        status: 400,
        data: first.data,
        healedFields: [] as string[],
        validationErrors: errors.map((e) => ({ field: isPhoneItemError(e) ? "item.recipient.phone" : "item", error: `${e.code} ${e.message}`.trim() })),
      };
    }
  }
  if (first.ok || first.status !== 400) {
    return { ...first, healedFields: [] as string[], validationErrors: [] as SwissPostValidationError[] };
  }

  const validationErrors = parseSwissPostValidationErrors(first.data);
  const healed = healSwissPostPayloadRecipient(payload, validationErrors);
  if (healed.changedFields.length === 0) {
    return { ...first, healedFields: [] as string[], validationErrors };
  }

  console.warn("[SWISS POST] recipient rejected, auto-healed and retrying once", {
    healedFields: healed.changedFields,
    rejected: validationErrors.map((e) => `${e.field}:${e.error}`),
  });
  const second = await postSwissPostLabelOnce(endpoint, token, healed.payload);
  return {
    ...second,
    healedFields: healed.changedFields,
    validationErrors,
  };
}

type SwissPostTrackingResponse = {
  ok: boolean;
  status: number;
  data: any;
  /** Retry-After of a 429 (too many requests), as sent. */
  retryAfter?: string | null;
};

async function swissPostTrackingFetch(path: string, language: string, post?: string): Promise<SwissPostTrackingResponse> {
  const endpoint = resolveTrackingEndpoint();
  const clientId = resolveTrackingClientId();
  const clientSecret = resolveTrackingClientSecret();
  if (!clientId || !clientSecret) {
    throw new Error("Missing SWISS_POST_TRACKING_CLIENT_ID or SWISS_POST_TRACKING_CLIENT_SECRET");
  }
  const scope = resolveTrackingScope();
  const token = await getSwissPostToken({
    scope,
    clientId,
    clientSecret,
    cacheKey: `tracking:${scope}:${clientId}`,
  });
  const baseUrl = endpoint.replace(/\/$/, "");
  const url = `${baseUrl}${path}`;
  try {
    return await swissPostHttpsJsonWithRetry({
      url,
      method: post === undefined ? "GET" : "POST",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${token}`,
        "accept-language": language,
        ...(post === undefined ? {} : { "content-type": "application/json" }),
      },
      body: post,
      timeoutMs: 12_000,
      attempts: 2,
      label: "tracking",
    });
  } catch (err) {
    throw new Error(formatSwissPostNetworkError(err));
  }
}

/**
 * The mailpieces Swiss Post knows under a parcel number (GET /mailpieces/?mailpieceId=). Each one carries the
 * mailpieceKey that the detail and events calls below take: the number printed on the label (identCode) is not
 * a mailpieceKey. Pure helpers to read the answer: lib/swissPostTracking.ts.
 */
export async function fetchSwissPostMailpiecesById(
  mailpieceId: string,
  language = "fr"
): Promise<SwissPostTrackingResponse> {
  const raw = String(mailpieceId || "").trim();
  const id = toSwissPostMailpieceId(raw) ?? raw;
  if (!id) {
    throw new Error("Missing Swiss Post mailpieceId");
  }
  return swissPostTrackingFetch(`/mailpieces/?mailpieceId=${encodeURIComponent(id)}`, language);
}

export async function fetchSwissPostMailpieceDetail(
  mailpieceKey: string,
  language = "fr"
): Promise<SwissPostTrackingResponse> {
  const key = encodeURIComponent(String(mailpieceKey || "").trim());
  if (!key) {
    throw new Error("Missing Swiss Post mailpieceKey");
  }
  return swissPostTrackingFetch(`/mailpieces/${key}/detail`, language);
}

export async function fetchSwissPostMailpieceEvents(
  mailpieceKey: string,
  language = "fr"
): Promise<SwissPostTrackingResponse> {
  const key = encodeURIComponent(String(mailpieceKey || "").trim());
  if (!key) {
    throw new Error("Missing Swiss Post mailpieceKey");
  }
  return swissPostTrackingFetch(`/mailpieces/${key}/events/`, language);
}

/** Up to 50 parcel numbers in one call (POST /mailpieces/?ids=). Numbers Swiss Post does not know are left out (206). */
export async function fetchSwissPostMailpiecesByIds(ids: string[], language = "fr"): Promise<SwissPostTrackingResponse> {
  return swissPostTrackingFetch(`/mailpieces/?ids=${ids.slice(0, 50).map(encodeURIComponent).join(",")}&limit=200`, language, "{}");
}
