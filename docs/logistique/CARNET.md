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
| Galaxus | notre copie des commandes des 60 derniers jours + celles des paires encore ouvertes ; expéditions et DELR ; achats StockX par unité, achats externes, achats StockX de réserve par code-barres ; autre fournisseur (préfixe NER_, REI_…) | unités en expédition finalisée (`CONFIRMED`), en préparation (`LABELLED`), ligne marquée expédiée, commande annulée ou archivée |
| Decathlon | notre copie des commandes (état `SHIPPING` à expédier ; `SHIPPED`/`RECEIVED`/… parties ; `CANCELED`… annulées ; états d'attente ignorés) | colis enregistrés, état Mirakl |

Rythme : le worker (`scripts/workers/opsBackgroundWorker.ts`, `startOrderBookLoop`) relit toutes les 2 min,
Shopify au plus toutes les 5 min (budget API). L'écran relit lui-même si le carnet a plus de 90 s, et le bouton
« Relire les canaux » force une lecture. Variables : `ORDERBOOK_SYNC=0`, `ORDERBOOK_SYNC_INTERVAL_MS`,
`ORDERBOOK_SHOPIFY_MIN_INTERVAL_MS`.

Un canal illisible laisse ses paires exactement en l'état et est nommé dans les avertissements de l'écran.

Sans les tables (migration pas encore passée), l'écran lit les canaux en direct et le dit en rouge.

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

## Routes

| Route | Rôle |
| --- | --- |
| `POST /api/orderbook/sync` | relire tous les canaux maintenant (admin, logistique) |
| `GET /api/orderbook/sync` | dernière passe de ce serveur |
| `GET /api/orderbook/history?channel=&lineRef=` ou `?code=` | historique d'une ligne ou de tout ce qu'un code nomme |
| `POST /api/orderbook/mark` | un scan ou une personne pose `PICKED`, `PACKED`, `LABELLED`, `HANDED_OVER`, `CANCELLED` ou `RETURNED` sur une paire (`channel`, `lineRef`, `unitIndex` ou `quantity`, `state`, `source` SCAN/OPERATOR, `note`, `outTracking`) ; l'acteur est le rôle connecté ; le canal ne ramène jamais une paire en arrière |

## Lien avec le module entrepôt

Le module entrepôt ne lit pas ces tables. La source `lib/warehouseShipping/source.ts` lui donne les lignes à
expédier et le registre ; `lib/warehouseOrders/source.ts` lui dit quelles lignes partent de notre stock (paires
`IN_STOCK`, `PICKED`, `PACKED`) et ce qu'elles sont devenues : toutes les paires annulées → annulée ; toutes
parties (`HANDED_OVER`, `CONFIRMED`, `DELIVERED`) ou annulées → expédiée ; une étiquette seule n'est pas un départ.

## Reste (lots suivants)

- Lot 2 : les scans (prélèvement, emballage, étiquette, remise au transporteur) écrivent `PICKED`…`HANDED_OVER`
  dans le carnet via `setUnitState`, et la réservation d'une paire de rayon pose `PICKED`.
- Reprise de l'historique : le carnet ne connaît que les commandes des 60 derniers jours au premier passage.
- Le colis client (`outTracking`) Galaxus est celui de la première expédition DELR de la commande.
