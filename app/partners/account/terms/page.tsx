"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "../../_components/Button";
import { Card, CardHeader } from "../../_components/Card";
import { Notice } from "../../_components/Notice";
import { PageHeader } from "../../_components/PageHeader";
import { PageSkeleton } from "../../_components/Skeleton";
import { DIVIDE, FOCUS, HAIRLINE, TEXT, TEXT_FAINT, TEXT_MUTED, cx } from "../../_components/ui";
import { accountApi, type AgreementSummary } from "../../_lib/accountApi";
import { errorMessage } from "../../_lib/api";
import { formatDate, formatMoney } from "../../_lib/format";
import { usePartnerPortal } from "../../_lib/portal";
import { useApi } from "../../_lib/useApi";

const BASIS: Record<string, string> = {
  PUBLIC_PRICE: "Prix public",
  SELLER_NET: "Net vendeur",
  UNCONFIRMED: "À confirmer",
};

const FREQUENCY: Record<string, string> = { WEEKLY: "Chaque semaine", BIWEEKLY: "Toutes les deux semaines", MONTHLY: "Chaque mois" };

const percent = (rate: string | null): string | null => (rate === null ? null : `${(Number(rate) * 100).toLocaleString("fr-CH", { maximumFractionDigits: 2 })} %`);

function rowsOf(a: AgreementSummary): [string, string][] {
  const rows: [string, string][] = [
    ["Version", String(a.version)],
    ["Vente", a.saleAllowed ? "Autorisée" : "Stockage seul"],
  ];
  if (a.channels.length > 0) rows.push(["Canaux", a.channels.join(", ")]);
  rows.push(["Prix", a.pricingMode === "STOCKX_BUYNOW_FACTOR" ? `StockX × ${a.pricingFactor ?? "?"}` : "Saisis par vous"]);
  rows.push(["Le prix s'entend", BASIS[a.pricingBasisIs] ?? a.pricingBasisIs]);
  // No commission in the agreement = the default of 10 % applies (the same rule as the settlement).
  rows.push(["Commission", percent(a.commissionRate) ?? "10 % (défaut)"]);
  const fee = formatMoney(a.fixedFee, a.currency);
  if (fee && Number(a.fixedFee) > 0) rows.push(["Frais fixes", fee]);
  if (a.handlingFeeRappen > 0) rows.push(["Frais de manutention par paire vendue", formatMoney(String(a.handlingFeeRappen / 100), a.currency) ?? ""]);
  rows.push(["Versements", FREQUENCY[a.payoutFrequency] ?? a.payoutFrequency]);
  rows.push(["Délai de retour avant versement", `${a.returnWindowDays} jours`]);
  rows.push(["Minimum par versement", formatMoney(String(a.minPayoutRappen / 100), a.currency) ?? ""]);
  const from = formatDate(a.validFrom);
  if (from) rows.push(["Valable dès le", from]);
  const to = formatDate(a.validTo);
  if (to) rows.push(["Valable jusqu'au", to]);
  return rows;
}

export default function TermsPage() {
  const router = useRouter();
  const { refreshSummary } = usePartnerPortal();
  const terms = useApi(() => accountApi.terms(), []);
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const logout = async () => {
    await fetch("/api/partners/auth/logout", { method: "POST" });
    router.push("/partners/login");
    router.refresh();
  };

  const accept = async () => {
    if (!terms.data?.agreement) return;
    setBusy(true);
    setError(null);
    try {
      await accountApi.acceptTerms(terms.data.agreement.id);
      refreshSummary();
      router.push("/partners/dashboard");
    } catch (err) {
      setError(errorMessage(err));
      terms.reload();
    } finally {
      setBusy(false);
    }
  };

  if (terms.error) return <Notice tone="error">{terms.error.message}</Notice>;
  if (!terms.data) return <PageSkeleton />;
  const { agreement, pending, canAccept } = terms.data;

  return (
    <div className="space-y-6">
      <PageHeader title="Conditions de dépôt" actions={pending ? <Button onClick={() => void logout()}>Se déconnecter</Button> : null} />
      {!agreement ? (
        <Notice tone="info">Aucun accord de dépôt actif.</Notice>
      ) : (
        <Card as="section" aria-labelledby="accord">
          <CardHeader id="accord" title={`Accord de dépôt, version ${agreement.version}`} />
          <dl className={cx("mt-3 divide-y text-sm", DIVIDE)}>
            {rowsOf(agreement).map(([label, value]) => (
              <div key={label} className="flex justify-between gap-4 py-2">
                <dt className={TEXT_MUTED}>{label}</dt>
                <dd className={cx("text-right font-medium", TEXT)}>{value}</dd>
              </div>
            ))}
          </dl>
          {agreement.notes ? <p className={cx("mt-3 border-t pt-3 text-sm", HAIRLINE, TEXT_MUTED)}>{agreement.notes}</p> : null}
        </Card>
      )}

      {agreement && pending ? (
        canAccept ? (
          <div className="space-y-4">
            <label className={cx("flex items-start gap-2.5 text-sm", TEXT)}>
              <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} className={cx("mt-0.5 h-4 w-4 accent-[#02C73A]", FOCUS)} />
              J'ai lu l'accord de dépôt et je l'accepte au nom de mon entreprise.
            </label>
            {error ? <Notice tone="error">{error}</Notice> : null}
            <Button variant="primary" disabled={!agreed} busy={busy} onClick={() => void accept()}>
              Accepter et continuer
            </Button>
          </div>
        ) : (
          <Notice tone="warning">Le propriétaire du compte doit accepter ces conditions avant que vous puissiez utiliser l'espace partenaire.</Notice>
        )
      ) : agreement ? (
        <p className={cx("text-sm", TEXT_FAINT)}>Accord accepté{terms.data.acceptedAt ? ` le ${formatDate(terms.data.acceptedAt)}` : ""}.</p>
      ) : null}
    </div>
  );
}
