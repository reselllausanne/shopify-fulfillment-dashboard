# Cadre SAV — état réel et système cible

Écrit le 15 décembre 2026 pour Théo. But : un SAV qu'une seule personne tient aujourd'hui, qui tient encore à
dix fois le volume avec 2 à 5 personnes, et où Théo n'intervient presque plus.

## 1. En une page

1. **Un seul endroit de travail : Gorgias.** Tout ce qui demande l'attention du SAV est un ticket. Aujourd'hui
   le travail est réparti entre Gorgias, 8 écrans de l'appli, Shopify et Discord.
2. **L'appli devient le cerveau, pas une deuxième boîte.** Elle fournit trois choses : la carte à droite du
   ticket (les faits et le verdict), les actions d'argent verrouillées, et les déclenchements automatiques.
3. **Une seule porte pour l'argent.** Aujourd'hui il y en a quatre, dont trois sans aucun verrou.
4. **Une seule source pour les règles.** Aujourd'hui elles sont écrites à cinq endroits qui se contredisent.
5. **Chaque personne a son compte.** Aujourd'hui un mot de passe SAV partagé, et les réponses partent du compte
   administrateur.
6. **Le SAV améliore lui-même son outil** : il possède les modèles de réponse, propose des changements, et les
   motifs de contact décident de ce qu'on automatise ensuite.

Avant tout le reste, trois urgences (section 2) : des clients semblent sans réponse, la boîte est noyée, et le
verrou « pas de remboursement avant le scan » se contourne en un clic depuis Gorgias.

## 2. Ce que j'ai mesuré

Mesures du 15 décembre, sur les tickets Gorgias du 3 au 15 décembre et sur la base de production.

| Constat | Chiffre |
| --- | --- |
| Tickets créés en 12 jours | 2 500 |
| dont mails automatiques StockX | 1 455 (58 %) |
| dont nos propres alertes et « commande placée » | 492 (20 %) |
| Tickets venant d'adresses privées (gmail, bluewin, hotmail…) depuis le 7 décembre | 89, soit environ 10 par jour |
| dont encore ouverts | 74 |
| dont ouverts sans aucune réponse visible dans Gorgias | 70 |
| dont sans réponse depuis plus de 24 h / plus de 72 h | 53 / 36 |
| Réponses envoyées depuis Gorgias en 8 jours | 39, toutes depuis le compte administrateur contact@ |
| Réponses envoyées depuis le compte de l'agente | 0 |
| Enquêtes de satisfaction envoyées / répondues | 86 / 7 (note moyenne 3,1 sur 5) |
| Questions à Théo, tâches et actions enregistrées dans l'appli | 0, 0 et 0 |
| Appels de la carte « Resell Ops » par Gorgias le 15 décembre | 350 (elle fonctionne) |

Ce que ces chiffres ne disent pas :

- **Les 70 tickets sans réponse.** Soit ils ne sont pas traités, soit le SAV répond ailleurs (boîte mail
  directe), ce que Gorgias ne voit pas. Je n'ai pas pu trancher. Les deux cas sont un problème : dans le second,
  personne ne peut mesurer ni reprendre le travail.
- **« Adresses privées »** sous-compte les clients qui écrivent depuis une adresse d'entreprise.
- **Les écrans de l'appli.** Le mot de passe SAV ouvre bien `/sav` et `/ops`. Rien ne prouve que le SAV s'en
  sert : aucune question, aucune tâche, aucune action n'a jamais été enregistrée. Les tâches automatiques
  (retour scanné, colis bloqué) n'ont donc jamais été vues en fonctionnement réel non plus.

Trois défauts trouvés dans Gorgias :

- **La règle qui ferme les mails StockX ne se déclenche pas** (étiquette utilisée 0 fois pour 1 455 mails). La
  règle Galaxus semble dans le même cas : aucun ticket étiqueté « galaxus » sur la période.
- **Neuf modèles par défaut de Gorgias sont restés actifs**, dont quatre qui annulent ou remboursent « la
  dernière commande » en un clic, sans aucune de nos règles.
- **L'enquête de satisfaction part en anglais** (texte par défaut).

## 3. Comment font les équipes organisées

