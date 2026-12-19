"use client";

import { useState } from "react";
import { Button } from "../../_components/Button";
import { Card, CardHeader } from "../../_components/Card";
import { Notice } from "../../_components/Notice";
import { PageHeader } from "../../_components/PageHeader";
import { TEXT_MUTED, cx } from "../../_components/ui";
import { errorMessage, partnerApi } from "../../_lib/api";

const STEPS = [
  "Vous gardez vos paires chez vous et nous envoyez votre catalogue (fichier ou API).",
  "Nous publions vos références sur nos canaux, au prix que vous fixez.",
  "À chaque commande, vous expédiez vous-même sous 24 h avec l'étiquette que nous fournissons.",
  "Vous facturez les paires vendues ; le suivi des commandes et des envois est dans cet espace.",
];

/** The dropshipping mode is opened on request, to depositors we already work with. */
export default function DropshippingAccessPage() {
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ask = async () => {
    setBusy(true);
    setError(null);
    try {
      await partnerApi.createRequest({ type: "OTHER", message: "Demande d'accès au mode dropshipping (stock conservé chez le partenaire, expédition par ses soins)." });
      setSent(true);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-5">
      <PageHeader title="Mode dropshipping" description="Réservé aux déposants avec qui nous travaillons déjà : il s'ouvre sur demande, après vos premières ventes en dépôt." />
      <Card>
        <CardHeader title="Comment ça fonctionne" />
        <ol className="mt-3 list-decimal space-y-2 pl-5 text-sm">
          {STEPS.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ol>
        <p className={cx("mt-4 text-sm", TEXT_MUTED)}>Pour l&apos;instant, votre espace couvre le dépôt-vente : paires confiées à notre entrepôt, prix, ventes et versements.</p>
      </Card>
      <Card>
        <CardHeader title="Demander l'accès" />
        {sent ? (
          <Notice tone="success">Demande envoyée. Nous revenons vers vous depuis la rubrique « Demandes ».</Notice>
        ) : (
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <Button variant="primary" busy={busy} onClick={() => void ask()}>
              Demander l&apos;accès au dropshipping
            </Button>
            <span className={cx("text-xs", TEXT_MUTED)}>Nous répondons dans votre espace, rubrique Demandes.</span>
          </div>
        )}
        {error ? (
          <div className="mt-3">
            <Notice tone="error">{error}</Notice>
          </div>
        ) : null}
      </Card>
    </div>
  );
}
