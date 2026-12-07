# Ops wiring audit — VPS `/opt/resell` @ 89c33620 (2026-12-07 12:20 UTC)

Read-only (origin/main 89c33620, same SHA as VPS). All VPS commands were read-only; one dry trace of a cron wrapper ran with `curl` replaced by `echo` and logs redirected to `/tmp` (then removed). No secrets printed.

Host facts: 30 GB RAM (compose comments still say "15GB box"), 24 GB used + 4.6 GB swap, load ~3.5, disk 37 %, no MTA (all cron stdout/stderr is discarded).

---

## 1. docker-compose services / workers

Running: `web`, `sav-agent`, 12 `worker-*`, `sgtm-tagging`, `sgtm-preview` (profile `sgtm` is on via `COMPOSE_PROFILES`). Also on the box: `master-specs-snap-rebuild` (one-shot, 4.5 GB, running 8.5 h), `resell-test-web-test-1` (project `/opt/resell-test`, running since 2026-07-19, idle), `graphiti-neo4j-1` + `graphiti-graphiti-mcp-1` (`/opt/graphiti`; java is the top swap user, 860 MB swapped).

| Service | What it does today | Verdict |
|---|---|---|
| `web` | Next app + entrypoint side-loops (below) | 3.9 GB RSS; hosts **79 chrome processes = 5.3 GB RSS** from the warm daemon |
| `worker-partner-enrich` | claimJob poller for `partner-upload-enrich` | idle (1 log line/24 h), **1.0 GB RSS** |
| `worker-partner-csv-import` | claimJob poller for `partner-csv-import` | idle, 1.0 GB RSS, logs `calling claimJob...`/`returned: null` 3 200×/day |
| `worker-kickdb-enrich` | claimJob poller for `kickdb-enrich-missing` (KickDB era) | idle, **1.4 GB RSS**; KickDB is wound down (pckt live since 12-06) |
| `worker-stx-import-slugs` | claimJob poller for `stx-import-slugs-sync` | idle, 1.1 GB RSS |
| `worker-shopify-sold-check` | one run every 2 days | 1.0 GB resident between runs |
| `worker-shopify-stx-price-sync` | `stxShopifyKeepCurrentWorker` — **idles by design when `STX_DATA_SOURCE=pckt`** (`scripts/workers/stxShopifyKeepCurrentWorker.ts:412-415`) | 1.0 GB RSS, 11 log lines/24 h; dead weight |
| `worker-kickdb-buffer` | HTTP :3002 used by the Python consumer every 2 min | needed; binding: see §7 |
| `worker-ops-background` | hourly `stx-refresh` (pckt stale shard), snapshot rebuilds, image sync | 100 k log lines/day (see §4) |
| `worker-pckt-changes` | pckt change feed → DB, 6 h sweep | 110 k log lines/day; schedules a Galaxus push after *every* ingest |
| `worker-galaxus-feed` | full Galaxus exports | **back-to-back full `stock-price` exports all day**: 11 successful runs 04:05→12:06 UTC today, each ~1.74 M offer rows + 1.81 M stock rows, all `triggerSource: stx-refresh` |
| `worker-galaxus-edi` | EDI ORDP/CANP | fine |
| `worker-aubonne-stock` | Nike Aubonne | fine; logs "fresh until" every ~2 min (1 480 lines/day) |
| `sav-agent` | Cursor SDK agent, separate Node 22 image (`Dockerfile.sav`), rebuilt on every deploy | fine |
| `sgtm-*` | server-side GTM | running; `resell-sgtm-health.service` description still says "no-op while sGTM profile is disabled" (stale); tagging logs a Google usage beacon 3 230×/day |

