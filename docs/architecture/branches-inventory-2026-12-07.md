# Inventaire des branches distantes — 2026-12-07

Lecture seule. Généré depuis `origin` (651 branches distantes, 478 non fusionnées par ancêtre). Rien n'a été supprimé.

| Catégorie | Nombre | Sens |
|---|---|---|
| Squash-mergées (PR MERGED) | 387 | Le code est dans `main` sous un autre SHA. Suppression sûre après accord. |
| PR ouverte | 41 | À trier : merger, rebaser ou fermer (voir `ARCHITECTURE-CIBLE.md` §4). |
| PR fermée sans merge | 8 | Travail abandonné ou remplacé. Décision au cas par cas. |
| Aucune PR | 42 | Peut contenir du travail unique. Tableau ci-dessous. |

## Aucune PR (42)

| Commits d'avance | Dernier commit | Sujet | Branche |
|---|---|---|---|
| 17 | 2026-09-28 | wip(fulfillment): direct open units, scan inbound guards, sftp/instrumentation tweaks | `backup/fulfillment-matching-pre-rebase` |
| 1 | 2026-11-27 | chore: credit note script for Galaxus 205725688 (lost parcel) | `chore/credit-note-205725688` |
| 1 | 2026-09-18 | chore(ci): drop redundant docker ps --all | `chore/docker-ps-aq-cleanup` |
| 1 | 2026-09-02 | feat(scraper): add Venova.ch Shopware 5 adapter with CHF ship floor | `cursor/uncommon-shop-tus-scraper` |
| 1 | 2026-11-27 | docs(jarvis): recherche commerces sans site web region Lausanne (etape 1) | `docs/commerces-sans-site-lausanne` |
| 4 | 2026-11-24 | docs: reconcile extraction branch history | `docs/jarvis-context-extract` |
| 1 | 2026-11-27 | docs(mockup): BİLOO Barber Shop static showcase page (demo, not deployed) | `docs/mockup-biloo-barber-shop` |
| 5 | 2026-12-07 | docs(ops-console): correct purchase facts, Shopify unbought counts, drop banner | `docs/ops-console-spec` |
| 1 | 2026-11-27 | Add web design tooling and outreach research note | `docs/outils-sites-outreach-commerces-locaux` |
| 9 | 2026-12-07 | docs(ops): expand UGG supplier order to 52 pairs | `docs/warehouse-catchup-runbook` |
| 51 | 2026-11-14 | audit: 2025 comparison, all campaign split lists | `feat/audit-shopify-reset` |
| 8 | 2026-11-10 | fix(barcodes): align cache skip join with normalizeStyleCode | `feat/barcodes-gg-fill` |
| 1 | 2026-11-19 | bfcm: AMP for Email size picker endpoint + AMP email part (draft) | `feat/bfcm-amp-size` |
| 17 | 2026-09-17 | fix(swiss-post): keep street,N and skip door-code address2 | `feat/big-wip-sync-20260915-105622` |
| 2 | 2026-11-25 | feat(jarvis): galaxus-buy pay path (mock-tested, gated by limits), README | `feat/galaxus-buy-cli` |
| 1 | 2026-11-05 | fix(galaxus): drop Ex Libris from the feed | `feat/galaxus-disable-exl` |
| 8 | 2026-11-28 | docs(jarvis): document local audio transcript, refresh blakeestephens run with transcripts | `feat/jarvis-audio-transcript` |
| 5 | 2026-11-28 | docs(jarvis): document insta-account, add real blakeestephens run output | `feat/jarvis-insta-account` |
| 3 | 2026-11-27 | docs(jarvis): document insta-reel and subject-research, add test fiche from real page runs | `feat/jarvis-insta-reel-subject-research` |
| 6 | 2026-11-27 | docs(jarvis): document youtube tools, add test fiche from real runs | `feat/jarvis-youtube-video-kb` |
| 22 | 2026-10-26 | fix(returns): rewrite exchange payment success copy + contact mailto | `feat/returns-customer-exchange` |
| 1 | 2026-09-19 | feat(scan): print-station wizard, QZ auto-print, browser PDF fallback | `feat/scan-print-station-wizard` |
| 3 | 2026-10-27 | fix(stockx): prebuy per-order timeout (fail-closed) + skip galaxus remint | `feat/stockx-autobuy-month-driver` |
| 1 | 2026-09-09 | fix(galaxus): partial direct delivery ship + GTIN qty prompt | `feat/stx-feed-gate` |
| 5 | 2026-12-02 | docs(jarvis): rebuild Toppreise watcher | `feat/veille-prix-ps5` |
| 2 | 2026-04-19 | Merge main into fix-match-reasons | `fix-match-reasons` |
| 2 | 2026-09-17 | fix(galaxus): repair cap-broken STX stocks; recheck REI dimensions | `fix/galaxus-delivery-feed-integrity` |
| 2 | 2026-10-05 | fix(goat): detect login via users/me API instead of orders URL | `fix/goat-login-system-chrome-cdp` |
| 1 | 2026-09-28 | wip(kicksdb): hero webp, small gallery cleanup, backfill loop scripts | `fix/kicksdb-webp-alt-delete-small` |
| 1 | 2026-09-17 | fix(pricing): enforce HALF CPA formula; retire FULL adidas bake | `fix/pricing-display-and-half-formula` |
| 1 | 2026-11-25 | fix(sav): sav-mail default folder works with French Gmail | `fix/sav-mail-folder` |
| 1 | 2026-09-26 | fix(tus): stop DE/EN ProductGroup GTIN cross-link | `fix/tus-gtin-lang-mismatch` |
| 1 | 2026-08-22 | fix(jmoney): stop phase4 from stomping Money Kickz price locks. | `perf-rollout-main` |
| 18 | 2026-09-17 | fix(scan): pin AWB line + refuse multi-pair whole-order ship | `restore/sync-truth-20260917` |
| 10 | 2026-08-21 | Use fast Galaxus order detail mode across remaining UI callers. | `sse-feed-correction` |
| 1 | 2026-09-28 | wip(pricing): contribution corridor price | `wip/contribution-corridor-price` |
| 1 | 2026-09-28 | wip(fulfillment): direct open units, scan inbound guards, sftp/instrumentation tweaks | `wip/fulfill-direct-open-units` |
| 2 | 2026-09-28 | wip(scan): Shopify unmatched AWB discovery + scan backfill | `wip/scan-awb-shopify-unmatched` |
| 1 | 2026-09-17 | wip(second-mac): salvage local WIP before GitHub truth sync | `wip/second-mac-20260917` |
| 1 | 2026-09-28 | wip: tmp stock offer keys script | `wip/stock-offer-keys-script` |
| 1 | 2026-10-08 | wip(stx): optional HISTORICAL buying fetch + env page limits for unlinked report | `wip/stx-historical-backfill` |
| 43 | 2026-12-04 | WIP snapshot warehouse lot1 (2026-12-04): sauvegarde temporaire, non mergée | `wip/warehouse-lot1-snapshot-2026-12-04` |

