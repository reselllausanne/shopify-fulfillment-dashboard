# Phase 1 — ops (G1+)

Pixel + coverage webhook + G4 Secondary live. **Ne pas couper Simprosys.** Pas de Primary Ads.

## Automatique sur VPS (après merge)

```bash
ssh resell-vps
cd /opt/resell
sudo cp deploy/systemd/resell-tracking-shadow-report.{service,timer} /etc/systemd/system/
sudo cp deploy/systemd/resell-tracking-secondary-upload.{service,timer} /etc/systemd/system/
sudo cp deploy/systemd/resell-tracking-weekly-check.{service,timer} /etc/systemd/system/
sudo cp deploy/systemd/resell-funnel-events-purge.{service,timer} /etc/systemd/system/
sudo cp deploy/systemd/resell-tracking-refund-adjustments.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now resell-tracking-shadow-report.timer
sudo systemctl enable --now resell-tracking-secondary-upload.timer
sudo systemctl enable --now resell-tracking-weekly-check.timer
sudo systemctl enable --now resell-funnel-events-purge.timer
sudo systemctl enable --now resell-tracking-refund-adjustments.timer
```

Env VPS (déjà pour G4) :

- `TRACKING_GOOGLE_ADS_SECONDARY_ENABLED=1`
- `TRACKING_GOOGLE_ADS_SECONDARY_APPROVED_AT=YYYY-MM-DD`
- `TRACKING_GOOGLE_ADS_SECONDARY_ACTION_ID=` (Secondary UPLOAD_CLICKS only)
- Optionnel : `TRACKING_SHADOW_MIN_COVERAGE_PCT=90`, `TRACKING_WEEKLY_MAILTO=…`, `FUNNEL_EVENTS_RETENTION_MONTHS=14`

Vérifier :

```bash
systemctl list-timers 'resell-tracking*' 'resell-funnel*'
journalctl -u resell-tracking-secondary-upload.service -n 40
journalctl -u resell-tracking-shadow-report.service -n 30
```

## Vendredi — digeste

```bash
bash scripts/tracking-weekly-check.sh
# → tmp_tracking/weekly-YYYY-MM-DD.txt
```

Shadow : coverage pixel vs `server.orders_paid`.  
CM2 fair : `% cost complete` = parmi commandes **product-matched** (pas unbought, pas package protection).

## Critère G1 (≈2 semaines)

- `tracking-shadow-report --days=14 --alert` vert
- 0 doublon `checkout_completed`
- Approbation → G2 (déjà passé côté sGTM/GA4 TEST)

## Dual-CTA (modal taille) — à tracker

Post-add panel : **Checkout** (`source=panel_checkout`) vs **Voir le panier** (`source=panel_cart`).
Pas d’A/B on/off — les deux restent ; on mesure lequel est le plus cliqué.

- Theme : `rs-ab.liquid` + `product-size-selection-modal.js` → `Shopify.analytics.publish`
  (`flow_checkout_redirect` / `flow_cart_opened`).
- Pixel : doit inclure ces events en `CUSTOM_EVENTS` + flush immédiat (docs `shopify-custom-pixel.js`
  ≥ `2026-10-24.p4`). Si Admin pixel plus vieux → re-coller le fichier.
- Compte : `funnel_events` où `event_name` + `props->>'source'`.

```sql
SELECT event_name, props->>'source' AS source, count(*)
FROM funnel_events
WHERE created_at > now() - interval '7 days'
  AND event_name IN ('flow_checkout_redirect','flow_cart_opened')
GROUP BY 1,2;
```

## G4 / G5 / G8

- **G4** Secondary revenue : upload quotidien (timer). Observer 2–4 sem. vs Simprosys.
  Ads UI peut rester « Awaiting conversions » jusqu’à ~48 h après les 1ers uploads.
- **G5** profit : seulement si cost-complete **parmi matched** ≥ 90 % + action `TEST purchase_profit`.
- **G8** cutover Primary : après ≥ 4 sem. parité. Pas avant.

## Manuel restant

- Politique de confidentialité (first-party funnel) — boutique / legal

## Remboursements → Google Ads (depuis le 2026-12-26)

Chaque jour à 08:45 UTC, `scripts/tracking-upload-refund-adjustments.ts --days=4 --live` signale à Google
les commandes annulées ou remboursées, sur l'action d'achat de production (`6622228228`) : annulation ou
remboursement total = vente retirée, remboursement partiel = valeur corrigée. Jamais de création de vente,
jamais de hausse de valeur. Approuvé par Théo le 2026-12-26.

- Identifiant = id Shopify numérique de la commande (vérifié : c'est celui que la balise du site envoie).
- Montant gardé = argent encaissé moins remboursements, avoir compris. Jamais le total Shopify d'une commande
  modifiée après la vente (échange) : il contient des articles jamais payés sur cette commande.
- Google ne corrige qu'une vente âgée de 24 h à 54 jours. Renvoyer la même correction est accepté mais compté une
  seule fois (vérifié dans les rapports le 2026-12-28). Les corrections y apparaissent en moins de deux jours.
- Remplacer une valeur fausse déjà envoyée : `--supersede=<id>,<id> --live` (datée de maintenant ; avec la date
  d'origine, Google l'ignore).
- Contrôle dans Google Ads : `segments.conversion_adjustment = TRUE` avec `metrics.conversions_value_by_conversion_date`.
- `not_from_ads` dans le résumé = Google n'a pas cette vente (pas venue d'une pub, ou cookies refusés) : normal.
- Une réponse inconnue de Google fait échouer le job (`errors` dans le résumé).
- Arrêt d'urgence : `TRACKING_GOOGLE_ADS_REFUND_ADJUSTMENTS_DISABLED=1` dans le `.env` du VPS.
- Rattrapage : `--days=54 --live` ; répétition sans effet : `--days=54 --validate-only`.

`tracking-upload-secondary` (action « TEST purchase (shadow) ») : Google refuse cette voie depuis le
2026-06-15 (`CUSTOMER_NOT_ALLOWLISTED_FOR_THIS_FEATURE`, il faut l'API Data Manager). Le script compte
maintenant ces refus (`refused`) et sort en erreur au lieu d'écrire « sent ».