### Entrypoint (`docker-entrypoint.sh`) — legacy loops in `web`
- **L24-34 Galaxus night buyer loop**: hard-coded `NIGHT_BUYER_UNTIL=2026-11-05`, `.data/night-buyer.on` absent, `night-buyer.log` last written 2026-11-10. Dead code → remove (severity: noise).
- **L15-22 StockX warm daemon** (`STOCKX_WARM_DAEMON` default `1`): log tail = `no token account=galaxus/default — sitting for VNC/CF`, i.e. two Chromes parked on a Cloudflare challenge. 79 chrome processes / 5.3 GB RSS in `web`; kernel OOM-killed `chrome` twice on 2026-12-06 05:43–05:48. **High**: cap/kill the warm daemon when no token is held for > N min, or run it in its own container with a memory limit.
- **L55-93 buyer heartbeat loop**: runs although `buyer.on` is absent (buyer halted 12-06 19:27). Harmless but pointless → gate on `buyer.on` existing at loop start, or move the check into the buyer (noise).
- **L95-110 promo scan every 30 min** (IMAP) even with the buyer off; `stockx-promo-scan.log` 3.5 MB. Low → run hourly/daily or only while `buyer.on`.
- `PLAYWRIGHT_ENABLE_REMOTE_DESKTOP` default `1` + `VNC_PASSWORD` default `1234` (`docker-compose.yml:13-14`). Bound to 127.0.0.1:6080 only, so low; still drop the default password.

### Dockerfile
- Three browsers baked in (Playwright chromium, Patchright chromium, Chrome channel) → one image shared by web + 12 workers; `docker system df`: images 51 GB (28 GB reclaimable), **build cache 30.9 GB reclaimable**. `scripts/vps-docker-gc.sh` exists but is **not scheduled anywhere** (medium → weekly cron).
- `pip install` of `portable_product_upsert/requirements.txt` into the Node image although the Python consumer runs from `/opt/shopify-automation/venv` on the host — only `scripts/sync-shopify-automation.sh` copies the files; the in-image Python deps are unused at runtime (low → remove layer, faster builds).

### Deploy behaviour (`scripts/vps-deploy-from-github.sh`, `.github/workflows/deploy-vps.yml`)
- Selective worker redeploy exists and the marker is present (`.git/deploy-workers-sha` = 89c33620). But `is_global_worker_input()` treats **any `scripts/*` change as global → "ALL"** (`vps-deploy-from-github.sh` ~L481-487). Most feature PRs touch `scripts/`, so in practice every merge still recreates every worker; today's 11:09–11:29 deploy recreated web + 10 of 12 workers. **Medium** → narrow the rule to `scripts/workers/*` + files in the closure.
- `worker-galaxus-feed` has `stop_grace_period: 30m`; a deploy can block up to 25-30 min draining, and with the feed now running non-stop (see §2) the drain window is hit on every deploy.
- `sav-agent` is rebuilt on every deploy ("Always rebuild").

---

## 2. Crons on the VPS (root crontab + systemd timers)

### Silent failures (verified)
| Sev | Where | Effect | Fix |
|---|---|---|---|
| **High** | `scripts/shopify-orders-paid-cron.sh` — git mode **100644**, VPS mode `-rw-r--r--`; crontab `2-57/5 * * * *` | cron execs a non-executable file → "Permission denied" → "No MTA installed, discarding output". 438 attempts/24 h, **never ran once**: `/opt/resell/logs/shopify-orders-paid-cron.log` does not exist. The 20-min "recent paid orders → convergence" path is dead; only the 15-min full convergence covers it | `chmod +x` + commit (`git update-index --chmod=+x`); add a CI check that `scripts/*-cron.sh` are 755 |
| **Medium** | `scripts/marketplace-price-queue-cron.sh` — same, mode 100644; `*/5` | never ran since 2026-07-27 (log mtime). Redundant anyway: `worker-galaxus-feed` drains the push queue every 30 s | delete the cron line and the script |
| **High** | `scripts/price-freshness-watchdog-cron.sh` `*/15` | watchdog itself fails every run since **2026-12-06 19:31** (Prisma `57014 statement timeout`, 166 occurrences, 56 runs) → no price-freshness / pckt-credits alert is evaluated, and nothing alerts that the watchdog is broken | raise the 90 s `SET LOCAL statement_timeout` or index the query (`scripts/price-freshness-watchdog.ts:77`); make the wrapper mail/ntfy when exit≠0 |
| **Critical (noise)** | `shopify-dashboard.service` (host systemd, `Restart=always`, `RestartSec=5`) | `fullurl_dashboard.py` does not exist → **438 003 restarts**, ~720 journal entries/hour, `/var/log/journal` = 4 GB | `systemctl disable --now shopify-dashboard.service`, `journalctl --vacuum-size=500M`, set `SystemMaxUse` |
| Medium | `resell-ads-explorer-reconcile.timer` every 2 h | fails every run since ~11-11 ("Offer metrics stop at 2026-11-11 (26d lag, limit 2d)"), 315 failures, no alert | fix the metric feed or disable the timer |
| Low | `python3 /opt/graphiti/cloud_sync.py` `*/15` | last log is a `TimeoutError` traceback | check or disable |