## PR fermées sans merge (8)

| Commits d'avance | Dernier commit | Sujet | Branche |
|---|---|---|---|
| 3 | 2026-10-20 | fix(tracking): wrap GTM block in IIFE for Shopify pixel editor | `feat/g3-pixel-gtm` |
| 35 | 2026-09-13 | fix(galaxus): enforce causal StockX purchase date links | `feat/galaxus-master-specs-snapshot` |
| 1 | 2026-10-14 | feat(tracking): self-hosted server-side GTM infra, OFF by default | `feat/sgtm-vps` |
| 2 | 2026-11-23 | fix(tv): compact countdown card | `feat/tv-last-order-countdown` |
| 4 | 2026-11-11 | fix(stx): promote pending GTIN mappings in small batches | `fix/pending-gtin-batches` |
| 1 | 2026-09-28 | fix(post-sale): converge + refresh sales without GTIN | `fix/post-sale-converge-without-gtin` |
| 1 | 2026-12-05 | perf(pricing): send Shopify requests in parallel during the verify pass | `fix/price-verify-parallel` |
| 2 | 2026-09-28 | wip(venova): page shipping quote + pricing updates | `supplier-pre-enforce-closeout` |

## Squash-mergées (387) — candidates à la suppression

<details><summary>Liste complète</summary>

