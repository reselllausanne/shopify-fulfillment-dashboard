# Carte Resell dans Gorgias

Le SAV travaille dans Gorgias. À droite de chaque ticket, une carte montre ce que notre appli sait du client
(commandes, où sont les paires, retards, retours, questions à Théo) et porte les boutons dont le SAV a besoin.
Rien dans la carte n'écrit sur Shopify ni n'envoie quoi que ce soit au client.

## Ce que la carte montre

`GET /api/gorgias/widget?email={{ticket.customer.email}}&ticket={{ticket.id}}` (code : `lib/sav/gorgiasWidget.ts`)

| Champ | Contenu |
| --- | --- |
| `client` | Nom et e-mail |
| `resume` | « 3 commandes · 1 retour en cours · 1 question à Théo en attente » |
| `alerte` | Les commandes en retard, en une phrase (vide sinon) |
| `commandes[]` | Une ligne par commande, les plus récentes d'abord : Shopify (5 au plus), Galaxus, Decathlon |
| `commandes[].numero`, `canal`, `date`, `montant`, `etat` | La commande |
| `commandes[].articles` | Chaque article et son stade (pas encore acheté, en route vers nous, expédié…) |
| `commandes[].livraison` | Chaque paire d'après le carnet : fournisseur, date d'achat, date promise |
| `commandes[].retard` | Pourquoi le client attend trop, ou « — » |
| `commandes[].colis` / `suivi_lien` | Numéro de colis La Poste et son suivi |
| `commandes[].retour` | Les dossiers de retour et où ils en sont |
| `commandes[].question_theo` | Les questions posées à Théo et ses réponses |
| `commandes[].fiche_lien`, `ouvrir_retour_lien` | Liens vers notre appli |
| `liens.*` | Fiche client, nouveau retour, demandes, SAV |
| `avertissements[]` | Ce qui n'a pas pu être lu (boutique lente…) |

Gorgias coupe l'appel après 5 secondes : la boutique a 3,5 s, le reste vient de notre base. Si la boutique ne
répond pas, la carte s'affiche quand même avec ce que la base sait, et un avertissement.

## Les boutons

`POST /api/gorgias/widget/action` (formulaire comme l'envoie Gorgias, ou JSON). Réponse `{ ok, message }`.

| Bouton | Champs | Effet |
| --- | --- | --- |
| Demander à Théo | `action=ask_theo`, `order` (prérempli avec `derniere_commande`, modifiable), `text`, `agent`, `ticket` | Question enregistrée, push à Théo, réponse visible dans la carte et sur /sav/demandes |
| Client prévenu du retard | `action=late_informed`, `order` (prérempli avec `commande_en_retard`), `agent`, `ticket` | La commande sort de « Livraisons en retard » 7 jours ; elle revient si rien n'est arrivé |

Le remboursement se fait depuis la fiche commande, avec sa confirmation.

## Réglage dans Gorgias

Sur le serveur : `GORGIAS_WIDGET_TOKEN` (32 caractères aléatoires au moins) et
`NEXT_PUBLIC_BASE_URL=https://solution.resell-lausanne.ch`. Puis le script crée ou met à jour l'intégration
HTTP « Resell Ops » et sa carte (sans `--apply`, il montre seulement ce qu'il ferait) :

```bash
GORGIAS_DOMAIN=… GORGIAS_USER_EMAIL=… GORGIAS_API_KEY=… GORGIAS_WIDGET_TOKEN=… \
APP_URL=https://solution.resell-lausanne.ch node scripts/sav/setup-gorgias-widget.mjs --apply
```

Gorgias appelle la carte à la création d'un ticket et à chaque nouveau message : un ticket plus ancien ne
l'affiche qu'après un nouveau message.

## Vérifier sans Gorgias

`/sav/carte` dans l'appli montre la même carte pour une adresse, avec les mêmes boutons (session staff, pas de jeton).

## Sécurité

- Le chemin est public dans `proxy.ts` ; la route refuse tout sans le jeton (comparaison à temps constant) ou une session staff.
- Les réponses ne contiennent que ce que le SAV voit déjà dans l'appli : pas d'adresse postale, pas de moyen de paiement.
- Les actions n'écrivent que dans notre base (SavRequest, SavTask). Aucun appel Shopify, Galaxus ou e-mail.

## Tickets ouverts par l'appli (2026-12-15, docs/sav/CADRE-SAV.md étape 1)

- `lib/sav/gorgiasSync.ts`, toutes les 10 minutes dans `worker-ops-background` quand `SAV_GORGIAS_TICKETS=1`.
  Un ticket (note interne, rien n'est envoyé au client) par retour reçu à décider, colis bloqué et commande en retard.
  Idempotent par `external_id` (`savtask:<id>`, `sav-retard:<commande>`), 15 nouveaux tickets au plus par passage.
- Ticket fermé dans Gorgias = tâche close dans l'appli ; tâche close dans l'appli = une note dans le ticket.
- Réponse de Théo à « Demander à Théo » = note dans le ticket, qui se rouvre.
- À la main : `docker compose exec -T worker-ops-background npx tsx scripts/sav/gorgias-sync.ts [--apply] [--max=N]`
  (sans `--apply` : rien n'est écrit).
- Vues Gorgias : « 1 · Tâches de l'appli » (étiquette `sav-appli`), « 2 · Demandes de retour », « 3 · Galaxus », « 4 · Clients ».

## Carte : champs ajoutés

« Tu peux » (verdicts OK/ASK de `lib/sav/rules.ts`, montant compris) et « Modèle conseillé » (SAV 1 à 17).
Bouton « Proposer une amélioration » : une `SavRequest` action `AMELIORATION`, relue chaque semaine.
Après déploiement, réappliquer le gabarit : `node scripts/sav/setup-gorgias-widget.mjs --apply`.

## Modèles de réponse

Source unique : `docs/sav/modeles.json`. `node scripts/sav/sync-gorgias-macros.mjs` montre l'écart, `--apply` l'écrit dans
Gorgias (noms « SAV <n>. <titre> [FR|DE] »).