### Galaxus nightly flow vs continuous pushes
- `0 2 * * * galaxus-ops-cron.sh stock-price-flow` today ran **02:00 → 12:17 UTC** and ended `WARN: stock failed/timed out`, `ERROR: timed out waiting for successful scope=price after 3600s`. Meanwhile `GalaxusFeedRun` shows 11 successful `stock-price` runs (04:05→12:06) all triggered by `stx-refresh`: the worker is saturated by continuous full exports, so the cron's own `stock`/`price` scopes never get a slot. The data is being pushed, the cron is just redundant **and its failure raised no alert** (no `[GALAXUS][FEED][ALERT]` line in 24 h). **High**: either drop the nightly stock/price scopes (keep master-specs) or make the continuous push less eager.
- Root cause of the eagerness: both `worker-pckt-changes` and `worker-ops-background` log `galaxusFeedScheduled: true` on every per-product ingest (8 653 + 8 231×/24 h) → a 1.7 M-row export every 30-60 min. A full export per pckt wave (~2 h) or a fixed cadence would be enough. Medium.
- `0 4 * * * push-master-specs` → one-shot `master-specs-snap-rebuild` container: 8.5 h and counting at 4.5 GB (174 hydrate chunks, 2.55 M rows); the wrapper only waits `MASTER_WAIT_SEC=14400` (4 h). Medium: log the overrun / alert, or shard.
- The one-shot and `/opt/resell/logs/reprice-watchdog.sh` (Nov 11, host-only) are outside the compose project → invisible to `compose ps`.

### Overlapping / too frequent
| Sev | Entry | Finding | Change |
|---|---|---|---|
| Medium | `*/15 convergence-cron.sh` | each run takes 14–18 min (`wallMs` 820–1058 s): 31 starts / **19 flock SKIPs** today → effectively continuous; `changed ≈130 of 295` every run looks like flapping | run every 30 min, investigate why the same ~130 lines "change" each pass |
| Medium | `*/10 decathlon-orders-poll-cron.sh` | each run ~9.7 min (`wallMs` 577–590 s), `applied: 0, alreadyProcessed: 403, unresolved: 44` identical every run, Decathlon is paused | hourly, and stop re-processing the 44 unresolved lines |
| Medium | `*/30 location-mirror-cron.sh` | ~9 min/run; prints `[LOCATION-MIRROR] recovery failed This module cannot be imported from a Client Component module` on **every run (2 663×)** → the recovery step never runs (`scripts/run-location-mirror.ts:31`) | fix the server-only import |
| Medium | StockX cluster: `15 * awb-cron` (3 sequential calls, up to 900+700+780 s) + `*/30 awb-only` + `*/20 ops-alerts` + `50 * autolink-watch` | `awb-only` hit the shared flock **79× in 24 h** ("SKIP already running"); `ops-alerts` (different lock) runs concurrently with `awb-only` at :00; `refresh` (token remint) failed 11–23×/day every day since 12-01 (curl 28/52 timeouts), `ops-alerts` endpoint timed out 240 s for **17 consecutive runs 23:24→04:44** — none of this alerts | one wrapper every 30 min doing refresh → awb → opsAlerts in sequence, exit≠0 → ntfy |
| Low | `*/5 shopify-price-publish-cron.sh` | timeout 3000 s (50 min) on a 5-min cron; safe thanks to flock but the interval is meaningless | document or set interval = expected runtime |
| Low | nightly pile-up 02:00–05:00 UTC: galaxus flow 02:00, decathlon returns 02:10, price-verify 02:35 (concurrency 16, reserve 600), scrape 03:00, master-specs 04:00, scrape tus 04:00, scrape ven 05:00, plus the continuous feed | likely cause of the 23:24–04:44 API timeouts | stagger |
| Low | `15 * galaxus-ops-tick-cron.sh` | appends the full tick JSON (247 KB) every hour → `galaxus-ops-tick-cron.log` = **225 MB** | log a one-line summary |

