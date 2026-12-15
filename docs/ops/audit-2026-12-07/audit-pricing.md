# Audit prix/stock StockX → Shopify / Galaxus (lecture seule)

Repo : origin/main (HEAD 6774f1ff). Aucune modification, aucun accès DB/API. Chaque constat : sévérité, fichier:ligne, effet, action. Les chemins sont relatifs à la racine du repo. "Non vérifié en prod" = déduit du code, pas des données.

## Modèle (rappel, vérifié)

- pckt → `upsertKickdbProductPayload` → `SupplierVariant stx_<id>` : `price` = buy estimé de la lane active (`list×1.1065+20`), `stock` = asks de la lane active, `deliveryType`, `standardBuyPrice`, `expressBuyPrice` (`galaxus/stx/variantPriceLanes.ts:209-256`).
- Lane active : `selectStxActiveOffer` (`galaxus/stx/offerSelection.ts:103-140`), lanes express = `stxExpressLanes()` (l.24-30, défaut `express_shipped,express_standard`), même jeu pour tous les canaux.
- `bulkUpdateSupplierVariants` saute `manualLock = TRUE` (`galaxus/jobs/bulkSql.ts:444-636`).
- Shopify prix : `scripts/reprice-shopify-fast.ts` (cron */5 `--only-drifted --drift-window-hours=6`) ; Galaxus : feed depuis `variant.price` (`galaxus/exports/gtinSelection.ts:233-255`) avec formule verrouillée (`galaxus/exports/pricing.ts:26-66`).

---

## 1. Restock d'une paire physique vendue (liquidation / manualLock / phase4:dropship)

### 1.1 Verrous jamais relâchés → stock et prix gelés indéfiniment — **high**
- `shopify/inventory/staleLiquidationLocks.ts:22` : le sweep ne matche que `^(restock|phase4):liquidation`. `shopify/inventory/convergence.ts:1111-1203` (`convergeAll`) ne sélectionne que ces notes + `phase4:dropship%` < 14 j.
- Notes jamais relâchées automatiquement : `return-restock:stx qty=…` (`decathlon/returns/restockFromReturnLine.ts:142-148`, manualLock:true + manualStock + manualPrice 0.75×), `in-stock:fixed-price …` (`convergence.ts:460-469`), `mq2-liquidation`, `galaxus-liquidation`, `jmoney` (préservées explicitement), verrous manuels UI partenaire.
- Effet : quand la paire part, la ligne garde `manualStock` (ex. 1) et `manualPrice` (prix soldes) → Galaxus (`app/api/galaxus/export/stock/route.ts:363-387` `lockedManualStock`) et offer (`offer/route.ts:286-288`) publient une paire qu'on n'a plus, à un prix sous le Buy Now. Le bulk sync ne touche jamais la ligne (manualLock). C'est l'origine probable d'une large part des ~1 600 `manualLock` / ~1 400 `manualStock` (non vérifié en prod : il faut `GROUP BY left(manualNote, 20)`).
- Action (fix) : étendre le sweep à toute note de verrou "physique" (`return-restock:`, `in-stock:fixed-price`, `mq2-`, `galaxus-liquidation`) avec la même règle "miroir physique = 0 → release + `reingestStored`". Garder une liste d'exclusion explicite (jmoney) plutôt qu'une regex inclusive.

### 1.2 `soldCheckCron` laisse `manualStock = 0` sans lever le verrou — **medium**
- `shopify/restock/soldCheckCron.ts:67` : `data: { stock: 0, manualStock: 0, lastSyncAt: now }`, `manualLock` inchangé.
- Effet : ligne verrouillée avec manualStock 0 → stock 0 partout (correct) mais `manualPrice` liquidation reste, et au retour en dropship c'est `convergeVariant` qui doit tout défaire. Si la note n'est pas `phase4/restock:liquidation` (cf. 1.1), la ligne reste à 0 pour toujours : produit "jamais rafraîchi" côté Galaxus/Shopify alors que StockX a des asks.
- Action (fix) : appeler `buildLiquidationReleaseData` + `reingestStoredStxProductForSupplierVariant` ici quand qty physique = 0, ou supprimer `manualStock: 0` et laisser le sweep décider.

