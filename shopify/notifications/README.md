# Mails envoyés par Shopify

Shopify envoie lui-même la confirmation de commande, l'expédition, la livraison, le remboursement et
l'annulation. Ses modèles ne se modifient pas par programme : ils se collent à la main dans l'admin.
Ce dossier contient ces modèles, dans le même habillage que les mails de l'application.

## Voir les mails avant de les coller

Page `/admin/mails`, groupe « Mails envoyés par Shopify » : chaque mail dans les 3 langues, avec une
commande inventée (48 h, Express, standard, plusieurs articles). L'aperçu est rendu par un moteur Liquid
local, pas par Shopify : le contrôle final se fait dans Shopify (étape 4).

## Coller un modèle

Les fichiers à coller sont dans `dist/`, un par mail et par langue.

| Notification dans Shopify | Fichier |
|---|---|
| Confirmation de commande | `order-confirmation.<langue>.liquid` |
| Confirmation d'expédition | `shipping-confirmation.<langue>.liquid` |
| Mise à jour de l'expédition | `shipping-update.<langue>.liquid` |
| En cours de livraison | `out-for-delivery.<langue>.liquid` |
| Livré | `delivered.<langue>.liquid` |
| Remboursement de la commande | `order-refund.<langue>.liquid` |
| Commande annulée | `order-canceled.<langue>.liquid` |

1. Shopify → Paramètres → Notifications → Notifications client → ouvrir la notification → « Modifier le code ».
2. Copier l'ancien contenu dans un fichier à part : c'est le retour arrière.
3. Coller le fichier `.fr.liquid` dans « Corps ». L'objet à coller dans « Objet » est écrit en haut du fichier.
4. « Aperçu », puis « Envoyer un test » : vérifier le mail reçu.
5. Allemand et anglais : dans la même notification, « Traduire » (Translate & Adapt), choisir la langue,
   coller le fichier `.de.liquid` ou `.en.liquid` et son objet.
6. Passer une commande d'essai en 48 h, une en Express et une en standard, et relire les trois confirmations.

« En cours de livraison » et « Livré » sont à activer dans Shopify s'ils ne le sont pas.

## À vérifier sur la première commande d'essai

- Le mode de livraison de chaque article (« Express 48 h », « Express, 2 à 5 jours ouvrés », « Standard »).
  Il est lu sur les propriétés de la ligne (`_estimation_livraison`, `_delivery`, « Mode d'expédition »).
  Si la ligne n'affiche aucun mode, Shopify ne donne pas les propriétés cachées au modèle : le signaler.
- La langue : Shopify choisit la traduction d'après la langue de la commande.
- Les photos, le total et le moyen de paiement.

## Modifier un texte ou l'habillage

Les textes et la mise en page sont dans `source.ts` ; le nom de la boutique, l'adresse et les couleurs
dans `app/lib/mailer/templates/brand.ts`. Après une modification :

```
npm run mails:shopify
```

puis recoller les fichiers changés. Un test échoue si `dist/` n'est plus à jour.

Le nom de la boutique et l'adresse de contact viennent des réglages Shopify (`shop.name`, `shop.email`).
L'adresse postale du pied de page et le prénom du fondateur sont écrits dans le fichier : après un
changement de nom ou d'adresse, régénérer et recoller.

## Délai standard

La confirmation d'une commande standard n'annonce pas de nombre de jours tant que ce nombre n'est pas
décidé : elle dit que la date estimée arrive par e-mail. Pour annoncer une fenêtre, renseigner
`standardDays` dans `brand.ts` (par exemple 8 à 14), régénérer, recoller.

## Ce que ces mails ne contiennent pas

Aucune promotion ni demande d'avis : ce sont des mails de commande. Le lien de suivi mène au transporteur
(ou à la page de commande Shopify), pas encore à notre propre page de suivi.
