# Audit complet du 2026-12-07 : buyer, prix/stock, ops

Trois rapports détaillés (lecture seule, code `origin/main` 89c33620 + VPS) :

- [`audit-buyer.md`](audit-buyer.md) : le StockX buyer unifié (rebuy, file Shopify, phase Galaxus, double-achat, alertes, legacy, plafond de dépense).
- [`audit-pricing.md`](audit-pricing.md) : pipeline pckt → SupplierVariant → Shopify / Galaxus (restock après vente physique, recalcul après vente, express par canal, staleness, bugs de calcul).
- [`audit-ops.md`](audit-ops.md) : conteneurs, crons, alertes, logs, env, Python, sécurité.

Chaque constat porte une sévérité, un `fichier:ligne` et une action (fix / simplifier / supprimer).

## Corrigé le jour même (PR du 2026-12-07, lot « ops-batch »)

| Constat | Correctif |
| --- | --- |
| 14 conteneurs lançaient chacun 2 Chromium « warm » sur les mêmes profils (336 processus chrome, ≈12 Go) | `docker-entrypoint.sh` : warm daemon dans le conteneur `web` seulement |
| Boucle legacy `night-buyer.on` (buyer sans plafond, sans live gate, UNTIL figé) | bloc supprimé de l'entrypoint |
| `--dry` / `STOCKX_BUYER_DRY` ignoré par la phase Galaxus ; `--orders` lançait quand même Galaxus | `dryRun` transmis à `processPair` ; `onlyOrders` ⇒ pas de phase Galaxus |
| « Express d'abord » battu par `stopAfterJobs` (15 plus vieux jobs avant filtrage ledger) | cap retiré ; les chargements API restent bornés |
| Dédup ntfy définitive (cap / 402 / session morte muets la 2e fois) | dédup avec expiration 24 h, ancien fichier lu comme expiré |
| `SLOW_ETA` sur tout achat (le standard est 5–10 j ouvrés par nature) | alerte seulement pour les achats express |
| Un seul jeu de lanes express pour Shopify et Galaxus | Shopify = `express_shipped` seul (`expressBuyPrice`), Galaxus = toutes les lanes express (lane active) ; égalité de prix ⇒ shipped |
| Stock Shopify = somme de toutes les lanes (nextday compris) alors que la lane active l'ignore | asks des lanes achetables seulement (TS + Python) |

## À faire ensuite, par priorité (non corrigé)

1. **Rebuy sans prebuy dedupe** (`stockxCheckout.ts:1950`, `shopifyQueue.ts:541`) : double achat possible après rachat manuel non lié.
2. **Routes admin + crons d'achat hors lock / ledger / plafond** (`app/api/admin/stockx-checkout`, `scripts/shopify-*-buy-cron.sh`).
3. **Verrous jamais relâchés** (`return-restock:`, `in-stock:fixed-price`, `mq2-`, `galaxus-liquidation`) : Galaxus publie des paires parties ; script dry-run sur les ~1 600 `manualLock`.
4. **`convergeAll` fait un fetch pckt live par GTIN liquidation toutes les 15 min** (`physicalRestockPricing.ts:202`) : crédits.
5. **Feed Galaxus en continu** (11 exports complets/jour déclenchés par `stx-refresh`) + cron nocturne qui attend 10 h : débouncer.
6. **Watchdog fraîcheur prix planté depuis le 06/12 19:31** (statement timeout) : plus aucune alerte fraîcheur / crédits.
7. **Crons jamais exécutés** : `shopify-orders-paid-cron.sh`, `marketplace-price-queue-cron.sh` en mode 644.
8. **Sécurité VPS** : exposition réseau de deux conteneurs et protection hôte (détails transmis en direct, pas dans le dépôt).
9. **Service hôte `shopify-dashboard.service`** en boucle de redémarrage (438 000 restarts, fichier absent, journal 3,9 Go) : à désactiver (`systemctl disable --now`), journal à purger.
10. **Lignes client invisibles** côté buyer : no_slug / no_size, annulé non rachetable, 2e annulation, qty > 1.
11. **Workers idle** (~6 Go RSS) : partner-enrich, partner-csv-import, kickdb-enrich, stx-import-slugs, shopify-stx-price-sync, sold-check.
12. Bruit restant : mails « lignes coincées » × N, Slack d'escalade rejoué à chaque deploy, `shopify skip` × centaines/min, `halted` × 60 s, logs par produit (210 k lignes/j), aucun logrotate, Python `logs.jsonl` 862 Mo.
13. Constantes de coût 1.08 vs 1.1065 (`calcShopifySellPrice.ts:157`) ; `underpriced` comparé à l'ask brut.
14. Decathlon exige `express_expedited` exactement : ne publie rien tant que la lane active ne l'est pas (canal en pause de toute façon).