- `chore/galaxus-monday-rollback-weekend`
- `chore/galaxus-stock-build-timing`
- `chore/remove-fast-reprice-worker`
- `chore/remove-stx-price-sync-worker`
- `chore/verify-nike`
- `ci/build-image-ghcr`
- `cursor/tv-margin-no-fallback-bc94`
- `decathlon-expedited-instock-margin`
- `docs/cloud-memory-sync`
- `docs/memory-all-agents`
- `docs/memory-hook-throttle`
- `docs/memory-rule-top`
- `docs/shared-memory-protocol`
- `docs/stockx-self-login-recipe`
- `docs/stockx-self-login-rule`
- `feat/ads-exclude-dead-models`
- `feat/ads-exclude-price-cap-3k`
- `feat/ads-secondary-enhanced-conversions`
- `feat/alert-unlinked-shopify-orders`
- `feat/alert-unlinked-stockx-orders`
- `feat/autolink-cancelled-lines`
- `feat/autolink-medium-ops-email`
- `feat/bfcm-2026-v3`
- `feat/buyer-faster-pass`
- `feat/buyer-galaxus-prebuy-dedupe`
- `feat/buyer-line-override`
- `feat/buyer-pckt-live-precheck`
- `feat/bwz-parcel-description-fallback`
- `feat/cancel-rebuy-sweep`
- `feat/charizard-forced-slug`
- `feat/crocs-mcqueen-stockx`
- `feat/db-retention-and-index-cleanup`
- `feat/deploy-hardening`
- `feat/essential-hoodie-no-express`
- `feat/essentials-galaxus-69-lock`
- `feat/express-daily-buy-proxy-allowlist`
- `feat/express-shipped-only-shopify-owner`
- `feat/fixed-cost-beanies-nike-tech-tees`
- `feat/fixed-price-arctic-silk-rune`
- `feat/fixed-price-eden-beanie-nike-tech`
- `feat/fixed-price-no-48h-collection`
- `feat/funnel-panel-cta`
- `feat/g4-secondary-and-reports`
- `feat/galaxus-48h-route-allowlist`
- `feat/galaxus-all-lines-stockx`
- `feat/galaxus-assortment-exceptions-ledger`
- `feat/galaxus-block-stx-boxer-xxl`
- `feat/galaxus-buy-order-recover`
- `feat/galaxus-ch-48h-warehouse`
- `feat/galaxus-dd-search-respects-tab`
- `feat/galaxus-delay-days`
- `feat/galaxus-delist-console`
- `feat/galaxus-delist-lego-temp`
- `feat/galaxus-delist-pocket-knife`
- `feat/galaxus-delist-toys-misc`
- `feat/galaxus-delist-wel`
- `feat/galaxus-disable-suppliers`
- `feat/galaxus-export-io-slim`
- `feat/galaxus-express-buy-lane`
- `feat/galaxus-feed-bind-chunk`
- `feat/galaxus-feed-serialize-exports`
- `feat/galaxus-jobrun-retention`
- `feat/galaxus-lego-cap-1000`
- `feat/galaxus-lego-no-cap`
- `feat/galaxus-lego-relist`
- `feat/galaxus-loss-50`
- `feat/galaxus-ner-classification`
- `feat/galaxus-night-buyer`
- `feat/galaxus-price-route-id`
- `feat/galaxus-shipment-scan-guard`
- `feat/galaxus-skip-unchanged-upload`
- `feat/galaxus-sm-product-type-delist`
- `feat/galaxus-sweep-perf`
- `feat/galaxus-warehouse-address-bulach`
- `feat/galaxus-wel-dragon-shield-bypass`
- `feat/galaxus-wel-dragon-shield-hobby`
- `feat/galaxus-wrong-delivery-invo-direct`
- `feat/galaxus-wrong-delivery-invoice-force`
- `feat/google-ads-inventory-sync`
- `feat/graphiti-import-script`
- `feat/graphiti-memory`
- `feat/jarvis-context`
- `feat/lego-klimt-relist`
- `feat/lowmel-flat-229`
- `feat/never-buy-ih1798-warehouse-priority`
- `feat/never-buy-stockx-varsity-backpack`
- `feat/night-buyer-size-grid`
- `feat/ntfy-alerts`
- `feat/partner-import-speed-stale-alert`
- `feat/pckt-dedupe-refresh`
- `feat/pckt-migration`
- `feat/price-pipeline`
- `feat/pricing-aug19-smooth`
- `feat/pricing-db-health`
- `feat/pricing-revert-aug19`
- `feat/print-station-profiles`
- `feat/reprice-fast-batched`
- `feat/reprice-sharding`
- `feat/reprice-shopify-cls-stock-concurrency`
- `feat/reprice-turbo-express`
- `feat/restock-product-from-url`
- `feat/run-buy-plan-file`
- `feat/sav-agent`
- `feat/sav-rules-cancel`
- `feat/sav-sessions-prompt`
- `feat/scan-multi-product-fulfill`
- `feat/scan-restock-48h-category`
- `feat/scan-warehouse-boxes`
- `feat/sgtm-autoheal`
- `feat/sgtm-g2-g3-prep`
- `feat/shopify-express-daily-buy`
- `feat/shopify-express-premium-dual-lane`
- `feat/shopify-fast-reprice-worker`
- `feat/shopify-lane-sla`
- `feat/shopify-price-15chf-per-pair`
- `feat/shopify-pricing-ads-per-order`
- `feat/shopify-pricing-sep19-real-stx`
- `feat/shopify-stockx-cron-autolink`
- `feat/snapshot-patch-no-delete-guard`
- `feat/soldes-buynow-apres-frais`
- `feat/soldes-clear-on-reprice`
- `feat/station-test-label-swisspost`
- `feat/stockx-apparel-letter-deeplink`
- `feat/stockx-apparel-letter-size`
- `feat/stockx-autobuy-exclude-brands`
- `feat/stockx-autolink-cron-split`
- `feat/stockx-awb-cron-heal`
- `feat/stockx-bandwidth-guard`
- `feat/stockx-buy-single-order`
- `feat/stockx-buy-tool`
- `feat/stockx-chf-display`
- `feat/stockx-eta-slow-alert`
- `feat/stockx-express-botfail`
- `feat/stockx-express-expedited-lane`
- `feat/stockx-fast-flow`
- `feat/stockx-imap-promo-codes`
- `feat/stockx-lane-upgrade-faster`
- `feat/stockx-link-order-script`
- `feat/stockx-login-per-account`
- `feat/stockx-login-residential-proxy`
- `feat/stockx-loss-tolerance`
- `feat/stockx-oos-report-express-priority`
- `feat/stockx-ops-alerts`
- `feat/stockx-ops-alerts-tune`
- `feat/stockx-prebuy-dedupe`
- `feat/stockx-prebuy-skip-gmail`
- `feat/stockx-precheck-buy-engine`
- `feat/stockx-precheck-feed-heartbeat`
- `feat/stockx-proxy-remint`
- `feat/stockx-refund-rebuy-cap`
- `feat/stockx-shopify-on-galaxus`
- `feat/stockx-single-xpress-standard`
- `feat/stockx-single-xpress-subtotal`
- `feat/stockx-stealth-patchright`
- `feat/stx-keep-current-5d`
- `feat/stx-keep-current-no-wrap`
- `feat/stx-keep-current-throughput`
- `feat/stx-snapshot-reconcile`
- `feat/tracking-g1-ops`
- `feat/tracking-g4-ops`
- `feat/tracking-weekly-and-cutover`
- `feat/tv-ads-spend`
- `feat/tv-dashboard`
- `feat/tv-estimated-margin`
- `feat/tv-fallback-buy-price`
- `feat/tv-live-buy-prices`
- `feat/tv-no-barcode-kickdb`
- `feat/tv-warehouse-full-margin`
- `feat/ugg-buy-rules`
- `feat/ugg-platform-gtin`
- `feat/warehouse-buynow-half`
- `feat/warehouse-shipment-scan`
- `fix/ajax-collection-pixel`
- `fix/autolink-no-time-threshold-on-updates`
- `fix/awb-sync-budget-split`
- `fix/awb-sync-hang-timeout`
- `fix/backfill-stock-changed-chunked`
- `fix/bixolon-preset-explicit-size`
- `fix/bussigny-prefixed-location-name`
- `fix/buy-size-grid`
- `fix/buy-size-grid-eu-token`
- `fix/buy-size-grid-verify`
- `fix/buyer-env-file`
- `fix/buyer-queue-window`
- `fix/bwz-existing-stock-type`
- `fix/bwz-qty-rei-ship`
- `fix/bwz-scrape-exit`
- `fix/cancel-sweep-opt-in`
- `fix/decathlon-scan-delivered`
- `fix/deploy-sav-agent`
- `fix/direct-delivery-load-backlog`
- `fix/docker-gc-keep-storage`
- `fix/drift-and-backfill-timeouts`
- `fix/drift-two-step`
- `fix/env-example-funnel-pixel-path`
- `fix/express-cart-transform-ensure`
- `fix/express-lane-price-freshness`
- `fix/fast-reprice-live-compare`
- `fix/fr-product-copy-guard`
- `fix/galaxus-accessory-figure-football-categories`
- `fix/galaxus-block-plush-toys`
- `fix/galaxus-bussigny-warehouse-id`
- `fix/galaxus-buy-candidates-scan-window`
- `fix/galaxus-buy-prisma-null`
- `fix/galaxus-cancel-ops-alert`
- `fix/galaxus-cap-sell-based`
- `fix/galaxus-category-refine-v2`
- `fix/galaxus-category-toys`
- `fix/galaxus-cron-copy-headers`
- `fix/galaxus-cron-master-clean`
- `fix/galaxus-db-buy-display`
- `fix/galaxus-disable-exl`
- `fix/galaxus-drop-false-48h-badge`
- `fix/galaxus-drop-half-franc-round`
- `fix/galaxus-fast-skip`
- `fix/galaxus-feed-worker-deploy-ledger`
- `fix/galaxus-feed-worker-must-run`
- `fix/galaxus-final-loss-guard`
- `fix/galaxus-gtin-single-winner`
- `fix/galaxus-hard-buy-url`
- `fix/galaxus-hoodie-refine`
- `fix/galaxus-hoodie-running-category`
- `fix/galaxus-keep-price-file`
- `fix/galaxus-loss-10-cap-400`
- `fix/galaxus-master-cron-durable`
- `fix/galaxus-master-feed-perf`
- `fix/galaxus-master-snap-chunk`
- `fix/galaxus-master-snap-copy-push`
- `fix/galaxus-master-snap-stream`
- `fix/galaxus-master-snap-stream-perf`
- `fix/galaxus-master-snapshot-guard`
- `fix/galaxus-master-specs-skip-threshold`
- `fix/galaxus-night-direct-first`
- `fix/galaxus-proxy-gate-warmup`
- `fix/galaxus-reprice-stale-offer`
- `fix/galaxus-route-id-on-assortment`
- `fix/galaxus-slug-by-title`
- `fix/galaxus-sse-stx-feed-price-push`
- `fix/galaxus-stale-stock-cutoff`
- `fix/galaxus-stock-offer-size`
- `fix/galaxus-stock-offer-snapshot-oom`
- `fix/galaxus-trim-unpushed-stock`
- `fix/galaxus-ugg-winter-price-bump`
- `fix/galaxus-underpriced-delist`
- `fix/galaxus-warm-buy-url`
- `fix/hanes-socks-fixed-19`
- `fix/in-stock-drop-fulfilled`
- `fix/kickdb-skinny-stock-to-shopify`
- `fix/kickdb-variant-gtin-index`
- `fix/landing-48h-physical-collection`
- `fix/lane-fallback-standard`
- `fix/line-attempt-cap`
- `fix/location-mirror-no-zero-on-empty-bulk`
- `fix/lowmel-sand-38-39`
- `fix/master-specs-stale-alert`
- `fix/master-specs-sweep-timeout`
- `fix/ner-apparel-filter`
- `fix/ner-apparel-price-outlier`
- `fix/night-buyer-autoheal`
- `fix/night-buyer-lane-label`
- `fix/night-buyer-until`
- `fix/night-halt-heal-no-inflight`
- `fix/ops-alert-stx-historical-cancels`
- `fix/order-match-backfill-gid`
- `fix/partner-delist-sends-zero`
- `fix/partner-mapping-fk-join`
- `fix/partner-mixed-direct-delivery`
- `fix/partner-sync-latest-upload`
- `fix/payment-declined-halt`
- `fix/pckt-feed-flush-publisher-order`
- `fix/pending-gtin-batches-v2`
- `fix/pixel-admin-subscribe-literals`
- `fix/pixel-ternary-format`
- `fix/post-click-diagnostics`
- `fix/presto-false-paid`
- `fix/price-sync-idempotency`
- `fix/protect-snap-rebuild-from-deploy`
- `fix/python-sell-price-aug19`
- `fix/refunded-shopify-orders`
- `fix/rei-allowlist-price-cap`
- `fix/rei-scrape-crash-and-ledger`
- `fix/remove-ugg-winter-price-bump`
- `fix/reprice-fast-gtin-match`
- `fix/reprice-lot-product-collision`
- `fix/reprice-nogtin-timeout`
- `fix/reprice-only-unpriced`
- `fix/reprice-size-eu-fallback`
- `fix/reprice-verify-speed`
- `fix/restock-nike-price-manual`
- `fix/restock-nike-product-like-stx`
- `fix/restock-operator-no-compare`
- `fix/restore-after-443`
- `fix/restore-shopify-stx-price-safety-net`
- `fix/revert-non-stx-lines`
- `fix/sav-jsonl-store`
- `fix/sav-node22`
- `fix/scan-direct-pair-picker`
- `fix/scan-pack-duplicate-size`
- `fix/scan-pack-show-reject`
- `fix/scan-second-unit-and-shared-account-awb`
- `fix/scrape-cron-continue-on-error`
- `fix/scraper-margin-floor-bwz-detached`
- `fix/shopify-allow-parallel`
- `fix/shopify-autolink-build`
- `fix/shopify-autolink-build2`
- `fix/shopify-express-daily-buy-types`
- `fix/shopify-listing-state-trigger`
- `fix/shopify-reprice-drift-first`
- `fix/shopify-reprice-resume`
- `fix/shopify-skip-orders`
- `fix/shopify-stx-drop-never-synced-fill`
- `fix/shopify-transport-retry`
- `fix/size-express-tracking`
- `fix/size-grid-fr-kids`
- `fix/soldes-48h-stock-link`
- `fix/soldes-badge-needs-instock`
- `fix/sse-consumer-locked-pricing`
- `fix/stale-liquidation-locks`
- `fix/stock-max-age-2d`
- `fix/stockx-auth-alert-durable`
- `fix/stockx-buyer-web-only`
- `fix/stockx-date-lane-radio-click`
- `fix/stockx-eu-fraction-match`
- `fix/stockx-eval-strings`
- `fix/stockx-evaluate-types`
- `fix/stockx-express-only`
- `fix/stockx-flash-mcqueen-local-stock`
- `fix/stockx-fr-date-lanes`
- `fix/stockx-galaxus-lane-csat`
- `fix/stockx-lane-click-iife`
- `fix/stockx-lane-evaluate-name`
- `fix/stockx-lane-hydrate-wait`
- `fix/stockx-login-manual-no-reload`
- `fix/stockx-login-ts-build`
- `fix/stockx-mind-line-cap`
- `fix/stockx-near-expiry-remint`
- `fix/stockx-one-size`
- `fix/stockx-patchright-next-external`
- `fix/stockx-place-order-diag`
- `fix/stockx-place-order-express-guard`
- `fix/stockx-proactive-remint`
- `fix/stockx-proxy-file-pool`
- `fix/stockx-proxy-remint-credential-otp`
- `fix/stockx-rebuy-while-capped`
- `fix/stockx-remint-login-origin`
- `fix/stockx-remint-patchright`
- `fix/stockx-remint-patchright-types`
- `fix/stockx-settled-api-over-ocr`
- `fix/stockx-size-deeplink`
- `fix/stockx-stan-smith-lane-stick`
- `fix/stockx-standard-lane-click`
- `fix/stockx-token-resilience`
- `fix/stockx-until-one-line`
- `fix/stockx-until-query`
- `fix/stockx-xpress-radio-click`
- `fix/stockx-xpress-synth-low-item`
- `fix/stx-express-calc-not-plus20`
- `fix/stx-hot-sellers-refresh`
- `fix/stx-lego-zero-stock-like-sneakers`
- `fix/stx-promote-pending-gtin`
- `fix/stx-underwater-offer-reconcile`
- `fix/swiss-post-recipient-autoheal`
- `fix/tracking-physical-unitcost`
- `fix/tv-4k-type`
- `fix/tv-aaa-margin`
- `fix/tv-false-sale-sound`
- `fix/tv-feed-lag`
- `fix/tv-feed-query-cost`
- `fix/tv-local-stock-margin`
- `fix/tv-margin-ask`
- `fix/tv-order-level-discount`
- `fix/tv-raspi-sale`
- `fix/tv-shopify-day-filter`
- `fix/ugg-kids-size-tile`
- `fix/unrebuyable-cancel-mail`
- `fix/warehouse-order-loading-cls`
- `fix/worker-queue-bounded`
- `perf/deploy-measure`
- `perf/fast-reprice-query-cost`
- `perf/fast-web-deploy`
- `perf/feed-egress-2`
- `perf/full-table-audit`
- `perf/providerkey-prefix`
- `perf/stx-todo-query`
- `perf/supplier-variant-updatedat-idx`
- `revert/landing-48h-express-available`
- `test/fix-stale-tests`

</details>
