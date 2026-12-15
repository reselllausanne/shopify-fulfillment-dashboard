# Audit — sélection de l'offre par GTIN (Galaxus / Shopify)

Date : 2026-12-10. Lecture seule. Code : worktree `sfd-delr` (= `origin/main` aba16696 + patch DELR). DB : `DIRECT_URL`, transactions `READ ONLY`, échantillonnage `TABLESAMPLE` sur les tables lourdes.

## 1. Résumé (10 lignes)

Voir section 6 (même texte, placé après les mesures pour garder les références).

## 2. Règle actuelle, avec références

### 2.1 Galaxus — une seule élection, prix d'abord

Chaîne : `VariantMapping` (statut `MATCHED|SUPPLIER_GTIN|PARTNER_GTIN`, gtin non nul — `galaxus/exports/trmExport.ts:44-81`) → `accumulateBestCandidates` (`galaxus/exports/gtinSelection.ts:283-341`) → routes `app/api/galaxus/export/stock/route.ts` et `offer/route.ts` → snapshots `GalaxusFeedStockSnapshot` / `GalaxusFeedOfferSnapshot` (`galaxus/exports/feedSnapshot.ts`) → upload.

Règle d'élection (`gtinSelection.ts:103-120`, `isBetterRankable`) — **par GTIN-14 normalisé** (`normalizeGtinKey`, `gtinElection.ts:21`), un seul gagnant pour stock + offer :

1. `preferInStock` : un candidat avec `stock > 0` bat un candidat à 0 (`:108-113`).
2. Sinon **le `sellPriceExVat` le plus bas gagne** (`:114-116`). Le prix comparé est le prix de vente Galaxus déjà calculé par fournisseur (`resolveGalaxusSellExVatForChannel`, `pricing.ts:402-474`), pas le coût.
3. Égalité : stock le plus élevé, puis `updatedAt` le plus récent (`:117-119`).

Il n'existe **aucune notion de fournisseur prioritaire, de délai, ni de "stock propre"** dans l'élection. `Partner.priorityRank` (`schema.prisma:1599`) n'est lu nulle part dans le feed.

Filtres AVANT élection (`tryBuildVariantCandidate`, `gtinSelection.ts:122-281`) : TRM bloqué (`:138`), WEL Pokémon (`:146`), gate STX prix ≥ 10 000 CHF ou brand mainstream > 500 CHF (`stxFeedGate.ts:74-107`), GTIN valide, image primaire exigée (`requireImage: true` dans stock/offer : `stock/route.ts:237`, `offer/route.ts:186`), `price > 0`.

