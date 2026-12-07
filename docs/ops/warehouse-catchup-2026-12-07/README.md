# Rattrapage warehouse, lundi 2026-12-07 (brouillon)

Statut : **brouillon, rien exécuté**. Aucune écriture en base, aucun fichier VPS modifié, aucun achat. Données lues le 2026-12-07 ~01:00 (DB Supabase + `/opt/resell/.data`, lecture seule).

Objectif de la journée : ne rien acheter en direct delivery (DD), vider le retard warehouse.

## 1. Les chiffres, corrigés

Ligne STX warehouse, non annulée, non expédiée, non liée, commandes du 23/11 au 04/12 : **288 unités**. Ce n'est pas 288 à acheter. La note précédente (« 289 à acheter, ~35,7 k CHF ») était fausse sur ce point.

| Bucket | Lignes | Unités | Achat std (CHF) | Vente (CHF) | Action |
| --- | --- | --- | --- | --- | --- |
| `deja_dans_liste` : rentable, en stock StockX, déjà dans `line-overrides.json` | 87 | 103 | 14 364 | 16 381 | acheter |
| `a_ajouter` : rentable, en stock, hors liste, hors UGG | 17 | 18 | 2 546 | 2 824 | acheter (ajouter à la liste) |
| `ugg_a_confirmer` : UGG hors règles stock (Lowmel (39) 10 u, Classic Mini II 12 u) | 4 | 22 | 2 857 | 3 393 | décision Théo |
| `stock_regle_pas_acheter` : règle « never-buy » du code, servi par le stock | 27 | 111 | 13 699 | 14 022 | **ne pas acheter**, servir du stock |
| `sav_sous_leau` : prix d'achat > prix de vente | 25 | 25 | 5 851 | 4 398 | tâche SAV (perte ≈ 1 453) |
| `sav_sans_stock` : plus de stock StockX | 9 | 9 | 1 810 | 1 840 | tâche SAV |

Détail des 111 u « stock » (`lib/stockxAutoCheckout/neverBuyStockx.ts`, `nonStockxBuyable.ts`) : Crocs Lightning McQueen 35, UGG Lowmel Sand 38/39/40 28, UGG Classic Ultra Mini 25, Alo Yoga tote 22, Essentials 1. Les deux familles UGG font **53 u**. Elles correspondent à la liste fournisseur du 23.11 (§1 bis). La base ne contient aucune trace de ce lot (pas de `GalaxusExternalBuy`, pas de `StockxInboundPackage`, pas de `LocalStockLot`) : il n'existe que dans la capture de Théo.

