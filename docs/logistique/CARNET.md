# Carnet de commandes (lot 1)

Une seule liste de tout ce qui doit partir, quel que soit le canal : **une ligne par paire**, avec son état, son
historique et les codes qui la retrouvent. Les canaux sont des portes : ils écrivent ce qu'ils savent dans le
carnet, et tous les écrans lisent le carnet. L'écran Expédition ne parle plus à aucun canal.

## Tables

| Table | Rôle |
| --- | --- |
| `OrderBookUnit` | une paire d'une ligne de commande (`channel`, `lineRef`, `unitIndex`), son état, ses faits (achat, suivi, colis client), ses dates |
| `OrderBookEvent` | ce qui lui est arrivé : changement d'état (`STATE`), fait (`FACT` : suivi, achat), note (`NOTE`), avec la source (`CHANNEL`, `SCAN`, `OPERATOR`, `SYSTEM`) et l'acteur |
| `OrderBookCode` | registre des codes : numéro de commande, référence d'achat, numéro de colis entrant et sortant sous toutes leurs formes, code-barres |

Migration `20261209020000_orderbook_units` : trois tables neuves, rien d'autre touché, rejouable. RLS activé sans
policy (l'application seule lit et écrit).

## États d'une paire

`ORDERED → BOUGHT → IN_TRANSIT → ARRIVED` (ou `IN_STOCK`) `→ PICKED → PACKED → LABELLED → HANDED_OVER → CONFIRMED → DELIVERED`,
plus `CANCELLED` et `RETURNED` depuis n'importe où.

- Jusqu'à `PACKED` la paire est **à préparer** (états ouverts) : c'est ce que montre l'écran Expédition.
- `LABELLED` et plus : le colis est parti, pour autant que quelqu'un le sache.
- Un état posé par un **scan ou une personne** n'est jamais défait par une lecture de canal (le canal est en
  retard sur ce qu'on a vu). Le canal peut toujours confirmer ou annuler.
- Une expédition **confirmée** n'est pas annulée par le canal : une annulation reçue après est un retour, écrite
  une seule fois en note.
- Une paire fermée que le canal montre à nouveau ouverte est **rouverte**, avec un événement « Rouverte par le canal ».
- Une annulation posée par un opérateur tient ; une annulation posée par le canal peut être défaite par lui.

## Alimentation

`lib/orderbook/feeders/*` lit chaque canal et produit une observation par paire ; `applyObservations` écrit le
carnet (création, mise à jour des seuls champs changés, événements, codes). Idempotent : la même observation
appliquée deux fois n'écrit rien la seconde fois.

| Canal | Lecture | Fermeture d'une paire |
| --- | --- | --- |
| Shopify | commandes ouvertes des 60 derniers jours (API), puis les commandes du carnet que la liste ouverte ne montre plus, demandées une à une | quantité expédiée (`CONFIRMED`, avec le colis client), commande annulée ou remboursée, article retiré |
| Galaxus | notre copie des commandes des 60 derniers jours + celles des paires encore ouvertes ; expéditions et DELR ; achats StockX par unité, achats externes, achats StockX de réserve par code-barres ; autre fournisseur (préfixe NER_, REI_…) | unités en expédition finalisée (`CONFIRMED`), en préparation (`LABELLED`), ligne marquée expédiée, commande annulée ou archivée, **ligne fermée côté Galaxus** (`GalaxusOrderLine.closedAt`, voir ci-dessous) |
| Decathlon | notre copie des commandes (état `SHIPPING` à expédier ; `SHIPPED`/`RECEIVED`/… parties ; `CANCELED`… annulées ; états d'attente ignorés) | colis enregistrés, état Mirakl |

Rythme : le worker (`scripts/workers/opsBackgroundWorker.ts`, `startOrderBookLoop`) relit toutes les 2 min,
Shopify au plus toutes les 5 min (budget API). L'écran relit lui-même si le carnet a plus de 90 s, et le bouton
« Relire les canaux » force une lecture. Variables : `ORDERBOOK_SYNC=0`, `ORDERBOOK_SYNC_INTERVAL_MS`,
`ORDERBOOK_SHOPIFY_MIN_INTERVAL_MS`.

Un canal illisible laisse ses paires exactement en l'état et est nommé dans les avertissements de l'écran.

Compte StockX (`lib/orderbook/stockxSync.ts`) : le worker relit l'historique d'achats du compte StockX (listes « en cours »
et « historique », jeton de l'acheteur, lecture seule) toutes les 60 min (`ORDERBOOK_STOCKX_SYNC=1`,
`ORDERBOOK_STOCKX_SYNC_INTERVAL_MS`, première passe 3 min après le démarrage). Pour chaque paire `supplierName STOCKX`
en `BOUGHT`/`IN_TRANSIT` (commandée depuis moins de 90 j) : livrée → `ARRIVED` ; expédiée → `IN_TRANSIT` avec le numéro
de colis et la date promise lus sur le détail de la commande ; annulée ou remboursée → achat annulé, retour `ORDERED`.
Les tables de rapprochement (`GalaxusStockxMatch`, `OrderMatch`, `DecathlonStockxMatch`) reçoivent statut, AWB et date.
Pas encore vérifié de bout en bout : il faut un jeton StockX valide (ceux de l'acheteur sur le VPS).

Sans les tables (migration pas encore passée), l'écran lit les canaux en direct et le dit en rouge.

### Rapprochement avec le portail Galaxus

Galaxus ne nous envoie aucun message quand il annule une position (client ou Galaxus) : notre copie la garde
ouverte pour toujours, l'acheteur essaie de l'acheter, et « À traiter » la montre. Le seul moyen de le savoir est
l'export du portail fournisseur (*Item management → Not sent positions* et *Not delivered positions*), que
`scripts/galaxus-reconcile-positions.ts` compare à notre base :

```
npx tsx scripts/galaxus-reconcile-positions.ts --not-sent a.csv --not-delivered b.csv --out dossier
   [--live] [--archive-delivered] [--close-lines]
```

Sans option il écrit seulement un rapport (`galaxus-reconcile-report.md` + `.json`). Avec `--live` il écrit chez
nous, jamais chez Galaxus : `cancelledAt` sur les commandes dont Galaxus n'attend plus rien et que nous n'avons jamais
expédiées ; `--archive-delivered` archive celles que les deux côtés tiennent pour livrées ; `--close-lines` pose
`closedAt` sur chaque ligne que Galaxus n'attend plus alors que le reste de la commande vit encore (le carnet passe
ses paires non parties en `CANCELLED`, l'acheteur ne les regarde plus). Les quantités que Galaxus a baissées
(annulations partielles) sont listées, pas touchées. Toutes les écritures portent le même horodatage, affiché, pour
les retrouver ou les défaire.

Premier passage, 2026-12-09 au soir, sur l'export du jour : 2755 commandes archivées en production (livrées des deux
côtés) ; 26 lignes à fermer dans 58 commandes mixtes (attend la colonne `closedAt` en production) ; 8 annulations
partielles ; 11 livraisons directes expédiées par StockX sans avis d'expédition (voir le rapport du jour).

## Ce que l'écran Expédition en fait

- La liste vient de `listOpenUnits` ; la position de chaque paire dans sa ligne (`x sur y`) est celle du carnet.
- Scan d'un code : le registre répond pour **toutes** les paires, parties ou non. Un colis déjà expédié ou une
  commande annulée donne « Rien à expédier pour ce code : … · expédition confirmée au canal ».
- **Bloquées** : paire ouverte depuis plus de 21 jours (hors en rayon / arrivée), achat sans numéro de suivi depuis
  plus de 14 jours, livraison promise dépassée. Filtre « Bloquées seulement » et export CSV de la liste filtrée :
  c'est la liste du matin.
- **Historique** : un clic sur le numéro de commande montre tous les événements de chaque paire de la ligne
  (`GET /api/orderbook/history`).
- **Recherche libre** dans le même champ que le scan : dès deux caractères, des propositions (`shipping/search`) :
  numéro de commande, numéro propre au canal (celui que cherche le portail Galaxus, `channelOrderId`), client, début
  du nom, taille, SKU, fin d'un code-barres, référence d'achat, numéro de colis. Une proposition ouverte filtre la
  liste sur la commande ; une proposition partie ou annulée ouvre son historique.
- **Étiquette + expédier** (`app/warehouse/expedition/ship.ts`) : la page fait l'étiquette et l'expédition elle-même,
  par la route du canal de la ligne (Shopify `fulfill-from-awb`, Galaxus direct `scan-galaxus-direct-label`, Galaxus
  entrepôt `warehouse-shipped` pour toute la ligne, Decathlon `ship` + étiquette + bon de livraison), imprime
  l'étiquette (CUPS, station, ou boîte d'impression du navigateur : `app/lib/labelPresent.ts`), puis écrit
  `LABELLED` dans le carnet avec le numéro de colis (`POST /api/orderbook/mark`, source `SCAN`). Si une paire de rayon
  est connue et pas encore réservée, elle est réservée dans le même geste (décochable). Un refus du canal est dit
  avec le lien vers l'ancien écran ; rien n'est alors écrit dans le carnet. L'entrée « Étiquettes colis » a quitté
  le menu ; `/scan` reste accessible par ce lien pendant la transition.

## Ce que la page Commandes en fait : « À traiter aujourd'hui »

En tête de `/warehouse/orders` (`app/warehouse/orders/Todo.tsx`, `lib/orderbook/todo.ts`, `GET /api/orderbook/todo`) :
chaque paire ouverte qui a besoin de quelqu'un, avec la raison en mots et le dernier mot de l'acheteur automatique
(`buildOpsTasks`, rapproché par ligne Shopify ou par ligne et unité Galaxus) :

| Raison | Quand |
| --- | --- |
| À acheter | `ORDERED` sans achat |
| Achat annulé | achat annulé par le fournisseur, paire revenue à `ORDERED` |
| Sans suivi | `BOUGHT` depuis 14 jours sans numéro de colis |
| En retard | livraison promise dépassée d'un jour, paire pas arrivée |
| Trop ancienne | ouverte depuis 21 jours (hors paires déjà ici) |

Gestes : **Relancer l'achat**, **Mettre en attente**, **Accepter un prix** (les actions existantes de l'acheteur,
`POST /api/ops/tasks/action`) ; **Où acheter ailleurs** (`lib/orderbook/buyElsewhere.ts` : Google donne des boutiques candidates, chaque fiche de
boutique est ouverte et lue ; une offre n'est « achetable maintenant » que si la boutique publie notre code-barres
ou notre taille en stock, et le bouton « Ouvrir le panier » ouvre le panier de la boutique avec cette taille ;
le reste est « vu sur Google, à vérifier » ; rien n'est acheté, une recherche par heure et par taille) ; **Saisir l'achat** (fournisseur,
référence, numéro de colis, date promise, note → `POST /api/orderbook/supply` : la paire passe `BOUGHT` ou
`IN_TRANSIT`, source `OPERATOR`, et l'acheteur automatique est mis en attente sur la ligne) ; **Chercher le suivi
dans les mails** / **Vérifier dans les mails** (`POST /api/orderbook/mail-tracking` : la référence d'achat est
cherchée dans la boîte mail de commande ; le numéro de colis du transporteur est lu à côté et une date de livraison
estimée posée, ou la date promise par le fournisseur quand son mail en donne une ; le dernier mot du fournisseur est
lu aussi, « livrée » fait passer la paire `ARRIVED` avec la note « à chercher au dépôt, pas scannée » ; source
`MAIL`) ; **Annulée sur le portail Galaxus** (paires Galaxus :
`POST /api/orderbook/close-line`, à faire après l'annulation dans le portail fournisseur, voir plus bas).

Règle : un achat saisi par une personne ou trouvé dans les mails (`supplySource`) n'est pas effacé par un canal qui
n'en sait rien ; dès que le canal connaît un achat à lui, ses faits reprennent la main (l'historique garde les deux).
Un état posé par un scan, une personne ou la boîte mail n'est jamais ramené en arrière par le canal (`decideState`) :
la copie Galaxus d'un achat StockX n'est rafraîchie que quand quelqu'un ouvre la commande, elle lit « en transit »
des semaines après la livraison.
Option : `ORDERBOOK_MAIL_TRACKING=1` sur le worker fait lire la boîte tout seul, toutes les 30 minutes, 20 paires par
passe : achats sans numéro de colis depuis 2 jours, et paires en retard (date promise dépassée), express et plus
anciennes d'abord (`lib/orderbook/mailTracking.ts`).

Pourquoi « Annulée sur le portail Galaxus » : Galaxus n'envoie aucune demande d'annulation par EDI (0 `CANCEL_REQUEST`
reçu à ce jour) ; quand Théo annule une position dans le portail fournisseur, rien ne nous l'apprend. Le geste pose
`GalaxusOrderLine.closedAt`/`closedReason`, passe les paires encore ouvertes de la ligne en `CANCELLED` (source
`OPERATOR`), et quand toute la commande est fermée sans rien d'expédié, `GalaxusOrder.cancelledAt`. L'acheteur
automatique, la console ops et le carnet ignorent une ligne fermée. Rien n'est envoyé à Galaxus. Le même champ est
posé en masse par `scripts/galaxus-reconcile-positions.ts --close-lines` à partir des exports du portail.

## Routes

| Route | Rôle |
| --- | --- |
| `POST /api/orderbook/sync` | relire tous les canaux maintenant (admin, logistique) |
| `GET /api/orderbook/sync` | dernière passe de ce serveur |
| `GET /api/orderbook/history?channel=&lineRef=` ou `?code=` | historique d'une ligne ou de tout ce qu'un code nomme |
| `POST /api/orderbook/mark` | un scan ou une personne pose `PICKED`, `PACKED`, `LABELLED`, `HANDED_OVER`, `CANCELLED` ou `RETURNED` sur une paire (`channel`, `lineRef`, `unitIndex` ou `quantity`, `state`, `source` SCAN/OPERATOR, `note`, `outTracking`) ; l'acteur est le rôle connecté ; le canal ne ramène jamais une paire en arrière |
| `GET /api/orderbook/todo` | ce qu'il y a à traiter aujourd'hui, avec le mot de l'acheteur automatique et son état |
| `POST /api/orderbook/supply` | une personne note un achat fait ailleurs (`channel`, `lineRef`, `unitIndex?`, `supplierName`, `supplierRef`, `tracking`, `eta`, `purchasedAt`, `note`, `hold?` {lineKey, channel, orderRef} pour l'acheteur) |
| `GET /api/orderbook/where-to-buy?gtin=&q=&size=` | où acheter ailleurs, avec preuve : boutiques candidates par Google (Shopping sur le nom, ses magasins derrière chaque annonce, web sur le code-barres exact, boutiques connues `BUY_ELSEWHERE_SHOPS`), chaque fiche lue (variantes Shopify, données structurées) ; `offers` = même code-barres ou même taille en stock avec le lien du panier, `unverified` = annonces Google non vérifiées ; une recherche par heure et par taille (`lib/orderbook/buyElsewhere.ts`) |
| `POST /api/orderbook/mail-tracking` | `unitId` : lit les mails du fournisseur sur l'achat (numéro de colis, « livrée » → `ARRIVED`, « annulée » en mot) et l'écrit |
| `POST /api/orderbook/close-line` | `unitId`, `reason?` : une position Galaxus annulée par une personne dans le portail fournisseur est fermée chez nous (ligne `closedAt`, paires ouvertes `CANCELLED`, commande annulée si plus rien d'ouvert ni d'expédié) ; rien n'est envoyé à Galaxus |
| `POST /api/orderbook/stockx-sync` | `dryRun?` : relit le compte StockX maintenant (rôle requis) ; 503 sans jeton lisible |
| `GET /api/sav/tasks?status=open|all&order=` | les tâches du SAV (`?count=1` : le nombre en attente) ; voir « Retours : la tâche du SAV » |
| `POST /api/sav/tasks/{id}` | `action` done / dismiss / reopen, `decision` (obligatoire pour done) : la personne du SAV écrit sa décision |

## Retours : la tâche du SAV

Deux chemins ouvrent la même tâche (`SavTask`, genre `RETURN_DECISION`, `lib/sav/tasks.ts`), une par paire,
jamais doublée :

- **le scan de retour à l'entrepôt** (page Retours en stock → `POST sales/return` de l'API entrepôt) : la paire
  rentre comme avant (emplacement, contrôle à faire / contrôlée / quarantaine, sans droit de vente) et la réponse
  porte `savTask` ; la tâche dit la paire, la commande, où elle est posée, l'état de contrôle, la note, le prix de
  vente quand les termes de la vente le donnent ;
- **« Retournée » dans le carnet** (`POST /api/orderbook/mark`, état `RETURNED`) pour une paire qui n'a pas de fiche en
  stock (achetée pour la commande, envoyée depuis Expédition) : la tâche dit « pas de fiche en stock, à recevoir à
  l'entrepôt » ; la réponse porte `savTasks`.

La personne du SAV les voit sur `/sav/taches` (menu SAV, le compteur du menu additionne demandes et tâches), ouvre
la fiche commande, et ferme la tâche en écrivant sa décision (remboursé combien et comment, échange, refus et
pourquoi) ou « sans suite ». Rien n'est remboursé depuis la tâche : le remboursement se fait là où il se fait
aujourd'hui. Le dossier de retour Shopify (`MarketplaceReturn`) et son remboursement proposé restent à part pour
l'instant (lot 6).

## Lien avec le module entrepôt

Le module entrepôt ne lit pas ces tables. La source `lib/warehouseShipping/source.ts` lui donne les lignes à
expédier et le registre ; `lib/warehouseOrders/source.ts` lui dit quelles lignes partent de notre stock (paires
`IN_STOCK`, `PICKED`, `PACKED`) et ce qu'elles sont devenues : toutes les paires annulées → annulée ; toutes
parties (`HANDED_OVER`, `CONFIRMED`, `DELIVERED`) ou annulées → expédiée ; une étiquette seule n'est pas un départ.
Dans l'autre sens, le retour scanné à l'entrepôt ouvre la tâche du SAV (section précédente) ; il n'écrit pas encore
`RETURNED` dans le carnet (lot 6).

## Postes et imprimantes (appairage)

- Un poste = un navigateur appairé, sur un ordinateur et une adresse (`host:port`). Le secret d'appairage vit dans le `localStorage` de ce navigateur ; le serveur n'en garde que le hachage (`WarehouseStation.tokenHash`). Il ne suit ni la connexion (mot de passe), ni un autre ordinateur, ni un autre port du même serveur.
- Appairer, créer, supprimer un poste : connexion **administration** seulement. Avec le mot de passe logistique la page montre les postes sans boutons (un bandeau le dit et renvoie vers la connexion).
- Deux apps sur le même hôte (ex. `:3113` et `:3210`) partagent le cookie `auth_token` (un cookie ignore le port) : elles doivent signer avec le **même `JWT_SECRET`** (c'est le cas de `scripts/warehouse/live-server.sh` et du script de l'app partagée), sinon se connecter sur l'une déconnecte l'autre. Un vieux cookie d'une autre app locale est refusé une fois : se reconnecter suffit.
- Imprimante : `CUPS_LOCAL` = file CUPS du Mac qui fait tourner le serveur (USB sur ce Mac, ou imprimante partagée par un autre ordinateur et ajoutée ici) ; `QZ_TRAY` = imprimante vue par l'ordinateur du poste (QZ Tray installé là, sans certificat il demande une autorisation à mémoriser).

## Tailles (scan d'un code inconnu)

- Le catalogue (KickDB) donne la taille EU exacte de chaque code-barres. En production l'entrepôt partage cette base et la lit ; une app locale sur sa propre base la lit en lecture seule via `WAREHOUSE_MARKET_DATABASE_URL` (`marketCatalogReader`). Sans elle, l'API en ligne ne donne qu'une taille US et l'EU était **devinée**.
- Règle de repli corrigée le 2026-12-10 : adidas homme US = UK + 0,5 (US 8 = EU 41 1/3, mesuré sur ~16 000 variantes KickDB), non UK + 1. Nike et Jordan inchangés (confirmés). Yeezy Foam Runner (RNR, RNNR) et Slides ne sont jamais convertis : US 8 y vaut EU 42.
- Les cartes du catalogue affichent « EU 42 · US M 8 ». L'étiquette de la paire garde la taille de la source (ici US M 8) ; l'EU est stockée à côté.
- 17 modèles adidas du stock réel (19 paires) avaient été enregistrés avec l'ancienne règle (EU trop petite d'un tiers de taille) : liste à corriger avec Théo, pas modifiée.

## Reste (lots suivants)

- Lot 2 : les scans (prélèvement, emballage, étiquette, remise au transporteur) écrivent `PICKED`…`HANDED_OVER`
  dans le carnet via `setUnitState`, et la réservation d'une paire de rayon pose `PICKED`.
- Reprise de l'historique : le carnet ne connaît que les commandes des 60 derniers jours au premier passage.
- Le colis client (`outTracking`) Galaxus est celui de la première expédition DELR de la commande.
