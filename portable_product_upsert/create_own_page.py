#!/usr/bin/env python3
"""
Create the own page of a StockX product that shared the page of another one.
Usage: python3 create_own_page.py <stockx-slug>

Last line of the output is JSON: {"ok": true, "productId", "created"} or {"ok": false, "reason"}.
Never matches an existing page (that is how the products got mixed), and removes the page it
created when the sizes could not be added, for example at Shopify's daily limit.
"""
import json
import sys

import main as pipeline
from shopifyAPI_GQL import RateLimitException, delete_product, get_product_by_handle


def create_own_page(slug):
    if get_product_by_handle(slug):
        return {"ok": False, "reason": "address_taken"}
    data = pipeline.process_url(slug, 0) or {}
    if len(data) != 1:
        return {"ok": False, "reason": "no_data"}
    (title, info), = data.items()
    if not isinstance(info, dict):
        return {"ok": False, "reason": "no_data"}
    info["variants"] = pipeline.filter_variants(info.get("variants") or [], for_create=True)
    if not info["variants"]:
        return {"ok": False, "reason": "nothing_in_stock"}

    made = []
    create_product = pipeline.create_product

    def remember(product_info):
        product_id, option_id = create_product(product_info)
        if product_id:
            made.append(product_id)
        return product_id, option_id

    pipeline.create_product = remember
    reason = "create_failed"
    try:
        result = pipeline.create_product_enhanced(slug, title, info)
    except RateLimitException as e:
        result, reason = False, "limit"
        print(f"[LIMIT] {e}")
    finally:
        pipeline.create_product = create_product

    if isinstance(result, dict) and result.get("ok") and result.get("variants_created"):
        return {"ok": True, "productId": result["shopify_product_id"], "created": result["variants_created"]}
    for product_id in made:
        print(f"[CLEANUP] {product_id}: {delete_product(product_id)}")
    return {"ok": False, "reason": reason}


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("Usage: python3 create_own_page.py <stockx-slug>")
    outcome = create_own_page(sys.argv[1].strip())
    print(json.dumps(outcome))
    sys.exit(0 if outcome["ok"] else 1)