Résumé d'une recherche sur les pratiques courantes et sur la documentation de Gorgias. Les chiffres viennent
surtout de Gorgias lui-même : ce sont des ordres de grandeur.

- **Un seul outil de référence.** Toutes les conversations vivent dans le logiciel de tickets. Les données de
  commande y sont amenées, l'agent ne change pas d'outil.
- **Trois niveaux.** Niveau 0 : le client trouve seul ou reçoit une réponse automatique. Niveau 1 : l'agent,
  qui doit résoudre 70 à 80 % des cas sans demander. Niveau 2 : un responsable, pour les exceptions définies
  par des seuils écrits (montant, délai, type de cas).
- **Des files par motif, pas par personne.** Les tickets sont répartis automatiquement entre les agents
  disponibles. Chacun a son compte, sinon rien n'est mesurable.
- **Des délais cibles.** Première réponse par mail en moins de 24 h, moins de 12 h pour un bon niveau. La
  médiane observée chez les marchands de taille comparable est de 6 à 9 h.
- **« Où est ma commande ? »** représente environ 18 à 30 % des contacts. On le réduit par des mails
  d'expédition et de retard envoyés avant que le client ne demande, et par une page de suivi.
- **Un motif par ticket.** Chaque ticket fermé porte un motif de contact. Chaque mois, les motifs les plus
  fréquents reçoivent une correction à la source ou une automatisation.
- **Remboursement après réception du retour** : c'est la pratique normale, et le déroulé standard de Shopify.
  Le logiciel de tickets sert à communiquer ; l'état du retour et le remboursement vivent dans le système de
  retours.

## 4. Le système cible

### Qui fait quoi

| Brique | Rôle | Ce qu'elle ne fait pas |
| --- | --- | --- |
| **Gorgias** | Boîte unique, files, répartition, modèles de réponse, délais, satisfaction | Aucun remboursement ni annulation |
| **Carte « Resell Ops »** (dans le ticket) | Les faits sur le client, le verdict (« tu peux annuler, 150 CHF »), le modèle conseillé, les boutons | N'écrit rien chez Shopify |
| **Appli, fiche commande** | Seule porte pour l'argent, avec aperçu, verrous et journal | N'est plus une boîte à surveiller |
| **Appli, automatismes** | Ouvre un ticket quand quelque chose arrive (retour contrôlé, retard, colis bloqué, achat annulé) | — |
| **Shopify** | Référence des commandes et des paiements | Plus de remboursement à la main par le SAV |

### Tout devient un ticket

Quand l'appli détecte quelque chose, elle ouvre un ticket **au nom du client concerné**, avec une note interne
en tête : ce qui s'est passé, ce que la règle prévoit, le modèle à utiliser. Le SAV traite et répond depuis ce
ticket ; le client reçoit la réponse directement.

| Événement | Ticket ouvert | Ce que le SAV fait |
| --- | --- | --- |
| Retour scanné et contrôlé à l'entrepôt | « Retour reçu, à rembourser » | Choix carte ou avoir, remboursement dans la fiche, modèle 7 |
| Commande en retard | « Retard, geste dû : X CHF » | Geste dans la fiche, mail d'excuses |
| Colis sans scan depuis 3 jours ouvrables | « Colis bloqué » | Recherche à La Poste, modèle 4 |
| Achat annulé par le fournisseur | « Achat annulé » | Question à Théo pour le rachat, ou remboursement |
| Théo a répondu à une question | Note interne dans le ticket, qui se rouvre | Suite du traitement |

Les pages « Aujourd'hui », « Tâches » et « Demandes à Théo » de l'appli deviennent inutiles : leurs contenus
sont des files dans Gorgias.

### L'inventaire : garder, déplacer, supprimer

