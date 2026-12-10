# Audit du StockX buyer unifié (lecture seule, origin/main 89c33620)

Fichiers lus en entier : `lib/stockxBuyer/{supervisor,shopifyQueue,policy,rebuyWindow,spendCap,cardAlert,ledger,control,attemptCap,delayCutoff,queueFairness,stuckAlert,slaAlert,unrebuyableAlert,rebuyBlock,refundWatch,refundRelease,refundMail,lineOverride,lineCap,untilInclude,refundPriority,goatWatch,learnings,ownedStock,shopifyStockxAccount}.ts`, `lib/stockxAutoCheckout/{galaxusNightBuyer,shopifyBatchBuy,liveQuote,galaxusPrebuyDedupe}.ts`, `lib/notify/ntfy.ts`, `lib/stockxPaymentDiag.ts`, `scripts/{stockx-buyer,galaxus-night-buyer}.ts`, `docker-entrypoint.sh`, `docs/STOCKX-BUYER.md`; extraits ciblés de `lib/stockxCheckout.ts`, `prebuyDedupe.ts`, `precheckAvailability.ts`, `stockxHistoricalCancelSync.ts`, `app/api/shopify/order-by-name/route.ts`.

Sévérités : **critical** = peut acheter à tort / perdre de l'argent ; **high** = commande client oubliée ou alerte importante muette ; **medium** = comportement faux mais borné ; **low** = défaut mineur ; **noise** = bruit / code mort.

---

## 1. Rebuy après annulation StockX (Shopify)

**Mécanique vérifiée.** `buildCancelRebuyJobs` (`shopifyQueue.ts:415-564`) tourne toutes les 15 min (`STOCKX_BUYER_REBUY_EVERY_MS`, `supervisor.ts:968-977`), même en halt (`supervisor.ts:1116`). Source = `OrderMatch.stockxStatus` contenant CANCEL/REFUND, alimenté par (a) mails refund/cancel de la boîte IMAP promo + HISTORICAL des deux comptes toutes les 30 min (`refundWatch.ts:217-236`), (b) le cron ops alerts / AWB. Fenêtre `REBUY_WINDOW_DAYS = 60` (`rebuyWindow.ts:2`) : match retenu si `shopifyCreatedAt` ≤ 60 j **ou** un `StockxOrderAlert CANCELLED/REFUNDED` (scope shopify, refKey = id du match) ≤ 60 j ; recherche DB sur 120 j. Exclusions : commande Shopify annulée/remboursée, pas de SKU/taille, pas de slug, ligne `FULFILLED` (requête GraphQL live), precheck feed `oos_no_ask` / `excluded_brand` / `no_variant_match` / `too_expensive` (`policy.ts:245-260`). Les jobs rebuy passent par le même `shopifyPhase` : live gate, GOAT, spend cap (`shouldStop`), batch de 5. Ils sont classés comme Express (`supervisor.ts:1015`).

