# Paire introuvable : remboursement automatique

Règle de Théo (2026-12-19) : ces cas ne se gèrent pas à la main. Le système écrit au client, cherche, rembourse et offre un code ; le SAV n'écrit rien de lui-même.

## Ce que fait la règle

Une commande Shopify dont l'achat StockX a été annulé par le vendeur, et qui n'a plus d'achat lié :

1. **Annulation** : le client reçoit le mail « le vendeur n'a pas expédié, on cherche un autre vendeur, sinon tu es remboursé » (`CUSTOMER_ORDER_CANCELED`, `lib/stockxDelayRebuy`). Si ce mail n'est jamais parti, la règle l'envoie d'abord et compte les 7 jours depuis là.
2. **Recherche** : le balayage de rachat (`lib/stockxBuyer/shopifyQueue.ts`) repasse toutes les 15 min, toujours (plus d'interrupteur depuis le 2026-12-21 : `STOCKX_BUYER_REBUY=0` l'avait coupé du 07.12 au 21.12), sauf si l'acheteur est arrêté. Il accepte une perte jusqu'à 10 % sur la vente (`MAX_LOSS_PCT`), comme l'achat lui-même. S'il trouve, il rachète et le client reçoit le mail « article remplacé ».
3. **Remboursement** (`lib/unbuyableRefund`) : **7 jours après le mail d'annulation** (Théo, 21.12 ; seulement pour les commandes à partir de `UNBUYABLE_REFUND_ORDERS_SINCE`, les plus anciennes vont à une personne), si aucun achat n'est lié à la paire, la ligne est annulée dans Shopify avec remboursement (action SAV `CANCEL`, journal `SavAction`, clé `unbuyable-<unité>`, une seule fois). Puis :
   - un code promo de 10 % est créé dans Shopify (`EXCUSE-XXXXXXXX`, une utilisation, valable 6 mois, même code à chaque essai) ;
   - le client reçoit le mail « ta paire est remboursée » avec le montant et le code (`CUSTOMER_CANCEL_REFUNDED`, FR / DE / EN).

Au plus 5 remboursements par passage, les plus anciennes annulations d'abord.

## Recherche dans les autres boutiques (avant tout remboursement)

Depuis le 2026-12-20, la règle cherche la paire ailleurs pendant l'attente et juste avant de rembourser (`lib/unbuyableRefund/elsewhere.ts`) :

- Google Shopping de 8 pays (`BUY_ELSEWHERE_COUNTRIES`, par défaut ch, fr, de, it, at, gb, nl, us), puis chaque page de boutique est lue : même code-barres ou notre taille en stock.
- Livraison : la page de la boutique (pays de livraison publiés), la liste des pays d'une boutique Shopify (`/meta.json`), sinon Google qui la montre aux acheteurs suisses ou français.
- Prix converti en francs (taux BCE du jour), port compris quand la boutique le donne.
- Une offre sûre, livrée en Suisse ou en France, à au plus la vente + 10 % : **pas de remboursement**, la paire passe « Pour une personne » et le téléphone reçoit une notification (ntfy). Une personne l'achète et lie l'achat.
- Une recherche sert 48 h ; au plus 3 nouvelles recherches payantes par passage. Une paire n'est jamais remboursée sans recherche.
- Les boutiques qui bloquent la lecture (403, 429) restent de simples pistes à vérifier à la main, dans l'écran « Où acheter » (section « Autres pistes »).

## Pas de double mail avec le SAV

- Le dossier SAV de la commande affiche « Automatique : nouveau vendeur ou remboursement le JJ.MM » et « Ne rien écrire de toi-même au client ».
- Les réponses toutes faites du SAV donnent cette même date.
- Ces paires ne tombent plus dans la liste « Retard » et n'ouvrent plus de ticket Gorgias « Retard ».
- Si un ticket Gorgias « Retard » est encore ouvert, la règle y pose une note interne (une fois) : d'abord « géré automatiquement, ne rien écrire », puis « remboursé + code envoyé ».

## Ce que la règle laisse à une personne

- une ligne de plusieurs paires (le remboursement prendrait toute la ligne) ;
- un mail d'annulation impossible à envoyer (pas d'adresse) ;
- une demande SAV ouverte sur cette paire (la règle attend) ;
- un achat en cours sur la ligne (la règle attend).

Une commande annulée, remboursée ou non payée est ignorée. Galaxus et Decathlon ont leur propre règle (note de crédit, CANR).

Après un redémarrage, si la dernière réponse de l'acheteur date d'avant, la règle attend jusqu'à 24 h qu'il repasse avec ses règles à jour.

## Réglages

La règle tourne seule dans `worker-ops-background`, un passage toutes les 30 min en journée (08:00-19:00 Zurich), journal des jobs `unbuyable-refund`.

| Variable | Effet |
|---|---|
| `UNBUYABLE_REFUND=off` | arrête la règle |
| `UNBUYABLE_REFUND=dry` | rapporte seulement, ne touche à rien |
| `UNBUYABLE_REFUND_AFTER_DAYS` | délai après le mail (5 par défaut) |
| `UNBUYABLE_REFUND_MAX` | remboursements par passage (5 par défaut) |

Le remboursement demande aussi `SAV_ACTIONS_ENABLED=1` (déjà en place).

Voir ce que ferait le prochain passage, sans rien écrire :
`docker compose exec -T worker-ops-background npx tsx scripts/unbuyable-refund-pass.ts` (ajouter `--search` pour payer jusqu'à 3 nouvelles recherches).