### Dead / disabled-but-present entries
- Commented out but still in crontab: `process_deferred_creates.sh` (file **missing** on VPS), `stx-full`, `run_sse_sweeper.sh`, Decathlon `daily-catalog` / `physical-product-sync`, `awb --force-refresh`, `run-baby-walz-detached.sh`. Remove (noise).
- `/opt/express-reconcile.sh`, `/opt/soldes-reconcile.sh` (weekly) live **outside the repo** → hotfix-style, violates "VPS is deploy-only". Move into `scripts/` (low).
- `sse-listener-db.service` disabled but unit file + `/opt/sse-listener` (**792 MB**, `sse_db_listener.log` 757 MB, last event 11-28) remain; `sse-backfill.service` / `sse-bootstrap.service` still `enabled`. Remove (noise).
- Repo wrappers scheduled nowhere (dead or manual-only): `ads-spend-cron.sh`, `order-match-backfill-cron.sh`, `stockx-inbound-packages-cron.sh`, `decathlon-ops-cron.sh`, `run-exlibris-detached.sh`, `run-fantasywelt-detached.sh`, `run-baby-walz-detached.sh`, `run-reichelt-stock-sweep.sh`, `vps-docker-gc.sh`. Delete or document.
- `resell-lausanne.ch` translate crons (weekly/monthly): log dir untouched since 2026-09-13 → verify still wanted.

---

## 3. Alerts

Channels actually configured on the VPS (names only): `POSTMARK_SERVER_TOKEN`, `POSTMARK_FROM_EMAIL`, `NTFY_TOPIC`. **No `STOCKX_ALERT_EMAIL` / `GALAXUS_ALERT_EMAIL`** → every mail falls back to `POSTMARK_FROM_EMAIL` as recipient. **No Slack webhook** → `galaxus/ops/feedFailureAlert.ts` and `lib/stockxAuthAlert.ts` Slack paths are dead (email fallback only); `galaxus-ops-cron.sh` "feed worker DOWN" Slack alert can never fire.

Alert kinds (`lib/stockxOpsAlerts.ts`): CANCELLED, REFUNDED, DELAYED, SLOW_ETA (> `STOCKX_SLOW_ETA_BUSINESS_DAYS`=5), NOT_PURCHASED, UNLINKED, MISSING_AWB (48 h–30 d). Dedup per (scope, type, refKey) in `StockxOrderAlert`; one email per run that finds new alerts.

Fires too much
- ops-alerts mails: 598 total; **17 / 21 / 7 / 12 / 4 per day** on 12-03→12-07; last 24 h byType = MISSING_AWB 22, UNLINKED 3, NOT_PURCHASED 3, CANCELLED 2, DELAYED 1 (SLOW_ETA 0). MISSING_AWB dominates → batch into the daily recap, or raise the 48 h floor (medium).
- ntfy: used only by buyer modules (card/stuck/SLA/unrebuyable) + entrypoint heartbeat; all quiet since the buyer is halted. Fine.

Important failures with **no alert** (all verified in logs today)
1. Watchdog crashing every run since 12-06 (above).
2. `stock-price-flow` cron timing out after 10 h.
3. `stockx-ops-alerts` endpoint 240 s timeouts ×17 in a row; AWB `refresh` failing ~18×/day for a week.
4. Cron wrappers that cannot start (mode 644) — no MTA, nothing anywhere.
5. `master-specs` rebuild overrunning its 4 h budget.
6. `resell-ads-explorer-reconcile` failing for 26 days; `shopify-dashboard` crash loop.
7. `web` StockX transport: `[STOCKX] proxy transport failed → direct` 133×/24 h, `[PROXY] Auth error: "exp" claim timestamp check failed` 28× (lemonclub credential expired → silently falling back to the VPS IP), `Failed to fetch from Subgraph 'order'… Unauthorized` 159×.
8. Deploy-killed feed runs (`cache drift — full reload` after recreate).
Recommendation: one tiny "cron exit≠0 → ntfy (dedupe 6 h)" wrapper used by every crontab line, plus a daily digest of `GalaxusFeedRun.success=false`, watchdog state, and proxy-auth failures.