| Élément actuel | Décision | Pourquoi |
| --- | --- | --- |
| Carte dans Gorgias | **Garder et enrichir** (verdict, modèle conseillé) | C'est le lien entre les deux mondes |
| Fiche commande `/sav/commande` | **Garder** | Seule porte pour l'argent |
| Retours `/ops/retours` | **Garder**, à terme fondre dans la fiche | Accepter, refuser, ouvrir un retour |
| `/sav` Aujourd'hui, `/sav/taches`, `/sav/demandes` | **Remplacer par des tickets** | Deuxième boîte que personne n'ouvre |
| `/sav/gorgias` (tickets dans l'appli) | **Supprimer** | Copie de Gorgias |
| `/sav/carte` | **Réserver à l'admin** | Outil de test |
| `/ops/*` pour le SAV (À traiter, Commandes, Arrivages, Annulations, Règles) | **Retirer du rôle SAV** | Troisième console, mêmes données |
| Assistant `/sav/assistant` | **Lecture seule**, ou supprimer | Il a aujourd'hui tous les droits d'écriture (base, Shopify), hors de tout verrou |
| 4 modèles Gorgias qui remboursent ou annulent | **Supprimer** | Contournent tous les verrous |
| Modèles en double (3 anciens, 9 par défaut) | **Supprimer** | 43 modèles pour 16 cas |
| Escalade par Discord | **Supprimer** | Remplacée par « Demander à Théo » dans la carte |

### Une seule porte pour l'argent

Décision de Théo (16 décembre) : **tout remboursement passe par le SAV, par un clic d'une personne, jamais
automatiquement, et une seule porte dans l'appli** : la fiche commande (`/sav/commande`, action « Rembourser le
retour »). Elle applique la règle finale du 20 décembre (carte en entier, avoir +10 CHF, UE en entier) et le verrou « pas de
remboursement avant le scan ». La console des retours (`/ops/retours`) ne rembourse ni ne refuse plus : une fois la
paire contrôlée, elle renvoie vers la fiche SAV de la commande ; sa route répond 403. Fermer un retour sans
remboursement reste possible dans « À remettre à plat » (aucun argent ne bouge). Le scan d'un retour à l'entrepôt
ne rembourse jamais : il ouvre une tâche SAV.

Avant cela, un remboursement pouvait partir de quatre endroits : la fiche commande (verrouillée), la console des
retours, le panneau Shopify de Gorgias et ses modèles, et l'administration Shopify. Restent à fermer hors de
l'appli : Gorgias et Shopify (ci-dessous).

Gorgias ne sait pas bloquer un remboursement selon l'état d'un retour. Il propose seulement un plafond fixe par
remboursement, qui ne couvre ni les annulations ni les modèles. Les droits y sont fixés par rôle :

| Rôle Gorgias | Peut répondre | Peut rembourser dans Gorgias | Peut gérer modèles et règles |
| --- | --- | --- | --- |
| Lite | oui | non | non |
| Basic | oui | oui | non |
| Lead | oui | oui | oui |

Proposition : la personne actuelle en **Lead** (elle possède ses modèles et ses files), avec le plafond Gorgias
au minimum et les modèles dangereux supprimés. Les futures recrues en **Lite** : pour elles, l'argent ne passe
que par la fiche commande. Dans Shopify, retirer le droit de rembourser aux comptes du SAV.

### Une seule source pour les règles

Les règles sont aujourd'hui dans le playbook PDF, la page `/ops/regles`, le code (`lib/sav/rules.ts`), le
fichier de l'assistant (`sav-agent/workspace/SAV.md`) et les 43 modèles Gorgias. Exemples d'écarts : colis
bloqué à 2 jours dans un modèle et 3 dans l'alerte ; plafond de 1 000 CHF dans le playbook et 20 CHF dans le
bouton de geste.

Cible : le code porte les seuils, une page de l'appli les affiche (c'est le playbook, toujours à jour), les
modèles Gorgias sont synchronisés depuis une seule liste. Le PDF se réduit à la page 1.

### Ce que le SAV décide seul

