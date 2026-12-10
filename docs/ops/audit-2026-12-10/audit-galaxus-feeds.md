# Audit flux de données Galaxus — 2026-12-10 (lecture seule)

Code lu dans `/Users/resell-lausanne/Projects/sfd-delr` (origin/main 377d7a7f + patch DELR). DB : `DIRECT_URL`, chaque requête dans `BEGIN READ ONLY … COMMIT`, `SET LOCAL statement_timeout='60s'`, requêtes lourdes en `TABLESAMPLE`. Aucune écriture, aucun appel externe (ni Galaxus, ni VPS, ni GitHub). Heures en UTC sauf mention. Horodatage des requêtes : 2026-12-10 01:33–02:10Z.

## Résumé en 10 lignes

1. Ce qui part réellement vers Galaxus aujourd'hui : **stock + prix uniquement**, 1 run `stock-price` de ~2 h toutes les ~2 h (dernier OK 2026-12-09 21:32→23:25Z, 1 733 462 lignes stock / 1 733 440 lignes prix, SFTP `ftp.digitecgalaxus.ch`). Contenu positif : **NER ≈1,17 M lignes + STX ≈560 k** ; tout le reste (REI, ALT, HAW, WEL, VEN, BWZ, WRK, XNT…) est envoyé à **0** ou absent.
2. **Master/specs (fiches, images, catégories) ne sont plus poussés depuis le 2026-12-07 16:23Z** : le cron `push-master-specs` est en pause ; aucune alerte car le contrôle de santé vit dans le tick, lui aussi en pause.
3. **Le snapshot stock/offer est invalide depuis le 2026-12-08 04:59Z** (`rebuiltAt` 12-06 + 48 h) → chaque push refait un export live complet de la DB (10 min → **2 h 04 en moyenne**), les patches pckt sur le snapshot sont faits mais jamais servis, et rien ne reconstruit (cron 02:00 et watchdog en pause ; la reconstruction manuelle du 12-09 23:47Z est tombée en `FAILED` à 15 min, `maxAttempts=1`).
4. Conséquence mesurée : **latence vente → stock Galaxus p50 = 11–13 min (29.11→02.12) → 312 min, p90 560 min le 09.12**. Fenêtre de survente ×25.
5. **Le worker feed boucle en crash** : 35 runs perdus en 14 j, 7 redémarrages le 09.12. Déclencheur : un run `stock` et un run `stock-price` démarrent en parallèle (aucun garde « sous-scope actif » au démarrage d'un sur-scope), les deux exports live meurent à ~57 min ; la reprise re-queue en `triggerSource:"manual"`, ce qui désactive le chemin snapshot et le saut de validation → run encore plus lourd, **8/8 runs manual ont échoué**.
6. Les 65 erreurs `_put: Write stream error … tmp_StockData_resell_lausanne.csv` (26.11→07.12) = **100 % de chevauchement** avec un run `stock` concurrent qui écrit le même fichier temporaire `tmp_<nom>` ; impact données faible (l'autre run a réussi, prochain upload OK ≤ 7 min), mais même cause racine que le point 5.
7. **NER (⅔ du feed) : dernière livraison fournisseur 2026-12-05 20:25Z** (cadence habituelle 2–4 j), dernière application aux `SupplierVariant` 2026-12-07 18:19Z ; `partner-stock-sync` (tick, 5 h) en pause → la prochaine livraison ne sera pas appliquée. Les stocks NER sur Galaxus ont 4,5 jours.
8. Disponible mais non envoyé (par conception ou par donnée manquante) : **≈350 k variantes STX en stock sans GTIN** (29 % des STX en stock, confirmé sur 300 échantillons : 299 sans GTIN aussi dans `VariantMapping`) ; **≈290 k lignes en stock de fournisseurs désactivés** (REI 87 k, EXL 91 k, ALT 27 k, HAW 26 k, BWZ 22 k, BAE 9 k, WRK 6,6 k, VEN 5,8 k, WEL 4,5 k, FAN 4,5 k) + XNT 31 k bloqué ; **GLD absent du feed depuis le 07.12** (3 569 clés encore ACTIVE côté CLS, cause non identifiée dans le code).
9. **162 468 clés `ChannelListingState` GALAXUS ACTIVE (dernier push >0) ne figurent plus dans le CSV** (NER 102 938 dont les `SupplierVariant` ont été supprimés, XNT 24 140, STX 8 798, GLD 3 569…) : aucun zéro n'est jamais émis pour une clé sans `SupplierVariant`. Si Galaxus conserve le dernier stock (ce que le code affirme), ce sont des offres fantômes. Peu de preuves de dégâts commerciaux à ce jour (2 lignes de commande/semaine sur des clés sans SV).
10. Crons en pause qui comptent pour Galaxus : `push-master-specs` (à reprendre tel quel), `stock-price-flow` (**seule** chose utile : son étape `run_snapshot_rebuild` ; ses pushes stock/prix sont redondants), tick → `partner-stock-sync`, `gld-refresh`, watchdog snapshot, contrôles de santé, santé des imports partenaires. Redondants : `stx-refresh`/`stx-hot-refresh` (pckt fait le travail), `multichannel-stock-sync` (pousse un `stock-price` toutes les 15 min), `stx-full`.

## Constats classés par impact (avec preuves)

### C1 — Snapshot stock/offer invalide depuis le 08.12 → exports live de 2 h, patches perdus, latence ×25 (impact : survente, prix StockX périmés sur Galaxus)

- `GalaxusFeedSnapshotMeta.rebuiltAt = 2026-12-06T04:59:12Z` ; `galaxus/exports/feedSnapshot.ts:168-195` : `GALAXUS_FEED_SNAPSHOT_MAX_AGE_HOURS` défaut 48 → `isFeedSnapshotReady()` faux depuis le 08.12 04:59Z → `tryExportCsvFromSnapshot` renvoie `null` (`:734-739`) → `runFeedUpload.ts:408-413` exporte en live (`/api/galaxus/export/stock?all=1`, `offer?all=1`, exécuté in-process dans le worker via `galaxus/ops/internalExportGet.ts`).
- Durée moyenne des runs `stock-price` OK : 7–12 min (26.11→02.12), 24–54 min (03→06.12), 91 min (07.12), **124 min (08–09.12)**. Les runs du 08–09.12 démarrent exactement à 05:00Z le 08.12 (stock/inventory-sync 05:00→07:21, 140 min, tué).
- Patches faits pour rien : `GalaxusFeedOfferSnapshot` échantillon 5 % : 2 793 / 28 529 lignes STX (9,8 %) `updatedAt ≥ 08.12` (pckt → `patchFeedSnapshotsForProviderKeys`, `canPatchFeedSnapshotTables()` vrai car rowCount>0) — mais jamais servies.
- Personne ne reconstruit : (a) cron 02:00 UTC `galaxus-ops-cron.sh stock-price-flow` → `run_snapshot_rebuild` (`scripts/run-feed-snapshot-rebuild.ts`) **en pause** ; (b) watchdog `galaxus/ops/snapshotWatchdog.ts` appelé seulement dans `galaxus/ops/tick.ts:318-326` → tick **en pause** ; (c) `stxRefreshFeedPush.ts:228-243` n'invalide/reconstruit qu'au-delà de 150 k clés par vague ; (d) job manuel `ops-feed-snapshot-rebuild` 2026-12-09 23:47Z : `GalaxusJobQueue` → `FAILED` à 00:02Z « stale lock released with no attempts left » (`galaxus/jobs/queue.ts:40` `WORKER_STALE_MS` 15 min, `maxAttempts=1`, payload `origin: http://localhost:3000`) ; `GalaxusJobRun` toujours `finishedAt = startedAt` à 01:40Z (sort inconnu). Historique : 20 OK (3–4 h chacun), KO 12-05 14:54 (worker mort), 12-07 01:00→09:16 `57014 statement timeout` sur `channelListingState.findMany`.
- Latence vente → Galaxus (trigger `stock`/`price` inventory-sync/shopify-post-sale → fin du 1er run OK contenant le stock) :

| jour | n triggers | p50 min | p90 min |
|---|---|---|---|
| 29.11 → 02.12 | 225–365/j | 11–13 | 18–29 |
| 05.12 | 417 | 27 | 73 |
| 07.12 | 68 | 140 | 266 |
| **09.12** | 159 | **312** | **560** |

- Depuis le 2026-12-08 04:49Z aucun run de scope `stock` ou `price` n'a réussi : tous les triggers de vente sont « couverts » par les runs `stock-price` de 2 h (`GalaxusFeedTrigger` stock/inventory-sync : 444 DONE, **2 005 FAILED** = coalescés `feedPipelineCore.ts:402-418`).

### C2 — Boucle de crash du worker feed : runs parallèles + re-queue « manual » (impact : 35 runs perdus/14 j, 7 redémarrages le 09.12, fenêtres de 2–5 h sans push)

- Chronologie 09.12 : `stock`/inventory-sync 03:28:42 + `stock-price`/stx-refresh 03:30:25 → tous deux « Feed executor restarted mid-run (crash recovery) » à 04:25 ; idem 13:35:29 + 13:36:04 → 14:33. Idem 08.12 05:00 + 05:02 → 07:21. **3 clusters sur 3 commencent par deux exports live simultanés dans le même process** (`NODE_OPTIONS --max-old-space-size=10240`, `docker-compose.yml:147`).
- Cause code : `feedPipelineCore.ts:283-308` `SCOPE_COVERAGE`/`supersetRunActive()` ne regarde que les **sur-scopes** ; `startFeedPushAsync` (`:700-729`) et `tryStartPendingFeedPush` (`:770-782`) démarrent un `stock-price` alors qu'un `stock` tourne. `coalesceDuplicatePendingTriggers` ne traite que les PENDING, pas un sous-scope déjà RUNNING.
- Aggravation : `recoverFeedRunsAfterExecutorRestart` re-queue avec `triggerSource: "manual"` (`feedPipelineCore.ts:266`). Or `feedExecutor.ts:34-39` ne saute la validation que pour `shopify-post-sale|inventory-sync|stx-refresh` et `feedSnapshot.ts:208-216` n'utilise le snapshot que pour ces mêmes sources → le run de reprise fait export live **+ `check-all`** (`runFeedUpload.ts:474-486`, boucle complète sur `VariantMapping`, `check-all/route.ts:704`). Résultat : runs `stock-price`/manual **0 OK / 8 KO en 14 j**, morts à 144–147 min (les runs stx-refresh réussis durent 113–132 min).
- Garde-fou `GALAXUS_FEED_CRASH_REQUEUE_MAX=3`/2 h (`:19-27`) finit par arrêter la boucle ; alerte `notifyGalaxusFeedCrashLoop` → Slack non configuré sur le VPS (audit-ops §3) → e-mail vers l'expéditeur seulement.
- Non vérifié (pas d'accès VPS dans cet audit) : `docker inspect worker-galaxus-feed` → `OOMKilled`, `RestartCount` ; `docker compose logs worker-galaxus-feed --since 48h | grep -i "heap\|killed\|drain"`.

### C3 — Master/specs plus poussés depuis le 07.12 16:23Z (impact : nouvelles fiches/images/catégories invisibles ; sans alerte)

- `GalaxusExportManifest` master/specs : 13 uploads en 14 j, dernier **2026-12-07 16:23Z** (2 204 021 / 7 197 670 lignes), tous `triggerSource: manual`. Snapshot master/specs `rebuiltAt` 2026-12-07 14:48Z.
- Cron `0 4 * * * galaxus-ops-cron.sh push-master-specs` en pause (chemin autonome COPY → CSV → SFTP, `scripts/galaxus-ops-cron.sh` `run_master_specs_copy_push`). Côté worker, `requestFeedPush` refuse master-specs/scraper (`feedPipelineCore.ts:902-907`) et `runFeedUpload.ts:321-347` refuse le build live (OOM) → **le cron est l'unique chemin**.
- `checkGalaxusMasterSpecsFeedHealth` (alerte > 26 h, `feedPipelineCore.ts:942,1010-1058`) n'est appelé que dans `tick.ts:300-307` → en pause → silence.
- Atténuation : 0 `KickDBProduct` créé depuis le 07.12 14:48Z (`pcktChangesWorker.ts:38` `PCKT_INGEST_UNKNOWN_MAX=0` : seuls les produits connus sont rafraîchis) → peu de nouvelles fiches STX en attente ; les lignes NER du 05.12 sont déjà dans le master. L'écart grandit chaque jour (images, catégories, nouvelles tailles).

### C4 — NER figé depuis le 07.12 18:19Z, prochaine livraison non appliquée (impact : survente sur ≈1,17 M lignes, ~8 commandes NER/jour)

- `PartnerUpload` NER : 2026-12-05 20:25Z (1 246 854 lignes, COMPLETED) ; précédentes 01.12, 29.11, 28.11, 25.11, 23.11, 20.11, 16.11, 13.11 → cadence 2–4 j ; **aucune depuis le 05.12** (4,5 j).
- `SupplierVariant` NER : `max(updatedAt)` = 2026-12-07 18:19Z (échantillon 2 %, 24 498 lignes) = dernier `ops-partner-stock-sync` (`GalaxusJobRun` 2026-12-07 17:18Z). `partner-stock-sync` = tick 5 h (`galaxus/ops/jobDefinitions.ts:12`) → en pause.
- Santé des imports partenaires (`checkPartnerFeedImportHealth`, seuil 2 j) uniquement dans `tick.ts:328-336` → en pause → aucune alerte sur l'absence de fichier NER.
- Commandes Galaxus 14 j : NER 112 lignes / 109 commandes ; STX 400 lignes / 225 commandes.

### C5 — Clés ACTIVE côté CLS absentes du feed : offres potentiellement fantômes (impact : commandes non livrables si Galaxus conserve le dernier stock ; à vérifier au portail)

- `ChannelListingState` GALAXUS : 512 379 ACTIVE ; les 4 uploads du 09.12 n'en ont touché que 349 503 (NER 179 480, STX 170 429, REI 1, WEL 1) via `syncGalaxusListingStockFromCsv` (`galaxusWasLiveKeys.ts:132-188`, UPDATE uniquement). **162 468 ACTIVE non touchées** : NER 102 938, XNT 24 140, STX 8 798, ALT 6 907, HAW 5 847, GLD 3 569, WRK 2 890, REI 1 239, BAE 1 115, WEL 1 042, VEN 1 039, FAN 997, BWZ 957, EXL 918, OLU 51, BLD 20, TUS 1.
- Échantillon 60 : 0 dans `GalaxusFeedStockSnapshot`, 0 dans `GalaxusFeedMasterSnapshot`, 53 sans `SupplierVariant` (NER supprimées par `partnerSync.ts:234` `deleteMany` stock 0), 7 avec SV stock>0 mais filtrées (XNT bloqué, ALT/HAW désactivés, STX ×2).
- Le CSV stock ne contient un zéro que pour un **candidat** existant (`stock/route.ts:322-337, 503-525, 614-623, 635-640` ; éligibilité `loadGalaxusDelistZeroEligibleKeys`) : une clé sans `VariantMapping`/`SupplierVariant` ne reçoit jamais de ligne. Le code affirme que l'omission laisse l'offre vivante (`feedEligibility.ts:69-72`, `stock/route.ts:634, 828-829`, incident DualSense 2026-10).
- Preuves de dégâts : lignes de commande 14 j dont la clé n'a plus de SV : NER 33 / STX 2, presque toutes du 25–29.11 (SV supprimés ensuite) ; semaine du 06.12 : 2 lignes. Pas de preuve d'un flux de commandes fantômes actuel — risque, pas sinistre constaté.

### C6 — `_put: Write stream error` ×65 : collision de fichier temporaire entre scopes parallèles (impact données faible, cause racine commune avec C2)

- 64/64 échecs `stock-price` + 1/1 `stock` chevauchent un run `stock` ou `stock-price` **concurrent et réussi** (ex. 07.12 21:30:05 `stock` OK vs 21:30:45 `stock-price` KO). `runFeedUpload.ts:732` même `stockName` ; `galaxus/edi/sftpClient.ts:73-77` `tmp_${filename}` fixe + `rename`. Après l'échec, le prochain upload stock OK arrive en p50 5 min / max 7 min → Galaxus n'est pas resté périmé. Plus d'occurrence depuis le 07.12 car le cas parallèle finit désormais en crash (C2).

### C7 — Disponible mais non envoyé : GTIN manquants STX, fournisseurs désactivés, XNT, GLD (impact : chiffre d'affaires non adressé ; majoritairement par conception)

| Raison | Volume (éch. ×, arrondi) | Preuve |
|---|---|---|
| STX en stock sans GTIN | **≈350 k** (3 512 / 11 867 = 29,6 % des STX stock>0, éch. 1 %) ; 299/300 n'ont pas non plus de GTIN dans `VariantMapping` | `trmExport.ts:44-77` `gtin: { not: null }` + statuts `MATCHED/SUPPLIER_GTIN/PARTNER_GTIN` |
| STX > 500 CHF marque non-focus | ≈17 k (170/11 867) | `stxFeedGate.ts:30,97-104` |
| STX ≥ 10 000 CHF | ≈100 | `stxFeedGate.ts:93` |
| Fournisseurs désactivés (REI, WEL, EXL, ALT, HAW, VEN, WRK, FAN, BAE, BWZ) | ≈290 k lignes stock>0 (REI 87 k, EXL 91 k, ALT 27 k, HAW 26 k, BWZ 22 k, BAE 9 k, WRK 6,6 k, VEN 5,8 k, WEL 4,5 k, FAN 4,5 k) → envoyées à 0 ou absentes | `assortmentPolicy.ts:626-634` liste par défaut ; REI allowlist statique `reiGalaxusAllowlist.ts` (ventes nouvelles n'y entrent pas) ; snapshot stock REI 2 885 éch. **100 % qty 0** |
| XNT (marque bloquée) | ≈31 k | `feedEligibility.ts:24-33` |
| GLD / Golden | ≈950 SV stock>0, 3 569 clés CLS ACTIVE (dernier push 06.12 20:17Z) ; **0 ligne GLD** dans le snapshot stock (éch. 5 %) | code dit « GLD allowed » (`gtinSelection.ts:137`), mapping `supplierKey='golden'` `SUPPLIER_GTIN` ; `GALAXUS_FEED_SUPPLIER_ALLOWLIST` est défini (nom présent dans `.env`, valeur VPS inconnue) ; `gld-refresh` en pause depuis le 07.12 11:26Z |
| NER hors textile/chaussures | non chiffré | `nerApparelOnly.ts` |
| Images | `imageSyncStatus` PENDING ≈220 k, `image-sync` 2 000/jour (`tick.ts:157`) → jamais rattrapé ; master utilise l'URL source upscalée si non hébergée (`productImages.ts:81-128,159-200`) → impact faible | |

### C8 — Fragilité du job de reconstruction snapshot (impact : C1 se reproduira)

- `GalaxusJobQueue` : les 5 derniers `ops-feed-snapshot-rebuild` portent tous « stale lock released with no attempts left » (même les COMPLETED) → le reaper 15 min (`queue.ts:40`) n'est pas tenu à distance par un heartbeat (`touchJob` `queue.ts:150` non appelé pendant les 3–4 h de rebuild) ; `maxAttempts=1` → aucune reprise si le worker ops-background est recréé (déploiement) ; 12-07 : `channelListingState.findMany` → `57014`.
- `isFeedSnapshotRebuildRunning` (`feedSnapshot.ts:64-81`) considère la run « en cours » 2 h → un job mort bloque les relances (409) pendant 2 h.

### C9 — Observabilité : alertes mortes, statuts trompeurs

- `feedFailureAlert.ts:8-10` : Slack via `GALAXUS_ALERT_SLACK_WEBHOOK_URL|BEATBOT_…|SLACK_WEBHOOK_URL` — non définis sur le VPS (audit-ops §3) → e-mail vers `POSTMARK_FROM_EMAIL`.
- `checkGalaxusPriceFeedHealth` (seuil 60 min, `feedPipelineCore.ts:937-940`) et master-specs health : uniquement dans le tick (pause). Le worker feed n'a aucun contrôle de santé.
- `GalaxusFeedTrigger.status='FAILED'` pour 3 353 triggers coalescés (`feedPipelineCore.ts:415-418`) → faux négatifs dans tout tableau de bord.
- `docs/ops/audit-2026-12-07/audit-ops.md:132` classe `RESOLVER_MERGE_PHYSICAL` « lu nulle part, à supprimer » : **faux**, lu dynamiquement par `shopify/inventory/physicalAvailability.ts:48-56` (`process.env[FLAG_ENV]`) et il conditionne la fusion du stock physique (Bussigny/entrepôt) dans le feed Galaxus (`stock/route.ts:460-466, 584-606`). À ne pas supprimer.

### C10 — Crons/jobs en pause : ce qui compte pour Galaxus

| Élément (pause) | Rôle Galaxus | Verdict |
|---|---|---|
| `push-master-specs` 04:00 UTC | seul chemin master/specs | **reprendre** |
| `stock-price-flow` 02:00 UTC | pushes stock/prix redondants (pckt pousse déjà toutes les 2 h) ; **mais** seule reconstruction nightly du snapshot | reprendre **l'étape rebuild seule** |
| tick → `partner-stock-sync` (5 h) | applique NER/REI/WEL aux SV + `recoverPhysicalStockForGalaxus` | **reprendre** |
| tick → `gld-refresh` (10 h) | prix/stock Golden | reprendre si GLD doit être vendu |
| tick → watchdog snapshot, health feed/master, santé imports partenaires | détection C1/C3/C4 | **reprendre** (ou déplacer dans le worker feed) |
| tick → `stx-refresh`, `stx-hot-refresh` | shard KickDB → remplacé par pckt (`WORKERS-KEEP-KILL.md`) | laisser off |
| tick → `multichannel-stock-sync` (15 min) | `requestFeedPush stock-price` toutes les 15 min (`inventory/sync.ts:103-108`) | laisser off (bruit, cause des runs parallèles) |
| `stx-full`, scrapers | — | laisser off |
| `location-mirror` | `ShopifyVariantLocationStock` encore mis à jour par les ventes (max `updatedAt` 2026-12-10 00:35Z ; 224 lignes le 08.12, 6 le 09.12) ; miroir complet arrêté → mouvements hors vente non vus | hors périmètre strict, à signaler |

## Correctifs proposés (classés effort / impact)

| # | Correctif | Effort | Impact | Fichiers |
|---|---|---|---|---|
| F1 | Reprendre `push-master-specs` (cron 04:00 UTC) tel quel | 5 min (crontab) | C3 | `scripts/galaxus-ops-cron.sh` |
| F2 | Relancer une reconstruction snapshot stock/offer maintenant (`scripts/run-feed-snapshot-rebuild.ts` via `vps-ops-oneshot-run.sh`) puis planifier un cron **rebuild seul** (pas les pushes) ; en attendant, porter `GALAXUS_FEED_SNAPSHOT_MAX_AGE_HOURS` à 96 pour que les patches pckt redeviennent servis | 30 min | **C1** (latence 5 h → ~15 min, fin des exports live de 2 h, IO DB) | crontab, `.env` VPS |
| F3 | Garde « sous-scope actif » : dans `startFeedPushAsync`/`tryStartPendingFeedPush`, si un run `stock` ou `price` est en vol, mettre `stock-price` en PENDING (ou annuler le sous-scope) ; une seule construction live à la fois par process | 1 h | **C2, C6** | `galaxus/ops/feedPipelineCore.ts:298-308,700-729,770-782` |
| F4 | Re-queue de crash avec la source d'origine (ou source dédiée `crash-recovery` ajoutée à `skipGalaxusFeedValidationForTrigger` et `shouldUseFeedSnapshotForTrigger`) | 30 min | **C2** (8/8 reprises échouent) | `feedPipelineCore.ts:266`, `feedExecutor.ts:34-39`, `feedSnapshot.ts:208-216` |
| F5 | Nom de fichier temporaire par run (`tmp_<runId>_…`) | 15 min | C6 | `galaxus/edi/sftpClient.ts:66-103` |
| F6 | Reprendre le tick en mode ciblé : `partner-stock-sync`, `gld-refresh`, watchdog snapshot + health checks + santé partenaires ; laisser `stx-refresh`/`stx-hot-refresh`/`multichannel-stock-sync` désactivés (`enabled:false` dans `jobDefinitions.ts`) | 1 h | **C4, C1, C3, C9** | `galaxus/ops/jobDefinitions.ts`, crontab `galaxus-ops-tick-cron.sh` |
| F7 | Vérifier côté NER pourquoi aucun fichier depuis le 05.12 (SFTP inbox / leur export) ; décider si `worker-partner-csv-import` doit appliquer directement aux SV au lieu d'attendre le tick | 1 h + externe | C4 | `galaxus/jobs/partnerSync.ts` |
| F8 | Job rebuild : `touchJob` toutes les 5 min pendant le rebuild, `maxAttempts` 2, chunker/indexer la requête `channelListingState.findMany` du 12-07 | 2 h | C8 → évite la rechute de C1 | `galaxus/jobs/queue.ts`, `galaxus/ops/opsBackgroundJobs.ts`, `feedSnapshot.ts` |
| F9 | Déplacer `checkGalaxusPriceFeedHealth`/`MasterSpecs`/`ensureFeedSnapshotRebuild` dans `galaxusFeedWorker.tick()` (indépendant du tick web) ; configurer un webhook Slack/ntfy pour `feedFailureAlert` | 1 h | C9 | `scripts/workers/galaxusFeedWorker.ts`, `.env` VPS |
| F10 | Délistage des clés fantômes : passe finale dans l'export stock (ou script one-shot) qui ajoute `QuantityOnStock=0` pour toute clé CLS GALAXUS ACTIVE absente du CSV (162 k), **après** vérification au portail Galaxus que ces offres sont encore actives | 2 h | C5 | `app/api/galaxus/export/stock/route.ts:828-846` (zone `findUnsafeStxOfferKeys`) |
| F11 | GLD : lire `GALAXUS_FEED_SUPPLIER_ALLOWLIST` sur le VPS ; si `golden` manque, l'ajouter (ou acter le délistage et émettre les 3 569 zéros) | 15 min | C7 (GLD) | `.env` VPS, `trmExport.ts:44-77` |
| F12 | GTIN STX manquants : lancer le poll produit pckt (`PCKT_PRODUCT_POLL_SEC`, codes-barres) sur les produits en stock sans GTIN ; mesurer le gain avant toute autre source | 1 j | C7 (≈350 k variantes) | `pckt/ingest.ts`, `scripts/workers/pcktChangesWorker.ts` |
| F13 | Statut `COALESCED` au lieu de `FAILED` pour les triggers absorbés | 15 min | C9 | `feedPipelineCore.ts:415-418` |
| F14 | Corriger `audit-ops.md:132` : `RESOLVER_MERGE_PHYSICAL` est utilisé | 5 min | évite une casse silencieuse | `docs/ops/audit-2026-12-07/audit-ops.md`, `shopify/inventory/physicalAvailability.ts:48` |
| F15 | `image-sync` : passer en mode `full` hors pointe ou abandonner l'hébergement pour STX (le master sert déjà l'URL source) | 1 h | faible | `galaxus/ops/tick.ts:154-163` |

## Questions ouvertes

1. **Cause physique des redémarrages du worker feed** (OOM ? recréation au déploiement ?) : `docker inspect` (`OOMKilled`, `RestartCount`) et logs `worker-galaxus-feed` 08–09.12. Les 8 merges du 09.12 (13:50Z–22:02Z) n'expliquent pas les crashes de 04:25/06:50/09:17Z.
2. **Galaxus conserve-t-il le stock d'une clé absente du StockData ?** Le code l'affirme (incident DualSense) ; à confirmer au portail avant F10 (162 k clés). Nombre d'offres actives vu par Galaxus vs 512 k ACTIVE côté CLS.
3. **Pourquoi GLD a disparu du feed entre le 06.12 20:17Z et le 07.12** (valeur VPS de `GALAXUS_FEED_SUPPLIER_ALLOWLIST`, ou gate prix landed).
4. **Qui a lancé la reconstruction du 09.12 23:47Z** (`origin: http://localhost:3000`) et est-elle encore en cours dans `worker-ops-background` ? Si oui, F2 doit attendre sa fin.
5. **NER** : le fichier manquant depuis le 05.12 est-il un arrêt côté fournisseur ou un problème d'inbox ?
6. **Fournisseurs désactivés** : REI/WEL/EXL/ALT/HAW… (≈290 k lignes en stock) restent-ils volontairement hors Galaxus (demande « fashion-focused » du 02.11) ?
7. Valeur VPS de `GALAXUS_FEED_SNAPSHOT_MAX_AGE_HOURS`, `GALAXUS_STX_ALLOW_STANDARD_SHIPPING`, `RESOLVER_MERGE_PHYSICAL` (noms seulement lus ici).

## Annexe — données brutes collectées

### GalaxusFeedRun — 14 derniers jours

| scope | trigger | ok | n | dernier | dernier OK |
|---|---|---|---|---|---|
| master-specs | manual | true | 13 | 2026-12-07 16:22Z | 2026-12-07 16:22Z |
| price | shopify-post-sale | true/false | 252 / 1 | 2026-12-08 05:02Z | 2026-12-08 04:49Z |
| stock | inventory-sync | true/false | 444 / 9 | 2026-12-09 13:35Z | 2026-12-08 04:49Z |
| stock-price | stx-refresh | true/false | 634 / 86 | 2026-12-10 00:25Z (en cours) | 2026-12-09 21:32Z |
| stock-price | manual (= requeue crash-recovery) | false | 8 | 2026-12-09 17:46Z | — |
| stock-price | inventory-sync | true/false | 145 / 16 | 2026-12-07 20:26Z | 2026-12-07 20:08Z |
| stock-price | scraper | true/false | 26 / 1 | 2026-12-05 | 2026-12-03 |

Erreurs (14 j) : `_put: Write stream error: failure /ProductData/tmp_StockData_resell_lausanne.csv` ×65 (26.11→07.12, 3–14/jour, dernière 2026-12-07 21:30Z) ; `Feed executor restarted mid-run (crash recovery)` ×35 (dernière 2026-12-09 17:46Z) ; `Stale stock/price feed run timed out` ×13 (dernière 2026-12-05) ; `cannot execute INSERT in a read-only transaction` ×3 (2026-11-27) ; pooler injoignable ×3.

Crash recovery 07→09.12 (scope / source / début → fin) : 07.12 15:12→16:10 stx ; 16:10→16:38 stx ; 20:26→20:30 inv ; 20:30/20:36/20:44 manual (5–10 min chacun) ; 08.12 05:00 stock+05:02 price→07:21 ; 06:51 stx→07:21 ; 07:21 manual→09:45 ; 09.12 03:28 stock+03:30 stx→04:25 ; 04:25 manual→06:50 ; 06:50 manual→09:17 ; 13:35 stock+13:36 stx→14:33 ; 14:33 manual→16:59 ; 16:59 stx→17:46 ; 17:46 manual→19:38.

### GalaxusJobRun / manifests / snapshot

- `feeds-upload` 14 j : 1 509 OK / 118 KO. Dernier OK 2026-12-09 21:32Z (`StockData_resell_lausanne.csv` 76,5 MB = 1 733 462 lignes ; `PriceData_resell_lausanne_assortment.csv` 54 MB = 1 733 440 lignes).
- `GalaxusExportManifest` 14 j : stock 877, offer 905, master 13, specs 13 uploads ; aucun `blocked`.
- `GalaxusFeedSnapshotMeta` : stock/offer `rebuiltAt` 2026-12-06 04:59Z (1 741 130 / 1 733 484) ; master/specs 2026-12-07 14:48Z (2 121 588 / 6 878 439).
- `GalaxusJobDefinition` : `stx-refresh`, `stx-hot-refresh`, `gld-refresh`, `image-sync`, `inventory-reconcile`, `multichannel-stock-sync`, `partner-stock-sync` dernier run 2026-12-07 11:26–20:15Z ; `shopify-order-sync`, `delr-retry` 2026-12-10 00:25Z.
- `GalaxusFeedTrigger` 14 j : stock/inventory-sync 444 DONE / 2 005 FAILED ; price/shopify-post-sale 252 DONE / 1 348 FAILED ; 1 PENDING stock-price (2026-12-09 23:32Z).
- Tailles : SupplierVariant 3,09 M lignes / 5,8 GB ; ChannelListingState 3,65 M / 2 GB ; GalaxusFeedStockSnapshot 2,15 M / 1,3 GB ; OfferSnapshot 1,74 M / 0,7 GB ; MasterSnapshot 2,12 M / 2,6 GB ; SpecsSnapshot 6,8 M / 2 GB ; VariantMapping 3,1 M / 2,6 GB.

### ChannelListingState GALAXUS (1 111 583 lignes)

ACTIVE 512 379 ; SOLD_OUT 598 955 ; PENDING 249. Touchées le 09.12 : 349 503 (NER 179 480, STX 170 429, REI 1, WEL 1). ACTIVE non touchées depuis le 09.12 : 162 468 (détail C5). ACTIVE par mois de dernier push : nov. 2026 NER 196 633 / STX 171 373 ; oct. NER 73 282 ; juil. XNT 21 283.

### SupplierVariant (TABLESAMPLE 2 %, ×50)

| préfixe | SV éch. | stock>0 | stock>0 sans GTIN | sans image | dernier updatedAt |
|---|---|---|---|---|---|
| stx | 28 898 | 23 118 (≈1,16 M) | 6 766 (≈338 k) | 54 | 2026-12-10 00:35Z |
| ner | 24 498 | 24 498 (≈1,22 M) | 25 | 20 | 2026-12-07 18:19Z |
| exl | 2 336 | 1 830 | 0 | 0 | 2026-11-11 |
| rei | 2 277 | 1 750 | 0 | 0 | 2026-12-06 15:22Z |
| alt | 916 | 543 | 0 | 0 | 2026-12-07 |
| xnt | 619 | 619 | 0 | 0 | 2026-11-22 |
| bwz / haw / fan / wel / bae / wrk / ven / tus / golden | 596 / 540 / 245 / 202 / 195 / 167 / 127 / 67 / 19 | 442 / 528 / 90 / 91 / 187 / 132 / 117 / 1 / 19 | 0 | 0 | 07.12 / 07.12 / 12.10 / 07.12 / 19.09 / 07.12 / 07.12 / 07.12 / 07.12 |

pg_stats : `gtin` NULL 14,9 % ; `hostedImageUrl` NULL 66,8 % ; `imageSyncStatus` SYNCED 33 %, PENDING 7,1 %, NO_SOURCE 0,5 %, FAILED 0,2 %, NULL 59 % ; `deliveryType` standard 36 %, express_standard 11 %, NULL 53 %.

STX stock>0 (éch. 1 %, 11 867) : sans GTIN 3 512 ; ≥10 k 1 ; >500 non-focus ≈170 ; deliveryType standard 5 864 / express 2 491 ; `VariantMapping.status` = SUPPLIER_GTIN 2 000/2 000. Snapshot stock STX qty : 0→545, 1→9 206, 2→14 561, 5→3 993, 8→843, 12→190 (barème `publishStxStockFromAsks`) ; `DirectDeliverySupported=0` pour 72 % des lignes STX positives.

### Snapshots feed (TABLESAMPLE 5 %, ×20)

Stock : NER 58 467 éch. (100 % qty>0), STX 28 397 (98 %), REI 2 885 (0 %), ALT 222, HAW 76, WEL 55, VEN 50, BWZ 22, XNT 4, WRK 3 (0 %) — zéros posés le 2026-12-07 04:46–04:54Z ; aucun GLD. Offer : NER ≈1,16 M, STX ≈570 k ; patchés depuis le 08.12 : STX 9,8 %, NER 0,3 %. Master par supplierKey : NER 1 207 030, STX 799 794, REI 86 682, XNT 25 179, WEL 2 901, TUS 2.

### Partenaires / commandes / stock physique

- `PartnerUpload` NER : 05.12, 01.12, 29.11, 28.11, 25.11, 23.11, 20.11, 16.11, 13.11 (COMPLETED, 1,25–1,6 M lignes) ; 10.11 FAILED ; xnt dernier 22.11.
- Commandes Galaxus 14 j : STX 400 lignes / 225 commandes ; NER 112 / 109 ; 0 annulation enregistrée ; `OrderRoutingIssue` 2.
- `ShopifyVariantLocationStock` : 20 954 lignes, 3 369 positives, `max(updatedAt)` 2026-12-10 00:35Z ; Bussigny 191 variantes / 248 unités positives ; mises à jour/jour : 224 (08.12), 6 (09.12).