---

## 4. Logs

Biggest / fastest-growing
- `docker compose logs --since 24h`: **worker-pckt-changes 110 502 lines, worker-ops-background 100 533** — 95 % is the multi-line `console.info("[galaxus][ingest:stx-raw-payload] done", {...})` at `galaxus/jobs/stxSync.ts:603`, emitted **per product** (8 653 + 8 231 objects × 11 lines). Fix: log once per batch (high-noise).
- web: 9 072 lines; sold-check 8 679 (a 20-key reasons object dumped 226×); partner-csv-import 3 214 (`calling claimJob...`); sgtm beacon 3 230; aubonne 1 480.
- Docker: no `/etc/docker/daemon.json` → `json-file` **without size limits** for every service except sgtm (`docker-compose.yml:288-292`, `310-313`). Current files are small only because everything was recreated an hour ago. Add `log-opts max-size/max-file` globally.
- Host files, **no logrotate rule** for `/var/log/resell`, `/opt/resell/logs`, `/opt/resell/*.log`, `/opt/sse-listener` (only `/etc/logrotate.d/shopify-automation` exists):
  - `/var/log/resell/galaxus-ops-tick-cron.log` 225 MB (hourly 247 KB JSON)
  - `/opt/resell/logs/location-mirror.log` 94 MB (`kickdb.image.no_compliant` + the recovery error every run)
  - `/opt/resell/.data/stockx-buyer.log` 17.6 MB, `night-buyer.log` 6 MB (dead)
  - `/opt/sse-listener/sse_db_listener.log` 757 MB (dead)
  - `/opt/shopify-automation/logs.jsonl` **862 MB** (not matched by `*.log` rotation), `.shopify_catalog_cache.json` 285 MB, `sse_consumer.log` 171 MB/day of `[DEBUG PRICE]`/`[DEBUG STOCKX]` lines (rotated, but 500 MB cap × 7)
  - `/var/log/journal` 4 GB (shopify-dashboard loop), `/var/log/syslog.1` 311 MB
- `.data` (8 GB): two Chromium profiles with ~1.7 GB cache each (`stockx-profile*/Default/Cache`), `galaxus-master-specs-snap` 1.7 GB, `stockx-buying-cache` 1 GB, `partner-upload-queue/*.csv` 139 MB (processed?), ~80 ad-hoc `.ts/.png/.log/.json` debugging files in `.data/` root (`find-7534.ts`, `galaxus-dd-*.png`, `_buy_7596.log`, …). Clean.
- Crash loops: only `shopify-dashboard.service` (host). No container restarts (`RestartCount=0` everywhere); chrome OOM kills on 12-06 inside `web`.

---

## 5. Env sprawl (risky items only)

940 distinct names are read in the repo (`process.env.*` + sh/py/yml); ~300 are set in `/opt/resell/.env`.