### 1.3 Règle 48 h : stock 0 puis restauration — **low (OK)**
- `staleLiquidationLocks.ts:27,38-54` : si `lastSyncAt` > 48 h → `stock: 0`, puis l.210 `reingestStored` (#647) rejoue le `rawJson` stocké. `reingestStored.ts:28` passe `priceOnly:true, skipShopifyPriceSync:true` → la ligne reprend stock/prix du dernier tick pckt.
- Résidu : le `rawJson` peut dater (produit hors sweep si plus vendu : `pcktChangesWorker.ts sweepCandidates` = synced Shopify OU stock>0 ; une ligne à stock 0 depuis 48 h sur un produit non synced Shopify n'est pas balayée). Le flag `lastFetchedAt` n'est pas vérifié par `reingestStored`.
- Action (simplify) : dans `reingestStoredStxProduct`, si `KickDBProduct.lastFetchedAt` > `PCKT_SWEEP_MAX_AGE_HOURS`, enfiler le produit dans la prochaine passe pckt (`refreshStxProductsByKickdbProductIds`) au lieu de rejouer des données vieilles.

### 1.4 Shopify : trois écrivains après une vente web — **medium**
- `shopify/orders/postSaleRefresh.ts:303` fetch pckt complet (`fetchStockxProductByIdOrSlugRaw` = `fetchPcktProductCompat`, `galaxus/kickdb/client.ts:64-77`, sans skip 2 h) → l.387 `ingestStxFromRawPayload(data, id)` **sans** `skipShopifyPriceSync` → plan prix Shopify par GTIN (`shopifyStxPriceSyncPlan.ts`) → l.215 `createProductFullFlow` (Python `main.py`, stock/coût) → puis `reprice-shopify-fast` au prochain cron.
- Effet : contredit `pckt/README.md:91,103` ("neither triggers a pckt call", "reprice-shopify-fast is the only writer"). Trois chemins de prix peuvent diverger (formules 1.3 vs 1.08 ci-dessous §6.1) ; coût pckt 1 crédit par vente. Fonctionnellement correct, mais source de prix "qui bouge deux fois".
- Action (simplify) : passer `skipShopifyPriceSync: true` dans `postSaleRefresh.ts:387` et laisser le cron 5 min publier ; ou si l'immédiateté compte, appeler `repriceVariantsNow([id])` du fast repricer au lieu du plan legacy.

### 1.5 Flip retour dropship — **low (OK)**
- `convergence.ts:853-876` : release + `reingestStored` + note `phase4:dropship (bussigny=0)` ; Shopify revert (prix, compareAt, price_locked, `restoreStxExpressPriceMetafield`), `zeroCheminOnlineStock` inversé. Antica (`keepPhysicalPriceLock`) garde le verrou tant que physicalQty>0 : cohérent.

---

## 2. Recalcul du prix après chaque vente

### 2.1 Vente Galaxus : skip 2 h + debounce, prix peut rester 2 h+ — **medium**
- `galaxus/ops/orderPipeline.ts:208-217` → `refreshStxProductsByKickdbProductIds` → `pckt/refresh.ts` `filterStaleKickdbProductIds` (`PCKT_REFETCH_MIN_AGE_HOURS` = 2). Feed push `galaxus/ops/stxRefreshFeedPush.ts` (45 s, flush 600 s dans `pcktChangesWorker.flushFeedIfDue`).
- Effet : si le produit a été relu < 2 h, aucun refetch ; la vente a pourtant consommé un ask (StockX a changé, pckt ne le sait qu'à la prochaine vague ~2 h). Le stock publié reste celui d'avant la vente jusqu'à la vague + ≤ 10 min de flush. Cohérent avec le choix "no double calls" ; le risque est une survente sur taille à 1 ask.
- Action (fix ciblé) : pour une vente, bypasser le skip 2 h **seulement si `stock ≤ 2`** sur la taille vendue (1 crédit), sinon garder le skip.

### 2.2 `convergeAll` fait un fetch pckt live toutes les 15 min pour chaque GTIN liquidation — **high (coût + contradiction README)**
- `convergence.ts:660` → `resolvePhysicalRestockPricing` → `shopify/restock/physicalRestockPricing.ts:202-210` "Every call: live KickDB ask" → `fetchStockxProductByIdOrSlugRaw(slug)` = produit pckt complet (1 crédit, sans cache ni skip 2 h).
- Effet : N GTIN candidats (`convergeAll:1111-1203`) × 96 passes/jour. Avec ~100 GTIN physiques en liquidation = ~10 000 crédits/jour, soit plus que tout le worker pckt (budget README ≈ 6 000/j). Non vérifié en prod (compter les candidats `convergeAll`), mais le code n'a aucun garde.
- Action (fix) : dans `resolvePhysicalRestockPricing`, lire `KickDBProduct.rawJson` si `lastFetchedAt` < `PCKT_REFETCH_MIN_AGE_HOURS`, sinon `refreshStxProductsByKickdbProductIds` (qui respecte le skip). Le live reste pour le scan manuel (`scanRestockOrchestrator`) si voulu via option.

### 2.3 Fenêtre de drift Shopify : `lanesEvaluated` marque tout "changé" — **medium (bruit)**
- `bulkSql.ts:601,627` : prédicat de changement `… OR vals."lanesEvaluated"` → chaque refresh évalué bump `updatedAt`/`lastSyncAt` même si rien n'a bougé.
- `reprice-shopify-fast.ts:248-254` : candidats = `updatedAt > now-6h AND stock>0` ; `price-freshness-watchdog.ts:87` backlog = `cls.lastSyncedAt < sv.updatedAt`.
- Effet : chaque vague pckt remet des dizaines de milliers de lignes en "drift" ; le repricer refait le `isPriceDrifted` sur toutes (lecture Shopify incluse) et le watchdog compte un backlog > 2 000 qui n'en est pas un. Utile côté freshness (`lastSyncAt`) mais mauvais côté drift.
- Action (simplify) : séparer `lastSyncAt` (toujours bump) de `updatedAt` (bump seulement si une colonne publiée change) : retirer `OR lanesEvaluated` du prédicat `updatedAt`, garder une mise à jour `lastSyncAt` inconditionnelle. Watchdog : comparer `cls.lastPushedPrice` vs prix cible plutôt que les timestamps.

### 2.4 Cadence Shopify — **low (OK)**
- Cron */5 + verify-bulk + `--limit=500000 --concurrency=8` ; `MAX_PRICE 5000` ; filtre `sss.syncStatus='synced'` (l.303-309). Un produit **non synced** (nouvelle création Python en cours) n'est jamais repricé par TS et Python ne touche pas le prix si `TS_OWNS_PRICES` (`main.py:1715-1717`) → prix figé au prix de création jusqu'au `synced`. Action : vérifier que `syncStatus` passe `synced` à la fin de `createProductFullFlow` (non vérifié ici).

---

## 3. Express par canal (Shopify = express_shipped seul ; Galaxus = shipped OU expedited)

### 3.1 Un seul jeu de lanes pour tout — **high (décision produit à implémenter)**
Points de couplage, tous vérifiés :
| Consommateur | Lit | Fichier:ligne |
|---|---|---|
| Lane active (price/stock/deliveryType) | `stxExpressLanes()` | `galaxus/stx/offerSelection.ts:103-140` via `variantPriceLanes.ts:209-256` |
| `expressBuyPrice` (Shopify express) | même `selectStxActiveOffer` | `variantPriceLanes.ts:209-256` |
| Galaxus DD / prix | `deliveryType ≠ standard`, `variant.price` | `galaxus/exports/feedEligibility.ts:155-170`, `pricing.ts:358-367`, `gtinSelection.ts:233-255`, `export/stock/route.ts:540-700` |
| Shopify express sell | `expressBuyPrice ?? (deliveryType.startsWith("express_") ? price : null)` | `shopify/pricing/calcShopifySellPrice.ts:328-329` |
| Liquidation express | idem fallback | `shopify/restock/liquidationExpressPrice.ts:176-179` |
| Python créateur | `STX_EXPRESS_LANES` miroir | `portable_product_upsert/main.py:111-124, 2860-2893` |
| Decathlon | `deliveryType === "express_expedited"` exact | `decathlon/exports/catalogPolicy.ts:13`, `stxOfferPolicy.ts:81-92` |
| Tie-break | `express_expedited` rang 0 avant `express_standard` rang 1 | `offerSelection.ts:38-42` |

Effets actuels (défaut `express_shipped,express_standard`) :
- Galaxus perd toutes les offres DD où seul `express_expedited` a des asks (lane ignorée) → moins d'offres DD que voulu.
- Decathlon ne publie plus aucune offre STX (`express_expedited` n'est jamais sélectionné) — **à confirmer : voulu ou pas** (Decathlon en pause selon mémoire).
- Si on remet `express_expedited` dans l'env pour Galaxus, le tie-break l.38-42 préfère expedited et Shopify vendrait de l'express 5 j+ (le fallback l.328-329 accepte tout `express_*`).

Changement minimal proposé (fix, ~6 fichiers) :
1. `offerSelection.ts` : `selectStxActiveOffer(prices, { expressLanes })` paramétré ; nouvel helper `stxGalaxusExpressLanes()` lisant `STX_GALAXUS_EXPRESS_LANES` (défaut `express_shipped,express_standard,express_expedited`) ; inverser le rang (`express_standard: 0, express_expedited: 1`).
2. `variantPriceLanes.ts:209-256` : `price/stock/deliveryType` = lane active **Galaxus** ; `expressBuyPrice` = **uniquement** lane `express_standard` (shipped) ; ajouter `expressBuyPrice = null` si la seule lane express est expedited.
3. `calcShopifySellPrice.ts:328-329` et `liquidationExpressPrice.ts:176-179` : fallback sur `price` seulement si `deliveryType === "express_standard"`.
4. `decathlon/exports/catalogPolicy.ts:13` : décider explicitement (garder `express_expedited` ⇒ rien ne sort ; ou aligner sur `express_standard`).
5. `main.py:2860-2893` : `express_price` depuis shipped seul (déjà le cas via env) ; ne pas changer.
6. Python/`stxStockShopify` stock : voir 3.2.

### 3.2 Stock Shopify compte les asks de toutes les lanes — **high (survente possible)**
- `shopify/stx/stxStockShopify.ts:152-156` : `asks = Σ lanes.asks` (toutes lanes, y compris expedited/nextday) ; `decideStxStock` l.203-220 remet stock 1 si asks>0 et `price ≥ minAsk` (ask brut, sans frais ni marge).
- `main.py:2857-2862` : `valid_quantity = 1 if total_asks >= 1`, `total_asks` = somme de toutes les lanes (`pckt/compat.ts summarizeLanes`).
- Mais `buildStxDualPriceFields` ignore les lanes hors jeu → `SupplierVariant.stock = 0` alors que Shopify met qty 1 (Chemin).
- Effet : Shopify vend une taille dont le seul ask est `express_expedited`/`nextday` ; l'acheteur StockX la trouvera "no sellers" sur les lanes autorisées (`docs/STOCKX-BUYER.md:34`). Contradiction directe avec `pckt/README.md:95` "Never sum lanes".
- Action (fix) : les deux endroits doivent prendre `asks` de `standard` + lanes express **Shopify** seulement ; et `minAsk` doit être le buy estimé (`×1.1065+20`), pas l'ask brut, sinon `underpriced` ne protège rien.

---

## 4. Staleness

### 4.1 Produits jamais rafraîchis — **medium**
- Sweep (`scripts/workers/pcktChangesWorker.ts sweepCandidates`) = produits synced Shopify OU avec stock stx > 0. Un produit Galaxus-only dont toutes les tailles sont à 0 (ou manualLock) sort du sweep et n'est relu que par `stx-refresh` horaire (`PCKT_STALE_REFRESH_HOURS` 20 h, 20/appel) — qui, lui, ne filtre pas. OK mais lent : jusqu'à 20 h + file.
- Le change-feed ne porte pas les delistings ; `notFound` (`galaxus/kickdb/upsertProduct.ts`, `pckt/ingest.ts` 404) met stock 0 (`zeroStxStockForKickdbProduct` saute manualLock) et `syncShopifyStxStockForKickdbProduct(id, null)`. Correct. Mais `reingestStored.ts:23` refuse un produit notFound → une liquidation relâchée sur un produit delisté reste à `stock: 0` (voulu) et **sans** nettoyage Galaxus manualStock (cf. 1.1).
- Action : ajouter aux `sweepCandidates` les produits ayant au moins une ligne `manualLock = true` (ils sont vendus) ; laisser le reste.

### 4.2 Lignes `manualStock` / `manualLock` — **high (données, à confirmer)**
- Écrivains de `manualLock:true` trouvés : convergence (fixed-price, liquidation), `applyLiquidationSaleDisplay` (`shopify/restock/liquidationPricing.ts:169-178`), retours Decathlon, UI partenaire. Relâcheurs : sweep + convergeAll (regex §1.1 seulement) ; `soldCheckCron` ne relâche pas.
- Donc toute ligne hors regex est un résidu dès que la paire n'est plus en rayon. Volume exact non vérifiable sans DB ; la requête de tri est : `SELECT split_part(manualNote,' ',1), count(*), count(*) FILTER (WHERE manualStock>0) FROM "SupplierVariant" WHERE manualLock GROUP BY 1`.
- Action : un script one-shot **dry-run** listant pour chaque ligne verrouillée : note, manualStock, qty physique miroir (même SQL que `staleLiquidationLocks.ts:152-162`) ; relâcher celles à qty 0 avec `buildLiquidationReleaseData` + reingest ; puis 1.1 pour que ça ne revienne pas.

### 4.3 Règle 48 h → stock 0 — **low (OK)**, voir 1.3.

---

## 5. Bruit / code mort

| Sév. | Où | Constat | Action |
|---|---|---|---|
| noise | `docker-compose.yml` `worker-shopify-stx-price-sync`, `scripts/workers/stxShopifyKeepCurrentWorker.ts:412-417` (33 refs env `STX_KEEP_CURRENT_*`) | Conteneur qui idle en mode pckt ; le watchdog `price-freshness-watchdog.ts:72` le nomme encore comme responsable du retard KickDB | remove : supprimer le service + env ; corriger le texte du watchdog (`worker-pckt-changes`) |
| medium | `galaxus/jobs/stxSync.ts:659-823` `runStxSync` (mode `full`), exposé par `tick.ts stx-refresh mode=full`, `opsBackgroundWorker.ts:60`, action `stx-full` de `galaxus-ops-cron.sh` | Fetch produit par produit (1 crédit chacun, tout le catalogue) + `removeMissingOrIneligibleStxVariants` **supprime** des lignes `SupplierVariant` | remove le mode full en pckt (retourner 400), garder `runStxPriceStockRefreshViaPckt` |
| medium | `galaxus/jobs/stxSync.ts:1157-1266` `refreshStxProductByUrlKey` | Fetch complet sans skip 2 h, appelle `syncShopifyStxPricesForGtins` (écrivain prix legacy) | simplify : router vers `refreshStxProductsByKickdbProductIds` + `skipShopifyPriceSync` |
| low | `shopify/stx/syncShopifyStxPrices.ts` (`syncShopifyStxPricesForGtin(s)`, `…ForSupplierVariantIds`), `shopifyStxPriceSyncPlan.ts` | Second écrivain prix Shopify, actif via post-sale (§1.4) et url-key | simplify : un seul écrivain = fast repricer |
| low | `portable_product_upsert/main.py:2960-3065` | Calcul sell/express/compare-at dupliqué (mort quand `SHOPIFY_PRICE_OWNER=ts`, sauf création : prix initial) | garder pour la création, supprimer la branche update (`main.py:1700-1760` `not TS_OWNS_PRICES`) |
| noise | `galaxus/exports/pricing.ts:73-75` `GALAXUS_STX_PRICE_BUMP*`, `.env.example:34-35` `STX_REFRESH_PRODUCT_BATCH/CONCURRENCY`, `STX_REFRESH_SHOPIFY_ZERO`, `STX_EXPRESS_OVER_STANDARD` | Env dépréciées ou sans effet en pckt | remove + nettoyer `.env.example` |
| low | `galaxus/jobs/stxRefreshPriority.ts` (48 h focus lane) | Uniquement chemin legacy | remove avec `runStxSync` |
| medium | `lib/stockxOpsAlerts.ts:98-112, 640-651` `SLOW_ETA` | Alerte si ETA > 5 j ouvrés après achat, **sans distinction de lane** : un achat standard (5-10 j normal) la déclenche systématiquement ; sujet mail l.1525 | fix : ne déclencher que si `stockxCheckoutType` est express, ou seuil 10 j pour standard |
| low | crons `stx-hot-refresh` (4.8 h, ventes Galaxus 14 j) + `stx-refresh` (1 h) + sweep pckt (6 h) + order pipeline | 4 déclencheurs vers le même `refreshStxPricesViaPckt` ; le skip 2 h les rend inoffensifs mais `stx-hot-refresh` n'apporte rien que le sweep 6 h ne fasse | remove `stx-hot-refresh` en mode pckt |
| noise | `galaxus/kickdb/bufferApi.ts`, `scripts/workers/kickdbBufferServer.ts` (:3002 `/api/kickdb/fresh`) | Encore utilisé par Python ; à garder tant que Python crée | garder, documenter |
| noise | `galaxus/stx/variantPriceLanes.ts:181-201` `GALAXUS_STX_ALLOW_STANDARD_SHIPPING` | Standard autorisé par défaut, flag jamais mis à false (1 ref) | remove le flag, garder le comportement |

---

## 6. Bugs de correction vérifiables

### 6.1 Deux constantes de coût StockX (1.08 vs 1.1065) — **medium**
- `shopify/pricing/calcShopifySellPrice.ts:92` `stxSourceCostChfFromRaw = raw × 1.1065 + 20` (et commentaire l.31-37) ; l.157 `C = stockxRaw × 1.08 + 20.0` dans la formule Aug-19.
- `galaxus/stx/chfStockxBuyPrice.ts` et `SupplierVariant.price` : 1.1065 + shipping.
- Effet : le sell Shopify est calculé sur un coût sous-estimé de 2.65 % du prix liste (≈ 5 CHF sur 200) ; la marge réelle est inférieure à celle affichée dans le repricer. Rendu invisible par les arrondis.
- Action (fix) : une constante exportée, utilisée l.157.

### 6.2 `decideStxStock` compare le prix de vente à l'ask brut — **medium**
- `shopify/stx/stxStockShopify.ts:220` `if (price < minAsk) skip underpriced`. `minAsk` = `lowest_ask` pckt (hors frais 10.65 % + 20 CHF + marge). Un prix Shopify égal à l'ask +1 CHF passe et vend à perte.
- Action (fix) : comparer à `calcShopifyTouchPrice(minAsk)` (ou `×1.1065+20`), et sur les lanes Shopify seulement (§3.2).

### 6.3 Galaxus `manualPrice` (prix TTC rayon) publié tel quel comme `PurchasePriceExclVat` — **low (intentionnel, documenté)**
- `galaxus/exports/inStockOfferPrice.ts:1-16`, `offer/route.ts:286-288`. Choix explicite ("never divide by VAT"). Le commentaire dit que c'est le prix affiché ; Galaxus rajoute sa marge+TVA par-dessus ⇒ le client Galaxus paie plus cher que le site. Pas un bug, mais à documenter dans `docs/` plutôt qu'en commentaire.

### 6.4 `physicalStockRecovery` TVA 8.1 % + prix fallback 150 — **low**
- `galaxus/jobs/physicalStockRecovery.ts:9-10,73-74` : `priceExVat = (inclVat ?? 150) / 1.081`. Si le prix Shopify manque, une paire part à 138.76 ex-TVA quel que soit le produit.
- Action : refuser (`price: null`, pas d'offre) au lieu du fallback 150.

### 6.5 Unités / devise — **low (OK)**
- `pckt/config.ts` market CH → CHF ; `main.py:2849-2852` avertit si devise ≠ CHF mais continue (prix USD/EUR traités comme CHF). `pckt/compat.ts` ne vérifie pas `market` par lane (README l.101 le demande). Action : en pckt, ignorer les lanes dont `market !== PCKT_MARKET`.

### 6.6 Arrondis / compare-at — **low (OK)**
- Galaxus ceil centime (`pricing.ts:26-66`) ; Shopify `calcShopifySellPrice` arrondi .90/.50 ; compare-at = `calcShopifyTouchPrice` ; liquidation sell = Buy Now/2 floor 0.50 (`physicalRestockPricing.ts`). Cohérents. `resolveStxWebsiteSellPrices:315-363` : single lane ⇒ `expressSell = normalSell` si `expressBuy` présent — correct seulement si le fallback §3.1.3 est corrigé.

---

## Top 10 (priorisé)

1. **high** §3.2 — Shopify qty 1 sur des tailles sans lane vendable (somme des lanes dans `stxStockShopify.ts:152-156` et `main.py:2857-2862`) : survente, acheteur "no sellers". Fix : asks des lanes Shopify seulement.
2. **high** §1.1 — Verrous `return-restock`, `in-stock:fixed-price`, `mq2/galaxus-liquidation` jamais relâchés → Galaxus publie des paires absentes à prix soldes. Fix : étendre le sweep + reingest.
3. **high** §2.2 — `convergeAll` (15 min) fait un fetch pckt live par GTIN liquidation (`physicalRestockPricing.ts:202-210`) : crédits + contradiction README. Fix : lire `rawJson` si < 2 h.
4. **high** §3.1 — Split express par canal : paramétrer `selectStxActiveOffer`, `expressBuyPrice` = shipped seul, fallback `price` seulement si `express_standard`, inverser le rang, décider Decathlon.
5. **high (données)** §4.2 — Script dry-run des ~1 600 manualLock : note × manualStock × qty miroir ; relâcher les qty 0.
6. **medium** §2.3 — `lanesEvaluated` bump `updatedAt` à chaque vague : drift Shopify et backlog watchdog gonflés. Fix : bump `lastSyncAt` seul.
7. **medium** §6.1 / §6.2 — Coût 1.08 vs 1.1065 (`calcShopifySellPrice.ts:157`) et `underpriced` sur ask brut (`stxStockShopify.ts:220`).
8. **medium** §1.2 — `soldCheckCron.ts:67` laisse `manualStock 0` + verrou : ligne figée à 0 hors regex sweep.
9. **medium** §5 — Retirer `runStxSync`/`stx-full` (supprime des lignes, 1 crédit/produit), `stx-hot-refresh`, `worker-shopify-stx-price-sync`, env dépréciées ; corriger le texte du watchdog.
10. **medium** §5 — `SLOW_ETA` sans distinction de lane : bruit mail quotidien ; limiter à express ou seuil standard 10 j.

Points non vérifiés (nécessitent DB/prod) : volumes réels de manualLock par note, nombre de candidats `convergeAll`, passage `syncStatus='synced'` après création Python, pause Decathlon effective.
