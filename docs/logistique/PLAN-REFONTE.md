# Logistique : un seul système, l'entrepôt au centre

Plan de refonte, 9 décembre 2026. Pour Théo, et pour les agents qui exécuteront les lots.
Chiffres lus en lecture seule sur la base de production le 9.12.2026.

---

## 1. Réponses courtes

**Le bouton « Relire les commandes »** relit tout de suite les commandes des trois canaux, au lieu d'attendre la
relecture automatique (une fois par minute). Il n'est utile que parce que l'écran va chercher les commandes
lui-même. Dans le système proposé ici, les commandes arrivent toutes seules : le bouton disparaît.

**1000 commandes par jour, est-ce que ça tient ?** Pas tel que c'est construit aujourd'hui. Le volume n'est pas
le problème (1000 par jour, c'est 365 000 commandes par an : une base Postgres bien indexée le porte sans
effort). Le problème, c'est la façon dont les données sont rangées et lues :

- chaque écran reconstruit la liste des commandes en interrogeant Shopify en direct et en recollant six tables
  différentes. À 13 commandes Shopify par jour ça passe ; à 1000, ce sont environ 7000 paires en cours, et
  Shopify ne répondra pas à cette relecture chaque minute (le budget d'appels sert d'abord aux prix) ;
- le scan cherche les numéros de suivi avec « contient » dans des adresses web, sans index : il ralentit à
  mesure que les tables grossissent ;
- rien ne dit « cette paire est bloquée depuis 9 jours » : il faut aller voir.

La partie entrepôt (paires étiquetées, emplacements, mouvements, journal) est, elle, construite comme il faut et
tiendra le volume. Il faut lui donner la même chose côté commandes.

---

## 2. Où on en est (chiffres réels)

| | Aujourd'hui |
|---|---|
| Commandes par jour (moyenne 30 j) | Shopify 12,5 (pic 40) · Galaxus 26 (48 paires, pic 47) · Decathlon ~0 |
| Objectif | 1000 par jour, soit environ ×12 |
| Paires à expédier en ce moment | 1002 |
| … dont ouvertes depuis plus de 3 semaines | 121 (Shopify 27, Galaxus entrepôt 58, Galaxus direct 36) |
| Paires achetées sans numéro de suivi après 14 jours | 119 (Shopify 23, Galaxus 96) |
| Détection des colis StockX qui arrivent | **arrêtée depuis le 24 octobre** : la synchronisation existe, mais rien ne la lance automatiquement |
| Avis d'expédition Galaxus (DELR), 60 jours | 1601 envoyés, 0 erreur enregistrée |

Le dernier point est important : le journal des DELR dit seulement « envoyé ». Il ne dit jamais *ce que Galaxus a
compris* ni si ça correspond à ce qui est réellement parti. C'est pour ça que des erreurs ont pu s'accumuler
jusqu'à environ 20 000 CHF de remboursements sans qu'aucune alerte ne sonne.

