"use client";

import { useState } from "react";
import { Button } from "../_components/Button";
import { Card, CardHeader } from "../_components/Card";
import { EmptyState } from "../_components/EmptyState";
import { WalletIcon } from "../_components/icons";
import { KpiTile } from "../_components/KpiTile";
import { Notice } from "../_components/Notice";
import { PageHeader } from "../_components/PageHeader";
import { Chip } from "../_components/StatusChip";
import { StockModuleGate } from "../_components/StockModuleGate";
import { Tabs } from "../_components/Tabs";
import { HAIRLINE, INPUT, LABEL, LINK, TABLE_HEAD, TEXT_FAINT, TEXT_MUTED, cx } from "../_components/ui";
import { PartnerApiError, errorMessage } from "../_lib/api";
import { formatDate } from "../_lib/format";
import { formatRappen, payoutsApi, type PartnerSaleLine, type ProfileForm, type ProfileView } from "../_lib/payoutsApi";
import { useApi } from "../_lib/useApi";
import { BalanceTab, PAGE, Pager, SalesTab, Th, tdCls } from "../_components/PayoutPanels";

type TabId = "balance" | "statements" | "sales" | "bank";

const STATEMENT_STATUS: Record<string, { label: string; tone: "blue" | "amber" | "green" | "neutral" }> = {
  APPROVED: { label: "Approuvé", tone: "blue" },
  SENT: { label: "Envoyé à la banque", tone: "amber" },
  PAID: { label: "Payé", tone: "green" },
};

const PROFILE_STATUS: Record<string, { label: string; tone: "green" | "amber" | "red" | "neutral" }> = {
  NONE: { label: "Non renseignées", tone: "red" },
  UNVERIFIED: { label: "En cours de validation", tone: "amber" },
  VERIFIED: { label: "Validées", tone: "green" },
  CHANGE_ON_HOLD: { label: "Changement en attente (48 h)", tone: "amber" },
  CHANGE_TO_VALIDATE: { label: "Changement en cours de validation", tone: "amber" },
};

