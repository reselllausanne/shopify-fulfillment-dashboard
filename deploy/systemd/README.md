# Ads Explorer systemd templates

Templates only. Do **not** enable/install timers before first batch activation.

## Units

- `resell-ads-sync.service` / `.timer` : daily Ads backfill + validate
- `resell-ads-inventory-sync.service` / `.timer` : daily inventory snapshot
- `resell-ads-explorer-monitor.service` / `.timer` : every 6h explorer monitor
- `resell-ads-explorer-reconcile.service` / `.timer` : every 6h reconciler (metric sync → rules → Merchant → readback → DB commit)
- `resell-ads-explorer-watchdog.service` / `.timer` : stale-data watchdog
- `resell-ads-explorer-brand-cycle.service` / `.timer` : every 6h, starts the next Nike/Jordan/Adidas Explorer round for any brand without an open batch
- Set `ADS_EXPLORER_PAUSE_NEW_BATCHES=1` on the VPS to freeze new weekly/brand Explorer batches (default = run).
- Failed Explorer exits (zombie ≥50 imps / inconclusive) use `custom_label_3=ads_excluded`. Starved (&lt;50 imps) return to core. After deploy, extend core exclusions once: `npm run ads -- explorer:core-exclusions:extend --label=ads_excluded` (and `pmax:exclude-routed-labels` for PMax trees).

All units assume repo path `/opt/resell` and dockerized app user with `.env` loaded.

## Photos refusées par Google

- `resell-images-google-repair.service` / `.timer` : chaque lundi 04:40 UTC, lit les produits que Google refuse pour photo trop petite (Merchant API) et remplace la photo : grande photo StockX, sinon photo GOAT du même code style ; supprime le carré gris StockX. `npm run images:repair-google`.

## Couleur manquante dans les flux Google

- `resell-google-feed-colors.service` / `.timer` : chaque jour 05:50 UTC, lit les sneakers que Google signale sans couleur en France et envoie la couleur StockX traduite (« Noir/Blanc »), par notre source « Resell Lausanne Colors » du Merchant Center. Simprosys garde la priorité sur tout le reste. Essai sans envoi : `npx tsx scripts/google-feed-colors.ts`.

## Prix français chez Google

- `resell-google-feed-prices.timer` (toutes les 2 h) : envoie à Google le prix exact du site en euros pour les tailles de sneakers modifiées dans les 5 dernières heures.
- `resell-google-feed-prices-full.timer` (chaque nuit, 03:10 UTC) : compare tout le site, y compris l'effet du taux de change.
- Source « Resell Lausanne Prices » du Merchant Center, placée avant Simprosys pour la France. Échec = notification téléphone. Pour revenir aux prix de Simprosys : retirer cette source de la règle du flux français. Essai sans envoi : `npx tsx scripts/google-feed-prices.ts --since-hours=5`.

## Pages partagées par deux produits StockX (temporaire)

- `resell-split-shared-pages.timer` : chaque jour 23:50 UTC, sépare le lot suivant de la liste approuvée par Théo le 29.12.2026 (`scripts/shopify/data/shared-pages-2026-12-29.json`), au plus 900 nouvelles tailles sur 24 h (Shopify en autorise 1 000). Journal et état d'avant : `.data/split-shared-pages`. S'arrête seul après le 5.01.2027 ; alerte sur le téléphone si une page reste à moitié faite.
