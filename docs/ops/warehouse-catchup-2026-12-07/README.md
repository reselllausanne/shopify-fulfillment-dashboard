# Rattrapage warehouse, lundi 2026-12-07 : liste exacte (brouillon)

Statut : **brouillon, rien exécuté**. Aucune écriture en base, aucun fichier VPS modifié, aucun achat. Données lues le 2026-12-07 vers 11:10 (DB Supabase + `/opt/resell/.data`, lecture seule).

Corrections de Théo prises en compte (11:07) : Lowmel Sand **20 par taille** (39, 40) ; Ultra Mini Chestnut **10 par taille** (38, 39, 40) ; soit 70 UGG. Reste à payer au fournisseur : UGG 70 × 80 = 5 600 CHF, Alo vêtements 30 × 45 = 1 350 CHF, total **6 950 CHF**. Carte StockX créditée aujourd'hui : **10 000 CHF**.

## 1. Liste exacte : 477 unités ouvertes, non liées, non expédiées

Périmètre : lignes STX Galaxus (direct delivery et warehouse), toutes dates. Une unité est « non liée » quand ni `GalaxusStockxMatch` (non annulé) ni `GalaxusExternalBuy` ne la couvre. Le stock est retiré dans l'ordre des commandes, la plus ancienne servie d'abord.

| Bucket | Warehouse | DD | Total | Sens |
| --- | --- | --- | --- | --- |
| **À acheter sur StockX** | **142** | 32 | **174** | rentable, en stock StockX, hors stock propre |
| Servi par le stock | 80 | 6 | 86 | lot fournisseur (UGG, Alo) retiré de la demande |
| Stock propre, quantité inconnue | 91 | 7 | 98 | règle « stock » du code, je n'ai pas la quantité (§2) |
| Trou : règle bloque l'achat, stock épuisé ou absent | 17 | 4 | 21 | personne ne les sert (§2) |
| Sous l'eau (achat > vente) | 26 | 9 | 35 | tâche SAV |
| Sans stock StockX | 7 | 2 | 9 | tâche SAV |
| Aubonne | 1 | 0 | 1 | dispo boutique, hors StockX |
| Commandes avant le 23/11, à auditer | 29 | 24 | 53 | 1 u par ligne, pas d'achat sans contrôle |

Détail unité par unité : `a-acheter-warehouse.csv` (142 u, dans l'ordre d'achat du buyer), `a-acheter-direct-delivery.csv` (32 u), `autres-unites.csv` (303 u, avec la raison).

## 2. Stock contre demande

Demande = unités ouvertes non liées, toutes dates. Stock du lot fournisseur : capture de Théo + corrections.

| Produit | Stock | Demande | Servi | Reste stock | Sans couverture |
| --- | --- | --- | --- | --- | --- |
| UGG Lowmel Sand 39 | 20 | 18 | 18 | 2 | 0 |
| UGG Lowmel Sand 40 | 20 | 14 | 14 | 6 | 0 |
| UGG Ultra Mini Chestnut 38 | 10 | 10 | 10 | 0 | 0 |
| UGG Ultra Mini Chestnut 39 | 10 | 10 | 10 | 0 | 0 |
| UGG Ultra Mini Chestnut 40 | 10 | 5 | 5 | 5 | 0 |
| Alo Accolade 1/4 Zip Black XS / S / M | 10 chacun | 5 / 6 / 8 | 19 | 11 | 0 |
| Alo Iconic Shopper Tote Grey Tiedye | 10 | 25 | 10 | 0 | **15** |

**Trous (21 u)** : tote Alo 15, Sand 38 (femme 1, enfant 1) 2, Ultra Mini Chestnut Toddler 23, Grey 37, Grey 39, Maxi Curly 38 : 4. La règle bloque l'achat StockX, le lot ne contient pas ces tailles. Coût d'achat tout compris si on les débloquait : ≈ 2 700 CHF (21 u, prix standard + 10 %).