| Cas | Seul | Avec Théo |
| --- | --- | --- |
| Annulation avant achat | oui | — |
| Annulation après achat, paire en route ou déjà chez nous, colis pas parti | oui, remboursement intégral sans frais (26 décembre) ; la paire entre dans notre stock | — |
| Retour volontaire, contrôlé, dans les 14 jours | oui, règle finale du 20 décembre : carte en entier (le client paie son étiquette), avoir +10 CHF avec étiquette offerte, échange de taille gratuit avec étiquette offerte, différence de prix proposée d'après notre vrai coût d'achat, facturée ou offerte à son choix (26 décembre) (UE : remboursement intégral, jamais d'étiquette La Poste : le client renvoie à ses frais à notre adresse, donnée par e-mail ; rétractation de toute la commande : les frais de livraison standard sont aussi à rembourser, avec le bouton « Rembourser la livraison » une fois le colis reçu, la fiche le dit ; pas d'échange pour une livraison UE : on rembourse et le client recommande la taille voulue ; une rétractation UE ne se refuse que si les 14 jours après livraison sont dépassés, soldes et articles chers compris) ; paire portée, abîmée, hors délai : elle juge (26 décembre) | — |
| Commande en retard | oui : express − standard, sinon 20 CHF | — |
| Pièce Luxe (article `LUX-…`) livrée en Suisse | refuser : vente finale, ni retour ni échange (29 décembre). Exceptions : défaut non annoncé sur la fiche, pièce non conforme ; livraison UE : 14 jours comme le reste | — |
| Mauvais article, défaut | oui, retour à nos frais, remboursement complet ou bon article (26 décembre) | — |
| Autre geste | oui ; repère : 10 % et 20 CHF pour un petit désagrément, plus si le cas le mérite (26 décembre) | — |
| Tout remboursement | jusqu'à 1 000 CHF par commande, verrou dans tous les cas (26 décembre) | au-delà |
| Rachat, date garantie, passage en express | — | toujours |
| Litige bancaire, menace légale, facture d'entreprise | — | toujours |

Décision de Théo (26 décembre) : le client a raison par défaut, le SAV règle tout seul jusqu'à 1 000 CHF par commande.
Théo ne valide plus les cas, il lit après coup la liste `/sav/decisions` (message sur son téléphone le lundi matin) et
corrige la tendance. `SAV_DECIDES_ALONE=0` sur le serveur lui rend la décision sans déploiement.

### Poser une question sans perdre le fil

- **À Théo** : bouton dans la carte. Théo reçoit une notification sur son téléphone et répond depuis un lien.
  Sa réponse s'écrit dans le ticket, qui revient dans la file. WhatsApp ou Discord ne servent qu'à notifier,
  jamais à travailler : sinon l'historique se perd.
- **À un fournisseur, à La Poste, à UPS, à Galaxus** : ce sont des mails, donc des tickets, dans leur propre
  file. Le ticket du client est mis en attente avec l'étiquette « attente transporteur » ou « attente
  fournisseur » et se rouvre seul à la date choisie.
- **Limite** : les demandes que Galaxus n'accepte que dans son portail ne peuvent pas être traitées par mail.

### À deux personnes et plus

