# Legacy — KicksDB (api.kicks.dev)

Kept for the fallback `STX_DATA_SOURCE != pckt` and for reference. KicksDB closed
sign-ups in October 2026; its SSE stream (`sse.kicks.dev`, topic `price:stockx:ch`)
stopped delivering events to us on 2026-11-28 (`auth-error: Invalid credentials` on an
HTTP 200). The REST API still answers. pckt.sh (same team) replaces both: see
[`pckt/README.md`](../../pckt/README.md).

- `kicksDevClient.ts` — direct REST client (`legacyFetchStockxProductByIdOrSlugRaw`,
  `legacySearchStockxProducts`). Only `galaxus/kickdb/client.ts` may import it.
- `sse-listener/` — the VPS systemd service that consumed the SSE stream and wrote
  prices to the DB (`/opt/sse-listener`). Disable it once `worker-pckt-changes` runs:
  `systemctl disable --now sse-listener-db` and drop the `run_sse_sweeper.sh` cron.

Do not add new code here.
