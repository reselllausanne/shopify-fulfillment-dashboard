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
« Relire les canaux » force une lecture. Variables : `ORDERBOOK_SYNC=1` (éteint par défaut), `ORDERBOOK_SYNC_INTERVAL_MS`,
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

## Prélèvement et Emballage (remplacent l'écran Expédition, 2026-12-10)

Deux postes, une seule liste (`GET shipping/board`, lue du carnet). `/warehouse/expedition` redirige vers Prélèvement.

**Prélèvement** (`app/warehouse/prelevement`, règles pures dans `pick.ts`) : les paires de rayon à prendre pour les
commandes ouvertes, dans l'ordre du parcours (`WarehouseLocation.walkSequence`, puis le code), groupées par
emplacement, photo sur chaque ligne.

- Un geste = deux scans : l'emplacement, puis l'étiquette de la paire. Jamais de clic. Une paire sans emplacement se
  scanne seule.
- **Paire exacte, toujours** : chaque paire a son étiquette unique, et la ligne attend une paire (la réservée, ou celle
  que la liste propose). Seule l'étiquette de cette paire la prélève. Une autre boîte du même modèle ou de la même
  taille, même sur le même rayon, est refusée (« Pas la bonne paire », avec l'emplacement de la paire attendue) :
  aucune substitution par modèle ni par taille. Après « Introuvable », la paire suivante proposée doit être scannée
  exactement elle aussi.
- Le scan réserve la paire pour la ligne (`POST shipping/reserve`) et écrit `PICKED` dans le carnet
  (`POST /api/orderbook/mark`, source `SCAN`). « Prélevée » = carnet `PICKED`/`PACKED` **et** paire encore réservée ;
  une réservation seule est une paire encore en rayon.
- **Introuvable** (deux clics sur la même ligne) : la réservation est libérée, la paire passe « manquante »
  (`POST units/{id}/missing` : rien n'est supprimé, un écart « Paire introuvable » s'ouvre dans Écarts et contrôles).
  La ligne reçoit la paire suivante du même modèle, sinon elle retourne à « À acheter ».

**Emballage** (`app/warehouse/emballage`, règles pures dans `pack.ts`, appels dans `ship.ts`) : chaque paire scannée va
dans son colis ; un colis fermé reçoit son étiquette par les routes de l'écran `/scan`, sans rien en recopier.

- Un champ, tout code : étiquette de paire, colis fournisseur, code-barres (`GET shipping/scan`). Un code-barres (EAN)
  ou un numéro de colis fournisseur ne fait jamais partir une paire de rayon, prélevée ou non : seule son étiquette
  dit quelle paire est en main (« Paire de rayon : scanner son étiquette »). Cela vaut aussi quand la route des
  cartons choisit elle-même la ligne : si elle tombe sur une unité servie par une paire de rayon, l'EAN est refusé.
- **Paire exacte à l'emballage (décision du propriétaire)** : une étiquette de paire de rayon n'est acceptée que si
  c'est la paire réservée ou prélevée pour cette ligne, ou l'unique paire que le tableau propose pour elle (règle
  « paire la moins chère gagne », versements aux déposants). Une autre paire libre du même modèle est refusée
  (« Pas la bonne paire. Paire attendue : <emplacement> ») et n'est **jamais** réservée à la place ; une ligne « à
  acheter » ou « achat annulé » ne prend pas non plus une paire libre. Même contrôle pour un carton Galaxus entrepôt :
  si la route a choisi une autre ligne que celle de la paire scannée, la paire est refusée. L'écran ne libère plus la
  réservation d'une autre ligne pour s'emparer de sa paire.
- Colis d'une commande (Shopify `fulfill-from-awb`, Galaxus direct `scan-galaxus-direct-label`, Decathlon `ship`) :
  toutes les paires ouvertes de la commande scannées, il se ferme seul (comme `/scan`) ; sinon « Fermer le colis »
  envoie ce qui est dedans.
- Carton Galaxus entrepôt : `POST /api/scan-awb/packing-session` choisit la ligne (la plus ancienne) et le carton
  (Wohlen, Bülach) ; « Fermer le colis » appelle `…/packing-session/finalize` (un envoi, SSCC, bon de livraison,
  étiquette Poste, DELR). Les cartons ouverts sont **la session d'emballage partagée, tenue par le serveur**
  (voir « Cartons ouverts partagés » plus bas) : `/scan` et Emballage la lisent et l'écrivent tous les deux, sur tous
  les postes. Une paire mise dans un carton sur un écran, sur un poste, est vue sur l'autre à la lecture suivante
  (toutes les 4 secondes, au retour sur l'onglet, avant chaque scan), et son second scan est refusé, avec le carton
  et le poste qui la tiennent.
- La paire de rayon scannée est réservée à l'entrée dans le colis ; le carnet reçoit `PACKED` (paires de rayon
  seulement) puis `LABELLED` avec le numéro de colis à la fermeture. Une commande fermée ou annulée ailleurs quitte
  son colis ouvert.
- Sous le champ : À emballer (prélevées + arrivées), En route, Autre source. Les bloquées sont dans Commandes
  (« À traiter aujourd'hui »).

Retiré avec l'écran Expédition : export CSV, filtres canal/pays, historique au clic, « Relire les canaux »
(`GET /api/orderbook/history` et `POST /api/orderbook/sync` existent toujours).

## Cartons ouverts partagés (2026-12-10)

Avant : les cartons ouverts (la session d'emballage) vivaient dans le `localStorage` du navigateur
(`scan.packingSession.entries.v1`), partagés entre `/scan` et Emballage seulement sur le même navigateur ; deux
ordinateurs ne se voyaient pas. Maintenant le **serveur est la vérité** (`lib/packing/`, migration
`20261210210000_packing_cartons`, deux tables neuves : `PackingCarton`, `PackingCartonEntry`, rejouable, RLS sans policy).

- **Deux sortes de carton, une seule paire de tables** (colonne `kind`) : `BOX`, le carton Galaxus entrepôt (un ouvert
  par poste et par site : Wohlen, Bülach…, paires de plusieurs commandes), et `ORDER`, le colis d'**une commande
  client** (Shopify, livraison directe Galaxus, Decathlon ; carton = `canal:commande`). Un colis de commande est ouvert
  sur **un seul poste** (index unique `PackingCarton_open_order_key`) : un autre poste qui scanne une autre paire de
  cette commande reçoit « Cette commande est déjà en cours d'emballage au poste X » (409, `kind: ORDER`). Un poste =
  un navigateur (identifiant tiré une fois, nom du poste de l'entrepôt s'il est enregistré, sinon « Poste XXXX »).
  Chaque poste voit les cartons et les colis de tous.
- **Une paire dans UN seul carton ouvert, tous postes et toutes sortes confondus**, tenu par la base (index uniques
  partiels `WHERE "closedAt" IS NULL`) et non seulement par le code : la même unité d'une ligne de commande, la même
  paire de rayon (`unitId`), la même étiquette (`labelCode`). Le second poste reçoit **409** qui nomme le carton et le
  poste. Un refus qui aurait ouvert un colis vide le referme aussitôt (un colis vide retiendrait la commande).
- Une paire sortie (carton fermé = `SHIPPED`, retirée à la main = `REMOVED`) est libre : la ligne reste en base avec
  sa date et sa raison. Un carton ou un colis laissé ouvert par un poste éteint se vide depuis un autre poste
  (« Retirer », avec confirmation). La fermeture d'un carton verrouille la ligne du carton avant de regarder s'il est
  vide (`FOR UPDATE`, puis `FOR SHARE` à l'ajout) : une paire ajoutée au même instant n'est jamais perdue dans un
  carton fermé (testé sur une vraie base, 25 collisions).
- **Le navigateur ne garde qu'une copie** de ses propres paires (cartons : même clé, même forme qu'avant ; colis de
  commande : `warehouse.emballage.v1`) : s'il ne peut pas joindre le serveur, ou si la migration n'est pas passée (la
  route répond 503 `available:false`), les écrans travaillent avec cette copie comme avant, avec un avertissement en
  console et un bandeau « hors ligne » ; ce qui a été ajouté entre-temps est renvoyé au retour du serveur, sauf une
  paire (ou une commande) qu'un autre poste a prise entre-temps (retirée, avec un message). Les colis que l'écran
  avait déjà gardés avant ce changement sont adoptés par le serveur à la première lecture. Déployer avant de migrer
  ne casse donc rien.
- `/scan` et Emballage partagent le même magasin (`lib/packing/store.ts`, un par sorte : `lib/packing/lanes.ts`,
  `app/lib/usePackingSession.ts`). `/scan` ne garde que des cartons Galaxus entrepôt (ses autres canaux créent
  l'étiquette à chaque scan, sans état « colis ouvert ») ; il garde son texte et ses boutons et ajoute le badge « shared /
  offline » et la liste « Open on other stations ». Emballage tient tous ses colis sur le serveur et montre ceux des
  autres postes (lecture, « Poste X ») : seul le poste qui l'a ouvert le ferme.
- Les routes de fermeture et d'expédition (`…/packing-session/finalize`, étiquette Poste, DELR, Shopify, Galaxus) ne
  changent pas : seul l'endroit où l'état « carton ouvert » est gardé change.
- **Vérifié sur une vraie base** : base jetable locale, schéma de base + `prisma migrate deploy` de cette seule
  migration (l'historique ancien ne se rejoue pas depuis zéro, comme pour `setup-test-db.mjs`), puis
  `PACKING_TEST_DATABASE_URL=… npx vitest run lib/packing/__tests__/cartons.int.test.ts` (ajout, 409 par index
  unique, fermeture qui libère, postes concurrents). La suite refuse toute URL qui n'est pas locale ou dont le nom ne
  contient pas `packtest`.

| Route | Rôle |
| --- | --- |
| `GET /api/scan-awb/packing-session/cartons?kind=BOX\|ORDER` | toutes les paires de tous les cartons ouverts (de cette sorte) : ligne, unité, paire de rayon, étiquette, carton, poste |
| `POST /api/scan-awb/packing-session/cartons` | `station`, `item` {`kind`, `channel`, `boxKey`, `boxLabel`, `orderKey`, `lineRef`, `unitIndex`, `unitId`, `labelCode`, `payload`} : une paire entre dans le carton ou le colis ; **409** + `conflict` {kind UNIT/LABEL/LINE_UNIT/ORDER, carton, poste} si un carton ouvert la tient (ou, pour un colis, si la commande est ouverte sur un autre poste) |
| `DELETE /api/scan-awb/packing-session/cartons` | `station`, `refs` : paires retirées à la main (par identifiant de ligne serveur, sinon canal + ligne + position) |
| `POST /api/scan-awb/packing-session/cartons/close` | `station`, `cartonId` ou `boxKey` (+ `channel`, `kind`), `refs?` : le carton ou le colis est parti ; ses paires (ou seulement `refs` après un échec partiel) sont libres |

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

## SAV : l'écran Aujourd'hui et Gorgias

`/sav` (première entrée du menu SAV) montre la journée du service client en cinq cartes, lues par
`GET /api/sav/today` (`lib/sav/today.ts`, rechargé toutes les 60 s). Chaque carte se lit seule : une table absente
ou un service muet se nomme dans un bandeau, le reste s'affiche.

| Carte | Ce qu'elle liste | Règle |
| --- | --- | --- |
| Retours à décider | les tâches SAV ouvertes (`SavTask`), avec la ligne de décision de `/sav/taches` (même composant `TaskItem`) | toutes, la plus récente d'abord |
| Demandes à Théo | les questions ouvertes (`SavRequest`) ; Théo répond ici | toutes, la plus récente d'abord |
| Livraisons en retard | les paires ouvertes du carnet que le client attend | promesse du fournisseur dépassée (la veille au plus tard) ; achetée (`BOUGHT`, `IN_TRANSIT`) et pas arrivée après **10 jours** depuis l'achat (sinon la commande) ; `ORDERED` sans achat après **3 jours**. Classées par jours de retard, express d'abord à égalité |
| Retours ouverts | les tâches de retour ouvertes et les paires `RETURNED` du carnet des 90 derniers jours sans tâche décidée | « Décider » saute à la tâche ; une paire retournée sans tâche est dite telle |
| Gorgias | les tickets ouverts de la boîte du service client, les plus récents d'abord ; « Ouvrir » mène au ticket sur `/sav/gorgias` | seulement quand le connecteur est configuré ; sinon le panneau « Gorgias pas branché » |

Gorgias (`lib/sav/gorgias.ts`, API REST, auth basique e-mail + clé sur `https://<domaine>.gorgias.com/api/`) :
variables `GORGIAS_DOMAIN` (le sous-domaine), `GORGIAS_USER_EMAIL` (`GORGIAS_EMAIL` lu aussi), `GORGIAS_API_KEY`,
dans le `.env` du serveur. Dans Gorgias : Settings → REST API (compte administrateur) donne « Base API URL »,
« Username » et « Password » (la clé). Le nom et l'état des variables : `lib/sav/gorgiasEnv.ts`, sans jamais renvoyer
une valeur. Le 2026-12-10, aucune variable Gorgias n'était posée, ni sur le serveur ni sur le Mac (vérifié par nom).

Tant qu'il en manque une, `/sav` et `/sav/gorgias` affichent le panneau « Gorgias pas branché » : les variables
manquantes (ou illisibles) par leur nom, où trouver la clé, et le rappel que l'envoi demande en plus
`SAV_ACTIONS_ENABLED=1`.

`/sav/gorgias` (« Tickets Gorgias » dans le menu SAV) :
- la liste : tickets ouverts par défaut, ou ceux d'un client cherché par e-mail ou par numéro de commande (la commande
  donne l'e-mail du client par nos tables, `customerEmailForOrder`) ; rechargée toutes les 90 s quand la page est devant ;
- le ticket : les 50 derniers messages (client, équipe, notes internes ; le texte sans le mail cité quand Gorgias le
  donne ; un message en HTML seul est lu sur ses 50 000 premiers caractères, en une passe, et un texte de plus de
  6 000 caractères est coupé avec la mention « Message trop long, coupé ici : la suite est dans Gorgias »), les numéros
  de commande écrits dans le ticket (« #8101 », « commande 8101 », « Bestellung Nr. 8101 », quatre à six chiffres) qui
  ouvrent la fiche commande, « Commandes de ce client » par l'e-mail, « Voir dans Gorgias » ;
- deux boutons, en deux temps comme toute action SAV (aperçu puis confirmation) : « Note interne » (signée « (SAV,
  depuis l'app) », visible par l'équipe seule ; l'entrepôt peut en écrire) et « Répondre au client » (SAV et Théo
  seulement) : un e-mail envoyé par Gorgias sur le ticket, à l'adresse d'où le client a écrit, depuis l'adresse de la
  boutique que le ticket montre (la dernière qui a répondu, sinon celle à qui le client a écrit). Un ticket sans
  e-mail (chat, Instagram…) se répond dans Gorgias. L'aperçu marche toujours ; l'envoi est refusé avant tout appel
  tant que `SAV_ACTIONS_ENABLED` n'est pas posé (l'aperçu propose alors « Copier le texte »). Au clic, le ticket est
  relu : si l'adresse a changé depuis l'aperçu, rien ne part (409). La clé d'opération va sur le message
  (`external_id`) : un second clic, ou une reprise après une réponse perdue, trouve le message déjà là et n'envoie pas
  deux fois.

L'API n'a pas de filtre par statut : les tickets ouverts sont pris parmi les 100 (au plus 200) derniers mis à jour, sans
spam ni corbeille. Aucun appel ne lève d'exception vers un écran : la réponse est `{ ok: false, error }` (8 s au plus,
429 dit d'attendre ; un envoi sans réponse dit de vérifier dans Gorgias avant de recommencer). Sur une tâche, le bouton
« Ticket Gorgias » ouvre le ticket du client sur `/sav/gorgias?ticket=…`, dans l'app ; il apparaît quand l'e-mail du
client est dans nos tables de commande (`OrderMatch` pour Shopify, `GalaxusOrder`, `DecathlonOrder`) et qu'un ticket
existe pour lui (`lib/sav/gorgiasLinks.ts`, dix recherches au plus par appel) ; sans e-mail connu, pas de lien, jamais
de devinette.

Limite de Gorgias : environ 40 appels par 20 s pour une clé. Les lectures des écrans passent par une mémoire du serveur
(`lib/sav/gorgiasCache.ts`, par compte et par requête) : listes et recherches gardées 60 s, un ticket 30 s ; deux
onglets qui demandent la même chose en même temps font un seul appel ; une erreur n'est jamais gardée ; toute note ou
réponse envoyée depuis l'app vide la mémoire. « Actualiser » sur `/sav/gorgias` (`?fresh=1`) relit Gorgias. L'aperçu
et le clic d'une note ou d'une réponse ne lisent jamais la mémoire : ils relisent le ticket. « Tester la connexion »
non plus.

Routes (toutes derrière la connexion ; le rôle SAV y a accès) : `GET /api/sav/today` ; `GET /api/sav/gorgias/status`
(configuré ou non, variables manquantes par nom, envoi permis ou non ; `?check=1` lit le compte, `GET /api/account`,
seulement si tout est posé) ; `GET /api/sav/gorgias/tickets?q=` (e-mail ou numéro de commande ; vide : les tickets
ouverts ; `?email=` marche encore ; `?fresh=1` relit Gorgias) ; `GET /api/sav/gorgias/tickets/{id}` (messages,
commandes, route de la réponse ; `?fresh=1` relit Gorgias) ; `POST /api/sav/gorgias/actions/preview` puis
`POST /api/sav/gorgias/actions` (`kind` `NOTE` ou `REPLY`, `ticketId`, `text`, `opKey`, `expectedTo`). L'ancienne
`POST /api/sav/gorgias/note`, sans aperçu ni clé, est retirée. `GET /api/sav/tasks` renvoie en plus `gorgias` (tâche →
`/sav/gorgias?ticket=…`). L'assistant (questions en langage libre) a déménagé sur `/sav/assistant`.

## Lien avec le module entrepôt

Le module entrepôt ne lit pas ces tables. La source `lib/warehouseShipping/source.ts` lui donne les lignes à
expédier et le registre ; `lib/warehouseOrders/source.ts` lui dit quelles lignes partent de notre stock (paires
`IN_STOCK`, `PICKED`, `PACKED`) et ce qu'elles sont devenues : toutes les paires annulées → annulée ; toutes
parties (`HANDED_OVER`, `CONFIRMED`, `DELIVERED`) ou annulées → expédiée ; une étiquette seule n'est pas un départ.
Dans l'autre sens, le retour scanné à l'entrepôt ouvre la tâche du SAV (section précédente) ; il n'écrit pas encore
`RETURNED` dans le carnet (lot 6).

## Postes et imprimantes (appairage)

- Un poste = un navigateur appairé, sur un ordinateur et une adresse (`host:port`). Le secret d'appairage vit dans le `localStorage` de ce navigateur ; le serveur n'en garde que le hachage (`WarehouseStation.tokenHash`). Il ne suit ni la connexion (mot de passe), ni un autre ordinateur, ni un autre port du même serveur.
- Appairer, créer, supprimer un poste, créer des racks, régler les imprimantes et les personnes : gestes du personnel (logistique compris) depuis le 2026-12-10. Plus rien n'est « réservé à l'administration » dans l'entrepôt.
- Deux apps sur le même hôte (ex. `:3113` et `:3210`) partagent le cookie `auth_token` (un cookie ignore le port) : elles doivent signer avec le **même `JWT_SECRET`** (c'est le cas de `scripts/warehouse/live-server.sh` et du script de l'app partagée), sinon se connecter sur l'une déconnecte l'autre. Un vieux cookie d'une autre app locale est refusé une fois : se reconnecter suffit.
- Sur les Macs de l'entrepôt, plus de mot de passe du tout : `LOCAL_OPEN_ACCESS_ROLE=admin` (`app/lib/openAccess.ts`), honoré seulement quand la base est locale ; jamais sur le VPS.
- Imprimante : `CUPS_LOCAL` = file CUPS du Mac qui fait tourner le serveur (USB sur ce Mac, ou imprimante partagée par un autre ordinateur et ajoutée ici) ; `QZ_TRAY` = imprimante vue par l'ordinateur du poste (QZ Tray installé là, sans certificat il demande une autorisation à mémoriser).

## Tailles (scan d'un code inconnu)

- La taille vient du code-barres, jamais d'une conversion. Source : le catalogue StockX via pckt.sh (`STX_DATA_SOURCE=pckt`, comme la production depuis le 2026-12-06 ; KickDB n'est plus la source). Le code scanné est cherché tel quel chez pckt (`searchPcktProductsByBarcode`, filtre `barcodes`), et la variante qui porte ce code donne son EU, son UK et son US (`tierKickdbGtin`). Sans EU au catalogue, la taille reste telle que la source la donne. La règle de conversion (`sizeEu.ts`) a été supprimée le 2026-12-10 : elle avait donné 40 2/3 à un Foam Runner EU 42.
- Vérifié chez pckt le 2026-12-10 : Foam RNR Stone Salt `195746242132` = UK 8 = EU 42 ; Foam RNR Carbon `4066755748556` et Clay Taupe `4066749562557` = UK 6 = EU 39 (le stock disait EU 38 avant la remise du 2026-12-10).
- Une app locale sur sa propre base lit le catalogue principal en lecture seule (`WAREHOUSE_MARKET_DATABASE_URL`, `marketCatalogReader`), comme la production qui partage cette base.
- Partout l'EU passe devant : cartes du catalogue, fiche article, étiquette (`sizeLabel` = « EU 42 », l'US gardé à côté).
- Stock réel remis d'après le code-barres le 2026-12-10 : 442 fiches sur 485 (copie d'avant dans `~/resell-warehouse-backups/*-sizes/`), 27 fiches sans taille au catalogue laissées telles quelles.
- Sur ces 442, 19 modèles (23 paires) ont changé de pointure EU, pas seulement d'écriture : leurs étiquettes imprimées avant le 2026-12-10 portent l'ancienne taille et sont à réimprimer (Foam RNR Carbon et Clay Taupe, Yeezy 350 Light et MX Oat, Ultra Boost, Campus, Gazelle, Superstar, Rod Laver…). Les 20 codes concernés ont été revérifiés un par un chez pckt : tous justes.

## Suivis StockX sur un Mac de l'entrepôt

- Les numéros de colis et états StockX (expédié, livré, annulé) sont écrits dans la base principale par le VPS : cron horaire `scripts/stockx-awb-cron.sh` (jeton refait depuis la session navigateur enregistrée sur le VPS, puis liaison automatique, puis numéros de colis). La table `StockXToken` n'est plus utilisée par ce chemin (dernière ligne : novembre) ; le jeton vit dans `.data/stockx-token*.json` sur le VPS.
- Une app locale sur sa propre base ne voyait que la copie prise le 8-9 décembre. Depuis le 2026-12-10, `scripts/warehouse/live-server.sh` recopie toutes les 10 minutes les lignes que la base principale a changées (commandes Galaxus, Decathlon, achats StockX, expéditions, `OrderMatch`), en lecture seule côté principal (`lib/localChannelMirror.ts`, `WAREHOUSE_CHANNEL_MIRROR_URL`). Les tables de l'entrepôt et du carnet ne sont jamais touchées ; une ligne modifiée ici après la principale est gardée. À la main : `scripts/warehouse/mirror-channels.ts`.
- Constat du 2026-12-10 (base principale, lecture seule) : côté Shopify les suivis arrivent (dernier le 2026-12-09 23:02). Côté Galaxus, aucun statut ni numéro de colis StockX n'a été rafraîchi depuis le 2026-12-07 20:42 (101 achats « ORDERED » sans colis), et aucune tâche du planificateur (`GalaxusJobDefinition` : renvoi DELR, synchro commandes Shopify, rafraîchissement STX, rapprochement de stock) n'est partie depuis le 2026-12-07 20:15. Cause confirmée le 2026-12-10 00:45 sur le VPS : crontab en `INCIDENT PAUSE 2026-12-07`, jamais relancé.
- Relancé le 2026-12-10 ~01:45 (Théo : « active back ces cron ») : `stockx-awb-cron.sh` (toutes les heures à :15 — jeton, liaison automatique, numéros de colis, mails d'étape aux clients), `stockx-ops-alerts` (20 min), `stockx-autolink-watch` (:50), `stockx-daily-recap` (00:45), et un tick du planificateur **limité** à `delr-retry` + `shopify-order-sync` (:25, `/api/galaxus/ops/tick?only=…`). Le tick complet (rafraîchissement STX, pousses stock/prix Galaxus, miroir d'emplacements, achats automatiques du matin, prix Shopify) reste en pause : à revoir (`docs/ops/WORKERS-KEEP-KILL.md`, chantier prix). Copie du crontab d'avant : `/root/crontab-backup-2026-12-10-before-resume.txt` sur le VPS. Premier tick manuel : 280 commandes Shopify synchronisées, 2 DELR encore refusés (« StockX order not linked yet », voir ci-dessous).
- Jeton StockX : compte « galaxus » (achats Galaxus et Shopify depuis le 2026-11-27) renouvelé tout seul depuis la session enregistrée (valable jusqu'au 2026-12-10 08:12 UTC, puis renouvelé par le cron). Compte « default » (anciens achats Shopify) : session web déconnectée sur le VPS, Turnstile bloque le renouvellement silencieux et le proxy ; le navigateur de garde (`stockx-warm-daemon`, lancé par l'entrypoint) est mort ~22:00 le 2026-12-09, un Chrome « leaveWarm » tient le profil en attendant que Cloudflare passe. À surveiller au prochain passage ; ne jamais demander à Théo de se connecter.
- DELR refusé « StockX order not linked yet » : règle d'avril 2026 pour la livraison directe (StockX expédie au client, le numéro de colis du DELR est l'AWB StockX, donc sans lien pas d'AWB). Devenue fausse quand l'entrepôt réexpédie lui-même ces paires en Poste suisse : les 2 expéditions bloquées (`211034545`, `212077487`) ont un numéro Poste et sont parties. Correctif proposé (`galaxus/warehouse/delr.ts`) : numéro de colis présent ⇒ le DELR part ; sans numéro et livraison directe ⇒ attendre l'AWB StockX. En attente du oui de Théo (prod + envoi Galaxus).

## Nuit du 10.12 : audit des flux (Galaxus, offres, liaisons StockX)

- Règle de Théo : la donnée envoyée à Galaxus ne dépend jamais du lien StockX. Le lien reste obligatoire pour nous (chaque paire expédiée doit être liée), jamais pour Galaxus. PR #687 applique la règle au DELR.
- Dossier complet : `docs/ops/AUDIT-FLUX-2026-12-10.md` (PR #691) avec les trois rapports bruts en annexe. En dix lignes : Galaxus ne reçoit que stock + prix, par export complet de 2 h depuis le 08.12 (snapshot périmé, rien ne le reconstruisait) ; worker feed en boucle de crash (deux exports à la fois, reprise « manual ») ; fiches produit plus envoyées depuis le 07.12 ; NER figé au fichier du 05.12 ; 162 k clés encore actives absentes du fichier ; ≈ 1 000 produits avec deux offres NER + STX ; 24 GTIN noirs ; 17 paires en stock vendues sous prix StockX ; auto-link StockX 2 commandes sur 130 par heure.
- Correctifs fusionnés et déployés le 10.12 à 08:00 UTC (VPS a417a2ff) : #687 DELR, #688 auto-link/AWB/daemon, #689 alertes, #690 robustesse feed + élection avec verrou + garde stock propre côté acheteur. Snapshot reconstruit à 03:11 UTC : les envois Galaxus repassent par le snapshot (10–13 min au lieu de 2 h).
- Acheteur de nuit : 82 paires achetées entre 01:19 et 03:37 UTC, puis arrêt automatique « carte refusée » (commande Galaxus 215509412). Rien n'est acheté tant que la carte n'est pas réapprovisionnée puis `npx tsx scripts/stockx-buyer.ts resume` dans le conteneur `web`.
- Décisions pour Théo (section 4 du dossier) : reprise des crons de reconstruction et de synchro NER, master/specs, Golden, fournisseurs désactivés, offres fantômes, règle « stock propre d'abord », marge NER, compte StockX « default », tier Supabase.
- Incident auto-infligé 01:11–01:20 UTC : sessions de lecture seule ouvertes via le pooler (port 6543), ~130 erreurs « read-only transaction » sur les workers, soigné et sans suite. Règle : lecture seule uniquement via `DIRECT_URL` (5432) en `BEGIN READ ONLY`.

## Stock de l'entrepôt vers Galaxus (miroir, éteint par défaut)

- Avant : une paire scannée dans le module entrepôt n'arrivait nulle part côté Galaxus. Le flux ne voyait que le compteur Shopify « Warehouse Bussigny » (`ShopifyVariantLocationStock`), et le délai 48 h n'était posé que pour 12 codes-barres (`GALAXUS_48H_ROUTE_ENABLED = false`).
- Maintenant (`lib/warehouseChannelStock/`) : un passage du worker ops (2 min) compte les paires présentes et vendables par code-barres et les écrit dans `WarehouseChannelStock` (une ligne par code-barres ; `WarehouseChannelStockMeta` = dernier passage). L'export stock et l'export prix lisent cette table à la place du compteur Shopify Bussigny : quantité, entrepôt CH, délai 48 h, prix validé de la paire s'il existe, sinon prix du catalogue.
- Interrupteur `WAREHOUSE_GALAXUS_MIRROR` : absent ou `0` = rien ne change ; `shadow` = la table est tenue à jour, le flux ne la lit pas ; `1` = le flux la lit, les changements partent vers Galaxus, l'acheteur StockX n'achète plus une paire qu'on a en rayon. À poser sur `web`, le worker ops et le worker feed.
- Vendable : présente, contrôle validé, pas bloquée, neuve, boîte correcte, pas réservée. Paire d'un déposant : aucune autorisation par paire (décidé par Théo le 2026-12-10) ; elle est vendable quand le partenaire est actif, qu'un accord de dépôt est `ACTIVE` et que le déposant a saisi un prix supérieur à zéro (n'importe lequel, nous ne le validons pas). « Stockage seul » ne la retient plus ; seuls un contrôle échoué (quarantaine), une paire bloquée (`BLOCKED`, par exemple retirée par le déposant) ou un contrôle pas encore fait la retiennent. L'accord n'a plus à « autoriser la vente » et ses canaux ne sont plus lus. Les paires déjà promises à une commande ouverte du carnet sont retirées du compte.
- **La paire la moins chère part** (`lib/warehouse/pairChoice.ts`, une seule fonction pour deux usages) : pour un code-barres, la paire vendable la moins chère (nôtre ou de déposant) ; à prix égal la nôtre, puis la reçue en premier. Le miroir publie le prix de cette paire (`WarehouseChannelStock.priceChf`, celle d'après les paires déjà retenues pour des commandes ouvertes, qui prennent les moins chères d'abord) et le côté expédition (`listSaleCandidates`, tableau d'expédition, réservation) donne la même paire : jamais le prix d'une paire avec l'expédition d'une autre. Une paire à nous sans prix validé est au prix du catalogue : le prix final que le flux Galaxus publie pour l'offre élue du code-barres (`galaxus/exports/offerRowPrice.ts`, même élection que le flux : `lib/warehouseChannelStock/catalogPrice.ts`), lu en une requête indexée par lot de codes-barres (`VariantMapping.gtin`, pas de requête par paire), uniquement pour les codes-barres de nos paires sans prix validé. Il est fourni au plan (`catalogPrices`) et au choix de paire (`catalogPriceChf`) ; côté vente il passe par `setCatalogPriceSource` (`lib/warehouseCatalogPrices.ts`, gardé 1 minute, branché dans `app/api/warehouse/[...path]/route.ts` ; l'écran TV `lib/warehouseTv/source.ts` ne le branche pas encore : il classe sans prix catalogue, affichage seulement). Une paire à nous sans aucun prix connu (ni validé, ni catalogue) passe APRÈS les paires de déposants qui ont un prix : on ne vend pas à l'aveugle ; seule, elle reste vendable et sort au prix du catalogue. Si le prix catalogue est illisible, le miroir n'écrit rien (pas de classement sur une supposition) et la réservation est refusée. Une fois réservée pour une ligne, la paire n'est jamais échangée contre une moins chère arrivée après (la réservation reste, le tableau lit la réservation d'abord) ; la réservation fige sur l'allocation `terms.priceChf` / `priceSource` (le prix de la paire), `priceAtAllocation` (la ligne de prix validée : prix public, net vendeur, frais) et `linePriceChf` (prix de la ligne chez le canal, quand l'appelant le connaît ; personne ne le passe encore). On expédie exactement la paire réservée, jamais une autre, même au même prix (versements aux déposants) : à la réservation, scanner une autre paire que celle que le choix désigne est refusé (« Ce n'est pas la paire à vendre »), sans exception.
- Sécurités : table plus vieille que 30 min (`…_MAX_AGE_MIN`) → retour au compteur Shopify ; chute de plus de la moitié du stock en un passage → passage refusé (`…_ALLOW_DROP=1` pour forcer) ; une ligne vendue reste à zéro pour que Galaxus reçoive le zéro ; envoi raté → réessayé au passage suivant.
- Réglages : `…_COMBINE` (`replace` par défaut : l'entrepôt remplace le compteur Shopify Bussigny, qui compte les mêmes paires ; `max`, `add`), `…_48H=0`, `…_PUSH=0`, `…_MS`, `…_STRICT_SALE_RIGHT=1`, `…_SITES`.
- Voir sans rien écrire : `npx tsx scripts/warehouse/galaxus-mirror-dry-run.ts [--csv dossier]` (publié / écarté et pourquoi). Tant que l'entrepôt vit sur sa propre base : `TARGET_URL=… npx tsx scripts/warehouse/galaxus-mirror-write.ts --apply --watch 120` n'écrit que les deux tables du miroir dans la base principale.
- Essai du 2026-12-10 sur le stock réel : 656 paires sur place, 207 à publier (185 codes-barres) dont 178 que Galaxus connaît ; écartées : 435 paires de déposants sans droit de vente, 3 contrôles non validés, 11 gardées pour des commandes ouvertes, 29 dont le code-barres n'est pas au catalogue.
- Décidé par Théo (2026-12-10) : notre paire contre l'offre élue du même code-barres (NER partenaire, dropship StockX). L'offre élue garde la ligne, inchangée (prix, stock, route habituelle, pas de 48 h), seulement si elle est en stock et que son prix final Galaxus (HT, après ajustement de canal ou prix verrouillé) est strictement plus bas que le nôtre, au centime. Notre paire gagne à égalité, si l'offre élue est épuisée ou sans prix, et si la paire n'a pas de prix validé (même prix que le catalogue). Une seule règle (`warehouseWins`, `physicalAfterElection` dans `lib/warehouseChannelStock/feedRules.ts`), prise par l'export prix et l'export stock sur les mêmes entrées (`galaxus/exports/offerRowPrice.ts`), donc les deux fichiers s'accordent. Appliquée au prochain export : un changement de prix de l'offre élue seul ne déclenche pas d'envoi.
- Plus à décider (réglé le 2026-12-10, voir « La paire la moins chère part ») : droit de vente des paires TONY et MLO (plus de droit par paire) et prix d'une paire avec prix validé (le prix du déposant, publié tel quel). Reste : les 27 codes-barres hors catalogue.
## Alertes automatiques (push, sans écran)

- Activer : `ALERTS=1` sur `worker-ops-background`, avec `NTFY_TOPIC` (push) et `ORDERBOOK_SYNC=1` (carnet frais). Éteint par défaut. Un passage toutes les 10 min (`ALERTS_INTERVAL_MS`, jamais sous 5 min). Code : `lib/alerts/`.
- Ce qui part : commande absente du carnet (> 2 h), paire pas achetée (express 3 h / 24 h), rachat en attente (4 h / 24 h), achat sans numéro de colis (48 h), colis StockX en retard (24 h), paire là mais pas expédiée (4 h / 24 h), colis parti sans confirmation au canal (2 h) ou DELR en attente (60 min), promesse Galaxus, acheteur en halt (> 2 h avec une paire à acheter), carnet ou boucles muets, export Galaxus en échec, `delr-retry` / `shopify-order-sync` sans passage (3 h).
- Seuils : variables `ALERTS_*` (liste en tête de `lib/alerts/rules.ts`, ex. `ALERTS_TO_BUY_H`, `ALERTS_TO_BUY_EXPRESS_H`, `ALERTS_DELR_MIN`, `ALERTS_LEVEL2_FACTOR`). Exclus : lignes `NER_` (par sku) et Decathlon.
- Anti-doublon : l'état vit dans `StockxOrderAlert`, scope `book` (pas de migration). Une alerte part une fois par niveau ; le niveau 2 (≈ le double du délai) est une relance ; une alerte disparue est effacée et resonne si elle revient. Rien n'est effacé quand une lecture a échoué.
- Sonnerie : express et niveau 2 en `urgent`, le reste en normal ; de 22:00 à 07:00 (Zurich) seules ces alertes sortent, les autres attendent 07:00 ; au plus 6 pushes par passage, le reste en un push groupé.
- Premier passage ever : silencieux (il enregistre l'existant, ligne `_BASELINE`). Récap à 07:30 Zurich par push et par mail, même vide (`ALERTS_DIGEST_AT`) : 12 lignes max, express d'abord.
- Contrôle : `.data/alerts/tick.heartbeat` (dernier passage), `.data/alerts/digest.last` (dernier récap). Rien n'appelle Shopify, StockX ni Galaxus : seulement nos tables, deux fichiers de halt et les battements des boucles.
- Limites : une commande Shopify sans article à expédier (service) ou expédiée avant d'être entrée au carnet sonne « absente du carnet » (fenêtre 72 h) ; `financialStatus` lu comme `PAID` / `PARTIALLY_REFUNDED`.

## Reste (lots suivants)

- Le scan de remise au transporteur (`HANDED_OVER`) n'existe pas encore ; prélèvement, emballage et étiquette
  écrivent `PICKED`, `PACKED`, `LABELLED` (voir « Prélèvement et Emballage »).
- Une paire prélevée reste à son emplacement dans le stock jusqu'au départ du colis (pas de chariot ni de zone
  d'emballage dans les mouvements).
- Reprise de l'historique : le carnet ne connaît que les commandes des 60 derniers jours au premier passage.
- Le colis client (`outTracking`) Galaxus est celui de la première expédition DELR de la commande.