Autre constat : un même fait, « cette paire a été achetée pour cette commande », est écrit dans six tables
selon le canal et le moment (liens Shopify, liens Galaxus, liens Decathlon, achats Galaxus réservés, achats chez
d'autres fournisseurs, colis entrants). Chaque écran doit les recoller, et chacun les recolle un peu
différemment. C'est la source principale des commandes « oubliées ».

---

## 3. Comment travaillent les logistiques à 1000 colis par jour

Ce qui suit est la pratique courante des entrepôts e-commerce de cette taille, adaptée à ton modèle
(achat StockX à la commande + stock propre + dépôt de partenaires).

### 3.1 Un seul carnet de commandes

Toutes les commandes, de tous les canaux, entrent dans **un seul carnet** : une ligne par paire à envoyer, avec
son état et l'historique de chaque changement (qui, quoi, quand). Les canaux ne sont que des portes d'entrée et
de sortie : Shopify, Galaxus et Decathlon écrivent dans le carnet, le carnet leur renvoie « expédié, voici le
suivi ». Tous les écrans (expédition, SAV, tableau de bord) lisent le carnet, jamais les canaux en direct.

Dans le métier, on appelle ça séparer le **carnet de commandes** (OMS) de la **gestion d'entrepôt** (WMS).
Ton module entrepôt est déjà le WMS. Il manque le carnet.

États d'une paire dans le carnet :

```
commandée → achetée → en route → arrivée → contrôlée → emballée → étiquetée → remise au transporteur
          → confirmée au canal → livrée            (+ annulée, retournée, remboursée à tout moment)
```

Chaque flèche est **un scan ou un événement daté**. Une paire qui reste trop longtemps sur une étape apparaît
toute seule dans la liste « bloquées ».

### 3.2 Deux chemins physiques

- **Passage direct (cross-docking)** : la paire StockX arrive déjà vendue. Elle n'est jamais rangée : réception →
  contrôle (bon modèle, bonne pointure) → emballage → étiquette → départ, idéalement le jour même. C'est 80 à 90 %
  de ton volume.
- **Prélèvement en stock** : la commande est servie par une paire étiquetée sur une étagère (stock propre ou dépôt
  autorisé). La paire est réservée dès la commande, puis prélevée pendant une vague.

### 3.3 Des vagues, par profil d'envoi

Ton intuition est la bonne : on ne traite pas les commandes une par une au fil de l'eau, on les **libère par
vagues**. Ce qui définit une vague, ce n'est pas le canal mais le **profil d'envoi** : transporteur, documents à
joindre, emballage, heure limite. Chez toi, profil et canal se recoupent presque :

| Vague | Pourquoi à part |
|---|---|
| Express (tous canaux) | heure limite courte, priorité absolue |
| Galaxus entrepôt | cartons par centre Digitec (Wohlen, Bülach), bulletin de livraison, DELR par carton |
| Galaxus direct | étiquette Poste au nom du client final, bulletin parfois obligatoire |
| Shopify standard | étiquette Poste, aucune pièce jointe |
| Decathlon | étiquette et bordereau Mirakl, international plus tard (douane) |

Chaque vague a une heure de coupure (par exemple 10 h express, 14 h Galaxus entrepôt, 15 h le reste) : ce qui est
arrivé et contrôlé avant l'heure part le jour même.

### 3.4 Des postes, et un scan à chaque étape

| Poste | Ce qu'on y scanne | Ce que ça ferme |
|---|---|---|
| Réception | le colis StockX, puis la boîte | « arrivée », « contrôlée » (ou litige) |
| Prélèvement | l'emplacement, puis l'étiquette de la paire | « prélevée » |
| Emballage | la paire, puis l'étiquette colis imprimée | « emballée », « étiquetée » |
| Départ | chaque colis au moment de le mettre dans le sac du transporteur | « remise au transporteur » |

Le scan au départ est celui qui manque le plus aujourd'hui : c'est lui qui prouve qu'un colis est parti, et qui
déclenche la confirmation au canal (DELR, expédition Shopify, Mirakl). Pas de scan de départ = pas de
confirmation envoyée.

### 3.5 Une étagère des litiges

Toute paire qui ne trouve pas sa commande (pas de lien, mauvaise paire achetée par le bot, commande annulée
entre-temps) va sur **une étagère physique dédiée** et ouvre **une fiche** dans le système. Elle n'en sort que
par une décision tracée : relier à une commande, entrer en stock propre (elle reçoit son étiquette et pourra
servir la prochaine commande du même modèle), ou renvoyer.

### 3.6 Savoir ce qui arrive demain

Chaque achat StockX a un numéro de suivi et une date prévue. Le système en tire la liste des **colis attendus**
(« demain : 84 DHL, 12 UPS ») : on prévoit le monde à la réception, et un colis attendu qui n'arrive pas devient
une alerte au lieu d'un oubli. Dans le métier : l'avis d'arrivée (ASN).

### 3.7 Le rapprochement de chaque matin

Chaque matin, trois sources sont comparées paire par paire :

1. ce que **nous** avons scanné au départ ;
2. ce que **le canal** croit (DELR accepté par Galaxus, expédition Shopify, état Mirakl) ;
3. ce que **le transporteur** a vu (premier scan Poste ou DHL).

Toute différence sort dans une liste à traiter : « parti chez nous mais pas confirmé au canal », « confirmé au
canal mais aucun scan transporteur », « DELR envoyé avec une quantité différente de ce qui est parti »… C'est ce
contrôle qui aurait arrêté les 20 000 CHF de remboursements au premier jour.

### 3.8 Retours et annulations

- **Retour** : le SAV ouvre le retour → il apparaît dans les colis attendus → réception et contrôle (état A, B ou
  C) → remise en stock, quarantaine ou renvoi → le remboursement part après le contrôle, pas avant.
- **Annulation pendant que la paire est en route** : à son arrivée, elle entre directement en stock propre avec son
  étiquette, et le système la propose à la prochaine commande du même modèle et de la même pointure.

### 3.9 Combien de personnes à 1000 par jour (ordre de grandeur, à valider)

Environ une minute par colis à la réception (ouvrir, contrôler, ré-étiqueter) et une minute à l'emballage et
l'étiquette : à peu près 17 heures chacun par jour, soit 4 à 6 personnes en tout, réparties sur les postes. Ce qui
fait tenir ce rythme, ce sont les vagues et un scan qui répond en moins d'une seconde.

---

## 4. Outils existants : ce qu'on reprend, ce qu'on laisse

- **On reprend le modèle, pas le logiciel.** Odoo (gestion de stock open source) fait exactement ce découpage :
  vagues de préparation, passage direct, étapes réception / prélèvement / emballage. C'est une bonne référence
  pour les écrans et les états. L'installer voudrait dire tout migrer et perdre ce qui marche : non.
- **Recherche : pas de moteur externe.** À 1000 commandes par jour, il suffit d'un **registre des codes** (chaque
  code scannable — numéro de suivi, numéro de commande, référence StockX, code-barres, étiquette de paire — pointe
  vers sa paire dans le carnet) avec des index Postgres classiques, et de l'extension de recherche approchée de
  Postgres (pg_trgm, déjà disponible chez Supabase) pour la saisie à la main. Un scan devient une seule
  recherche exacte, en quelques millisecondes.