Avant le 23/11 : 105 u encore ouvertes. 76 u sont des lignes « stock » (même règles). Restent **29 u à auditer** (1 u par ligne, du 10/08 au 19/11, surtout sous l'eau ou sans stock, dont 2 briquets Zippo que la file saute). Pas d'achat sans contrôle.

À acheter réellement : **121 u** (hors UGG à confirmer) ou **143 u** (avec).

## 1 bis. Liste fournisseur du 23.11 contre la demande

Capture de Théo (« Liste fournisseur - 23.11.2026 », 10 u par taille affichées, capture coupée en bas). **Correction de Théo, 11:04 : il a commandé 20 u par taille** pour les Lowmel Sand et pour les Mini Chestnut. Demande = lignes Galaxus ouvertes, non expédiées, commandées depuis le 23/11.

| Produit | Taille | Stock (20 par taille) | Demande ouverte | Écart |
| --- | --- | --- | --- | --- |
| UGG Lowmel Sand | 39 | 20 | 16 | +4 |
| UGG Lowmel Sand | 40 | 20 | 12 | +8 |
| UGG Classic Ultra Mini Chestnut | 38 | 20 | 9 | +11 |
| UGG Classic Ultra Mini Chestnut | 39 | 20 | 10 | +10 |
| UGG Classic Ultra Mini Chestnut | 40 | 20 | 5 (3 déjà expédiées) | +15 |
| Alo Iconic Shopper Tote Grey Tiedye | unique | 10 (liste) | 20 | **−10**, quantité à confirmer |
| Alo Accolade 1/4 Zip, Nike Everyday Socks | tous | 10 par taille (liste) | 0 | stock dormant |

- Aucune unité Sand 39/40 de la demande n'est expédiée.
- **Reste à payer au fournisseur (Théo, 11:04) : UGG 80 × 70 = 5 600 CHF, vêtements Alo 30 × 45 = 1 350 CHF, total 6 950 CHF.** Hors carte StockX. Si le lot n'est pas payé, il n'est pas parti : les commandes du 23/11 attendent la marchandise, pas l'achat. Coût UGG fournisseur 70 CHF contre ~107 à ~165 sur StockX.
- À confirmer : 80 UGG à payer sur 100 prévus (20 par taille × 5 tailles) ? Les 20 d'écart ne sont pas expliqués.
- Les 22 u « UGG à confirmer » (Lowmel Black 39 ×10, Classic Mini II ×12) ne sont **pas** dans la liste : à acheter.

**Trous : lignes que la règle bloque à l'achat, sans stock dans la liste.** Personne ne les sert.

| Cas | Unités |
| --- | --- |
| Écart de stock : tote Alo (10), si le stock reste à 10 | 10 |
| Règle `lowmel_sand_38_39` bloque Sand 38 (femme 1, enfant 1), liste sans 38 | 2 |
| Règle `classic_ultra_mini` bloque Chestnut 37 (2), Grey 37 (1) et 39 (1), Maxi Curly 38 (1), liste sans ces tailles/coloris | 5 |
| Règle `alo_yoga_in_stock` bloque Half-Crew Sock M, liste sans | 2 |
| **Total** | **19** (9 si le tote est aussi à 20) |

Coût d'achat de ces 19 u si on les débloquait : ≈ 2,3 à 2,5 k CHF (estimation grossière, prix non relus). Décision de Théo : débloquer ligne par ligne via `slug` dans `line-overrides.json`, commander ces tailles au fournisseur, ou attendre un réassort.

Les 35 u Crocs McQueen ne figurent pas dans la capture : stock et quantité inconnus.

## 2. Argent à mettre

Prix `standardBuyPrice` sans frais, **+10 %** pour frais, livraison et variation de prix.

| Scénario | Achat std | Avec +10 % |
| --- | --- | --- |
| Warehouse, hors UGG à confirmer (103 + 18 u) | 16 910 | **≈ 18 600** |
| Warehouse + 22 UGG à confirmer | 19 767 | **≈ 21 700** |
| DD sautés demain (35 u rentables, dont 18 u du 05-06/12) | 5 423 | à prévoir plus tard |

Shopify (Express 4 lignes, Standard 47 lignes) n'est pas dans ces montants. Voir §5.

Paiement fournisseur UGG et Alo : **6 950 CHF**, en plus et hors carte StockX (§1 bis). Total cash de la journée : ≈ 25 600 CHF (18 600 + 6 950) ou ≈ 28 650 CHF (21 700 + 6 950).

Régler `STOCKX_BUYER_SPEND_CAP_CHF` sur le montant réellement crédité. Il vaut 54 000 aujourd'hui : le buyer ne s'arrêterait pas avant de taper la carte à vide.

## 3. État du buyer au moment de la lecture

- `buyer.halt` + `night-buyer.halt` : « card declined » le 12-06 à 19:27 UTC (UGG Classic Mini II (39), commande 212684778). `cardAlert.active = true`.
- Le superviseur tourne quand même (`pid` 744 dans le conteneur, relancé 12-06 23:46 UTC, phase `rebuy-sweep`). **Dès que le halt saute, il achète.** Il faut donc régler la config avant `resume`.
- `buyer.env` : `GALAXUS_SINCE=2026-09-24`, `GALAXUS_UNTIL=2026-12-06`, `DELAY_DAYS=0`, `SHOPIFY=1` (sur le compte Galaxus), `PER_CYCLE=40`, `SPEND_CAP_CHF=54000`.
- `line-overrides.json` : 157 entrées, écrit le 12-06 à 19:40 (après le halt). 133 pointent encore une ligne ouverte (121 warehouse, 12 DD). 24 sont déjà achetées. Plafond de chaque ligne = prix de vente net × 1,15 (133 sur 133).
- La liste est la **seule** voie d'achat warehouse : la file générale (`QUEUE_SQL`) ne prend que `direct_delivery`. Les lignes forcées passent en premier, commande la plus ancienne d'abord (`orderForcedPairs`).
- Piège : `docs/ops/stockx-self-login/galaxus-selfheal.sh.txt` (boucle hôte) appelle `restart_buyer`, qui fait `rm night-buyer.halt` puis `resume`. Elle ne le fait qu'après un login mort, mais vérifier qu'elle ne tourne pas avant de lever le halt à la main.

## 4. Procédure de demain

Rien ne s'exécute avant l'étape 0. Fichiers de run (`.data`), pas du code : pas de PR ni de déploiement.

0. **Théo** : créditer la carte du montant du §2, débloquer la carte. Noter le montant.
1. Vérifier que le halt est toujours là : `stockx-buyer.ts status`. S'il a sauté, `halt "config en cours"`.
2. Sauvegarder : `cp line-overrides.json line-overrides.json.bak-wh0712` et `cp buyer.env buyer.env.bak-wh0712` (dans `/opt/resell/.data/stockx-buyer/`).
3. **Sauter les DD** dans `buyer.env` : `STOCKX_BUYER_GALAXUS_SINCE=2026-12-08` (date future : la file générale devient vide, les lignes forcées ne dépendent pas de cette date). `STOCKX_BUYER_SPEND_CAP_CHF=<montant crédité>`. Option : `STOCKX_BUYER_REBUY=0` pour garder le cash aux lignes warehouse.
4. **Liste** : retirer les 12 lignes DD (`overrides-remove-dd.json`), ajouter `overrides-add.json` (17 lignes, 18 u). `overrides-ugg-conditional.json` (4 lignes, 22 u) seulement après réponse de Théo (§5, question 1).
   ```bash
   python3 - <<'EOF'
   import json
   d = '/opt/resell/.data/stockx-buyer/'
   ov = json.load(open(d + 'line-overrides.json'))
   rm = set(json.load(open('overrides-remove-dd.json')))
   add = json.load(open('overrides-add.json'))  # + overrides-ugg-conditional.json si oui
   keep = [o for o in ov if o.get('lineId') not in rm]
   have = {o.get('lineId') for o in keep}
   keep += [a for a in add if a['lineId'] not in have]
   json.dump(keep, open(d + 'line-overrides.json', 'w'), indent=1)
   EOF
   ```
5. **Relancer le superviseur** pour lire le nouveau `buyer.env` (lu au démarrage seulement ; la liste est relue à chaque cycle) : `stop`, attendre qu'aucun `stockx-buyer.ts run` ne reste, puis relancer comme `galaxus-selfheal.sh.txt:15` (`set -a; . buyer.env; set +a; npx tsx scripts/stockx-buyer.ts run --force`). Le halt reste posé pendant ce temps.
6. Contrôle à blanc : `stockx-buyer.ts queue --limit=200` (sortie non vérifiée à l'avance, la lire). Attendu : aucune ligne DD, ~121 u warehouse, aucune ligne « stock ». Sinon laisser le halt et corriger.
7. `stockx-buyer.ts resume`. Regarder le rythme à +1 h : record récent 70 achats/jour (DD, 12-01). Prévoir 1 à 2 jours pour 121 à 143 u. Alerte carte = ntfy + mail déjà en place.
8. **Fin de rattrapage, obligatoire** : remettre `GALAXUS_SINCE=2026-09-24` (sinon les DD ne s'achètent plus jamais), restaurer `REBUY`, relancer. Vérifier 0 processus `chrome-linux64/chrome` pour les profils `stockx-profile*` (`stockx-buyer.ts chrome`).

Chrome : un seul par profil, jamais celui du Mac (règle `stockx-one-chrome`). Ne pas lancer de run manuel en parallèle du superviseur.

## 5. Questions pour Théo

1. **Lot fournisseur** : le paiement de 6 950 CHF est-il fait, et quand le lot arrive-t-il ? 80 UGG restent à payer sur 100 prévus : lesquels ? Le tote Alo : 10 ou 20 ? Les 22 u « UGG à confirmer » ne sont pas dans la liste : on les achète (défaut du plan : oui).
2. **Les 19 u « trous »** (§1 bis) : on débloque l'achat StockX, on les commande au fournisseur, ou on attend un réassort ?
3. **Shopify** pendant le rattrapage : laisser tourner (Express 4 lignes, achat chaque jour) ou couper (`STOCKX_BUYER_SHOPIFY=0`) pour garder tout le cash au warehouse ?
4. **Montant crédité** (chiffre sec : 18 600 ou 21 700, §2 ; +2 300 à 2 500 si on débloque les 19 u du §1 bis ; fournisseur 6 950 en plus).

## 6. Pourquoi ça arrive, et comment l'empêcher

Pas de voie automatique pour le warehouse. Faits mesurés :

- La file de nuit ne lit que `direct_delivery`. Le warehouse n'avance que si quelqu'un écrit les lignes dans `line-overrides.json` (voie ajoutée le 12-02, #609). Rupture constatée dès le 23-24/11.
- 167 des 171 lignes warehouse non achetées n'ont jamais été tentées : aucune raison enregistrée (l'état n'est que dans `night-buyer-state.json`, `PrecheckResult` est vide).
- Deux bornes posées à la main : `GALAXUS_UNTIL=2026-12-06` (les DD du 07/12 et après ne sont plus pris tant qu'on ne la bouge pas) et la liste de lignes.
- Les lignes « servies par le stock » apparaissent comme non liées : 111 u sur 288 sont du bruit, qui cache le vrai retard.
- Les règles never-buy sont plus larges que le stock réel : 19 u sont bloquées à l'achat sans être couvertes (§1 bis). Une règle never-buy doit porter une quantité de stock, et rendre l'achat quand le stock est épuisé.
- Aucune alerte « ligne jamais tentée depuis N heures ». Seul signal : le digest `UNLINKED`.

À faire **après** le rattrapage, dans une PR groupée (un déploiement recrée tous les workers et tue le run du feed Galaxus) :

1. Warehouse dans la file générale (avec les mêmes garde-fous : never-buy, stock propre, plafond 1,15 × vente), derrière un drapeau d'env.
2. Alerte système « ligne ouverte non tentée depuis N h » (Théo fixe N), distincte de l'alerte carte.
3. Raison de non-achat écrite en base, par ligne et par unité (déjà dans la spec dashboard).
4. Lignes « stock » : état propre « à servir du stock », sorties de la file « à lier / à acheter ».
5. Remplacer `UNTIL` figé par une fenêtre glissante.

## 7. Fichiers

| Fichier | Contenu |
| --- | --- |
| `lines.csv` | Les 220 lignes warehouse ouvertes (393 u, toutes dates), avec bucket, plafond, règle « stock », présence dans la liste actuelle |
| `overrides-add.json` | 17 lignes à ajouter (`lineId`, `capChf`) |
| `overrides-ugg-conditional.json` | 4 lignes UGG, après décision |
| `overrides-remove-dd.json` | 12 `lineId` DD à sortir de la liste |
| `missing-lines.sql` | Requête de lecture seule qui produit l'export (à relancer le matin : les chiffres bougent) |
