# Workers & crons — garder / éteindre (2026-12-08)

Source : VPS `STX_DATA_SOURCE=pckt`, compose `origin/main`, crontab (beaucoup en `INCIDENT PAUSE 2026-12-07`).
Les pauses incident ne veulent pas dire « inutile » : c’est un coupe-circuit temporaire.

## Verdict court

| Élément | Verdict | Pourquoi |
|---|---|---|
| `worker-pckt-changes` | **GARDER** (remettre up) | Seul flux marché StockX. Down après SIGTERM deploy. |
| `worker-galaxus-edi` | **GARDER** | Commandes Galaxus. |
| `worker-galaxus-feed` | **GARDER** | Push stock/prix/master Galaxus. |
| `worker-ops-background` | **GARDER** (remettre up) | Jobs STX/images/snapshots. |
| `web` | **GARDER** | Dashboard. |
| `worker-partner-csv-import` + `partner-enrich` | **GARDER** | Queue idle mais saine ; enrich tourne et attend des jobs. |
| `worker-shopify-sold-check` | **GARDER** | Déliste stock physique revendu. |
| `worker-aubonne-stock` | **GARDER** | Stock Nike Aubonne (voulu). |
| `worker-kickdb-buffer` | **ÉTEINDRE (legacy)** | Sous `pckt`, 0 upsert vu ; SSE/`main_from_db` → :3002 est l’ancien chemin. Garder le code un moment, arrêter le service. |
| `worker-shopify-stx-price-sync` | **ÉTEINDRE** | Log explicite : délégué à pckt, idle. |
| `worker-stx-import-slugs` | **SUPPRIMER** | Outil d'import manuel de slugs StockX, jugé inutile (Théo, 2026-12-08). Retirer service, worker, routes `app/api/galaxus/stx/import-slugs`. Table `StxImportSlug` : migration à part. |
| `worker-kickdb-enrich` | **ÉTEINDRE en continu** | Idem, queue on-demand. |
| `sav-agent` | **GARDER si utilisé** | Sinon scale 0. |
| `sgtm-*` | **GARDER** | Ads, hors fulfillment. |

## Crons

| Cron | Verdict | Note |
|---|---|---|
| `shopify-orders-paid` | **GARDER** | Actif. |
| `shopify-cashflow-lag-buy` + `shopify-express-daily-buy` | **GARDER** (reprise post-incident) | Achats auto. |
| `decathlon-orders-poll` | **GARDER** (reprise) | |
| `cloud_sync` Graphiti | **GARDER** (reprise) | |
| `location-mirror` + `convergence` | **GARDER** (reprise) | Miroir stock Shopify → DB + prix/état liquidation. **À retirer quand le WMS réel sera master.** Pause = incident, pas obsolète. |
| `galaxus-ops` `stock-price-flow` + `push-master-specs` | **GARDER** (reprise) | Pause incident seulement. Le worker feed exécute ; le cron déclenche. |
| `galaxus-ops-tick` | **REVOIR** | Partiellement couvert par `worker-galaxus-edi` + feed. Ne pas relancer aveuglément. |
| `galaxus stx-full` | **LAISSER OFF** | Redondant pckt/SSE. |
| Scrapers (`scrape-cron`, Reichelt, tus, ven, bwz…) | **OFF / archive** | Plus utilisés. Code gardé de côté, pas de cron. |
| Création produits Shopify (SSE create / deferred) | **PAUSE OK** | Budget API. |
| Prix Shopify (`price-publish`, `marketplace-price-queue`, `price-verify`, watchdog) | **NE PAS TOUCHER sans l'agent prix dédié** | Chantier séparé : un agent fait d'abord l'inventaire de ce qui est en place vs pas fini, puis propose un chemin unique. |
| `stockx-awb` + `awb-only` | **GARDER 1 des 2** (reprise) | Fusionner cadence. |
| `stockx-ops-alerts` / `autolink-watch` / `daily-recap` | **GARDER** (reprise) | Ops buyer. |
| Decathlon catalog / P41 | **OFF** | Relistait warehouse. |

## Chantier prix Shopify (agent dédié)

Ne pas simplifier à l'aveugle. Un agent dédié, branche `docs/price-path-audit`, sans modifier la prod :
1. Inventaire : chaque cron/worker/script qui écrit un prix Shopify (pckt, publish, marketplace-price-queue, verify, watchdog, keep-current, express/soldes reconcile), ce qu'il fait, s'il est fini, en pause, ou doublon. Sources : code, crontab VPS, notes REPRISE, PR #633/#634.
2. Carte « qui écrit quoi, quand », trous et chevauchements.
3. Proposition d'un chemin unique + ordre de reprise. Validation de Théo avant tout changement.

## `worker-kickdb-buffer` — pourquoi plus nécessaire au chaud

`STX_DATA_SOURCE=pckt`. `worker-pckt-changes` ingère directement. Le buffer :3002 servait SSE → `/api/kickdb/upsert|fresh` pour `main_from_db.py`. SSE consumer en pause + remplacé par pckt → buffer idle (logs = listening only).

## Ordre de clean recommandé

1. Remettre up : `pckt-changes`, `ops-background`, `aubonne-stock`.
2. Scale 0 / retirer du compose default : `kickdb-buffer`, `shopify-stx-price-sync`, `stx-import-slugs`, `kickdb-enrich`.
3. Reprise ciblée des crons : orders-paid (déjà), buys, decathlon poll, cloud_sync, location-mirror, convergence, galaxus stock-price + master-specs, AWB/alerts.
4. Laisser scrapers + stx-full + create products + Decathlon catalog OFF.
5. Plus tard (WMS) : supprimer location-mirror + convergence.
