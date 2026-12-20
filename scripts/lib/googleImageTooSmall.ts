import { getAccessTokenForOAuth } from "@/adsanalytics/google/oauth";
import { resolveMerchantOauthConfig } from "@/adsanalytics/config";
import { EXPLORER_DEFAULT_MERCHANT_ID } from "@/adsanalytics/explorer/core";

/** Shopify product id from a Simprosys offer id such as shopify_CH_<productId>_<variantId>. */
export function productIdFromOfferId(offerId: unknown): string | null {
  const m = String(offerId ?? "").match(/^shopify_[A-Z]{2}_(\d+)_\d+$/);
  return m ? m[1] : null;
}

/** Shopify product ids that Google Merchant currently disapproves for image_too_small. */
export async function fetchGoogleImageTooSmallProductIds(
  merchantId: string = process.env.GOOGLE_MERCHANT_ID || EXPLORER_DEFAULT_MERCHANT_ID
): Promise<string[]> {
  const token = await getAccessTokenForOAuth(resolveMerchantOauthConfig());
  const query =
    "SELECT id, offer_id, item_issues FROM product_view WHERE aggregated_reporting_context_status = 'NOT_ELIGIBLE_OR_DISAPPROVED'";
  const ids = new Set<string>();
  let pageToken: string | undefined;
  do {
    const res = await fetch(`https://merchantapi.googleapis.com/reports/v1/accounts/${merchantId}/reports:search`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ query, pageSize: 1000, pageToken }),
    });
    const json = (await res.json()) as {
      results?: Array<{ productView?: { offerId?: string; itemIssues?: unknown } }>;
      nextPageToken?: string;
    };
    if (!res.ok) throw new Error(`Merchant report failed (HTTP ${res.status}): ${JSON.stringify(json).slice(0, 300)}`);
    for (const row of json.results ?? []) {
      const view = row.productView;
      if (!view || !/image_too_small/i.test(JSON.stringify(view.itemIssues ?? []))) continue;
      const id = productIdFromOfferId(view.offerId);
      if (id) ids.add(id);
    }
    pageToken = json.nextPageToken;
  } while (pageToken);
  return [...ids];
}