- **Commandes Shopify : par notification, plus en relecture.** Shopify prévient déjà l'application à chaque
  commande payée et à chaque expédition. Il manque les notifications de modification et d'annulation ; avec elles,
  plus aucune relecture régulière de la boutique n'est nécessaire.
- **La logique de recherche de l'écran /scan est conservée** (elle traite beaucoup de cas réels), mais déplacée
  derrière le carnet, et l'écran lui-même est remplacé par les postes de l'entrepôt.

---

## 5. Les lots, dans l'ordre

Chaque lot a sa branche et sa demande de fusion. Rien ne passe en production sans l'accord de Théo.

### Lot 0 — Urgences (petit, tout de suite)

- relancer la détection des colis entrants (arrêtée le 24.10) et la faire tourner automatiquement ;
- liste quotidienne « bloquées » : les 121 paires ouvertes depuis plus de 3 semaines et les 119 achats sans
  suivi depuis plus de 14 jours, avec ce qu'on sait de chacune ;
- index sur les numéros de suivi (ajout pur, ne modifie aucune donnée ; demande une migration en production) ;
- retirer le bouton « Relire les commandes ».

*Fini quand* : la liste « bloquées » est lue chaque matin et les colis entrants réapparaissent.

**État 2026-12-09 : fait sur la branche** (`81e40682`, liste « bloquées » livrée avec le lot 1). Reste la migration
en production (index) et le déploiement du worker.

### Lot 1 — Le carnet de commandes (fondation)