Set on the VPS but read nowhere in the repo (safe to delete, names only): `ACCOUNT_API_TOKEN ADS_EXPLORER_PAUSE_NEW_BATCHES APP_TIMEZONE DECATHLON_MARGIN_ON_BUY DECATHLON_MARGIN_RULE_ADD_PP EXLIBRIS_DELAY EXLIBRIS_FLUSH_EVERY EXLIBRIS_IMPORT_INTERVAL_SEC EXLIBRIS_LIMIT FAQ_URL GALAXUS_FEED_LEGACY_SUPPLIER_ID_FILTER GALAXUS_SUPPLIER_TRM_ENABLED GOOGLE_ADS_API_VERSION GOOGLE_ADS_CUSTOMER_ID GOOGLE_ADS_DEVELOPER_TOKEN GOOGLE_ADS_LOGIN_CUSTOMER_ID HEALTH_PUBLIC_BASE_URL HEALTH_TOKEN_ENCRYPTION_KEY NEXT_PUBLIC_SUPABASE_ANON_KEY NEXT_PUBLIC_SUPABASE_URL PARTNER_ACCESS_{FLO,GET,NER,OLU,SCL,THE,XNT} PARTNER_NAME_{FLO,GET,NER,OLU,SCL,THE,XNT} PRICEAPI_BASE PRICEAPI_TOKEN RESOLVER_MERGE_PHYSICAL SCRAPER_BAE_CONCURRENCY SCRAPER_BAE_REQUEST_DELAY_MS SCRAPER_HHV_DISCOVERY STOCKX_GALAXUS_PASSWORD SUPABASE_REGION SWISS_POST_{COLOR_PRINT_REQUIRED,CUSTOMER_SYSTEM,DEBTOR_NUMBER,DEFAULT_WEIGHT,SENDING_ID} TRACKING_GOOGLE_ADS_SECONDARY_{APPROVED_AT,ENABLED} WHOOP_CLIENT_ID WHOOP_CLIENT_SECRET WHOOP_REDIRECT_URI` — plus two **typos**: `PATNER_NAME_NER`, `SWSS_POST_TRACKING_SCOPE`. (GOOGLE_ADS_* may be read dynamically by `adsanalytics/` — verify before deleting those four.)

Surprising defaults worth pinning explicitly
| Sev | Knob | Default | Why it matters |
|---|---|---|---|
| High | `STOCKX_WARM_DAEMON` (`docker-compose.yml:16`, entrypoint L17) | `1` | spawns 2 persistent Chromes in `web` (5.3 GB today, OOM on 12-06) |
| Medium | `PCKT_STALE_REFRESH_HOURS` (`galaxus/jobs/stxSync.ts:911`) = 20 vs `PCKT_SWEEP_MAX_AGE_HOURS` = 6 / `PCKT_SWEEP_EVERY_HOURS` = 6 (`pcktChangesWorker.ts:39-41`) | unset on VPS | the 6 h sweep always wins, so the hourly `ops-stx-refresh` job mostly finds nothing but still schedules a full Galaxus export (`galaxusFeedScheduled: true`) |
| Medium | `STX_REFRESH_PRODUCT_BATCH` = 8000 / `STX_REFRESH_CONCURRENCY` = 4 (`docker-compose.yml:200-201`) | KickDB-era sizing | drives pckt credit spend when the shard does find work |
| Medium | `SHOPIFY_ALLOW_PARALLEL=1` is injected by two crons (publish every 5 min, verify 2×/day conc. 16) | — | bypasses the single-writer guard; both can overlap the Python consumer |
| Low | `STOCKX_ALERT_EMAIL` / `GALAXUS_ALERT_EMAIL` | unset → `POSTMARK_FROM_EMAIL` | alerts go to the sender mailbox |
| Low | `STOCKX_SLOW_ETA_BUSINESS_DAYS` | 5 | memory note says raise to 7 if noisy (0 hits today → fine) |
| Low | `SHOPIFY_CATALOG_DRY_RUN`, `SHOPIFY_RESTOCK_DRY_RUN` | `"1"` (dry) | safe, but a "live" call silently does nothing unless set to `0` |
| Low | `VNC_PASSWORD` | `1234` | localhost-only, still a default password |
| Low | `GALAXUS_FEED_WORKER_ORIGIN`, `GALAXUS_OPS_BASE_URL`, `STOCKX_AWB_BASE_URL`, `SCRAPER_BASE_URL`… | 6 different names for `http://127.0.0.1:3000` | consolidate |

---

## 6. Python side (`portable_product_upsert/` ⇄ `/opt/shopify-automation`)

