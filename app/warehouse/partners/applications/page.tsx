"use client";

import Link from "next/link";
import { useState } from "react";
import { whGet, whPost, errorMessage } from "../../_lib/api";
import { fmtDateTime } from "../../_lib/format";
import { useLoad } from "../../_lib/hooks";
import { Btn, Card, Chip, EmptyState, ErrorNote, Field, Loading, Modal, Notice, PageHeader, Tabs, inputCls } from "../../_components/ui";
import { CATEGORY_LABELS, VOLUME_LABELS } from "@/lib/partnerAccounts/applicationOptions";
import type { AcceptResult, ApplicationRow } from "@/lib/partnerAccounts/applications";

type Filter = "PENDING" | "ACCEPTED" | "REFUSED";

export default function PartnerApplicationsPage() {
  const [filter, setFilter] = useState<Filter>("PENDING");
  const list = useLoad<{ items: ApplicationRow[] }>(() => whGet("partner-applications", { status: filter }), [filter], { intervalMs: 60_000 });
  const [accepting, setAccepting] = useState<ApplicationRow | null>(null);
  const [refusing, setRefusing] = useState<ApplicationRow | null>(null);
  const [key, setKey] = useState("");
  const [name, setName] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ text: string; link: string | null; partnerId: string | null } | null>(null);

  const openAccept = (a: ApplicationRow) => {
    setKey(a.suggestedKey);
    setName(a.companyName || a.contactName);
    setError(null);
    setAccepting(a);
  };

  const accept = async () => {
    if (!accepting) return;
    setBusy(true);
    setError(null);
    try {
      const res = await whPost<AcceptResult>(`partner-applications/${encodeURIComponent(accepting.id)}`, { action: "accept", key, name });
      setResult(
        res.invitation.delivery.sent
          ? { text: `Partenaire ${res.partner.key} créé avec un accord de dépôt par défaut (10 %, toutes les deux semaines), invitation envoyée à ${res.invitation.user.email}.`, link: null, partnerId: res.partner.id }
          : { text: `Partenaire ${res.partner.key} créé avec un accord de dépôt par défaut. E-mail non envoyé : transmettez ce lien à ${res.invitation.user.email} (72 heures, usage unique).`, link: res.invitation.link, partnerId: res.partner.id }
      );
      setAccepting(null);
      await list.reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const refuse = async () => {
    if (!refusing) return;
    setBusy(true);
    setError(null);
    try {
      await whPost(`partner-applications/${encodeURIComponent(refusing.id)}`, { action: "refuse", note });
      setRefusing(null);
      setNote("");
      await list.reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader title="Candidatures de déposants" />
      <Tabs<Filter>
        tabs={[
          { id: "PENDING", label: "À traiter" },
          { id: "ACCEPTED", label: "Acceptées" },
          { id: "REFUSED", label: "Refusées" },
        ]}
        value={filter}
        onChange={setFilter}
      />
      <ErrorNote error={list.error} onRetry={() => void list.reload()} />
      {result ? (
        <Notice tone={result.link ? "amber" : "green"}>
          {result.text}
          {result.link ? <div className="mt-1 break-all font-mono text-xs">{result.link}</div> : null}
          {result.partnerId ? (
            <div className="mt-1">
              <Link href={`/warehouse/partners/${encodeURIComponent(result.partnerId)}`} className="underline">
                Ajuster l'accord de dépôt (commission, versements)
              </Link>
            </div>
          ) : null}
        </Notice>
      ) : null}

      {!list.data ? (
        list.loading ? <Loading /> : null
      ) : list.data.items.length === 0 ? (
        <Card>
          <EmptyState title="Aucune candidature" />
        </Card>
      ) : (
        list.data.items.map((a) => (
          <Card
            key={a.id}
            title={
              <span className="flex flex-wrap items-center gap-2">
                {a.companyName || a.contactName}
                <Chip>{a.kind === "COMPANY" ? "Entreprise" : "Particulier"}</Chip>
              </span>
            }
            subtitle={fmtDateTime(a.createdAt)}
            actions={
              a.status === "PENDING" ? (
                <>
                  <Btn size="sm" variant="primary" onClick={() => openAccept(a)}>
                    Accepter
                  </Btn>
                  <Btn
                    size="sm"
                    onClick={() => {
                      setNote("");
                      setError(null);
                      setRefusing(a);
                    }}
                  >
                    Refuser
                  </Btn>
                </>
              ) : (
                <Chip tone={a.status === "ACCEPTED" ? "green" : "slate"}>{a.status === "ACCEPTED" ? "Acceptée" : "Refusée"}</Chip>
              )
            }
          >
            <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
              <div>
                <dt className="inline text-slate-500">Contact : </dt>
                <dd className="inline">{a.contactName}</dd>
              </div>
              <div>
                <dt className="inline text-slate-500">E-mail : </dt>
                <dd className="inline">{a.email}</dd>
              </div>
              <div>
                <dt className="inline text-slate-500">Téléphone : </dt>
                <dd className="inline">{a.phone}</dd>
              </div>
              <div>
                <dt className="inline text-slate-500">Volume : </dt>
                <dd className="inline">{VOLUME_LABELS[a.expectedVolume as keyof typeof VOLUME_LABELS] ?? a.expectedVolume}</dd>
              </div>
            </dl>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {a.categories.map((c) => (
                <Chip key={c}>{CATEGORY_LABELS[c as keyof typeof CATEGORY_LABELS] ?? c}</Chip>
              ))}
            </div>
            {a.note ? <p className="mt-2 text-sm text-slate-600 dark:text-slate-300">{a.note}</p> : null}
            {a.status !== "PENDING" ? (
              <p className="mt-2 text-xs text-slate-500">
                Traitée {a.decidedAt ? fmtDateTime(a.decidedAt) : ""}
                {a.decidedBy ? ` par ${a.decidedBy}` : ""}
                {a.decisionNote ? ` : ${a.decisionNote}` : ""}
              </p>
            ) : null}
          </Card>
        ))
      )}

      <Modal
        open={accepting !== null}
        onClose={() => setAccepting(null)}
        title="Accepter la candidature"
        footer={
          <>
            <Btn onClick={() => setAccepting(null)}>Annuler</Btn>
            <Btn variant="primary" busy={busy} disabled={!key.trim() || !name.trim()} onClick={() => void accept()}>
              Créer le partenaire et inviter
            </Btn>
          </>
        }
      >
        <div className="space-y-3">
          <Field label="Clé (majuscules)" hint="Refusée si elle existe déjà, quelle que soit la casse.">
            <input className={inputCls + " font-mono uppercase"} value={key} onChange={(e) => setKey(e.target.value.toUpperCase())} maxLength={20} />
          </Field>
          <Field label="Nom du partenaire">
            <input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} maxLength={120} />
          </Field>
          <p className="text-sm text-slate-500">Invitation envoyée à {accepting?.email} (propriétaire).</p>
          <ErrorNote error={error ? new Error(error) : null} />
        </div>
      </Modal>

      <Modal
        open={refusing !== null}
        onClose={() => setRefusing(null)}
        title="Refuser la candidature"
        footer={
          <>
            <Btn onClick={() => setRefusing(null)}>Annuler</Btn>
            <Btn variant="danger" busy={busy} onClick={() => void refuse()}>
              Refuser
            </Btn>
          </>
        }
      >
        <div className="space-y-3">
          <Field label="Note interne (facultatif)">
            <textarea className={inputCls + " py-2"} rows={3} value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
          </Field>
          <p className="text-sm text-slate-500">Aucun e-mail ne part : la personne n&apos;est pas prévenue par l&apos;application.</p>
          <ErrorNote error={error ? new Error(error) : null} />
        </div>
      </Modal>
    </div>
  );
}