- une table « paire à envoyer » avec son état et son historique, remplie par les trois canaux ;
- le registre des codes ;
- reprise des commandes ouvertes existantes (les six tables actuelles sont lues une fois, puis continuent d'être
  tenues à jour en parallèle tant que les anciens écrans existent) ;
- l'écran Expédition lit le carnet (plus aucun appel direct aux canaux).

*Fini quand* : chaque paire ouverte a un état et une date de dernier mouvement, et le scan répond en moins d'une
seconde. Tout le reste dépend de ce lot.

**État 2026-12-09 : fait sur la branche** (`5b17416d`, voir [CARNET.md](CARNET.md)). Vérifié sur la copie des
données réelles : 1007 paires ouvertes, 119 bloquées, scan en moins d'une seconde. Reste la migration en production
(trois tables neuves, rien d'autre touché) ; les anciens écrans continuent de lire leurs tables.

### Lot 1 bis — Demandes de Théo du 9 décembre (soir)

« La page Expédition doit tout faire » : plus deux pages pour l'étiquette et l'expédition ; recherche large qui
propose ; la page Commandes devient ce qu'il y a à traiter chaque jour.

- **Recherche** dans le champ de scan : commande, numéro du portail Galaxus, client, début du nom, taille, SKU, fin
  d'un code-barres, achat, colis ; propositions dès deux caractères.
  **État 2026-12-09 : fait sur la branche** (`043a5bd6`).
- **Étiquette + expédier depuis Expédition**, par la route du canal de la ligne, impression, carnet, réservation de
  la paire de rayon ; « Étiquettes colis » quitte le menu, `/scan` reste joignable par le lien « Ancien écran ».
  **État 2026-12-09 : fait sur la branche** (`043a5bd6`), vérifié sur la copie des données réelles avec les routes
  canal simulées ; à essayer sur une vraie commande après déploiement (voir [CARNET.md](CARNET.md)).
- **Commandes = à traiter** : ce que l'acheteur automatique n'a pas réussi (refus, trop cher, pas de vendeur,
  introuvable sur StockX), à régler vite à la main : propositions d'autres endroits où acheter (SerpAPI, validées
  par la personne), saisie manuelle de l'achat (fournisseur, référence, suivi, date promise) écrite dans le carnet,
  et, en option, lecture de la boîte mail de commande pour trouver le numéro de suivi d'un achat et estimer la
  livraison. **État 2026-12-09 : fait sur la branche** (carte « À traiter aujourd'hui » en tête de Commandes, voir
  [CARNET.md](CARNET.md)) ; vérifié sur la copie des données réelles : 641 paires à traiter, 454 avec le mot de
  l'acheteur, saisie d'un achat écrite dans le carnet et acheteur mis en attente. La recherche de boutiques demande
  la clé SerpAPI du serveur ; la lecture des mails, la boîte de commande (variables déjà présentes en production).
  **Ajout du 10 décembre (demande de Théo)** : plutôt que les mails, relire l'historique d'achats du compte StockX
  (le compte de l'acheteur, déjà connecté) : livré, expédié avec numéro de colis et date promise, annulé, écrits
  sur les paires achetées et dans les tables de rapprochement. **Fait sur la branche** (`lib/orderbook/stockxSync.ts`,
  voir [CARNET.md](CARNET.md)) ; pas encore essayé avec un vrai jeton (seul le VPS en a un valide).
- **Postes et imprimantes** (demande du 10 décembre au soir, nouvel ordinateur) : l'appairage d'un poste vaut pour
  un navigateur (ordinateur + adresse), pas pour la connexion. Décision de Théo du 10 décembre : plus de
  « réservé à l'administration » dans l'entrepôt (racks, postes, imprimantes, personnes : gestes du personnel) et
  plus de mot de passe sur les Macs de l'entrepôt (`LOCAL_OPEN_ACCESS_ROLE`). La taille d'une paire vient du
  code-barres, jamais d'une conversion (voir [CARNET.md](CARNET.md) « Tailles »).
- **Remise à niveau Galaxus** (demande du 9 au soir, exports du portail) : Galaxus n'annonce jamais ses annulations,
  notre copie gardait 3114 commandes ouvertes là où Galaxus en a 348. Script de rapprochement
  (`scripts/galaxus-reconcile-positions.ts`, voir [CARNET.md](CARNET.md)) ; colonne `GalaxusOrderLine.closedAt`
  pour fermer une position sans annuler la commande (migration `20261209233000_galaxus_line_closed`, à passer en
  production) ; le carnet et l'acheteur ignorent les lignes fermées. **État 2026-12-09 : fait sur la branche** ;
  2755 commandes livrées archivées en production ; les 26 lignes fermées côté Galaxus attendent la migration.
  À refaire à chaque export (Théo le fournit) tant que Galaxus n'a pas de message d'annulation.
  Précision de Théo : « 3114 ouvertes » était faux dans nos mots, 2755 étaient expédiées ; les annulations Galaxus,
  c'est lui qui les fait dans le portail, trop tard ou parce qu'on est en retard, et rien ne nous l'apprend.
- **Annulée sur le portail Galaxus** (10 décembre, nuit) : un geste dans « À traiter aujourd'hui », pour une paire
  Galaxus, qui ferme la position chez nous (`closedAt`, paires `CANCELLED`, commande annulée quand plus rien n'est
  ouvert ni expédié) ; rien n'est envoyé à Galaxus. **État : fait sur la branche**, vérifié sur la copie des données
  réelles (position de 5 unités fermée, relecture des canaux ne la rouvre pas). Demande la même migration.
- **Le dernier mot du fournisseur dans les mails** (10 décembre, nuit, demande de Théo : « il faut juste regarder
  les mails, le dernier, c'est marqué livré ») : la lecture de la boîte de commande lit aussi « livrée / expédiée /
  annulée » (FR, EN, DE, sujets StockX réels), dans le dossier « Tous les messages » (les mails StockX quittent la
  boîte de réception), en ignorant nos propres récapitulatifs. « Livrée » fait passer la paire `ARRIVED` avec la note
  « à chercher au dépôt, pas scannée » ; le canal ne la ramène plus en arrière. Bouton « Vérifier dans les mails »
  sur les paires en retard ; la passe automatique couvre aussi les retards. **État : fait sur la branche**, vérifié
  sur la vraie boîte : la Puma Speedcat Wedge (commande Galaxus 211307283) est « livrée le 23.11 » selon StockX,
  jamais scannée chez nous. La date promise du mail de confirmation StockX (« expected to arrive to you by … ») est
  lue aussi et posée quand le canal n'en a pas. Non fait : « annulée » ne fait encore que noter.

### Lot 2 — Mise en service de l'entrepôt

Les tables de l'entrepôt en production, le transfert du stock étiqueté depuis le Mac, le lien ventes ↔ stock.
Sans ce lot, les étiquettes de paire ne servent pas encore aux commandes réelles. Décision de Théo.

### Lot 3 — Réception des colis StockX

Colis attendus du jour, poste de réception (scan du colis → contrôle de la paire → envoi direct à l'emballage ou
entrée en stock), étagère et fiches des litiges.

### Lot 4 — Vagues, emballage, étiquette, départ

Libération par vagues et heures de coupure, poste d'emballage avec impression de l'étiquette colis **dans
l'entrepôt** (l'étiquette se fait déjà depuis Expédition depuis le lot 1 bis ; reste le poste d'emballage par
vagues), scan de départ qui déclenche la confirmation au canal.

**État 2026-12-10 : prélèvement et emballage faits sur la branche `feat/pick-pack`** (deux postes à la place de
l'écran Expédition, voir [CARNET.md](CARNET.md) « Prélèvement et Emballage »). Pas fait : vagues et heures de coupure,
scan de départ. Pas encore essayé sur une vraie commande.

### Lot 5 — Rapprochement du matin et DELR

Les trois sources comparées chaque matin ; pour chaque DELR, enregistrement de son contenu exact (lignes,
quantités, suivi) et comparaison avec ce qui est réellement parti ; liste des écarts avec la personne qui doit agir.

### Lot 6 — Retours et annulations

Retours ouverts par le SAV et attendus à l'entrepôt, contrôle avant remboursement, paires annulées en route qui
deviennent du stock et sont réaffectées.

**Ce qui existe le 9 décembre** (deux mondes qui ne se parlent pas) :

- *Côté client et SAV* : le client ouvre son retour seul sur `/returns` (numéro de commande + e-mail, 14 jours après
  la livraison, exclus : plus de 650 CHF, soldes et promos) ; le SAV ou l'admin peut l'ouvrir à sa place sans la
  limite des 14 jours. Le retour est créé chez Shopify avec une étiquette de retour Poste, et suivi chez nous
  (`MarketplaceReturn` : attendu → reçu/contrôlé → remboursement → terminé ou refusé). Le remboursement proposé suit
  `lib/sav/returnFees.ts` (carte −5 %, avoir +5 %, livraison UE en entier ; le 10 % du 9 décembre est abandonné) et
  part **uniquement** depuis la fiche SAV de la commande (16 décembre : la console ops ne rembourse plus). La fiche SAV donne pour chaque action le verdict « elle fait / elle demande à Théo / pas
  possible » (`lib/sav/rules.ts` ; seuils : 14 jours, 10 %, geste jusqu'à 20 CHF ou 10 %, retard à 10 jours ouvrés,
  4 en express) ; les boutons qui touchent la boutique sont éteints (`SAV_ACTIONS_ENABLED`). Rien ne s'appelle
  « Georgia » dans le code ni les documents : à préciser.
- *Côté entrepôt* : la page Retours scanne l'étiquette du colis ou le numéro de commande, retrouve le dossier de retour
  et la paire vendue, et la fait rentrer (retour client ou expédition annulée) à un emplacement de retour, avec son
  état de contrôle (à contrôler, contrôlée, quarantaine avec motif) et son état physique. La paire revient **sans le
  droit de vente** : le remettre est une décision après contrôle. Ce geste n'avertit ni le dossier de retour ni le
  remboursement. Une paire qui n'est jamais passée par le stock (achetée sur StockX et envoyée depuis l'écran
  Expédition) n'a pas de fiche : elle ne peut pas « revenir », il faut la recevoir comme une paire neuve en Réception.
- *Côté Shopify* : l'ancien flux qui remontait le stock Shopify à Bussigny et la ligne THE_ à la réception est
  supprimé (16 décembre) ; l'entrepôt est le seul stock.

**Ce que Théo veut (9 décembre au soir)** : le remboursement n'est jamais automatique, il **ouvre une tâche chez la
personne du SAV** ; un retour en entrepôt dit où la paire est posée et dans quel état ; deux cas distincts, « retour
d'une paire de stock » et « retour d'une paire achetée pour la commande » ; qui la reprend, dans quel stock, à quel
prix.

**Proposition pour le lot** :

1. Le carnet gagne l'état `RETURN_EXPECTED` (retour ouvert, colis attendu) puis `RETURNED` ; la page Retours de
   l'entrepôt lit les retours attendus depuis le carnet, pas depuis Shopify.
2. Le scan du colis retour, à l'entrepôt, fait tout : contrôle (A/B/C, boîte, note), emplacement, et **crée la tâche
   SAV « à rembourser »** avec le montant proposé (prix payé moins les frais selon la règle, zéro frais si défaut
   constaté) et la photo du défaut si quarantaine. La personne du SAV exécute le remboursement (bouton SAV, quand
   `SAV_ACTIONS_ENABLED` sera allumé) ou demande à Théo au-dessus des seuils.
3. Paire de stock revenue : elle retrouve sa fiche, à `STORAGE_ONLY` ; après contrôle A, la personne lui rend le droit de
   vente et le prix repart de la règle normale (le stock entrepôt commande Shopify et Galaxus). Paire achetée pour la
   commande revenue : elle est **reçue comme une paire neuve** (fiche créée au scan, coût d'achat = prix StockX payé,
   lu dans le carnet), même règle ensuite. Pas de stock « retours » séparé : un emplacement de retour, un état de
   contrôle.
4. Annulation pendant que la paire est en route : à son arrivée, entrée en stock avec l'étiquette, proposée à la
   prochaine commande du même modèle et de la même pointure (déjà prévu, 3.8).

**État 10 décembre (nuit), fait sur la branche** : le point 2 dans sa première forme. Table `SavTask` (migration
`20261210003000_sav_task`, à passer en production avec les autres), page **Tâches SAV** dans le menu SAV
(`/sav/taches`), compteur du menu. Le scan de retour à l'entrepôt et « Retournée » dans le carnet ouvrent la tâche
(une par paire, jamais doublée) : paire, commande, où elle est posée et dans quel état, note de l'entrepôt, prix de
vente quand on l'a ; la personne du SAV écrit sa décision et ferme. Vérifié sur la copie des données réelles par le
chemin du carnet (le module entrepôt y est en lecture seule). Pas fait : le montant proposé (la règle des frais
change encore : 14 jours, carte −5 %, avoir +5 %, UE intégral), le lien avec le dossier de retour Shopify, l'état
`RETURN_EXPECTED`, la réception d'une paire jamais en stock comme paire neuve (point 3), Gorgias. Réponses de
Théo du 9 au soir : « Georgia » est le logiciel de SAV (Gorgias) ; les étiquettes de retour envoyées d'office sont à
retirer si rien n'y oblige (en Suisse, rien n'oblige à reprendre un article vendu à distance : la reprise est une
politique commerciale, et l'étiquette un service ; `labelMode: "none"` existe déjà dans le flux de retour).

### Lot 7 — SAV relié au carnet

La fiche commande du SAV lit l'état réel de chaque paire (arrivée ? partie ? livrée ?) et déclenche retours,
annulations et gestes depuis le carnet. Réponses aux mails ensuite (outil à confirmer).

**État 2026-12-10 : fait sur la branche** (demande de Théo du 10 au soir : « fais tout »).
- Écran « SAV aujourd'hui » sur `/sav` (première entrée du menu) : retours à décider, demandes à Théo, livraisons
  en retard (promesse dépassée, achat pas arrivé après 10 j, rien d'acheté après 3 j), retours ouverts, Gorgias.
- Connecteur Gorgias (`lib/sav/gorgias.ts`) : lectures dès que `GORGIAS_DOMAIN`, `GORGIAS_USER_EMAIL`,
  `GORGIAS_API_KEY` sont posés ; écritures (ticket, note interne) refusées sans `SAV_ACTIONS_ENABLED=1` ; « Voir dans
  Gorgias » sur les tâches dont l'e-mail client est connu. Variables absentes partout aujourd'hui : à poser par Théo.
- Vérifié sur la copie des données réelles : 402 paires en retard listées, 1 retour ouvert, 0 tâche. Voir
  [CARNET.md](CARNET.md) « SAV : l'écran Aujourd'hui et Gorgias ».

### Lot 8 — Retrait des anciens écrans

Galaxus entrepôt, Galaxus direct, Galaxus expéditions, l'ancien tableau de bord : leurs 2–3 informations utiles
sont reprises dans l'entrepôt ou l'administration, puis les écrans sont retirés du menu.

```
Lot 0 ─► Lot 1 ─┬─► Lot 3 ─┐
                ├─► Lot 4 ─┼─► Lot 8
Lot 2 (Théo) ───┤          │
                ├─► Lot 5 ─┤
                └─► Lot 6 ─► Lot 7
```

---

## 6. Comment les agents travaillent

Un agent chef, qui découpe, lance, vérifie et rend compte. Les lots 0 et 1 sont faits d'un seul tenant (tout
repose dessus). Ensuite, les lots 3, 4, 5 et 6 peuvent avancer en même temps, chacun sur sa branche, avec un
agent par lot. Le chef relit chaque lot, le teste sur une copie des vraies données, et donne un seul compte rendu.
Aucun agent n'écrit en production ni vers un canal sans l'accord de Théo.

---

## 7. Noté pour plus tard (pas maintenant)

- règles de colis et d'emballage (carton simple, double carton, sachet pour le textile, plusieurs paires dans un
  colis, cartons Galaxus par centre) ;