- Un compte Gorgias et un compte appli par personne (la connexion Google existe déjà pour l'entrepôt).
- Répartition automatique entre agents disponibles, files par motif : Clients, Galaxus, Transporteurs et
  fournisseurs, En attente, Retours à rembourser.
- Délai cible configuré dans Gorgias : première réponse en moins de 24 h, puis 12 h.
- Motif de contact obligatoire pour fermer un ticket.
- Enquête de satisfaction en français et en allemand.
- Relecture de quelques tickets par semaine par la personne responsable.

### Le SAV améliore son outil

- Elle possède les modèles, les étiquettes et les files (rôle Lead).
- Un bouton « Proposer une amélioration » dans la carte : la demande arrive dans une liste, traitée chaque
  semaine.
- Chaque mois, 15 minutes sur les cinq premiers motifs de contact : pour chacun, une correction à la source,
  un modèle ou une automatisation.

### Ce qu'on suit

Contacts pour 100 commandes, délai de première réponse, tickets sans réponse depuis plus de 24 h, part des
tickets résolus en une réponse, montant remboursé par motif, satisfaction, part des contacts traités sans
humain.

## 5. Le plan

| Étape | Contenu | Effort |
| --- | --- | --- |
| **0. Cette semaine** | Vérifier les 70 tickets sans réponse. Réparer les règles StockX et Galaxus ; sortir nos alertes de la boîte. L'agente répond depuis son propre compte. Supprimer les 4 modèles qui remboursent et les doublons. Enquête de satisfaction en français et allemand. Fusionner la règle de retard (PR #822). | Réglages Gorgias, une demi-journée |
| **1. Tout en tickets** | L'appli ouvre les tickets de la section 4. La réponse de Théo revient dans le ticket. La carte affiche le verdict et le modèle conseillé. Menu SAV réduit à Fiche commande et Retours. Assistant en lecture seule. | Environ une semaine de développement |
| **2. Une source, des comptes** | Un compte par personne. Page des règles générée depuis le code, modèles synchronisés. Motif de contact obligatoire. Bouton « Proposer une amélioration ». Files Galaxus et transporteurs, suivi La Poste branché. | Environ une semaine |
| **3. Automatiser** | Mail de retard avec le geste, envoyé avant que le client n'écrive. Réponse préparée d'avance pour « où est ma commande ? », puis envoyée seule quand elle est juste 50 fois de suite. Page de suivi et demande de retour par le client lui-même. | Par morceaux, selon les motifs mesurés |

Rien de l'étape 3 ne se construit avant d'avoir un mois de motifs de contact : c'est eux qui disent quoi
automatiser.

## 5 bis. Appliqué le 2026-12-15 (accord de Théo)

**Gorgias (réglages, sauvegarde avant changement hors dépôt)**
- Règles StockX et Galaxus réparées (elles ne se déclenchaient jamais) ; nos mails « commande placée » fermés
  (`noise-commande-placee`) ; « Return requested » étiqueté `retour-demande`. Rattrapage fait sur les tickets ouverts.
- Modèles : 17 anciens supprimés, dont les 4 qui remboursaient, annulaient ou changeaient l'adresse dans Shopify ;
  « SAV 1 » à « SAV 17 » en FR et DE depuis `docs/sav/modeles.json`.
- Enquête de satisfaction en français et en allemand.
- Vues « 1 · Tâches de l'appli », « 2 · Demandes de retour », « 3 · Galaxus », « 4 · Clients ».
- Motif de contact obligatoire : annulé. Gorgias refuse alors de fermer un ticket par l'API ; à revoir avec un motif
  rempli par règle.

**Appli (PR #825, contient #822)**
- Étape 1 : tickets ouverts par l'appli, réponse de Théo dans le ticket, carte avec « Tu peux » et « Modèle conseillé »,
  menu SAV réduit, assistant en lecture seule.
- Étape 2 : page des règles lue depuis le code, modèles synchronisés, bouton « Proposer une amélioration ».

**Reste à faire par Théo (impossible par l'API)**
- Shopify : retirer au compte SAV le droit de rembourser.
- Gorgias : vérifier que son rôle est « Lead » (l'API dit `agent`), plafond de remboursement Gorgias si souhaité.
- Rôle base en lecture seule et jeton Shopify en lecture seule pour l'assistant (le code les prend dès qu'ils existent).
- Étape 3 : pas avant un mois de motifs de contact.

## 6. Décisions pour Théo

1. Rôle Gorgias de l'agente : Lead (autonome, peut techniquement rembourser dans Gorgias) ou Lite (verrou
   complet, mais elle ne gère plus ses modèles).
2. Retirer au SAV le droit de rembourser dans Shopify.
3. Assistant : lecture seule ou suppression.
4. Mails StockX : les sortir de Gorgias. La carte donne déjà l'état de l'achat.
5. Supprimer les écrans `/sav` listés en section 4 une fois les tickets en place.
6. Coût : la formule Gorgias de base couvre 300 tickets facturables par mois, et 10 clients par jour y sont
   déjà. Le tarif est à vérifier dans le compte avant l'étape 1.

## 7. Ce qui reste incertain

- Les tickets ouverts par l'appli comptent-ils comme facturables, et les règles Gorgias s'y appliquent-elles :
  non documenté, à tester sur un ticket.
- Un agent Lite peut-il cliquer les boutons de la carte : non documenté, à tester.
- Les règles StockX et Galaxus : j'ai vu qu'elles n'étiquettent rien, je n'ai pas ouvert l'écran des règles
  pour confirmer la cause.
- Le prénom et le compte réels de l'agente : un compte « Rita Rabeson » et une file « Salohy » existent.