| Sév. | Où | Constat | Reco |
|---|---|---|---|
| **critical** | `stockxCheckout.ts:1950-1959` (`!rebuyOfCancelled &&`), `shopifyQueue.ts:541` (`alreadyRebought: false` codé en dur) | Un rebuy **saute entièrement le prebuy dedupe** (Gmail + achats StockX non liés sur les 2 comptes). Si quelqu'un a racheté la paire à la main sans la lier, ou si une tentative précédente a payé sans numéro, le buyer rachète. `rebuyBlock.ts` (`deja_rachete` via lignes sœurs) existe mais ne sert qu'au mail « non rachetable », pas à la file. | Faire passer le rebuy par `findUnlinkedStockxMatches` en excluant seulement le numéro annulé ; brancher `rebuyBlockReason` dans `buildCancelRebuyJobs` ; supprimer le paramètre `alreadyRebought` ou le calculer. |
| **high** | `shopifyQueue.ts:548` (clé `…:rebuy:<matchId8>`), `policy.ts:46-56` (`bought` = ∞), `supervisor.ts:945-967` (release refund = Galaxus seulement) | `linkAfterBuy` réécrit **la même ligne OrderMatch** (unique par `shopifyLineItemId`). Si le rebuy est lui-même annulé, la clé rebuy est identique et déjà `bought` dans le ledger → la 2e annulation n'est **jamais** rachetée, et rien ne le signale. | Clé rebuy = `…:rebuy:<ancien numéro StockX>` ; ou libérer les états `bought` Shopify du ledger quand le numéro lié devient terminal (comme `releaseRefundedNightBuys`). |
| **high** | `shopifyQueue.ts:353` + `543-546` | Ligne liée à un achat annulé mais refusée par le sweep (precheck `too_expensive`/`sold_out`/`no_slug`/fenêtre dépassée) : exclue de la file ouverte (`lineLinkState !== "none"`) **et** du rebuy → la commande client disparaît. Seul un `log("rebuy skip …")` toutes les 15 min en témoigne ; `noteUnrebuyable` n'est appelé que depuis le chemin mail. | Pousser ces refus dans le ledger comme verdict (`too_expensive`/`no_sellers`) pour qu'ils apparaissent dans report/status/SLA, et dans `noteUnrebuyable`. |
| **medium** | `shopifyQueue.ts:557` (`express: false`), `:531` (precheck `desiredLane: "STANDARD"`) | Le job rebuy perd le choix Express du client : la live gate évalue avec `desired: "STANDARD"` et le GOAT check aussi. Le checkout, lui, re-détecte Express via l'API Shopify (`shopifyBatchBuy.ts:124-162`), donc la lane finale est juste, mais la gate peut laisser passer / refuser à tort. | Lire `express` depuis le cache de lignes (`loadOrderLines`) pour le rebuy. |
| **medium** | `shopifyQueue.ts:510-515` | `fulfillmentByLineId` en échec → « unknown does not block a rebuy » : une ligne déjà expédiée depuis le stock local peut être rachetée si l'API Shopify tousse. | Fail closed (skip ce sweep) ; log + compteur. |
| **medium** | `shopifyQueue.ts:424-440` | `cancelledAt` ne vient que de `StockxOrderAlert` (cron ops). Sans alerte, une commande > 60 j annulée hier est ignorée (`window orderDays=70 cancelDays=na`). | Utiliser `OrderMatch.updatedAt` (mis à jour par `markTerminal`/HISTORICAL) comme date d'annulation de repli. |
| low | `shopifyQueue.ts:503` et `:520` | `urlKeyForSku` appelé deux fois par match, `precheckStockxBuyability` à chaque sweep pour tous les matches annulés sur 120 j. | Mémoriser le slug dans `ready`. |
| noise | `shopifyQueue.ts:482,490,494,500,505,524,544` | Chaque match annulé non rachetable est loggé **toutes les 15 min**, pour toujours. | Logger une fois par (match, raison). |

Réponses courtes : double-achat **possible** (prebuy sauté) ; annulations **ratées** possibles (2e annulation, > 60 j sans alerte) ; spend cap et live gate **respectés**.

---

## 2. File Shopify : ordre, skips, lignes bloquées

**Mécanique vérifiée.** `buildShopifyJobs` (`shopifyQueue.ts:263-383`) : commandes `createdAt ≥ since` (45 j glissants), non annulées, `orderIsBuyable`, non liées d'abord, **plus anciennes en premier**, cache disque des lignes, 12 chargements API max (60 si rien de prêt), **arrêt dès 15 jobs** (`stopAfterJobs: batchSize*3`, `supervisor.ts:1009`). Skips : package protection / pickup / stock physique, stock possédé, `isClearlyNotStockxBuyable`, déjà lié, pas de taille, pas de slug, `STOCKX_BUYER_SHOPIFY_SKIP_ORDERS`. Ensuite `orderQueue` : Express+rebuy, puis plus ancien (`policy.ts:295-301`). Jusqu'à 4 batches de 5 par cycle.