- Deployed copy is in sync with the repo (`sync-shopify-automation.sh --dry-run` → `unchanged`), venv on the host.
- Still running: `run_sse_consumer.sh` every 2 min (`main_from_db.py --db-api :3002`, up to 15 batches × 100) — 1 095 cron starts/24 h, `[SUCCESS] Variants updated successfully!` 9 307×/24 h. With `SHOPIFY_PRICE_OWNER` defaulting to `ts` (`main.py:123-124`) Python writes stock / cost / barcodes / new sizes / images; TS `reprice-shopify-fast.ts` owns prices. Split is coherent; the remaining duplication is the Shopify stock-zeroing path (noted as to-do in the pckt migration memory).
- `run_sse_create_queue.sh`: monthly (`20 3 1 * *`), paused per budget decision — fine.
- `run_sse_sweeper.sh`: disabled 12-06 (replaced by `worker-pckt-changes`) — remove file + cron comment.
- `process_deferred_creates.sh`: referenced (commented) but **missing** on disk.
- `fullurl_dashboard.py`: missing → the 438 k-restart crash loop (§2).
- Noise: `[DEBUG PRICE]`/`[DEBUG STOCKX]` lines = ~180 k/24 h (171 MB/day); `logs.jsonl` 862 MB unrotated; `errors_url.txt` 530 KB; `bootstrap_progress.json` 11 MB; 19 `.deploy-backup/` snapshots.
- Legacy units still `enabled`: `sse-backfill.service`, `sse-bootstrap.service` (one-shots), `sse-listener-db.service` (disabled). KickDB SSE is dead since 11-28 → archive `/opt/sse-listener`.

---

## 7. Security side-findings

Two network-exposure findings were handed to the owner directly (not written here): the
container port bindings in `docker-compose.yml` (`web`, `worker-kickdb-buffer`) should be
loopback-only behind nginx, and the host firewall / brute-force protection should be enabled.

---

## Prioritised top 10

1. **chmod +x `scripts/shopify-orders-paid-cron.sh` (and `marketplace-price-queue-cron.sh`, or delete it)** — the 5-min paid-orders convergence has never run; add a CI mode check. (High, 5 min)
2. **Fix the price-freshness watchdog** (statement timeout since 12-06) and make every cron wrapper push ntfy on exit≠0 — today nothing tells you when crons, the AWB refresh, the ops-alerts endpoint or the nightly Galaxus flow fail. (High)
3. **Stop the continuous Galaxus full exports**: debounce `galaxusFeedScheduled` to one push per pckt wave/2 h, then drop the redundant nightly `stock`/`price` cron scopes (keep master-specs). Also shortens every deploy (30 m drain). (High)
4. **Network exposure** (see §7, details given to the owner). (High, security)
5. **Tame the warm StockX Chromes in `web`** (5.3 GB, OOM 12-06): memory-limit or auto-stop when no token is held. (High)
6. **Disable `shopify-dashboard.service`**, vacuum the journal, remove `/opt/sse-listener`, `sse-*` units, `resell-test` and `graphiti` if unused — ~6 GB of logs and 438 k restarts of noise. (Critical-noise, 10 min)
7. **Collapse idle workers**: one generic claimJob worker for partner-enrich / partner-csv-import / kickdb-enrich / stx-import-slugs; remove `worker-shopify-stx-price-sync` while `STX_DATA_SOURCE=pckt`; make `shopify-sold-check` a `compose run --rm` cron. Frees ~6 GB RSS and 4.6 GB swap. (Medium)
8. **Log hygiene**: batch-level log instead of per-product in `galaxus/jobs/stxSync.ts:603` (-200 k lines/day); docker `log-opts` default; logrotate for `/var/log/resell` + `/opt/resell/logs`; one-line tick summary; drop Python `[DEBUG …]`; schedule `vps-docker-gc.sh` (59 GB reclaimable). (Medium)
9. **Right-size cron cadence**: convergence 30 min (and investigate the ~130 "changed" per run), Decathlon poll hourly (paused channel, 44 stuck lines), fix the location-mirror server-only import, merge the four StockX AWB/ops crons into one 30-min sequence. (Medium)
10. **Clean dead wiring**: night-buyer loop + heartbeat loop in `docker-entrypoint.sh`, commented crontab lines, unscheduled `*-cron.sh` wrappers, `/opt/*-reconcile.sh` into the repo, `.data/` debugging litter, typo env keys, `scripts/*` global-input rule in the deploy script → `scripts/workers/*`. (Low/noise)