- envois Decathlon à l'étranger (douane, transporteurs) ;
- commandes d'autres fournisseurs que StockX dans le même carnet ;
- photo de la paire à la réception (preuve en cas de litige client) ;
- **acheteur automatique : une recherche Google Shopping par vente** (idée de Théo, 9 décembre) avant d'acheter sur
  StockX, pour voir si une boutique vend l'article moins cher. Faisable avec la route « Où acheter ailleurs » (une
  recherche par article et par heure, filtrée sur le nom). Limite : Google Shopping donne le prix d'un article, pas
  d'une pointure ; l'acheteur ne peut pas acheter ailleurs tout seul. Donc : information posée sur la ligne
  (« vu ailleurs à X CHF chez Y, pointure à vérifier »), jamais un blocage de l'achat StockX ;
- **rafraîchir les achats StockX anciens** : l'état d'un achat (expédié, livré) n'est relu que quand quelqu'un ouvre
  la commande ; le carnet tient donc pour « en retard » des paires livrées depuis longtemps. Réglé en partie le
  10 décembre par la lecture des mails (ci-dessus, lot 1 bis) : la passe automatique (`ORDERBOOK_MAIL_TRACKING=1`)
  lit 20 paires en retard toutes les 30 minutes. Reste possible : la même relecture par l'API StockX.

