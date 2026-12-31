/**
 * Google Ads conversion adjustments (retraction / restatement of a website purchase by order id).
 * POST customers/{id}:uploadConversionAdjustments
 * @see https://developers.google.com/google-ads/api/docs/conversions/upload-adjustments
 */
import type { AdsConfig } from "@/adsanalytics/config";
import { getAccessToken } from "@/adsanalytics/google/oauth";
import { GoogleAdsApiError, backoffDelayMs } from "@/adsanalytics/google/adsClient";

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_TIMEOUT_MS = 120_000;
/** Google refuses 2001 adjustments or more in one request. */
export const MAX_ADJUSTMENTS_PER_REQUEST = 2000;

export type ConversionAdjustmentBody = {
  conversionAction: string;
  adjustmentType: "RETRACTION" | "RESTATEMENT";
  orderId: string;
  /** "yyyy-mm-dd HH:mm:ss+|-HH:mm" */
  adjustmentDateTime: string;
  restatementValue?: { adjustedValue: number; currencyCode: string };
};

/** One entry per adjustment sent, in the same order. */
export type AdjustmentRowResult = { ok: true } | { ok: false; code: string; message: string };

export type UploadAdjustmentsOptions = {
  validateOnly?: boolean;
  maxAttempts?: number;
  timeoutMs?: number;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function buildUploadConversionAdjustmentsUrl(config: AdsConfig): string {
  return `https://googleads.googleapis.com/${config.apiVersion}/customers/${config.customerId}:uploadConversionAdjustments`;
}

/**
 * Read Google's partial failure into one result per row. A row Google does not name succeeded.
 * An error that names no row is a problem with the whole request: thrown, never read as success.
 */
export function rowResultsFromPartialFailure(partialFailureError: unknown, rowCount: number): AdjustmentRowResult[] {
  const rows: AdjustmentRowResult[] = Array.from({ length: rowCount }, () => ({ ok: true }) as AdjustmentRowResult);
  if (!partialFailureError) return rows;
  const failure = partialFailureError as {
    message?: string;
    details?: Array<{
      errors?: Array<{
        errorCode?: Record<string, string>;
        message?: string;
        location?: { fieldPathElements?: Array<{ fieldName?: string; index?: number }> };
      }>;
    }>;
  };
  const errors = (failure.details ?? []).flatMap((d) => d.errors ?? []);
  if (errors.length === 0) {
    throw new Error(`Google Ads adjustment upload failed: ${String(failure.message ?? "unknown error").slice(0, 300)}`);
  }
  for (const err of errors) {
    const element = (err.location?.fieldPathElements ?? []).find((e) => e.fieldName === "conversion_adjustments");
    // Proto3 JSON leaves out index 0, so a missing index on the right field means the first row.
    const index = element ? Number(element.index ?? 0) : NaN;
    if (!Number.isInteger(index) || index < 0 || index >= rowCount) {
      throw new Error(`Google Ads adjustment upload failed: ${String(err.message ?? failure.message ?? "unknown error").slice(0, 300)}`);
    }
    const code = Object.values(err.errorCode ?? {})[0] ?? "UNKNOWN";
    rows[index] = { ok: false, code: String(code), message: String(err.message ?? "").slice(0, 300) };
  }
  return rows;
}

async function postAdjustments(
  config: AdsConfig,
  adjustments: ConversionAdjustmentBody[],
  options: UploadAdjustmentsOptions,
): Promise<AdjustmentRowResult[]> {
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const url = buildUploadConversionAdjustmentsUrl(config);
  // Google asks for partialFailure = true on this method: one bad row must not drop the others.
  const body: Record<string, unknown> = { conversionAdjustments: adjustments, partialFailure: true };
  if (options.validateOnly) body.validateOnly = true;

  let lastError: unknown = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const accessToken = await getAccessToken(config);
    const headers: Record<string, string> = {
      authorization: `Bearer ${accessToken}`,
      "developer-token": config.developerToken,
      "content-type": "application/json",
    };
    if (config.loginCustomerId) headers["login-customer-id"] = config.loginCustomerId;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: controller.signal });
      const text = await res.text();
      if (res.ok) {
        const parsed = JSON.parse(text || "{}") as { partialFailureError?: unknown };
        return rowResultsFromPartialFailure(parsed.partialFailureError ?? null, adjustments.length);
      }
      if (RETRYABLE_STATUS.has(res.status) && attempt < maxAttempts) {
        lastError = new GoogleAdsApiError(res.status, text.slice(0, 1000));
        await sleep(backoffDelayMs(attempt));
        continue;
      }
      throw new GoogleAdsApiError(res.status, text.slice(0, 2000));
    } catch (err) {
      if (err instanceof GoogleAdsApiError) throw err;
      if (err instanceof Error && err.message.startsWith("Google Ads adjustment upload failed")) throw err;
      if (attempt < maxAttempts) {
        lastError = err;
        await sleep(backoffDelayMs(attempt));
        continue;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError instanceof Error ? lastError : new Error("uploadConversionAdjustments failed");
}

/** Upload adjustments; returns one result per adjustment, in order. */
export async function uploadConversionAdjustments(
  config: AdsConfig,
  adjustments: ConversionAdjustmentBody[],
  options: UploadAdjustmentsOptions = {},
): Promise<AdjustmentRowResult[]> {
  const out: AdjustmentRowResult[] = [];
  for (let i = 0; i < adjustments.length; i += MAX_ADJUSTMENTS_PER_REQUEST) {
    out.push(...(await postAdjustments(config, adjustments.slice(i, i + MAX_ADJUSTMENTS_PER_REQUEST), options)));
  }
  return out;
}