| Sév. | Où | Constat | Reco |
|---|---|---|---|
| **high** | `shopifyQueue.ts:315` + `supervisor.ts:1009-1011` | « Express first » est **battu par `stopAfterJobs`** : le scan s'arrête après 15 jobs **avant** le filtrage par état du ledger. Avec ≥ 15 vieilles lignes ouvertes mais bloquées (too_expensive/no_sellers/needs_review, très courant), une commande Express d'aujourd'hui n'est jamais atteinte : `ordered` est vide → `break`. | Passer `rt.states` à `buildShopifyJobs` pour ne compter que les jobs non bloqués, ou supprimer `stopAfterJobs` (les lignes sont en cache, le coût est faible). |
| **high** | `shopifyQueue.ts:354-362` ; `supervisor.ts:1018-1035` | `no_slug` / `no_size` ne deviennent jamais des jobs → jamais dans le ledger, `report.md`, `status`, ni le SLA (`slaCause` `no_slug`/`no_size` est de fait inatteignable). Une commande sans mapping StockX reste invisible, hors log répété. | Émettre un état `needs_review/no_slug` dans le ledger (ou une ligne SLA) pour ces lignes. |
| **medium** | `shopifyQueue.ts:147-173` ; route `order-by-name:251` renvoie `quantity` | La quantité est ignorée : une ligne qty 2 = 1 job = 1 paire ; après le lien, `lineLinkState = bought` et la 2e unité n'est jamais achetée ni signalée (le modèle `OrderMatch` est unique par ligne). | Au minimum : skip + alerte `needs_review/qty>1` ; idéalement unités comme Galaxus. |
| **medium** | `shopifyQueue.ts:110-117` | `orderIsBuyable` accepte `PARTIALLY_REFUNDED` sans vérifier quelle ligne a été remboursée : sur une commande multi-lignes, la ligne remboursée peut être achetée. | Comparer `refundedAmountChf` à la ligne, ou lire les refunds par ligne. |
| **medium** | `shopifyQueue.ts:185-195` | Entrée de cache non vide **n'expire jamais** : `skip` (stock physique), `express`, `saleChf`, `gtin` figés au premier fetch. Un stock physique arrivé plus tard, ou une correction de livraison, n'est jamais vu. | TTL 24 h sur les entrées non vides. |
| **medium** | `supervisor.ts:317-321`, `attemptCap.ts:28-34` | Chemin « coincé » : `bot_fail` → `parked` 15 min, un essai par 15 min jusqu'à 20 échecs de la même classe (~5 h) → `needs_review/max_attempts` bloqué jusqu'à `release`. `needs_review` d'autres raisons (`prebuy_dedupe`, `inflight_possible_buy`, `paid_no_number`) **n'est pas compté** (`policy.ts:193-196`) → retenté toutes les 3 h pour toujours, **avec ouverture du navigateur** avant que le prebuy ne bloque à nouveau (le prebuy est dans le checkout, après la nav). | Compter ces classes, ou ne pas re-tenter `prebuy_dedupe` sans release. |
| low | `supervisor.ts:155-168` | Fenêtre 45 j : une commande plus vieille non achetée sort silencieusement de la file (le rebuy regarde 120 j). | Alerte une fois quand une ligne ouverte sort de la fenêtre. |
| noise | `shopifyQueue.ts:336-360` | Les 6 `log("shopify skip …")` tournent pour **toutes** les commandes des 45 j à **chaque round** (jusqu'à 4/cycle, cycle = 60 s) → centaines de lignes identiques par minute. | Logger seulement au premier calcul (cache) ou en debug. |

Lignes jamais surfacées : no_slug/no_size, annulé-non-rachetable, qty>1, hors fenêtre 45 j, prebuy_dedupe (Slack côté Galaxus seulement, `galaxusNightBuyer.ts:879-883`).

---

## 3. Phase Galaxus

**Mécanique vérifiée.** `buildNightQueue` (`galaxusNightBuyer.ts:268-378`) : **direct_delivery uniquement** (`QUEUE_SQL:215`), `orderDate ∈ [since, until)`, non archivée/annulée, qty > quantités expédiées, moins `skipOrders`, zippo, never-buy, stock possédé, unités déjà liées (match vivant) ou externes. `since` = `STOCKX_BUYER_GALAXUS_SINCE` (défaut 2026-10-22). `until` = min(`STOCKX_BUYER_GALAXUS_UNTIL`+24 h, cutoff glissant `STOCKX_BUYER_GALAXUS_DELAY_DAYS` (défaut 2) depuis `DELAY_START` 2026-11-12) (`supervisor.ts:604-611`). `until-include.txt` ne contourne que `until`. Lignes entrepôt : seulement via `line-overrides.json` (`FORCE_LINE_SQL`). Forcées : d'abord dans la file, ignorent skip/zippo/never-buy/stock/live gate/GOAT et **la garde de marge** (cap seul : `stockxCheckout.ts:2505-2515`, `:2706 !hasLineCap &&`). `line-caps.json` (par **id de commande**, `lineCap.ts:4-5`) a le même effet sur toutes les lignes de la commande. Par cycle : 40 essais navigateur (`galaxusPerCycle`, défaut code 40, doc 12), 400 lignes traitées, yield après 3 échecs consécutifs.

| Sév. | Où | Constat | Reco |
|---|---|---|---|
| **critical** | `supervisor.ts:719` (aucune garde `dryRun`), `galaxusNightBuyer.ts:830` (`dryRun: process.env.NIGHT_BUYER_DRY === "1"`) | **`--dry` / `STOCKX_BUYER_DRY=1` n'est pas transmis à `processPair`**. `npx tsx scripts/stockx-buyer.ts once --dry --orders=#7661` (exemple de la doc, `STOCKX-BUYER.md:69`) et `buyer_run_once dry` (MCP) lancent une **phase Galaxus réelle** (Place Order) sauf si `NIGHT_BUYER_DRY=1` est aussi posé. `--orders` ne filtre pas Galaxus non plus (`supervisor.ts:636-643`). | Passer `dryRun: rt.cfg.dryRun` dans `processPair`/`runOnce` ; `onlyOrders` ⇒ `galaxus=false` ; supprimer `NIGHT_BUYER_DRY`. |
| **high** | `supervisor.ts:674-739` | Aucun budget temps : 40 essais × ≤ 6 tentatives × page lente + polling 6 min sur `paid_no_number` → une phase Galaxus peut durer des heures pendant qu'une commande Shopify Express attend le prochain cycle. | Budget temps (ex. 15 min) ou re-vérifier la file Shopify Express toutes les N paires. |
| **high** | `supervisor.ts:1043,1109`, `galaxusPhase:676` | `night-buyer.halt` (ex. « inflight … link by hand », `link_fail`, breaker paiement) stoppe **aussi** la file Shopify. Un souci Galaxus bloque les clients. | Halt Galaxus ⇒ sauter seulement la phase Galaxus ; halt global uniquement pour carte/cap/402. |
| **medium** | `supervisor.ts:740-742`, `galaxusNightBuyer.ts:793-815` (`forceCold: true`) | `closeGalaxusSession()` à **chaque fin de phase** : la session « sticky 50 min / rotation après 3 échecs » (`shouldRotateSession`) est morte ; chaque cycle = Chrome froid + `warmThroughGate` jusqu'à 5 navigations. | Garder la session entre cycles (fermer sur idle > N min ou halt). |
| **medium** | `queueFairness.ts:8-10`, `supervisor.ts:735-738` | `browserTried` n'augmente que pour bought/no_sellers/needs_review/parked : un refus **marge sur la page** (`too_expensive`, navigateur ouvert) ne consomme ni slot ni la pause 2,5 s ⇒ le « 40 par cycle » sous-compte. | Compter tout statut issu d'un `processPair` qui a résolu un candidat. |
| **medium** | `queueFairness.ts:39-43`, `supervisor.ts:730-734` | `no_sellers` (verdict légitime : épuisé) compte comme échec : 3 paires épuisées d'affilée ⇒ yield ⇒ fin de phase ⇒ Chrome fermé ⇒ cycle suivant repart à froid. | `no_sellers` ⇒ `ignore`. |
| **medium** | `lineCap.ts`, `stockxCheckout.ts:2706` | Une entrée `line-caps.json` (par commande) désactive la garde de marge pour **toutes** les lignes de la commande, pas seulement la chère. | Cap par ligne (gtin/lineId) comme `line-overrides.json`, ou garder la garde de marge et ne relever que le cap. |
| **medium** | `supervisor.ts:748`, `:762`, `galaxusNightBuyer.ts:862`, `:721` | `resolvePair` (2 requêtes DB + lecture `line-overrides.json`) exécuté **3×** par paire (live gate, GOAT, processPair). | Résoudre une fois, passer le candidat. |
| low | `supervisor.ts:158,170,607` ; `galaxus-night-buyer.ts:34-42` | Offsets fixes `+02:00` / `+01:00` : en hiver `UNTIL` exclut 23 h–24 h du jour inclus, `SINCE` démarre 1 h avant minuit ; `delayCutoff.ts` gère la DST correctement, le reste non. | Utiliser `zurichMidnight` partout. |
| low | `supervisor.ts:172`, `galaxus-night-buyer.ts:44` | Id de commande `208510767` codé en dur comme skip par défaut, dans deux fichiers. | Vider le défaut ; mettre le skip dans un fichier data (`skip-orders.txt`) comme `until-include.txt`. |
| low | `supervisor.ts:604-611` | `effectiveGalaxusUntil` lit `process.env` directement au lieu de `cfg` ; `DELAY_DAYS`/`DELAY_START` absents de la doc et de `configFromEnv`. | Centraliser dans `configFromEnv`. |
| noise | `STOCKX-BUYER.md:12`, `galaxusNightBuyer.ts:2`, `:100` | Doc : « direct delivery + warehouse » (faux : direct seulement), `PER_CYCLE (12)` (code : 40), `SPEND_CAP`, `DELAY_*`, `SHOPIFY_SKIP_ORDERS`, `line-overrides`, `line-caps`, `until-include`, `buyer.env`, `MAX_LINE_FAILS`, `SHOPIFY_ACCOUNT` non documentés. | Réécrire la section Env. |

**Halt carte refusée** (`cardAlert.ts:62-101`) : écrit `buyer.halt` + `night-buyer.halt`, mail Postmark + Slack + ntfy une fois (6 h), note ledger. **Aucun auto-resume** : seul `stockx-buyer.ts resume` (ou MCP `buyer_resume`) efface les deux halts, `card-alert.json` et libère les lignes `card declined…` / `payment_declined` (`control.ts:78-106`). Les fonctions d'auto-heal ne matchent que `paid_no_number` / `inflight` (`supervisor.ts:868-870`, `galaxusNightBuyer.ts:684`). Conforme au design, mais voir §7 pour le piège `resume` + cap.

---

## 4. Double-achat entre phases et redémarrages

Ce qui tient : un seul lock (`night-buyer.lock`, 45 s, `galaxusNightBuyer.ts:465-478`) pour supervisor et legacy ; `attempt` sans `state` ⇒ `reconcileShopifyInflight` (API StockX, `needs_review` si achat non lié) ; `night-buyer-inflight.json` ⇒ `reconcileInflight` ; prebuy dedupe Galaxus sur les 2 comptes ; `linkedBuyBlocksNewPurchase` ; recovery `paid_no_number` par la buying list.

| Sév. | Où | Constat | Reco |
|---|---|---|---|
| **critical** | `app/api/admin/stockx-checkout/route.ts` (`runShopifyBatchBuy`, `runStockxAutoEasyAndEmailRest`, `runShopifyExpressDailyBuy`), `scripts/shopify-express-daily-buy-cron.sh`, `scripts/shopify-cashflow-lag-buy-cron.sh` | Ces chemins d'achat **ne prennent pas le lock** et ne connaissent ni ledger, ni spend cap, ni live gate. Un clic admin « run auto batch » ou un cron encore installé ouvre un 2e Chrome et peut acheter la même ligne que le supervisor (seul le prebuy dedupe, après nav, protège). Installation réelle des crons sur le VPS non vérifiée (absents de `docker-compose`). | Faire passer ces routes par `control.runOnce` (lock) ou les retirer ; vérifier le crontab VPS. |
| **high** | (§1) `stockxCheckout.ts:1950` | Rebuy sans prebuy dedupe. | Voir §1. |
| **medium** | `supervisor.ts:510-523` | Les 5 `attempt` du batch sont écrits **avant** le premier achat ⇒ après un crash, 5 réconciliations StockX (`forceRefresh`) et jusqu'à 5 `needs_review/inflight_possible_buy` (3 h) pour un seul achat possible. | Écrire `attempt` juste avant chaque `runStockxAutoCheckoutForOrder` (callback `onBefore`). |
| **medium** | `supervisor.ts:818,892` | `shopifyLineItemId: key.replace(/\D/g, "")` : pour une clé rebuy `shopify:123:rebuy:9f3a…` les chiffres du suffixe sont concaténés ⇒ id de ligne faux dans la réconciliation (le matcher produit/taille sauve en général, mais la claim par ligne ne marche plus). | Stocker `lineItemId` dans l'événement `attempt`. |
| **medium** | `galaxusNightBuyer.ts:525-547` | `freshUnlinkedBuys` ne lit que **30** PENDING du token Galaxus, 1 page. Au rythme actuel (40 achats/cycle, PENDING = jusqu'à la livraison) un achat non lié peut sortir des 30 premiers ⇒ `recover` rate ⇒ halt ou, pire, `healHaltWithoutInflight` conclut « rien payé » (`:664-674`) et efface le halt. | `first: 100, maxPages: 2-3`, filtrer par date. |
| low | `supervisor.ts:868-912` | Heal `paid_no_number` Shopify : « 0 achat non lié après 20 min » ⇒ release ⇒ rachat. Dépend d'une buying list à jour ; un retard d'indexation StockX > 20 min = double achat (commentaire `:896` le reconnaît). | Allonger à 60 min ou exiger 2 lectures espacées. |
| low | `supervisor.ts:1080`, `control.ts:64` | `start` pendant que le worker tourne : `buyer.on` réécrit ⇒ nouvelle « session » au prochain redémarrage ⇒ `session-spend.json` ignoré ⇒ cap remis à 0 sans le dire. | `start` ne doit pas réécrire `buyer.on` s'il existe. |

---

## 5. Alertes / ntfy / logs

| Sév. | Où | Constat | Reco |
|---|---|---|---|
| **high** | `lib/notify/ntfy.ts:29-37,56-57` ; clés `supervisor.ts:248` (`halt:<raison>`), `galaxusNightBuyer.ts:788` (`stockx-login`) | La dédup ntfy est **définitive** (fichier, 400 clés FIFO). « Plafond atteint / cap 6k », « proxy_402 », « Session StockX morte » ne sonnent qu'**une fois dans la vie du buyer** ; la 2e fois est muette. Slack n'a pas ce problème (mais pas de dédup du tout). | Dédup avec TTL (clé + jour) ; pour les halts, jamais de dédup. |
| **high** | `supervisor.ts:296-305`, `rt.escalated` créé à `:1065` | Escalade « unknown failure x≥3 » : calculée sur **tout** `learnings.jsonl` (jamais purgé) avec une mémoire **en RAM** ⇒ à **chaque redémarrage/deploy**, le premier échec déclenche un Slack par signature historique ≥ 3. Liste qui ne fait que grossir. | Persister `escalated`, ou ne compter que les 24 h. |
| **high** | `stuckAlert.ts:60-85` | Chaque nouvelle ligne coincée envoie **mail + Slack + ntfy avec la liste complète**. Une panne Chrome/proxy qui coince 30 lignes = 30 mails identiques à 30 lignes. | Un digest par heure ; ne lister que les nouvelles. |
| **medium** | `slaAlert.ts:38,51-53,117-142` | SLA par (ligne, cause) : la cause change (open→margin→oos→open) ⇒ jusqu'à 6 mails/ntfy par ligne ; `open` couvre `retry`/`parked` ⇒ toute ligne > 48 h qui rate une fois une page Cloudflare déclenche un mail. | Une alerte par ligne, cause mise à jour dans le digest quotidien. |
| **medium** | `supervisor.ts:575` + `:294` (playbook `proxy_402` halt_all) | 402 LemonPrime : `halt()` appelé deux fois (Slack ×2, ntfy ×2 textes différents). | Garder l'un des deux. |
| **medium** | silencieux | Aucune alerte quand : `buildCancelRebuyJobs` échoue (`:971-974`), IMAP refund cassé (`refundWatch.ts:225`), live gate indisponible (compteur seulement, `:382-385`), `loadOwnedStockIndex` échoue, `shopify load fail` en continu, `saveSessionSpend` échoue (`:259`, le cap est alors perdu au redémarrage), tous les batches Shopify échouent pendant des heures (heartbeat toujours vivant ; seul `lastError` dans `status.json`). | Compteurs d'échecs consécutifs ⇒ une alerte ntfy après N. |
| low | `supervisor.ts:1111` | `halted: …` loggé toutes les 60 s (1 440 lignes/jour). | Logger au changement d'état. |
| low | `supervisor.ts:422-429` | GOAT compare au prix **feed** (`precheck.expectedBuyChf`) alors que la live quote vient d'être lue (`gate.hint` à `:499`, non transmis). | Passer `hint.lanes` comme référence. |
| noise | `supervisor.ts:486-500` | Live gate : un `attempt` ledger + log par refus (sans navigateur) ⇒ le ledger grossit sans achat. | Événement `note` léger. |

---

## 6. Code mort, legacy, doublons, knobs confus

| Sév. | Où | Constat | Reco |
|---|---|---|---|
| **high** | `docker-entrypoint.sh:24-34`, `scripts/galaxus-night-buyer.ts` | Boucle legacy toujours là : si `night-buyer.on` réapparaît, un buyer **sans** spend cap, live gate, délai, overrides, dédup Galaxus, ni ledger, avec `UNTIL=2026-11-05` codé en dur, se bat pour le lock avec le supervisor. | Supprimer le bloc entrypoint + le script + `writeReport`/`REPORT_FILE`/`ON_FILE` du module. |
| **medium** | `shopifyBatchBuy.ts:124-162,371` | `resolveExpressFlags` refait un appel Shopify `order-by-name` **par item** alors que le supervisor connaît déjà `express` (champ `ship` existe mais n'est pas passé). Budget API Shopify gaspillé à chaque batch. | `ship: j.express ? "EXPRESS" : "STANDARD"` dans `shopifyPhase`, supprimer `resolveExpressFlags`. |
| **medium** | `ledger.ts:33-36,86-88` ; `supervisor.ts:942` (chaque cycle), `:296` (chaque échec), `:883` | `ledger.jsonl` et `learnings.jsonl` ne sont jamais compactés et sont relus **en entier** à chaque cycle / échec. Croissance infinie ⇒ I/O et latence qui augmentent chaque semaine. | Snapshot + rotation (états terminaux > 30 j), ou SQLite. |
| **medium** | `supervisor.ts:782-803`, `control.ts:127-138`, `galaxusNightBuyer.ts:419-425` | Deux sources de vérité Galaxus : `night-buyer-state.json` (décide) + miroir ledger (affiche). `release` doit toucher les deux ; les `failCounts` existent dans les deux formats. | Faire du ledger la seule source (ou l'inverse). |
| **medium** | 7 mécanismes d'exclusion/inclusion | `STOCKX_BUYER_GALAXUS_SKIP_ORDERS` (env), `STOCKX_BUYER_SHOPIFY_SKIP_ORDERS` (env, non doc), `until-include.txt`, `line-overrides.json`, `line-caps.json`, `stockx-never-buy.json`, `hold` ledger. Formats différents (env/txt/json/jsonl), portées différentes (commande/ligne/gtin/titre). | Un seul fichier `buyer-rules.json` (skip / include / force / cap / hold) + une commande CLI. |
| low | `supervisor.ts:180`, `shopifyBatchBuy.ts:359` | `STOCKX_BUYER_MAX_ALL_IN_CHF` défaut 1 000 000, écrasé par `min(…, 1500)` : ne peut que baisser. Knob trompeur. | Supprimer ou documenter « ≤ 1500 ». |
| low | `supervisor.ts:1105` vs `galaxusNightBuyer.ts:843-844` | Deux kill switches (`buyer.on`, `night-buyer.on`) ; `processPair` par défaut lit l'ancien. | Supprimer `ON_FILE` legacy. |
| noise | `shopifyBatchBuy.ts:626-690` | Cohortes d'octobre `SHOPIFY_STANDARD_BATCH_13` / `SHOPIFY_BUY_OK_9` codées en dur (utilisées par `scripts/shopify-batch-buy.ts` et la route admin). | Supprimer. |
| noise | `goatWatch.ts:166-182` | Branche KicksDB `/goat/products` (pckt est en prod depuis #641). | Supprimer. |
| noise | `galaxusNightBuyer.ts:617-632` (`recoverWithPolling`, `getNoOrderStreak`, `resetNoOrderStreak`), `spendCap.ts:47-52` (`isSpendCapHalt`), `rebuyBlock.ts` (seulement pour le mail) | Exports sans appelant hors tests. | Supprimer. |
| noise | `lib/stockxBuyer/kickdbSku.test.ts` | Teste `kickdbIdFromSupplierSku` de `shopifyQueue.ts` ; nom de fichier trompeur. | Fusionner dans `shopifyQueue.test.ts`. |
| noise | `galaxusNightBuyer.ts:62-66,427-453` | `night-buyer-report.md` n'est écrit que par le script legacy. | Supprimer avec le legacy. |

---

## 7. Spend cap

**Comptage** : réel uniquement (`!dryRun`), montant = **total page** après promo renvoyé par le checkout (`stockxCheckout.ts:2244-2249`, `shopifyBatchBuy.ts:565-567`) ; Galaxus = `night[k].totalChf` (`supervisor.ts:727`). Pas d'estimation. **Session** = contenu de `buyer.on` (`supervisor.ts:1080`) ; `session-spend.json` persiste à travers les redémarrages entrypoint ; relever le cap garde le dépensé (`spendCap.ts:34-44`). **Atteint** : halt « cap 6k » (Slack + ntfy), file Shopify arrêtée avant le prochain checkout (`shouldStop`), Galaxus `break` ; refund watch + rebuy sweep continuent.

| Sév. | Où | Constat | Reco |
|---|---|---|---|
| **high** | `supervisor.ts:263-276,989`, `control.ts:78-106` | **Piège `resume`** : après « cap 6k », `resume` efface le halt mais `rt.spentChf` reste en RAM et `session-spend.json` n'est pas remis à zéro ⇒ `capAlreadyHit` re-halte au cycle suivant (nouveau Slack ; ntfy muet à cause de la dédup). Relever le cap dans `buyer.env` n'agit qu'au redémarrage du process. Seul `stop`+`start` (nouveau `buyer.on`) ou `kill` du process après édition de `buyer.env` débloque. Rien de tout cela n'est documenté. | `resume` ⇒ si halt = cap : exiger `--new-session` ou `--cap=` et réécrire `session-spend.json` ; recharger `buyer.env` à chaud ; documenter. |
| **medium** | `spendCap.ts:14-18` ; `galaxusNightBuyer.ts:1003` (`totalChf: null`), `policy.ts:223` | Achats sans total (recovery après « paiement refusé » Galaxus, `paid_no_number` lié plus tard par un humain, `bought_recovered`) **ne sont pas comptés** ⇒ cap sous-évalué. | Compléter depuis `amount` de la buying list (`freshUnlinkedBuys` l'a) ou `OrderMatch.supplierCost`. |
| **medium** | `supervisor.ts:259` | `saveSessionSpend` avale l'erreur ; disque plein/permission ⇒ au redémarrage le cap repart de 0. | Logger + ntfy ; refuser d'acheter si la sauvegarde échoue. |
| low | `supervisor.ts:1080` | `sessionId = "pid:<pid>"` si `buyer.on` vide ⇒ chaque redémarrage = nouvelle session = cap remis à 0. | Toujours écrire un id dans `buyer.on`. |
| low | sémantique | « Session » n'est ni par jour ni par mois : c'est « depuis le dernier `start` ». Le nom `SPEND_CAP_CHF` le laisse deviner. | Renommer `STOCKX_BUYER_SESSION_CAP_CHF` ou passer à un cap journalier. |

---

## Top 10 (priorité)

1. **critical** — `--dry`/`STOCKX_BUYER_DRY` ignoré par la phase Galaxus (`supervisor.ts:719`, `galaxusNightBuyer.ts:830`) ; `--orders` ne limite pas Galaxus. Un « dry run » documenté peut acheter.
2. **critical** — Rebuy sans prebuy dedupe (`stockxCheckout.ts:1950`, `shopifyQueue.ts:541`) : double achat possible après rachat manuel non lié.
3. **critical** — Routes admin + crons d'achat hors lock/ledger/cap (`app/api/admin/stockx-checkout/route.ts`, `scripts/shopify-*-buy-cron.sh`) : à retirer ou verrouiller ; vérifier le crontab VPS.
4. **high** — « Express first » cassé par `stopAfterJobs` sur les 15 plus vieux jobs avant filtrage ledger (`shopifyQueue.ts:315`, `supervisor.ts:1009`).
5. **high** — Commandes client invisibles : no_slug/no_size, annulé-non-rachetable, 2e annulation (clé rebuy déjà `bought`), qty > 1 (`shopifyQueue.ts:353-362,548`).
6. **high** — Dédup ntfy définitive : cap/402/session morte ne sonnent qu'une fois dans la vie du buyer (`ntfy.ts:29-57`). Piège `resume` après cap (`supervisor.ts:263-276`, `control.ts:78`).
7. **high** — Phase Galaxus sans budget temps et halts Galaxus qui bloquent Shopify (`supervisor.ts:674-739,1043,1109`).
8. **high** — Bruit : Slack d'escalade rejoué à chaque deploy (`supervisor.ts:296-305`), mail « lignes coincées » × N avec liste complète (`stuckAlert.ts:69`), `shopify skip` × centaines/min, `rebuy skip` × 15 min, `halted` × 60 s.
9. **medium** — Legacy à supprimer : bloc `night-buyer.on` de l'entrypoint + `scripts/galaxus-night-buyer.ts`, cohortes codées en dur, branche KicksDB, exports morts ; doc `STOCKX-BUYER.md` fausse (warehouse, PER_CYCLE 12, knobs manquants).
10. **medium** — Simplifications structurelles : session Chrome Galaxus fermée à chaque cycle (sticky inutile), `resolvePair` ×3, `resolveExpressFlags` (appels Shopify inutiles), ledger/learnings jamais compactés, double état Galaxus, 7 mécanismes de règles à fusionner, offsets `+02:00` codés en dur.
