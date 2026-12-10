# Audit des flux — nuit du 10 décembre 2026

Mandat de Théo (10.12, soir) : « la donnée Galaxus ne dépend jamais du lien StockX » ; auditer tout ce qui part vers Galaxus, Shopify et les clients, trouver ce qui bloque pour des raisons bêtes, les conflits NER / stock propre / StockX, la solidité des liaisons StockX, et dire ce qui manque pour absorber beaucoup plus de volume. Livrable : correctifs (peu de merges) + ce dossier.

Méthode : trois audits en lecture seule (flux Galaxus, choix d'offre, liaisons StockX), base de production via `DIRECT_URL` en `BEGIN READ ONLY`, logs VPS, code `origin/main` b84d242a. Rapports bruts dans `docs/ops/audit-2026-12-10/`. Les heures sont en UTC. Les heures lues en base depuis le Mac sont décalées d'une heure (le pilote `pg` lit les horodatages nus en heure de Zurich) : elles ont été corrigées ici ; les rapports bruts gardent le décalage (ajouter +1 h).

## 1. Conclusion en dix lignes

1. **Galaxus ne reçoit que stock + prix**, et depuis le 08.12 06:00 chaque envoi refait un export complet de la base (10 min → 2 h) parce que le snapshot est périmé et que plus rien ne le reconstruit (cron et chien de garde en pause depuis l'incident du 07.12). Latence vente → stock Galaxus : p50 12 min fin novembre, **312 min le 09.12** (p90 9 h 20).
2. Le worker feed a perdu **35 runs en 14 jours** : deux exports complets lancés à 1–2 min d'écart dans le même process, puis une reprise en mode « manual » encore plus lourde (8/8 reprises mortes). Sur les 7 redémarrages du worker feed le 09.12, 2 coïncident avec un déploiement (18:18 et 20:09, drain de 25 min) ; les 5 autres (05:25, 07:50, 10:17, 15:33, 17:59) n'ont aucun déploiement en face : mort du process par épuisement du heap pendant deux exports simultanés, hypothèse la plus probable (le conteneur a été recréé depuis, les compteurs Docker sont à zéro).
3. **Fiches produit (master/specs) plus envoyées depuis le 07.12 17:23** : le cron est en pause, c'est l'unique chemin, et l'alerte vit dans un tick lui aussi en pause.
4. **NER (⅔ du feed, 1,17 M d'offres) : dernier fichier fournisseur le 05.12 21:25**, dernière application le 07.12 18:18 ; le job qui l'applique est en pause ; aucun zérotage sur âge. Galaxus vend du stock NER vieux de 4,5 jours.
5. **Fantômes probables : 162 468 offres encore « actives » côté base n'apparaissent plus dans le fichier** (NER 102 938 dont le fournisseur a été supprimé, XNT 24 140, STX 8 798, GLD 3 569…). Le code pose en principe que Galaxus garde le dernier stock d'une clé absente ; aucun zéro n'est jamais émis pour une clé sans ligne fournisseur. Dégâts constatés faibles (2 lignes de commande par semaine), à vérifier au portail avant de pousser 162 k zéros.
6. **Choix d'offre** : une seule règle (prix de vente le plus bas, stock > 0 d'abord), pas de notion de fournisseur prioritaire ni de stock propre. ≈ 1 000 produits ont **deux offres live NER + STX** à deux prix (GTIN du mapping ≠ GTIN du fournisseur) ; ≈ 2 000 offres STX ont un NER moins cher en stock ; **24 GTIN noirs** (verrou NER à 0 qui gagne puis est zéroté) ; **17 GTIN tenus en stock vendus sous prix StockX non verrouillé** avec le risque d'acheter sur StockX ce qu'on a déjà.
7. **Liaisons StockX** : l'auto-link Galaxus traitait 2 commandes sur 130 par heure (le budget partait dans le rafraîchissement de jeton) ; 547 unités StockX non liées sur 138 commandes, surtout du non-acheté ; 51 commandes directes + 22 entrepôt ont un AWB mais aucun DELR ; 71 commandes Shopify ont un AWB sans fulfillment ; 101 statuts jamais mailés. Le compte StockX « default » est bloqué par Turnstile, le compte « galaxus » tient.
8. **Disponible mais non envoyé** : ≈ 350 k variantes StockX en stock **sans GTIN** (29 %), ≈ 290 k lignes en stock de fournisseurs désactivés (REI, EXL, ALT, HAW, BWZ…), GLD absent du feed (allowlist VPS sans `golden`), XNT 31 k bloqué. Par conception pour l'essentiel : décisions commerciales à confirmer.
9. **Cette nuit et ce matin** : crons StockX relancés (suivis repartis, 100+ AWB écrits, 39 mails clients) ; snapshot reconstruit à 03:11 (2 h 24) et **chaque envoi Galaxus repasse par le snapshot : stock-price en 10–13 min au lieu de 2 h, 15 runs réussis d'affilée** ; les quatre PR (#687 DELR, #688 auto-link/AWB/daemon, #689 alertes, #690 robustesse feed + élection + garde achat) **sont fusionnées et déployées à 08:00 (VPS a417a2ff)**, pendant que l'acheteur était à l'arrêt (carte refusée à 03:37, voir §2). Un incident auto-infligé (sessions lecture seule via le pooler, 01:11–01:20) a été soigné et documenté.
10. **Pour 10× le volume**, trois chantiers structurels : une seule vérité du stock (module Entrepôt) dont les feeds dérivent par patches incrémentaux (plus jamais d'export complet), un service d'authentification StockX supervisé par compte avec une liste d'achats persistée, et une file de jobs avec heartbeat, reprises, table d'échecs et alertes qui sortent vraiment (aucun webhook Slack/ntfy n'est configuré sur le VPS).

## 2. Ce qui a été fait cette nuit

### Production (VPS)

- 01:50 : crons StockX relancés (ordre de Théo) : passe AWB horaire (:15), alertes ops (*/20), autolink-watch (:50), récap quotidien (00:45), tick limité `delr-retry,shopify-order-sync` (:25). Sauvegarde crontab `/root/crontab-backup-2026-12-10-before-resume.txt`. Restent en pause : tick complet, pushes stock/prix Galaxus, reconstruction nocturne, master-specs, miroir d'emplacements, achats du matin, prix Shopify, scrapers.
- Premiers passages : 37 + 33 AWB Shopify, 6 AWB Galaxus, 35 mails de statut client. Passe de rattrapage 01:41 (45 jours, 200 lignes, 11 min) : 65 AWB Shopify, 4 mails, 77 statuts resynchronisés ; côté Galaxus 1 AWB sur 98 lignes, budget épuisé (coût ~14 s par ligne, cause corrigée dans #688).
- Jetons StockX : compte « galaxus » (tous les achats depuis le 27.11) se rafraîchit ; compte « default » bloqué par Cloudflare Turnstile, daemon chaud mort (supervision ajoutée dans #688). Personne n'a été invité à se connecter.
- Reconstruction du snapshot stock/offer : démarrée à 00:47 par le chien de garde (tick limité), terminée à **03:11** (2 h 24 ; 1 733 413 lignes stock, 1 733 348 offer). La file l'avait marquée `FAILED` au bout de 15 min alors qu'elle tournait (pas de heartbeat, corrigé dans #690 ; le job a quand même abouti). Depuis : **15 runs réussis d'affilée par le snapshot** (stock-price 10–13 min, stock 8–12 min, prix 2–4 min, SFTP 1,5–2 min), 350 k lignes `ChannelListingState` resynchronisées, aucune erreur dans le worker feed.
- Acheteur de nuit (compte galaxus, `run --force` lancé à 01:19) : **82 paires achetées entre 01:19 et 03:37**, 10 à réessayer, 4 sans vendeur, 4 trop chères, 6 hors StockX, 3 à revoir. **Arrêt automatique à 03:37 : carte refusée** (commande Galaxus 215509412, LEGO Technic 8043). Depuis, plus rien n'est acheté : réapprovisionner/débloquer la carte, puis `npx tsx scripts/stockx-buyer.ts resume` dans le conteneur `web` (les lignes parquées pour ce motif repartent aussitôt).
- Incident 01:11–01:20 : des sessions de lecture seule ouvertes via le pooler de transactions (`DATABASE_URL`, port 6543) ont laissé `default_transaction_read_only=on` sur des connexions réutilisées par les workers → ~130 erreurs « cannot execute UPDATE in a read-only transaction », un resync StockX en échec. Soigné en remettant l'option à `off` sur 300 connexions poolées ; 0 erreur depuis 01:21. Règle : lecture seule uniquement via `DIRECT_URL` (5432) en `BEGIN READ ONLY`, jamais d'option de session à travers le pooler. Gardes ajoutées dans le code local (`lib/localChannelMirror.ts`, `lib/warehouseMarketSource.ts`).

### Pull requests (fusionnées et déployées le 10.12 à 08:00, VPS a417a2ff)

À 02:10 l'acheteur de nuit achetait réellement l'arriéré Galaxus (Ugg Tasman II, Saucony ProGrid Omni 9… « bought » avec numéro StockX) : un déploiement recrée le conteneur `web` et tuerait un achat en cours. À 07:53, l'acheteur étant à l'arrêt (carte) et la reconstruction terminée, les cinq PR ont été fusionnées (squash) dans l'ordre #687 → #688 → #689 → #690 → #691 (ce dossier). Déploiement : deux runs (a28d2e8d puis a417a2ff, les intermédiaires annulés par la file de concurrence), tous les conteneurs recréés, worker feed relancé en dernier (snapshot chargé, `check-all` sauté), boucle acheteur relancée par l'entrypoint en état arrêté (`buyer.halt` conservé), daemon chaud relancé et supervisé (jeton galaxus OK ; compte default toujours au mur de connexion, la reconnexion silencieuse Auth0 répond « Callback URL mismatch », voir D10). Procédure pour la prochaine fois : `npx tsx scripts/stockx-buyer.ts halt "deploy"` dans le conteneur, attendre la fin de la paire en cours dans `.data/stockx-buyer.log`, merger, vérifier le déploiement, puis `resume`.

| PR | Contenu | Effet attendu |
|---|---|---|
| #687 | DELR livraison directe part dès qu'un numéro de colis propre existe (plus d'attente du lien StockX) | 2 commandes bloquées cette nuit ; 51 commandes directes avec AWB sans DELR deviennent traitables |
| #688 | `autoLinkOnly` réutilise le jeton sur disque (plus de navigateur dans le budget), index des listes d'achats construit une fois par passage, daemon chaud supervisé en boucle | auto-link de 2 → 40+ commandes/h ; passes AWB 3–5× plus de lignes ; Turnstile à froid évité |
| #689 | Alertes : « DELAYED » seulement si le statut a été rafraîchi < 48 h (sinon une ligne agrégée), annulations Galaxus > 45 j ignorées, 50 lignes max par type | le mail de 276 lignes tombe à ~45 |
| #690 | Worker ops-background : heartbeat ; reprise de crash avec la source d'origine ; une seule construction stock/prix à la fois ; élection tenant compte du verrou manuel ; garde « stock propre » dans la résolution d'achat StockX | fin de la boucle de crash, plus de reconstruction marquée morte à tort, 24 GTIN noirs réélus, achats StockX de paires déjà en stock refusés |

Tests : 48 tests verts sur #690 (élection, pipeline, watchdog, acheteur) ; `tsc` sans erreur sur les fichiers touchés.

### Local (entrepôt)

- Tailles au scan depuis pckt (plus KicksDB) ; 20 codes de stock revérifiés, tous justes ; **23 paires (19 modèles) ont changé de pointure EU le 10.12 : étiquettes à réimprimer**.
- L'app 3113 recopie toutes les 10 min commandes et suivis depuis la base principale (lecture seule, `DIRECT_URL`) : 12 paires Shopify passées en transit avec numéro de suivi au premier passage.

## 3. Constats détaillés

### 3.1 Ce qui part vraiment vers Galaxus

- Fichiers envoyés : `StockData` et `PriceData` (1 733 462 / 1 733 440 lignes au dernier envoi réussi, 09.12 22:32 → 10.12 00:25, SFTP `ftp.digitecgalaxus.ch`). Contenu positif : NER ≈ 1,17 M, STX ≈ 560 k ; REI, ALT, HAW, WEL, VEN, BWZ, WRK, XNT envoyés à 0 (zéros de délistage posés le 07.12) ou absents.
- Master/specs : dernier envoi 07.12 17:23 (2,2 M / 7,2 M lignes). Atténuation : 0 produit StockX créé depuis (le worker pckt n'ingère que les produits connus) ; l'écart grandit avec les images, catégories, nouvelles tailles.
- 1 509 envois réussis / 118 échoués en 14 jours. 65 échecs « Write stream error tmp_StockData » = collision du même fichier temporaire entre deux runs parallèles ; 35 « crash recovery » ; 13 « stale run timed out ».

### 3.2 Snapshot, exports live, boucle de crash

- `GalaxusFeedSnapshotMeta.rebuiltAt` = 06.12 05:59 ; validité 48 h (`GALAXUS_FEED_SNAPSHOT_MAX_AGE_HOURS`, non défini sur le VPS) → périmé depuis le 08.12 05:59. `GALAXUS_FEED_SNAPSHOT_ALWAYS=1` est défini mais n'outrepasse pas l'âge.
- Durée d'un run stock-price réussi : 7–12 min (26.11 → 02.12), 24–54 min (03–06.12), 91 min (07.12), **124 min (08–09.12)**. Depuis le 08.12 05:49 aucun run `stock` ou `price` seul n'a abouti : 2 005 + 1 348 déclencheurs de vente coalescés sous les runs de 2 h.
- Patches pckt sur le snapshot (9,8 % des lignes STX depuis le 08.12) : faits, jamais servis.
- Reconstructions : 06.12 02:00 → 05:59 OK (4 h) ; 07.12 02:00 → 10:16 KO (`statement timeout` sur `channelListingState.findMany`) ; 09.12 14:54 KO (worker mort) ; 10.12 00:47 en cours. Le job tourne avec `maxAttempts=1` et sans heartbeat ; la file le déclare `FAILED` après 15 min.
- Boucle de crash : les trois grappes du 08–09.12 commencent par un run `stock` et un run `stock-price` lancés dans la même minute (aucun garde « sous-scope actif » ; `multichannel-stock-sync` pousse un `stock-price` toutes les 15 min quand le tick tourne). Les deux exports meurent ensemble à ~57 min (heap node à deux exports complets, ou conteneur recréé par un déploiement : 8 merges le 09.12). La reprise re-queue en `manual`, qui désactive le chemin snapshot et impose `check-all` : 0 OK / 8 KO. Le worker feed consomme 4,7 GiB pendant un export live (limite heap 10 GiB).
- Corrigé dans #690 : heartbeat, source d'origine à la reprise, une seule construction stock/prix à la fois.

### 3.3 Fournisseurs : NER, GLD, désactivés, GTIN manquants

- NER dépose ses fichiers via le portail partenaire tous les 2–4 jours (05.12, 01.12, 29.11, 28.11, 25.11…) ; rien depuis le 05.12. Le job `partner-stock-sync` (tick, 5 h) applique le fichier aux `SupplierVariant` et récupère le stock physique ; en pause depuis le 07.12. NER n'est pas dans la liste des fournisseurs zérotés sur âge : ses 1,17 M d'offres restent à leur dernier stock indéfiniment.
- NER est publié **au prix de la base, marge 0 %** (la marge NER est perçue à la commande, 10 % du CA) ; STX à `ceil((ask×1,1065+20+1,60)/0,877)`. Deux bases de coût différentes, sans normalisation.
- GLD/Golden : ≈ 950 variantes en stock, 3 569 clés encore actives côté base, **0 ligne dans le feed** : `GALAXUS_FEED_SUPPLIER_ALLOWLIST` sur le VPS ne contient pas `golden` (vérifié). Les 4 clés AF1 codées en dur passent par un autre chemin.
- Fournisseurs désactivés par la politique d'assortiment (REI 87 k, EXL 91 k, ALT 27 k, HAW 26 k, BWZ 22 k, BAE 9 k, WRK 6,6 k, VEN 5,8 k, WEL 4,5 k, FAN 4,5 k lignes en stock) : envoyés à 0 ou absents, par décision du 02.11 (« fashion-focused »).
- StockX : **≈ 350 k variantes en stock sans GTIN** (29,6 % ; 299/300 n'ont pas non plus de GTIN dans `VariantMapping`) → invendables sur Galaxus. Le poll produit pckt par code-barres pourrait en récupérer une partie.
- Images : ≈ 220 k `imageSyncStatus=PENDING`, `image-sync` traite 2 000/jour → jamais rattrapé ; impact limité (le master sert l'URL source).

### 3.4 Offres fantômes (clés actives absentes du fichier)

- 512 379 clés `ChannelListingState` GALAXUS avec dernier stock poussé > 0 ; les envois du 09.12 n'en ont touché que 349 503. **162 468 non touchées** : NER 102 938, XNT 24 140, STX 8 798, ALT 6 907, HAW 5 847, GLD 3 569, WRK 2 890, REI 1 239, BAE 1 115, WEL 1 042, VEN 1 039, FAN 997, BWZ 957, EXL 918.
- Échantillon de 60 : 0 dans les snapshots stock et master ; 53 sans `SupplierVariant` (lignes NER supprimées par la synchro partenaire quand le stock tombe à 0 sans stock physique) ; 7 avec stock > 0 mais filtrées (XNT, ALT, HAW, STX).
- Le fichier stock ne contient un zéro que pour un **candidat** existant ; une clé sans mapping ni fournisseur ne reçoit jamais de ligne. Le code affirme à cinq endroits que l'omission laisse l'offre vivante chez Galaxus (incident DualSense d'octobre).
- Commandes sur ces clés : 33 lignes NER + 2 STX en 14 jours, presque toutes du 25–29.11 (fournisseur supprimé ensuite) ; 2 lignes la semaine du 06.12. Risque, pas sinistre.

### 3.5 Choix d'offre et conflits NER / stock propre / StockX

Règle actuelle (`galaxus/exports/gtinSelection.ts`) : par GTIN, un candidat en stock bat un candidat à 0 ; sinon le prix de vente ex-TVA le plus bas ; égalité → stock le plus élevé, puis le plus récent. Filtres **avant** élection : TRM, Pokémon WEL, gate STX (≥ 10 000 CHF, marque grand public > 500 CHF), GTIN valide, image. Filtres **après** élection, sur le gagnant seulement : XNT, fournisseurs morts, politique d'assortiment (cap 300 CHF, NER hors textile), catalogue complet, MOQ. Le perdant n'est jamais repêché. Le stock propre n'est pas un candidat : il est additionné au gagnant (le plus souvent STX) via le miroir Shopify, et publié au prix StockX s'il n'est pas verrouillé.

Mesures (base de production, 10.12) :

- **Deux offres live pour un même produit** : 0,29 % des mappings NER ont un GTIN de mapping différent du GTIN fournisseur ; l'élection prend le GTIN du mapping, l'alias de listing ré-émet l'ancienne clé → ≈ 3 500 lignes NER désalignées, **≈ 1 000 produits avec NER et STX live ensemble** à deux prix (écart 30–50 CHF). Exemple : STX_197620308019 à 154.59 et NER_197620308019 à 88.00 (stock 14), tous deux en ligne.
- **STX live alors qu'un NER/GLD moins cher est en stock** : 6 sur 1 723 échantillonnés (0,35 %) → ≈ 2 000 offres ; 5 cas sur 6 relèvent du désalignement ci-dessus, le 6e est GLD exclu du feed.
- **Stock propre** : 193 GTIN / 251 unités en stock physique (244 à Bussigny). 136 sous STX verrouillé (liquidation, prix manuel, stock = physique seul) ; **17 sous STX non verrouillé** (prix = plancher StockX, stock = qty Bussigny + asks, ≈ 2 900 CHF d'achats StockX exposés) ; 11 sous stand-in NER ; 26 sans aucune offre ; 2 sans ligne fournisseur. 7 des 17 ont une quantité publiée supérieure au stock tenu. L'acheteur de nuit consultait déjà le stock propre, l'outil batch-buy non (corrigé dans #690).
- **Verrous** : 3 437 lignes `manualLock` (stx 1 540, ner 1 684, rei 193) ; 2 950 à `manualStock=0` dont 1 490 `galaxus-delist:2026-11-02` ; 225 prix STX verrouillés sous le plancher StockX (liquidation voulue ; le prix gelé n'est plus rafraîchi, le marché n'est plus mesurable). **24 GTIN noirs** : le NER verrouillé gagne sur son stock brut puis est zéroté, le STX en stock n'est pas réélu (corrigé dans #690). Shopify a son propre verrou (`custom.price_locked`), non relié au verrou base : deux vérités.
- **Fraîcheur** : 0 offre live sur 5 176 avec fournisseur à 0, mais toutes les lignes NER datent du 04–05.12.

Règle proposée (une seule, par cœur GTIN, évaluée au moment de publier) :

1. **Stock propre d'abord** : si la quantité physique > 0, offre « maison » sur la clé déjà connue de Galaxus, prix propre avec plancher coût + frais + marge, stock = quantité propre seule, 48 h ; aucun achat StockX tant que la quantité propre > 0.
2. Sinon **le fournisseur le moins cher à marge normalisée** (même formule coût + port réel + frais + marge pour tous), données ≤ 48 h, délai ≤ N jours, MOQ, catalogue complet, non bloqué ; exclu si verrou à 0.
3. **StockX seulement** s'il est seul ou moins cher que la meilleure alternative de plus que sa pénalité délai (ex. 5 % / 10 CHF).
4. **Jamais de GTIN noir** : tous les filtres avant classement, le suivant est réélu.
5. **Une clé live par produit** : élection sur le GTIN fournisseur normalisé, rattrapage des ≈ 3 500 mappings désalignés, dédoublonnage après alias avec zéro du doublon.
6. **Un seul verrou** (`manualLock/manualPrice/manualStock`) lu par Galaxus et Shopify.

### 3.6 Liaisons StockX ↔ Galaxus / Shopify et remontée des statuts

- **Auto-link Galaxus** : 2 commandes sur 130 par passage. Cause : le mode `autoLinkOnly` relançait le rafraîchissement des deux jetons (jusqu'à 540 s sur un budget de 480 s) ; il ne restait que le plancher de 30 s. Et la boucle fait 80–100 requêtes séquentielles par commande (5–10 s), en commençant par les plus vieilles. #688 corrige le budget ; le réécriture en mémoire (×50) reste à faire.
- **Arriéré** : 547 unités StockX non liées sur 264 lignes / 138 commandes Galaxus (entrepôt 455 unités / 46 commandes ; direct 92 / 92) ; 104 commandes > 3 jours. Tous les achats faits par le robot sont liés : l'arriéré est du **non-acheté**, pas du non-lié. Shopify : 106 commandes payées sans liaison (66 > 3 j), 31 liaisons sans AWB.
- **Liaisons fausses** : Shopify 27 groupes de doublons (héritage), 22 achats antérieurs à la vente, 9 pointures différentes ; Galaxus 0 doublon, 15 achats annulés/remboursés restés liés sans remplacement.
- **Jetons** : aucun point de décision unique ; compte implicite (fichier dashboard vs galaxus) ; table `StockXToken` morte depuis le 10.11. Quand « default » tombe, la passe AWB Shopify bascule silencieusement sur le jeton galaxus → 453 liaisons Shopify non rafraîchies sans alerte dédiée. 293 liaisons sans `chainId` : chaque passe AWB doit retrouver la commande par numéro (jusqu'à 44 appels par jeton ; index ajouté dans #688).
- **Statut connu, client non informé** : 51 commandes Galaxus directes avec AWB sans DELR (42 entre 2 et 7 jours) ; 22 commandes entrepôt (95 liaisons) idem ; 71 liaisons Shopify avec AWB sans fulfillment ; 101 événements StockX jamais mailés (38 sans adresse, 100 sur commandes déjà fulfilled). Délai DELR après mise à jour de la liaison : médiane 62 h, p90 167 h. 750 des 1 163 DELR directs portent un numéro Swiss Post différent de l'AWB StockX : le flux réel est une réexpédition entrepôt, l'AWB StockX ne sert pas au client — d'où la règle de Théo et #687. **Correction 10.12 (après-midi)** : « AWB Shopify sans fulfillment » est l'état normal d'une commande dont le colis StockX arrive à l'entrepôt ; le client n'a un suivi qu'au scan `/scan` (étiquette Poste). Les 67 fulfillments Shopify créés par erreur depuis l'AWB le 10.12 ont été annulés le jour même (PR #695 fermée, script `shopify-revert-stockx-awb-fulfillments.ts`). Ne jamais clore cette liste en marquant Shopify expédié.
- **Fraîcheur** : 1 225 / 1 385 liaisons Galaxus non touchées depuis la pause du 07.12 ; 823 ouvertes > 7 jours ; les 78 « DELAYED » du 10.12 portaient toutes sur des statuts périmés (#689).

## 4. Décisions à prendre (Théo)

| # | Décision | Recommandation |
|---|---|---|
| D1 | Reprendre le cron de reconstruction nocturne du snapshot (`stock-price-flow` 02:00 Zurich ; ses pushes sont redondants mais rapides avec un snapshot). Dans `crontab -e` sur le VPS, retirer le préfixe `# INCIDENT PAUSE 2026-12-07 ` de la ligne `0 2 * * * /opt/resell/scripts/galaxus-ops-cron.sh stock-price-flow` | Oui. Le chien de garde du tick relance déjà une reconstruction quand le snapshot est invalide (4 essais/jour), le cron la fait avant qu'il ne le devienne. Non appliqué cette nuit (modification du crontab refusée par le garde-fou de la session) |
| D2 | Reprendre `partner-stock-sync` dans le tick limité (applique le prochain fichier NER, récupère le stock physique). Ligne `25 * * * *` du crontab : `only=delr-retry,shopify-order-sync,partner-stock-sync` | Oui ; coût nul tant qu'aucun fichier NER n'arrive, bulk upsert ensuite (a tourné des mois). Non appliqué cette nuit (même raison) |
| D3 | Reprendre `push-master-specs` 04:00 (reconstruction master 5–12 h, contributeur de la saturation IO du 07.12) | Oui mais hors heures d'achat et après décision sur le tier Supabase ; ou un jour sur deux |
| D4 | Golden : ajouter `golden` à l'allowlist VPS ou acter le délistage (3 569 zéros) | À trancher commercialement ; aujourd'hui GLD est invisible sans décision |
| D5 | Fournisseurs désactivés (≈ 290 k lignes en stock REI/EXL/ALT/HAW/BWZ…) : rester hors Galaxus ? | Confirmer ; sinon lever par fournisseur |
| D6 | Offres fantômes (162 k clés) : vérifier au portail Galaxus qu'une clé absente du fichier reste active ; si oui, passe de zéros pour toute clé sans fournisseur | Vérifier d'abord (5 min au portail), puis zéros |
| D7 | Règle « stock propre d'abord » dans le feed + verrou unique Galaxus/Shopify (section 3.5) | Oui ; c'est la traduction de « le stock Entrepôt pilote Shopify et Galaxus » |
| D8 | NER publié à marge 0 % dans le feed : voulu ? | À confirmer ; sinon modèle de coût commun |
| D9 | Zérotage NER sur âge (ex. 72 h sans fichier) | Non tant que la cadence NER reste 2–4 jours ; oui si NER passe à un dépôt quotidien |
| D10 | Compte StockX « default » (Shopify) : laisser le daemon supervisé (#688) tenter ; sinon identifiants + OTP IMAP en env | Constat après déploiement (08:05) : daemon relancé, jeton galaxus OK ; pour default le chemin silencieux Auth0 échoue avec « unauthorized_client: Callback URL mismatch » (l'URL de retour envoyée n'est pas autorisée par StockX) et le daemon attend au mur de connexion. Le chemin silencieux ne peut donc pas aboutir pour ce compte : corriger l'URL de retour, ou passer par identifiants + OTP IMAP ; ne jamais demander de connexion manuelle |
| D11 | `GALAXUS_FEED_SNAPSHOT_MAX_AGE_HOURS=96` sur le VPS en attendant les patches NER | Oui (variable d'environnement, redémarrage du worker feed hors run) |
| D12 | Tier Supabase (30 GB sur 8 GB de RAM, IO saturé le 07.12) | Décision budget ; sans elle les reconstructions resteront fragiles |

## 5. Projections : ce qui manque pour beaucoup plus de volume

1. **Une seule vérité du stock, des feeds dérivés.** Aujourd'hui trois vérités (fournisseurs `SupplierVariant`, miroir Shopify, snapshot Galaxus) et un feed reconstruit par export complet de 1,7 M lignes (4,7 GiB de heap, 1–2 h). À 5 M lignes c'est impossible. Cible : le module Entrepôt et les flux fournisseurs écrivent des événements ; le snapshot est patché par clé (comme pckt le fait déjà pour STX) pour **tous** les fournisseurs ; reconstruction complète hebdomadaire de contrôle seulement. Le premier pas : patch snapshot dans la synchro partenaire NER.
2. **Fournisseurs par API, pas par fichier déposé.** NER dépose un CSV tous les 2–4 jours via le portail ; sa fraîcheur dépend d'un cron en pause. Cible : dépôt quotidien (SFTP/API), application immédiate par le worker d'import, zérotage sur âge, santé des imports surveillée hors du tick web.
3. **File de jobs digne de ce nom.** Heartbeat (ajouté), reprises (`maxAttempts` 1 → 2 pour les reconstructions), table d'échecs (`StockxPipelineFailure` : passes AWB en erreur, 409 DELR, mails non envoyés), affichage Admin, alertes qui partent (aucun webhook Slack/ntfy sur le VPS : tout finit en e-mail à l'expéditeur). Les contrôles de santé doivent vivre dans les workers, pas dans un tick HTTP de 600 s.
4. **Déploiements qui ne tuent pas le travail.** Chaque merge recrée tous les workers : 8 merges le 09.12 = 7 runs feed perdus et une reconstruction tuée. Cible : workers de longue durée sur un rythme de déploiement propre (drain réel, fenêtre de déploiement, ou séparation web / workers dans le pipeline).
5. **Authentification StockX par compte, supervisée.** Deux comptes, jetons sur fichiers, Turnstile. Cible : un service `getStockxAuth(account)` (jeton, source, expiration, refus de compte différent), daemon chaud supervisé (#688), liste d'achats persistée (plus de 44 appels par liaison), auto-link en mémoire (×50), file « DELR en attente » par âge, fulfillment Shopify automatique quand l'AWB est connu.
6. **Catalogue.** 350 k variantes StockX sans GTIN ne se vendent pas sur Galaxus : poll pckt par code-barres, mesurer le gain avant toute autre source. 220 k images en attente : traiter en masse hors pointe ou renoncer à l'hébergement pour STX.
7. **Prix.** Deux formules (Galaxus ex-TVA, Shopify « 19-Aug »), deux lanes express, deux verrous. Cible : un modèle de coût commun (coût + port réel + frais + marge) et un verrou, puis des règles de canal par-dessus.
8. **Base de données.** `SupplierVariant` 5,8 GB, `ChannelListingState` 2 GB (599 k lignes SOLD_OUT), snapshots 2–2,6 GB chacun, `VariantMapping` 2,6 GB. Archiver les SOLD_OUT anciens et les variantes STX sans GTIN hors des tables chaudes ; un tier avec plus de RAM/IO.
9. **Observabilité métier.** Un tableau unique : ce qui est parti vers Galaxus, Shopify et les clients dans l'heure, latence vente → stock (p50 passée de 11 à 312 min sans que personne le voie pendant deux jours), fichiers refusés, jobs en pause avec leur raison et leur date de fin.
10. **1 000 commandes/jour.** Le tick horaire (600 s) et les passes à 60 lignes ne suivront pas : workers dédiés par flux (DELR, AWB, mails), priorité par impact client (ETA dépassée, commande < 7 j), rattrapage auto-dimensionné quand l'arriéré dépasse un seuil.

## 6. Annexes

- `docs/ops/audit-2026-12-10/audit-galaxus-feeds.md` — flux Galaxus (C1–C10, correctifs F1–F15).
- `docs/ops/audit-2026-12-10/audit-offer-selection.md` — règle d'élection, conflits mesurés, règle proposée.
- `docs/ops/audit-2026-12-10/audit-stockx-linking.md` — liaisons StockX, jetons, statuts clients, 11 correctifs classés.
- Incident lecture seule / pooler : règle dans la mémoire de travail et dans `lib/localChannelMirror.ts`.