**Quantité inconnue (98 u)** : la règle dit « stock propre », la base n'a pas la quantité (le stock physique en base ne contient que 10 Crocs McQueen petites tailles).
- **Crocs Lightning McQueen : 91 u** (41-42 : 38 ; 43 : 26 ; 45-46 : 18 ; 42-43 : 6 ; 46-47 : 2 ; 36-37 : 1), commandes depuis le 05/11. À 77 CHF pièce, ≈ 7 k CHF de vente. **Combien en stock ?**
- Alo Half-Crew Sock M 4, Arc'teryx Bird Head Toque 1, Supreme Hanes Socks 1.
- Birkenstock Arizona Essentials EVA 1 : probable faux positif de la règle `excluded:essentials` (ce n'est pas du Fear of God), achetable à ~89 CHF.

**Attente anormale** : les commandes servies par le lot attendent depuis le 30/10 (Alo Accolade), 15/11 (tote), 18-19/11 (Lowmel, Mini 38). Le lot n'est pas payé. Tant qu'il ne part pas, ces commandes restent en retard.

## 3. Budget : 10 000 CHF sur la carte

- 142 u warehouse = 19 554 CHF d'achat standard, **21 509 CHF tout compris** (+10 %). DD (32 u) = 4 756 CHF, 5 232 CHF tout compris.
- **61 u tiennent dans 9 500 CHF**, dans l'ordre du buyer (commande la plus ancienne d'abord) : jusqu'à une partie des commandes du 27/11 (cumul 9 466). Il restera 81 u, ≈ 12 000 CHF à créditer plus tard.
- Plafond de dépense à poser : **9 500**. Le buyer s'arrête après l'achat qui franchit le plafond ; le plus gros achat de la liste fait ≈ 276 CHF tout compris, donc 9 775 CHF au pire, sous 10 000.
- Le fournisseur (6 950 CHF) est à payer en plus, hors carte.

## 4. Procédure de demain

Rien ne s'exécute avant l'étape 0. Fichiers de run (`.data`), pas du code : pas de PR ni de déploiement.