---

## 8. Décisions à prendre

1. Feu vert pour les lots 0 et 1 ?
2. Mise en service de l'entrepôt en production (lot 2) : quand ?
3. Les vagues du tableau 3.3 et leurs heures de coupure : à confirmer ou corriger.
4. Les 2–3 informations de l'ancien tableau de bord à garder.
5. Migration en production des colonnes du carnet et de `GalaxusOrderLine.closedAt`, puis déploiement du worker
   (`prisma migrate deploy` à la main dans le déploiement) : sans elle, les 26 positions fermées côté Galaxus restent
   « à acheter » et l'acheteur peut les acheter pour rien.
6. Les 11 livraisons directes que StockX a expédiées sans avis d'expédition Galaxus (rapport du 9 décembre, gardé
   hors dépôt) : la Puma Speedcat Wedge 38.5 (commande Galaxus 211307283, partie de StockX le 19.11) est, selon le
   mail StockX, **livrée chez nous le 23.11** et jamais scannée : à chercher au dépôt, puis étiquette + avis
   d'expédition depuis Expédition. Les dix autres datent du 4 au 7 décembre et sont sans doute encore en route.
7. Quatre positions archivées chez nous le 8 décembre que Galaxus tient encore pour non livrées (205381212,
   206119019, 206864372 ×2, avis d'expédition d'octobre) : réclamation transporteur ou simple retard du portail ?
8. Retours (lot 6) : « Georgia » = le logiciel de SAV (Gorgias, réponse de Théo du 9 au soir) ; pas de clé dans
   l'environnement, le lien se fera plus tard. La proposition du lot 6 (le scan de retour à l'entrepôt ouvre une
   tâche chez la personne du SAV, qui décide du remboursement) est retenue par Théo ; les étiquettes de retour ne
   sont pas une obligation légale en Suisse (le retour volontaire est une politique commerciale), à retirer si Théo
   confirme.
