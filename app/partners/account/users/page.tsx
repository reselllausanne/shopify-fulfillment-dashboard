"use client";

import { useState } from "react";
import { Button } from "../../_components/Button";
import { Card, CardHeader } from "../../_components/Card";
import { Dialog } from "../../_components/Dialog";
import { Notice } from "../../_components/Notice";
import { PageHeader } from "../../_components/PageHeader";
import { PageSkeleton } from "../../_components/Skeleton";
import { Chip } from "../../_components/StatusChip";
import { DIVIDE, HAIRLINE, INPUT, LABEL, TEXT, TEXT_FAINT, TEXT_MUTED, cx } from "../../_components/ui";
import { accountApi, type InvitationResult, type UserRow } from "../../_lib/accountApi";
import { errorMessage } from "../../_lib/api";
import { formatDateTime } from "../../_lib/format";
import { usePartnerPortal } from "../../_lib/portal";
import { useApi } from "../../_lib/useApi";

function InviteForm({ onInvited }: { onInvited: (result: InvitationResult) => void }) {
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await accountApi.inviteMember(email, name || undefined);
      setEmail("");
      setName("");
      onInvited(result);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card as="section" aria-labelledby="inviter">
      <CardHeader id="inviter" title="Inviter un membre" />
      <form className="mt-4 space-y-4" onSubmit={submit}>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label htmlFor="invite-email" className={LABEL}>
              Adresse e-mail
            </label>
            <input id="invite-email" type="email" required className={INPUT} value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="invite-name" className={LABEL}>
              Nom <span className={cx("font-normal", TEXT_FAINT)}>(facultatif)</span>
            </label>
            <input id="invite-name" className={INPUT} value={name} onChange={(e) => setName(e.target.value)} maxLength={120} autoComplete="off" />
          </div>
        </div>
        {error ? <Notice tone="error">{error}</Notice> : null}
        <Button type="submit" variant="primary" busy={busy}>
          Envoyer l'invitation
        </Button>
      </form>
    </Card>
  );
}

const STATUS: Record<string, { label: string; tone: "green" | "amber" | "neutral" }> = {
  ACTIVE: { label: "Actif", tone: "green" },
  INVITED: { label: "Invité", tone: "amber" },
  DISABLED: { label: "Désactivé", tone: "neutral" },
};

export default function UsersPage() {
  const { user } = usePartnerPortal();
  const owner = user?.role === "OWNER";
  const list = useApi(() => accountApi.users(), [], owner);
  const [invitation, setInvitation] = useState<InvitationResult | null>(null);
  const [toRemove, setToRemove] = useState<UserRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!user) return <PageSkeleton />;
  if (!owner) {
    return (
      <div className="space-y-6">
        <PageHeader title="Utilisateurs" />
        <Notice tone="warning">Cette rubrique est réservée au propriétaire du compte.</Notice>
      </div>
    );
  }

  const remove = async () => {
    if (!toRemove) return;
    setBusy(true);
    setError(null);
    try {
      await accountApi.removeUser(toRemove.id);
      setToRemove(null);
      list.reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const resend = async (row: UserRow) => {
    setError(null);
    try {
      setInvitation(await accountApi.inviteMember(row.email, row.name ?? undefined));
      list.reload();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader title="Utilisateurs" />

      {invitation ? (
        invitation.delivery.sent ? (
          <Notice tone="success">Invitation envoyée à {invitation.user.email}. Le lien est valable 72 heures.</Notice>
        ) : (
          <Notice tone="warning" title="E-mail non envoyé">
            Transmettez ce lien à {invitation.user.email} (valable 72 heures, usage unique) :
            <div className="mt-1 break-all font-mono text-xs">{invitation.link ?? "Adresse du portail non configurée : contactez l'équipe."}</div>
          </Notice>
        )
      ) : null}
      {error ? <Notice tone="error">{error}</Notice> : null}

      <Card flush as="section" aria-label="Utilisateurs du compte">
        {list.loading && !list.data ? (
          <PageSkeleton />
        ) : list.error ? (
          <div className="p-4">
            <Notice tone="error" action={<Button size="sm" onClick={list.reload}>Réessayer</Button>}>{list.error.message}</Notice>
          </div>
        ) : (
          <ul className={cx("divide-y", DIVIDE)}>
            {(list.data?.users ?? []).map((row) => {
              const status = STATUS[row.status] ?? STATUS.DISABLED;
              return (
                <li key={row.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 sm:px-5">
                  <div className="min-w-0 flex-1">
                    <div className={cx("truncate text-sm font-medium", TEXT)}>{row.name || row.email}</div>
                    <div className={cx("truncate text-xs", TEXT_FAINT)}>
                      {row.name ? `${row.email} · ` : ""}
                      {row.status === "INVITED" && row.inviteExpiresAt
                        ? `Invitation valable jusqu'au ${formatDateTime(row.inviteExpiresAt)}`
                        : row.lastLoginAt
                          ? `Dernière connexion ${formatDateTime(row.lastLoginAt)}`
                          : "Jamais connecté"}
                    </div>
                  </div>
                  <Chip tone={row.accountRole === "OWNER" ? "green" : "neutral"}>{row.accountRole === "OWNER" ? "Propriétaire" : "Membre"}</Chip>
                  <Chip tone={status.tone}>{status.label}</Chip>
                  <div className="flex gap-2">
                    {row.status === "INVITED" ? (
                      <Button size="sm" onClick={() => void resend(row)}>
                        Renvoyer
                      </Button>
                    ) : null}
                    {row.accountRole === "MEMBER" && row.id !== user.id ? (
                      <Button size="sm" onClick={() => setToRemove(row)}>
                        Retirer
                      </Button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      <InviteForm onInvited={(result) => { setInvitation(result); list.reload(); }} />

      <Dialog open={toRemove !== null} onClose={() => setToRemove(null)} title="Retirer cet utilisateur ?">
        <p className={cx("text-sm", TEXT_MUTED)}>{toRemove?.email} n'aura plus accès à l'espace partenaire.</p>
        <div className={cx("mt-5 flex justify-end gap-2 border-t pt-4", HAIRLINE)}>
          <Button onClick={() => setToRemove(null)}>Annuler</Button>
          <Button variant="primary" busy={busy} onClick={() => void remove()}>
            Retirer
          </Button>
        </div>
      </Dialog>
    </div>
  );
}
