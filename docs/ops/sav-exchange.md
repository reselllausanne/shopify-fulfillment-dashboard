# Échange de taille (SAV)

Règle du 2026-12-20 (Théo) : un échange n'est jamais pénalisé (étiquette offerte, pas de frais) et la nouvelle taille n'est achetée qu'après le contrôle de la paire revenue à l'entrepôt.

## Ce que fait la SAV

Sur la fiche commande (`/sav/commande`), dossier de retour ouvert, une seule paire, pas encore remboursé :
**« Changer en échange »** → choisir la taille → **« Enregistrer l'échange »**.

- Le retour Shopify est annulé puis rouvert avec l'échange (Shopify ne sait pas ajouter une taille à un retour ouvert).
- Le client garde la même étiquette (même numéro de colis). S'il n'en avait pas (il devait l'acheter), une étiquette prépayée lui est envoyée.
- Rien n'est acheté à ce moment.

## Ensuite, tout seul

| Contrôle à l'entrepôt | Ce qui se passe |
|---|---|
| ok | Shopify traite l'échange : la nouvelle taille devient une ligne de la commande, l'achat auto la prend (même sur une commande plus vieille que sa fenêtre), Shopify écrit au client. Taille moins chère : la différence est rendue (carte jusqu'à 50 CHF, avoir au-delà). Taille plus chère : Shopify envoie une facture, l'achat attend le paiement. |
| portée, abîmée, mauvaise paire | Rien ne part. La SAV décide sur la fiche : **« Échanger quand même »**, **« Rembourser à la place »** (retenue possible) ou **« Refuser le retour »**. Rembourser ou refuser retire d'abord la nouvelle taille du retour Shopify. |

Les échanges demandés par le client sur le portail suivent la même règle (créés, pas traités avant le contrôle).

## Technique

- État : `MarketplaceReturn.rawJson.customerExchange.state` = `waiting_return` → `awaiting_payment` | `released`, ou `cancelled` (`lib/sav/exchangeState.ts`).
- Déblocage : au contrôle (console retours ou scan d'étiquette de paire), et toutes les 15 min dans worker-ops-background (`lib/sav/exchangeLoop.ts`, `SAV_EXCHANGE_SWEEP=off` l'arrête).
- Verrou achat : `lib/stockxBuyer/shopifyQueue.ts` saute la nouvelle taille tant que l'échange n'est pas `released` (`lineLockedByExchange`).
- Écriture vers Shopify seulement si `SAV_ACTIONS_ENABLED` est actif.