Filtres APRÈS élection (sur le gagnant seulement, le perdant n'est pas repêché) : XNT, dead suppliers, `galaxusAssortmentBlockReasonForCandidate` (cap 300 CHF TTC, `ner_not_apparel`, catégories… `assortmentPolicy.ts:833`), `isGalaxusCatalogReady` (image + nom/sku + marque, `feedEligibility.ts:115-124`), MOQ. Conséquence : si un NER sans image perd face à STX, STX est publié ; si un NER avec image gagne puis est bloqué par `ner_not_apparel`, **le GTIN n'a plus aucune offre** (le perdant STX n'est pas réélu) — `stock/route.ts:513-526`, `offer/route.ts:280-284`.

Stock propre (entrepôt) : il n'est **pas un candidat**. Il est ajouté au gagnant via le miroir Shopify `ShopifyVariantLocationStock` (`sourceType='physical'`) par `mergePhysicalWithDropship` (`shopify/inventory/physicalAvailability.ts:384-411`), uniquement si `RESOLVER_MERGE_PHYSICAL` est actif (`:53-56`), dans `stock/route.ts:584-596` et `offer/route.ts:398-409`. Le stock physique est donc publié **sous la ProviderKey du gagnant (le plus souvent `STX_…`)**, additionné aux asks StockX (`dropship + physical`, `physicalAvailability.ts:405-407`) sauf si `manualLock`/`manualPrice` (alors physique seul, `:397-399`). Exception : qty Bussigny > 0 et GTIN dans l'allowlist 48h → la ligne publie la qty Bussigny seule sur la route 48h (`delivery48h.ts:30-43, 102-122`, `stock/route.ts:600-606`).

Verrou manuel (`SupplierVariant.manualLock/manualPrice/manualStock`, `schema.prisma:1236-1240`) : `manualPrice` = prix final ex-TVA publié tel quel (`offer/route.ts:287-306`, `inStockOfferPrice.ts`), stock = `manualStock`, ou **0 si ligne STX sans `manualStock`** (`inventory/manualLockStock.ts:39-44`, PR #680). Le refresh StockX ne touche jamais une ligne `manualLock` (`stxSync.ts:294, 642, 660`) : son `price` reste gelé à la date du lock.

Stock STX publié : asks → plafond 1/2/5/8/12 (`galaxus/stx/stockPublish.ts:9-16`). Stock NER/partenaires : `SupplierVariant.stock` ± ledger `InventoryEvent` fenêtré 48 h (`inventory/availableStock.ts:207-318`), zéro si scrape périmé (> 2 j, REI 8 j) **uniquement pour les clés scraper** (`SCRAPER_SUPPLIER_KEYS`) — NER n'est pas zéroté sur âge.

Patch live (refresh STX) : `patchFeedSnapshotsForProviderKeys` réélit avec les frères de même GTIN (`feedSnapshot.ts:456-505`, `gtinElection.ts:60-148`) et supprime les perdants du snapshot (`:529-569`). Le snapshot complet date du **2026-12-06 04:59Z** (`GalaxusFeedSnapshotMeta.rebuiltAt`), limite 48 h (`feedSnapshot.ts:168-195`) → les uploads retombent sur l'export live tant qu'un rebuild n'a pas abouti ; les patches continuent d'écrire dans les tables (`canPatchFeedSnapshotTables`, `:203-206`).

### 2.2 Shopify — StockX seulement, pas d'élection

Shopify ne vend que des produits KickDB/StockX (`stx_` rows) et le stock physique miroir. Prix : formule verrouillée `calcShopifySellPrice` (`shopify/pricing/calcShopifySellPrice.ts:115-198`, version « 19-Aug-2026 ») à partir de l'ask StockX (`standardBuyPrice` / `expressBuyPrice`, lanes `galaxus/stx/variantPriceLanes.ts:217-267`). Aucune offre NER/REI/WEL n'est jamais considérée pour Shopify (seul usage de `ner` dans `shopify/` : `restock/createProductFromData.ts`). Verrou : métachamp `custom.price_locked` → `syncShopifyStxPrices.ts` saute la variante (`:635-638, :865-869`) ; depuis PR #681 `expressRepriceSync.ts` ne réécrit plus `express_price` sur une variante verrouillée. Stock physique Shopify = vérité par emplacement (Bussigny=1, shops, dropship=99) ; prix entrepôt = `manualPrice` (« half Buy Now », PR #453) ou lanes fixes (`inStockFixedPrice.ts`).

### 2.3 Deux jeux de règles qui peuvent diverger

| Sujet | Galaxus | Shopify |
|---|---|---|
| Sources | STX + NER + REI + WEL + BWZ + GLD + … (15 préfixes) | STX + physique |
| Choix | prix de vente le plus bas par GTIN | n/a (une seule source) |
| Formule STX | `(buy+1.60)/0.877` ceil centime (`pricing.ts:33-66`) | `calcShopifySellPrice` 19-Aug (`:134-197`), ceil CHF |
| Lane STX active | shipped+standard+expedited, standard si express ≥ 2× (`variantPriceLanes.ts:243-247`) | express = `express_shipped` seulement (`offerSelection.ts:25,36`) |
| Verrou | `SupplierVariant.manualLock` | métachamp `price_locked` |
| Stock propre | additionné au gagnant (flag) | source primaire |

Le même GTIN peut donc être : vendu sur Shopify au prix StockX express alors que Galaxus le publie depuis NER à un prix inférieur (ou l'inverse) ; verrouillé côté Shopify (`price_locked`) sans `manualLock` DB (et vice-versa) — les deux verrous ne sont pas synchronisés par le code lu.

## 3. Conflits mesurés (DB prod, lecture seule, 2026-12-10)

Base de mesure : `GalaxusFeedOfferSnapshot` (1 733 484 lignes) + `GalaxusFeedStockSnapshot` (1 741 130) — ce sont bien les fichiers envoyés : le dernier upload réussi (`GalaxusJobRun feeds-upload` 2026-12-09 21:32Z) compte offer 1 733 440 / stock 1 733 462. Dernier rebuild complet réussi : **2026-12-06 04:59Z** (14 348 s) ; rebuild du 12-07 échoué après 8 h (erreur connecteur sur `channelListingState.findMany`), run du 12-09 23:47Z tué (startedAt = finishedAt). Depuis, seuls les patches STX réélisent.

Volumes : `VariantMapping` 3,11 M (stx 47,5 %, ner 39,1 %, rei 3,8 %, exl 3,7 %, alt 1,4 %, bwz/xnt 0,9 %, haw 0,9 %, fan/wel/bae/wrk/ven/tus/golden < 0,4 % — `pg_stats`). Offres live dans le snapshot (échantillon 0,3 % = 5 203 lignes) : **NER 66 %, STX 34 %**, aucun autre préfixe. `ChannelListingState` GALAXUS : 512 379 ACTIVE (lastPushedStock > 0), 598 955 SOLD_OUT.

### 3.1 (a) Un fournisseur non-STX moins cher et en stock, mais l'offre live vient de STX

Échantillon : 1 723 offres STX live → **6 (0,35 %)** ont un frère NER/GLD moins cher, en stock, catalogue complet, statut `SUPPLIER_GTIN`. Extrapolé : **≈ 2 000 offres STX** (IC large : 700–4 400). Exemples (GTIN, feed STX vs alternative) :

| GTIN | Offre live | Prix feed ex-TVA | Alternative | Prix alt. | Stock alt. |
|---|---|---|---|---|---|
| 197620308019 | STX | 154.59 | NER | 88.00 | 14 |
| 889768177113 | STX | 189.91 | NER | 107.00 | 32 |
| 6941135980895 | STX | 236.60 | NER | 167.00 | 5 |
| 198328814192 | STX | 149.54 | NER | 127.00 | 5 |
| 4550457457255 | STX | 109.17 | GLD | 55 → 82.25 vendu | 9 |

**Cause principale (5 cas sur 6) : les deux clés sont live en même temps.** La ligne NER a `VariantMapping.gtin` ≠ `SupplierVariant.gtin` (ex. NER_197620308019 : mapping `4067907723599`, variant `197620308019`). L'élection prend `mapping.gtin ?? variant.gtin` (`gtinSelection.ts:198`) → NER et STX sont élus sous **deux cœurs GTIN différents**, puis l'alias de listing (`listingAlias.ts`) ré-émet NER sous l'ancienne clé Galaxus. Résultat : deux offres pour un produit, ce que PR #484 voulait interdire.

Mesure dédiée (1 % des mappings, 23 314 lignes) : NER **34/11 874 = 0,29 %** de mappings avec gtin désaligné, tous en stock ; **10 des 34 ont NER et STX live ensemble** dans le snapshot. STX : 16/10 188 (0,16 %). Extrapolation : **≈ 3 500 lignes NER désalignées, ≈ 1 000 produits avec double offre NER+STX** à deux prix (écart 30–50 CHF ; NER moins cher dans 3 cas sur 5, STX dans 2).

Cas GLD (4550457457255) : GLD 82.25 < STX 109.17 mais GLD absent du snapshot. `GALAXUS_FEED_SUPPLIER_ALLOWLIST` local = `stx,ner,the,flo,get,scl,wel,rei,bwz,haw,tus,alt,xnt,wrk,bae,fan,exl,ven` — **ni `golden` ni `gld`** : si le VPS a la même valeur, Golden n'entre jamais dans le feed (hors les 4 clés AF1 codées en dur dans `galaxus/warehouse/buySourceOverride.ts:25-58`). À vérifier sur le VPS.

### 3.2 (b) Stock propre existant mais listing Galaxus pointant vers STX / NER

`ShopifyVariantLocationStock` physique > 0 : **193 GTIN, 251 unités (244 à Bussigny)** ; `LocalStockLot` ouvert : 30 lots / 30 unités (gtin vide).

| Situation du GTIN tenu en stock | GTIN |
|---|---|
| Offre live sous STX **verrouillée** (liquidation, prix manuel, stock = physique seul) | 136 |
| Offre live sous STX **non verrouillée** (prix = plancher StockX, stock = qty Bussigny) | **17** (19 unités) |
| Offre live sous `ner:` stand-in physique (clé NER_, hint `NER_STOCK`) | 11 |
| Offre live WEL (lot « leftover owned stock », verrouillé) | 1 |
| Aucune offre Galaxus live | 26 |
| Aucune ligne SupplierVariant | 2 |

Les 17 non verrouillés : exposition **≈ 2 904 CHF** d'achats StockX potentiels (somme des `price` STX, 19 unités ; prix feed cumulé 3 349 CHF). Le flux d'achat Galaxus → StockX (`lib/stockxAutoCheckout/galaxusBuyCandidates.ts:143-192`) ne consulte **pas** le miroir physique : il ne bloque que `isNeverBuyStockx` (liste codée en dur, `.cursor/rules/stockx-never-buy.mdc`), l'override Golden (4 clés) et les préfixes `THE_`/`NER_`/`GLD_` (`lineInventorySource.ts:123-145`). La file du night buyer (`galaxusNightBuyer.ts:220-243`) n'exclut que les lignes expédiées/`warehouseMarkedShippedAt`. Exemples : STX_4580760525839 (2 en stock, feed 2 @176.04, achat StockX 152.78), STX_198486347426 (1 en stock, feed 1 @186.13, achat 161.63), STX_196474679160 (2 / 210.11 / 181.55).

7 des 17 ont une qty feed > stock physique (snapshot antérieur au dernier mouvement) : Galaxus peut vendre plus que ce que nous tenons.

### 3.3 (c) Offres exportées avec stock alors que le fournisseur est à 0

Échantillon 5 176 offres live : **0** ligne dont le `SupplierVariant` courant est à 0 (ou verrou STX sans `manualStock`) → < 0,06 % (≈ < 1 000 lignes). Mais la **fraîcheur** fait défaut : toutes les lignes NER de l'échantillon ont `updatedAt` = 2026-12-04/05 ; dernier `ops-partner-stock-sync` = **2026-12-07 17:18Z** (jobs ops en pause incident depuis le 12-07). NER n'est pas dans `SCRAPER_SUPPLIER_KEYS` (`inventory/supplierStock/types.ts:195-210`) → **aucun zérotage sur âge** (`availableStock.ts:87-90, 297-308`) : ~1,16 M d'offres NER live reposent sur un stock vieux de 5 jours. 21/5 176 clés live (0,4 %) n'ont plus de ligne `SupplierVariant` du tout.

### 3.4 (d) Verrous / prix manuels

`manualLock = true` : **3 437 lignes** (stx 1 540, ner 1 684, rei 193, wel 10, bae 9, bwz 1 ; index partiel `SupplierVariant_manual_candidates_idx`).

- `manualStock` : null 464, **0 → 2 950**, > 0 → 23. `manualPrice` null : 2 947.
- Notes : `galaxus-delist:2026-11-02` **1 490** (NER/REI, stock 0 forcé), `reichelt_landed_cost` 163, `in-stock:fixed-price` 133, `restock:liquidation` 104, sans note 208.
- Âge du verrou : < 7 j 13, 7–30 j 157, **30–90 j 2 955**, > 90 j 295.
- Live sur Galaxus : 295, dont 209 STX sans `manualStock` (stock publié = physique seul, règle PR #680).
- **225 verrous STX ont `manualPrice` < plancher StockX** calculé sur le `price` gelé (187 live) — voulu pour la liquidation de pièces physiques (ex. STX_195866292543 : 81 vs plancher 169.73 ; STX_197375728001 : 149.50 vs 340.05). Le `price` de ces lignes n'est plus rafraîchi (`stxSync` saute `manualLock`) : le « marché a bougé » n'est pas mesurable depuis `SupplierVariant` ; seul `KickDBProduct.rawJson` (pckt) le sait.
- Verrous non-STX (1 897) : **1 714 GTIN sans aucune offre live** ; 24 d'entre eux ont un frère STX en stock non verrouillé → le NER verrouillé **gagne l'élection** (prix bas, `stock` brut > 0, `gtinSelection.ts:257` ignore le verrou) puis est zéroté au publish (`stock/route.ts:548-559, 635-645`) ; le perdant STX n'est pas réélu → GTIN noir. Ex. NER_198958883612 (127, stock brut 40, STX dispo à 122.90 achat).
- Côté Shopify, `custom.price_locked` n'est pas relié à `manualLock` DB : `removeShopifyExpressPrice` et `syncShopifyStxPrices` lisent le métachamp ; le feed Galaxus lit la colonne. Deux verrous, deux vérités.

Garde-fou existant côté commande : à l'ingestion EDI, `ensureLocalStockMatchesForOrder` (`galaxus/orders/ingest.ts:812`, `localStockMatch.ts:155-208`) réserve une unité locale (`GalaxusStockxMatch` LOCAL_STOCK) si le miroir physique a qty > 0 ; le buyer compte ce match comme « lié » et saute l'achat (`galaxusBuyCandidates.ts:399-406`). Il dépend donc de la fraîcheur de `ShopifyVariantLocationStock` (cron `location-mirror` en pause incident depuis le 12-07, `docs/ops/WORKERS-KEEP-KILL.md:33`). Hors ce cas, seule la liste codée `NEVER_BUY_STOCKX` bloque.

## 4. Marges : comment le prix Galaxus est dérivé par fournisseur

| Fournisseur | Coût pris | Formule prix ex-TVA | Référence | Frais ignorés |
|---|---|---|---|---|
| STX | `price` = ask × 1.1065 + 20 (LEGO : ship variable) | `ceil((price + 1.60) / 0.877)` → 10 % CM2 + 2.3 % TVA saldo ; commission 0, ads 0 ; identique standard/express | `chfStockxBuyPrice.ts:12-21`, `pricing.ts:33-66, 428-435` | Port sortant réel en DD (1.60 vs 7 WEL, 14.50 Shopify), retours |
| NER, THE, REI, WRK, FAN, HAW, EXL, BAE, VEN, TUS, ALT | `price` | **prix DB tel quel (0 %)** | `pricing.ts:167-179, 412-415` | Tout : la marge est hors feed (NER = 10 % du CA à la commande, `nerMarketplaceMargin.ts:4` ; scrapers = marge « déjà dans le shelf », non vérifiable) |
| Partenaires de la table `Partner` (xnt…) | `price` | `× 1.10`, arrondi 0.05 | `pricing.ts:424-426` | Port, frais |
| GLD / golden | `price` | `(buy + 9.40 ship + TVA import 8.1 % + 1.88 douane) × 1.15` ; MOQ 3 | `pricing.ts:183-192, 260-272, 416-423`, `stockMoq.ts:20-24` | Frais Galaxus, port CH |
| WEL | `price` | `(buy + 7 + 1) / 0.85`, plancher +5 CHF si buy < 10 | `pricing.ts:83-86, 454-471` | — |
| BWZ | `price` | `(buy + port 2/12/21/30) / 0.85` | `pricing.ts:88, 438-451` | — |
| Stock propre | `manualPrice` opérateur (demi Buy Now à l'entrée, `physicalRestockPricing.ts:38-43`) | tel quel, pas de TVA, pas de marge | `inStockOfferPrice.ts`, `offer/route.ts:287-306` | **Aucun contrôle vs coût** (`LocalStockLot.unitCostChf` jamais lu par le feed) |

Incohérences :
1. L'élection compare des prix de vente à contenu de marge hétérogène (STX +12.3 % intégré ; NER 0 % dans le feed, 10 % à la commande ; scrapers inconnu). « Le moins cher » n'est pas « la meilleure marge ».
2. Trois bases de coût StockX dans le code : Galaxus/pckt `× 1.1065 + 20` (`chfStockxBuyPrice.ts`), Shopify verrouillé `stxSourceCostChfFromRaw` `× 1.1065 + 20` (`calcShopifySellPrice.ts:91-93`) mais `calcShopifySellPrice` réellement utilisée `× 1.08 + 20` (`:158`) ; SRP Galaxus `× 1.08 + 20` (`suggestedSellPrice.ts:139`).
3. `GALAXUS_TARGET_NET_MARGIN=0.13` (env) ne s'applique à aucun fournisseur live (STX verrouillé, NER 0 %) : bouton mort. `Partner.targetMargin/shippingPerPair` (`schema.prisma:1604-1608`) : jamais lus (`partnerPricing.ts:23-27`).
4. Multiplicateurs canal GALAXUS tous à 1.0 (`pricingPolicy.ts:25-29`) : code mort.
5. Garde plancher STX cohérente entre offer (`offer/route.ts:315-323`) et zérotage `findUnsafeStxOfferKeys` (`stxUnsafeOfferKeys.ts:28-44`, 0.98 × plancher) — OK.

## 5. Règle proposée et changements

### 5.1 Règle (une seule, par cœur GTIN, évaluée au moment de publier)

1. **Stock propre d'abord.** Si `Σ physique(gtin) > 0` (miroir/WMS) : l'offre est OWN. Clé = la clé déjà connue de Galaxus pour ce produit (alias), prix = prix stock propre avec plancher `coût unitaire + frais + marge mini`, stock = qty propre **seule** (jamais + asks), DD = 1 / route 48h si Bussigny. Tant que qty propre > 0, **aucun achat StockX** pour ce GTIN.
2. **Sinon, le fournisseur le moins cher à marge normalisée, avec stock réel et données fraîches.** Pour chaque candidat : `sell = coût + port réel + frais Galaxus + marge cible`, même formule pour tous ; exclu si stock ≤ 0, données > 48 h (NER inclus), délai > N jours (`leadTimeDays` / `Partner.defaultLeadTimeDays`), MOQ non atteint, catalogue incomplet, bloqué assortiment, verrou `manualStock = 0`. Le gagnant est le `sell` le plus bas parmi les candidats qui atteignent la marge mini.
3. **StockX seulement** s'il est le seul candidat, ou s'il est moins cher que la meilleure alternative de plus que sa pénalité délai/risque (ex. 5 % ou 10 CHF, paramètre).
4. **Jamais de GTIN noir par élimination :** tout filtre qui retire le gagnant réélit le suivant (filtres avant classement, pas après).
5. **Une clé live par produit :** clé d'élection = `SupplierVariant.gtin` normalisé (pas `VariantMapping.gtin`) ; l'export déduplique par cœur GTIN après alias et zérote toute autre clé live du même cœur.
6. **Un seul verrou :** `manualLock/manualPrice/manualStock` fait foi pour Galaxus **et** Shopify (`price_locked` dérivé, pas saisi à part). Un verrou `manualStock = 0` retire la ligne des candidats au lieu de gagner puis publier 0.

### 5.2 Où changer

| Changement | Fichier(s) |
|---|---|
| Ajouter le candidat OWN (miroir physique / `LocalStockLot`) et le score « marge normalisée » ; déplacer verrou, catalogue, assortiment, MOQ, fraîcheur dans le filtre pré-classement (`onExclude`) | `galaxus/exports/gtinSelection.ts:103-120, 122-281` ; appelants `stock/route.ts:231-255`, `offer/route.ts:181-194`, `feedMappingLoader.ts` |
| Clé d'élection = gtin variant normalisé ; backfill des ~3 500 `VariantMapping.gtin` NER désalignés | `gtinSelection.ts:198, 306-311`, `gtinElection.ts`, job one-shot |
| Modèle de coût commun (port par fournisseur, frais Galaxus, délai) ; supprimer `GALAXUS_ZERO_MARGIN_SUPPLIER_KEYS` ou documenter la marge amont ; une seule base de coût StockX | `galaxus/exports/pricing.ts:167-179, 402-474`, `shopify/pricing/calcShopifySellPrice.ts:158` |
| Fraîcheur NER : traiter `ner` comme scraper pour l'âge (ou `lastSyncAt` max 48 h) | `inventory/availableStock.ts:87-90, 297-308`, `inventory/supplierStock/types.ts:195-210` |
| Buyer : lire le miroir physique + `LocalStockLot` avant tout achat (pas seulement le match LOCAL_STOCK) | `lib/stockxAutoCheckout/galaxusBuyCandidates.ts:143-192`, `galaxusNightBuyer.ts:220-243` |
| Golden comme candidat normal (allowlist VPS + MOQ) et retrait de la liste codée AF1 | `galaxus/warehouse/buySourceOverride.ts`, env `GALAXUS_FEED_SUPPLIER_ALLOWLIST` |
| Stand-ins `ner:` retirés quand une clé canonique existe (déjà prévu) | `galaxus/jobs/physicalStockRecovery.ts:179-182` |
| Patch snapshot déclenché par mouvement de stock propre (scan, vente) et pas seulement par refresh STX | `galaxus/exports/feedSnapshot.ts:436-572`, hooks restock/vente |
| Verrou unique Galaxus+Shopify | `shopify/stx/syncShopifyStxPrices.ts:635-638`, `shopify/inventory/convergence.ts:203-212`, `inventory/manualLockStock.ts` |

### 5.3 Garde-fous (tests + assertions export)

- Jamais deux clés live pour un même cœur GTIN (assert dans stock/offer après alias, log + zéro du doublon).
- Jamais le stock propre publié deux fois (stand-in + clé canonique) ni additionné aux asks.
- Jamais d'achat StockX si `Σ physique(gtin) > 0` ou lot ouvert ; `NEVER_BUY_STOCKX` reste le dernier filet.
- Jamais de stock publié depuis une donnée fournisseur > 48 h (toutes sources).
- Jamais de prix STX sous plancher (existe) ; jamais de prix OWN sous `coût + frais`.
- Jamais de gagnant zéroté sans réélection (test : NER verrouillé + STX en stock ⇒ STX publié).

## 6. Résumé (10 lignes)

1. Galaxus élit **une offre par GTIN-14 : le prix de vente ex-TVA le plus bas, stock > 0 d'abord** (`gtinSelection.ts:103-120`) ; aucune priorité fournisseur, délai ou stock propre. Shopify n'a pas d'élection : StockX uniquement + stock physique.
2. Le stock propre n'est pas un candidat : il est **additionné au gagnant (souvent `STX_`)** et vendu au prix StockX s'il n'est pas verrouillé. Aujourd'hui **17 GTIN / 19 unités (≈ 2 900 CHF d'achats StockX exposés)** sont dans ce cas ; 136 autres sont verrouillés (liquidation), 26 n'ont aucune offre.
3. Le feed live est **66 % NER, 34 % STX** (1,73 M d'offres) ; aucun autre fournisseur n'est live. Golden est hors feed (allowlist locale sans `golden`), REI/WEL quasi absents.
4. **≈ 1 000 produits ont deux offres live (NER + STX)** à deux prix : `VariantMapping.gtin` ≠ `SupplierVariant.gtin` sur ≈ 0,3 % des NER (≈ 3 500 lignes) casse l'élection « une clé par produit ».
5. ≈ 2 000 offres STX live ont un NER/GLD moins cher en stock (0,35 % des STX) — même cause pour l'essentiel.
6. Aucune offre live avec fournisseur à 0 détectée (échantillon 5 176), mais **NER n'est plus synchronisé depuis le 12-07** et n'est jamais zéroté sur âge : 1,16 M d'offres sur un stock de 5 jours.
7. 3 437 verrous : 2 950 à stock 0 (dont 1 490 `galaxus-delist` du 2026-11-02), 225 prix STX sous plancher (liquidation voulue), 24 GTIN noirs où le NER verrouillé gagne l'élection puis est zéroté sans réélection du STX.
8. Marges : STX = (ask×1.1065+20+1.60)/0.877 ; NER/REI/… publiés **au prix DB, 0 %** (marge hors feed) ; stock propre = prix opérateur sans contrôle de coût ; `GALAXUS_TARGET_NET_MARGIN`, `Partner.*` et multiplicateurs canal sont morts.
9. Le snapshot complet n'a pas été reconstruit depuis le **12-06** (échecs 12-07 et 12-09) ; seuls les patches STX réélisent.
10. Proposition : stock propre d'abord ; puis moins cher **à marge normalisée** avec stock frais et délai acceptable ; StockX seulement seul ou nettement moins cher ; filtres avant classement ; clé = gtin variant ; un seul verrou ; buyer bloqué par le miroir.

## 7. Questions ouvertes

- Valeurs VPS de `GALAXUS_FEED_SUPPLIER_ALLOWLIST`, `RESOLVER_MERGE_PHYSICAL`, `GALAXUS_FEED_SNAPSHOT_MAX_AGE_HOURS`, `GALAXUS_NER_APPAREL_ONLY` (non lisibles ici ; l'upload du 12-09 colle au snapshot, donc l'âge 48 h est probablement relevé ou le rebuild raté n'a pas invalidé).
- Contrat NER : le `price` NER est-il notre prix de vente Galaxus (0 % feed + 10 % du CA) ? Sinon la comparaison avec STX est fausse.
- Intention de `galaxus-delist:2026-11-02` (1 490 NER/REI) : retrait du produit ou du fournisseur ? Si produit, STX ne devrait pas non plus le vendre ; si fournisseur, STX devrait être réélu.
- Doit-on lister STX quand NER a du stock, et avec quelle pénalité délai (NER France vs StockX 5–10 j) ?
- 1.60 CHF de port/box pour STX en livraison directe : hypothèse ou coût mesuré ?
- Politique de parité prix Shopify / Galaxus pour un même GTIN (formules différentes, lanes express différentes).
- Quelle source fait foi pour le stock propre à terme : miroir Shopify (actuel) ou module Entrepôt (direction 2026-12-07) ? Le buyer et le feed doivent lire la même.