function StatementsTab() {
  const [offset, setOffset] = useState(0);
  const list = useApi(() => payoutsApi.statements(PAGE, offset), [offset]);
  const items = list.data?.items ?? [];
  return (
    <Card flush>
      {list.error ? (
        <div className="p-4">
          <Notice tone="error">{errorMessage(list.error)}</Notice>
        </div>
      ) : !list.data ? (
        <p className={cx("p-4 text-sm", TEXT_MUTED)}>Chargement…</p>
      ) : items.length === 0 ? (
        <EmptyState icon={<WalletIcon size={22} />} title="Aucun relevé pour l'instant" />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse">
            <thead>
              <tr>
                <Th>Relevé</Th>
                <Th>Date</Th>
                <Th>Statut</Th>
                <Th right>Montant</Th>
                <Th />
              </tr>
            </thead>
            <tbody>
              {items.map((s) => {
                const st = STATEMENT_STATUS[s.status] ?? { label: s.status, tone: "neutral" as const };
                return (
                  <tr key={s.id} className={cx("border-b last:border-0", HAIRLINE)}>
                    <td className={cx(tdCls, "font-mono text-xs")}>{s.statementNumber}</td>
                    <td className={tdCls}>{formatDate(s.createdAt)}</td>
                    <td className={tdCls}>
                      <Chip tone={st.tone}>{st.label}</Chip>
                    </td>
                    <td className={cx(tdCls, "text-right font-medium tabular-nums")}>{formatRappen(s.amountRappen)}</td>
                    <td className={cx(tdCls, "whitespace-nowrap text-right")}>
                      <a className={LINK} href={payoutsApi.statementHtmlUrl(s.id)} target="_blank" rel="noreferrer">
                        Voir
                      </a>
                      <span className="mx-2" aria-hidden>
                        ·
                      </span>
                      <a className={LINK} href={payoutsApi.statementCsvUrl(s.id)}>
                        CSV
                      </a>
                      <span className="mx-2" aria-hidden>
                        ·
                      </span>
                      <a className={LINK} href={payoutsApi.statementInvoiceUrl(s.id)} target="_blank" rel="noreferrer" title="Votre facture pour ce versement, à nous envoyer (imprimer en PDF)">
                        Facture
                      </a>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <Pager total={list.data?.total ?? 0} offset={offset} size={PAGE} onChange={setOffset} />
    </Card>
  );
}

const EMPTY_FORM: ProfileForm = { accountHolder: "", iban: "", bic: "", addressLine1: "", addressLine2: "", postalCode: "", city: "", country: "CH", vatNumber: "" };

function formFrom(p: ProfileView | null): ProfileForm {
  if (!p || p.status === "NONE") return EMPTY_FORM;
  return {
    accountHolder: p.accountHolder ?? "",
    iban: "",
    bic: p.bic ?? "",
    addressLine1: p.addressLine1 ?? "",
    addressLine2: p.addressLine2 ?? "",
    postalCode: p.postalCode ?? "",
    city: p.city ?? "",
    country: p.country ?? "CH",
    vatNumber: p.vatNumber ?? "",
  };
}

function BankForm({ profile, onSaved }: { profile: ProfileView; onSaved: () => void }) {
  const [form, setForm] = useState<ProfileForm>(() => formFrom(profile));
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [result, setResult] = useState<{ tone: "success" | "error" | "warning"; text: string } | null>(null);
  const set = (k: keyof ProfileForm) => (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const status = PROFILE_STATUS[profile.status] ?? PROFILE_STATUS.NONE;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErrors({});
    setResult(null);
    try {
      const r = await payoutsApi.saveProfile(form);
      setForm((f) => ({ ...f, iban: "" }));
      setResult(
        r.kind === "CHANGE_HELD"
          ? { tone: "warning", text: `Changement enregistré. Par sécurité, les versements sont en pause 48 h, jusqu'au ${formatDate(r.view.holdUntil)}.` }
          : r.kind === "CREATED"
            ? { tone: "success", text: "Coordonnées enregistrées. Nous les validons avant le premier versement." }
            : { tone: "success", text: "Coordonnées enregistrées." }
      );
      onSaved();
    } catch (err) {
      const details = err instanceof PartnerApiError ? (err.details as { errors?: Record<string, string> } | null) : null;
      if (details?.errors) setErrors(details.errors);
      setResult({ tone: "error", text: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  const field = (k: keyof ProfileForm, label: string, opts: { placeholder?: string; autoComplete?: string; mono?: boolean } = {}) => (
    <div>
      <label className={LABEL} htmlFor={`f-${k}`}>
        {label}
      </label>
      <input id={`f-${k}`} className={cx(INPUT, "mt-1", opts.mono && "font-mono")} value={form[k]} onChange={set(k)} placeholder={opts.placeholder} autoComplete={opts.autoComplete ?? "off"} aria-invalid={errors[k] ? true : undefined} />
      {errors[k] ? <p className="mt-1 text-xs text-[#B80000] dark:text-red-300">{errors[k]}</p> : null}
    </div>
  );

  return (
    <Card>
      <CardHeader title="Coordonnées bancaires" action={<Chip tone={status.tone}>{status.label}</Chip>} />
      {profile.ibanMasked ? (
        <p className={cx("mt-2 text-sm", TEXT_MUTED)}>
          IBAN actuel : <span className="font-mono">{profile.ibanMasked}</span>
          {profile.pendingIbanMasked ? (
            <>
              {" "}
              · demandé : <span className="font-mono">{profile.pendingIbanMasked}</span>
            </>
          ) : null}
        </p>
      ) : null}
      {profile.status === "CHANGE_ON_HOLD" ? <Notice tone="warning" className="mt-3">Versements en pause jusqu'au {formatDate(profile.holdUntil)}.</Notice> : null}
      <form onSubmit={submit} className="mt-4 grid gap-4 sm:grid-cols-2">
        {field("accountHolder", "Titulaire du compte", { autoComplete: "name" })}
        {field("iban", profile.ibanMasked ? "Nouvel IBAN (vide : inchangé)" : "IBAN", { placeholder: "CH93 0076 2011 6238 5295 7", mono: true })}
        {field("bic", "BIC (facultatif)", { mono: true })}
        {field("vatNumber", "Numéro de TVA (facultatif)")}
        {field("addressLine1", "Adresse", { autoComplete: "address-line1" })}
        {field("addressLine2", "Complément d'adresse", { autoComplete: "address-line2" })}
        {field("postalCode", "Code postal", { autoComplete: "postal-code" })}
        {field("city", "Localité", { autoComplete: "address-level2" })}
        {field("country", "Pays (code à deux lettres)", { autoComplete: "country" })}
        <div className="flex items-end sm:col-span-2">
          <Button type="submit" variant="primary" busy={busy}>
            Enregistrer
          </Button>
        </div>
      </form>
      {result ? <Notice tone={result.tone} className="mt-4">{result.text}</Notice> : null}
    </Card>
  );
}

function BankTab() {
  const profile = useApi(() => payoutsApi.profile(), []);
  if (profile.error) return <Notice tone="error">{errorMessage(profile.error)}</Notice>;
  if (!profile.data) return <p className={cx("text-sm", TEXT_MUTED)}>Chargement…</p>;
  return <BankForm profile={profile.data} onSaved={profile.reload} />;
}

function SoldeScreen() {
  const [tab, setTab] = useState<TabId>("balance");
  const probe = useApi(() => payoutsApi.enabled(), []);
  return (
    <div className="space-y-5">
      <PageHeader title="Solde et versements" />
      {probe.data === false ? (
        <Card>
          <EmptyState icon={<WalletIcon size={22} />} title="Cette rubrique n'est pas disponible pour votre compte" />
        </Card>
      ) : (
        <>
          <Tabs<TabId>
            label="Solde et versements"
            value={tab}
            onChange={setTab}
            items={[
              { value: "balance", label: "Solde" },
              { value: "statements", label: "Relevés" },
              { value: "sales", label: "Ventes" },
              { value: "bank", label: "Coordonnées bancaires" },
            ]}
          />
          {tab === "balance" ? <BalanceTab /> : null}
          {tab === "statements" ? <StatementsTab /> : null}
          {tab === "sales" ? <SalesTab /> : null}
          {tab === "bank" ? <BankTab /> : null}
        </>
      )}
    </div>
  );
}

export default function SoldePage() {
  return (
    <StockModuleGate>
      <SoldeScreen />
    </StockModuleGate>
  );
}
