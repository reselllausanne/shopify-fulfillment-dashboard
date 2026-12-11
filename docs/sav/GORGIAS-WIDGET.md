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

`POST /api/gorgias/widget/action` (JSON). Réponse `{ ok, message }` : Gorgias affiche `message` et garde une trace dans le ticket.

| Bouton | Corps | Effet |
| --- | --- | --- |
| Demander à Théo | `{"action":"ask_theo","order":"{{commandes[$listIndex].numero}}","text":"<champ modifiable, obligatoire>","urgent":false,"agent":"{{action_performer_id}}","ticket":"{{ticket.id}}"}` | Question enregistrée, push à Théo, réponse visible dans la carte et sur /sav/demandes |
| Client prévenu | `{"action":"late_informed","order":"{{commandes[$listIndex].numero}}","agent":"{{action_performer_id}}","ticket":"{{ticket.id}}"}` | La commande sort de « Livraisons en retard » 7 jours ; elle revient si rien n'est arrivé |

Liens de redirection (pas des appels) : Fiche commande (`fiche_lien`), Suivi du colis (`suivi_lien`), Ouvrir un
retour (`ouvrir_retour_lien`). Le remboursement se fait depuis la fiche commande, avec sa confirmation.

## Réglage dans Gorgias (une fois)

1. Sur le serveur : `GORGIAS_WIDGET_TOKEN` (32 caractères aléatoires au moins) et `NEXT_PUBLIC_BASE_URL` (l'adresse publique de l'appli).
2. Gorgias → Settings → App Store → HTTP Integration → Add :
   - Trigger : *Ticket created*, *Ticket message created*.
   - Method `GET`, URL `https://<appli>/api/gorgias/widget?email={{ticket.customer.email}}&ticket={{ticket.id}}`.
   - Headers : `Authorization: Bearer <GORGIAS_WIDGET_TOKEN>`.
3. Ouvrir un ticket → roue dentée → *Edit widget data* → *Add new widget* → glisser la section de l'intégration ;
   garder `client`, `resume`, `alerte`, puis la liste `commandes` avec ses champs.
4. Dans la liste, *Add Button* pour chaque action ci-dessus (méthode `POST`, content type JSON, header
   `Authorization` identique) ; marquer `text` comme modifiable et obligatoire (crayon puis astérisque).
   *Add Redirection Link* pour les liens.
5. Save.

## Vérifier sans Gorgias

`/sav/carte` dans l'appli montre la même carte pour une adresse, avec les mêmes boutons (session staff, pas de jeton).

## Sécurité

- Le chemin est public dans `proxy.ts` ; la route refuse tout sans le jeton (comparaison à temps constant) ou une session staff.
- Les réponses ne contiennent que ce que le SAV voit déjà dans l'appli : pas d'adresse postale, pas de moyen de paiement.
- Les actions n'écrivent que dans notre base (SavRequest, SavTask). Aucun appel Shopify, Galaxus ou e-mail.