0. **Théo** : carte créditée (10 000 CHF reçus), débloquée. Payer le fournisseur : sans ça le lot ne part pas.
1. Vérifier que le halt est toujours là : `stockx-buyer.ts status`. S'il a sauté, `halt "config en cours"`.
2. Sauvegarder (dans `/opt/resell/.data/stockx-buyer/`) : `cp line-overrides.json line-overrides.json.bak-wh0712` et `cp buyer.env buyer.env.bak-wh0712`.
3. **Sauter les DD** dans `buyer.env` : `STOCKX_BUYER_GALAXUS_SINCE=2026-12-08` (date future : la file générale devient vide, les lignes forcées ne dépendent pas de cette date) ; `STOCKX_BUYER_SPEND_CAP_CHF=9500`. Option : `STOCKX_BUYER_REBUY=0` (pas de rachat auto pendant le rattrapage).
4. **Remplacer** `line-overrides.json` par `overrides-run.json` (107 lignes, 142 u, plafond = prix de vente × 1,15, `maxUnits` = unités à acheter). Remplacement complet : la liste actuelle contient 133 lignes dont 12 DD, des lignes sous l'eau et des lignes « stock ».
5. **Relancer le superviseur** pour lire le nouveau `buyer.env` (lu au démarrage seulement ; la liste est relue à chaque cycle) : `stop`, attendre qu'aucun `stockx-buyer.ts run` ne reste, puis relancer comme `docs/ops/stockx-self-login/galaxus-selfheal.sh.txt:15` (`set -a; . buyer.env; set +a; npx tsx scripts/stockx-buyer.ts run --force`). Le halt reste posé. `run --force` ouvre une nouvelle session : le compteur de dépense repart à 0 (sinon il garde 3 144,09 CHF de la session du 06/12).
6. Contrôle à blanc, halt posé : `stockx-buyer.ts queue --limit=200`. Attendu : aucune ligne DD, que du warehouse, aucune ligne « stock ». Je n'ai pas vérifié que `queue` liste aussi les lignes forcées : sinon, lire le premier cycle dans `/app/.data/stockx-buyer.log` avant `resume`. En cas de doute, laisser le halt.
7. `stockx-buyer.ts resume`. Contrôler le rythme à +1 h (`status`, `ledger.jsonl`). Alerte carte (`cardAlert`) déjà en place : un refus recoupe le halt.
8. **Fin de rattrapage, obligatoire** : remettre `GALAXUS_SINCE=2026-09-24` (sinon les DD ne s'achètent plus jamais), restaurer `REBUY`, relancer. Vérifier 0 processus `chrome-linux64/chrome` pour les profils `stockx-profile*` (`stockx-buyer.ts chrome`).

Le buyer tourne déjà : **dès que le halt saute, il achète**. Piège : la boucle hôte `galaxus-selfheal` (`restart_buyer`) retire `night-buyer.halt` et fait `resume` après un login mort. Vérifier qu'elle ne tourne pas avant de lever le halt.

Chrome : un seul par profil, jamais celui du Mac (règle `stockx-one-chrome`). Pas de run manuel en parallèle du superviseur.

## 5. Questions pour Théo

1. **Crocs McQueen** : 91 u de demande, combien en stock physique ? Sans cette réponse je ne peux pas dire si 91 u sont servables.
2. **Tote Alo** : 15 u sans couverture. Commander plus au fournisseur ?
3. **Fournisseur** : paiement des 6 950 CHF fait ? ETA du lot ?
4. **Les 21 trous** : débloquer l'achat StockX (≈ 2 700 CHF), commander ces tailles chez le fournisseur, ou attendre ?
5. **Shopify** pendant le rattrapage : laisser tourner ou couper (`STOCKX_BUYER_SHOPIFY=0`) pour garder les 10 k au warehouse ? Le plafond de 9 500 est partagé : toute commande Shopify achetée mange le budget.

## 6. Pourquoi ça arrive, et comment l'empêcher

Pas de voie automatique pour le warehouse. Faits mesurés :

- La file de nuit ne lit que `direct_delivery`. Le warehouse n'avance que si quelqu'un écrit les lignes dans `line-overrides.json`. 
- 167 des 171 lignes warehouse non achetées n'avaient jamais été tentées : aucune raison enregistrée (l'état n'est que dans `night-buyer-state.json`, `PrecheckResult` est vide).
- Deux bornes posées à la main : `GALAXUS_UNTIL=2026-12-06` (les DD du 07/12 et après ne sont plus pris tant qu'on ne la bouge pas) et la liste de lignes.
- Les lignes « servies par le stock » apparaissent comme non liées : 86 + 98 u sur 477 sont du bruit, qui cache le vrai retard.
- Les règles never-buy sont plus larges que le stock réel : 21 u sont bloquées à l'achat sans être couvertes. Une règle never-buy doit porter une quantité de stock, et rendre l'achat quand le stock est épuisé.
- Aucune alerte « ligne jamais tentée depuis N heures ». Seul signal : le digest `UNLINKED`.

À faire **après** le rattrapage, dans une PR groupée (un déploiement recrée tous les workers et tue le run du feed Galaxus) :

1. Warehouse dans la file générale (mêmes garde-fous : never-buy, stock propre, plafond 1,15 × vente), derrière un drapeau d'env.
2. Alerte système « ligne ouverte non tentée depuis N h » (Théo fixe N), distincte de l'alerte carte.
3. Raison de non-achat écrite en base, par ligne et par unité (déjà dans la spec dashboard).
4. Lignes « stock » : état « à servir du stock » avec quantité, sorties de la file « à lier / à acheter ».
5. Remplacer `UNTIL` figé par une fenêtre glissante.

## 7. Fichiers

| Fichier | Contenu |
| --- | --- |
| `a-acheter-warehouse.csv` | 142 u à acheter, rang du buyer, prix, cumul, « dans 9 500 » |
| `a-acheter-direct-delivery.csv` | 32 u DD à acheter (pas demain) |
| `autres-unites.csv` | 303 autres unités, bucket et raison |
| `stock-contre-demande.csv` | stock, demande, servi, trous, par produit |
| `overrides-run.json` | remplaçant de `line-overrides.json` (107 lignes, `lineId`, `capChf`, `maxUnits`) |
| `missing-lines.sql` | requête de lecture seule d'origine (à relancer le matin : les chiffres bougent) |
