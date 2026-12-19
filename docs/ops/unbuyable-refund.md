# Paire introuvable : remboursement automatique

Règle de Théo (2026-12-19) : les mails et remboursements de ces cas ne se font pas à la main.

## Ce que fait la règle

Une commande Shopify dont l'achat StockX a été annulé par le vendeur :

1. **Annulation** : le client reçoit déjà, par `lib/stockxDelayRebuy`, le mail « le vendeur n'a pas expédié, on cherche un autre vendeur, sinon tu es remboursé » (`CUSTOMER_ORDER_CANCELED`).
2. **Recherche** : le balayage de rachat (`lib/stockxBuyer/shopifyQueue.ts`) repasse toutes les 15 min. Si un vendeur apparaît, il rachète et le client reçoit le mail « article remplacé ».
3. **Remboursement** (`lib/unbuyableRefund`) : si, **7 jours après ce mail**, la dernière réponse de l'acheteur est « plus aucun vendeur » (`no_sellers`, moins de 72 h), la ligne est annulée dans Shopify avec remboursement (action SAV `CANCEL`, journal `SavAction`, clé `unbuyable-<unité>`), et le client reçoit un mail « ta paire est remboursée » (`CUSTOMER_CANCEL_REFUNDED`, FR / DE / EN).

## Ce que la règle ne fait jamais seule (elle l'écrit dans le rapport, une personne décide)

- un vendeur existe mais au-dessus du plafond de prix (`too_expensive`) : décision de prix ;
- rachat bloqué pour une autre raison (taille manquante, fiche StockX introuvable, hors fenêtre de 60 jours) ;
- le client n'a pas reçu le mail « on cherche un autre vendeur » ;
- une question à Théo ou une tâche SAV est ouverte sur la commande ;
- une ligne de plusieurs paires (le remboursement prendrait toute la ligne) ;
- une commande annulée, remboursée ou non payée.

**Mettre une commande en pause** : le bouton « Client prévenu » du SAV (7 jours) suspend la règle sur cette commande.

## Mise en route

`UNBUYABLE_REFUND` dans le `.env` du serveur (rien ne démarre sans lui) :

| Valeur | Effet |
|---|---|
| (absent) | éteint |
| `dry` | un passage toutes les 30 min en journée (08:00-19:00 Zurich), rapporte ce qu'il rembourserait dans le journal des jobs (`unbuyable-refund`), ne touche à rien |
| `live` | rembourse et écrit au client |

Réglages : `UNBUYABLE_REFUND_AFTER_DAYS=7`, `UNBUYABLE_REFUND_MAX=5` (remboursements par passage), `UNBUYABLE_VERDICT_MAX_AGE_H=72`. `live` demande aussi `SAV_ACTIONS_ENABLED=1` (déjà en place).

Voir un passage à la main, sans rien écrire :
`docker compose exec -T worker-ops-background npx tsx scripts/unbuyable-refund-pass.ts`

## Hors règle pour l'instant

- Le bon de 10 % : aucun code de réduction n'est créé par le système, il reste un geste du SAV.
- Les commandes Galaxus et Decathlon (autre règle : note de crédit, CANR).
