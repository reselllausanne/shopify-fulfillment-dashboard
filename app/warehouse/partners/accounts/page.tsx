"use client";

import { useEffect, useState } from "react";
import { whGet, whPost, errorMessage } from "../../_lib/api";
import { fmtDateTime } from "../../_lib/format";
import { useLoad } from "../../_lib/hooks";
import { Btn, Card, Chip, EmptyState, ErrorNote, Field, Loading, Modal, Notice, PageHeader, Td, Th, inputCls, rowCls, tableCls, theadCls } from "../../_components/ui";
import type { StaffPartnerRow } from "@/lib/partnerAccounts/staff";
import type { InvitationResult } from "@/lib/partnerAccounts/invitations";
import type { UserRow } from "@/lib/partnerAccounts/members";

type Link = { email: string; link: string | null };
type KeyCheck = { key: string; available: boolean; existing: string[] };
type UserAction = "disable" | "enable" | "unlock" | "remove";

const STATUS: Record<string, { label: string; tone: "green" | "amber" | "slate" }> = {
  ACTIVE: { label: "Actif", tone: "green" },
  INVITED: { label: "Invité", tone: "amber" },
  DISABLED: { label: "Désactivé", tone: "slate" },
};

function LinkNotice({ result, onClose }: { result: Link; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <Notice tone="amber">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          E-mail non envoyé (aucun serveur d'e-mail configuré). Transmettez ce lien à {result.email} (72 heures, usage unique) :
          <div className="mt-1 break-all font-mono text-xs">{result.link ?? "Adresse publique du portail non configurée (PARTNER_PORTAL_BASE_URL)."}</div>
        </div>
        <div className="flex gap-2">
          {result.link ? (
            <Btn
              size="sm"
              onClick={() => {
                void navigator.clipboard?.writeText(result.link ?? "").then(() => setCopied(true));
              }}
            >
              {copied ? "Copié" : "Copier"}
            </Btn>
          ) : null}
          <Btn size="sm" variant="ghost" onClick={onClose}>
            Fermer
          </Btn>
        </div>
      </div>
    </Notice>
  );
}

function NewPartnerModal({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: (result: Link | null, partnerName: string) => void }) {
  const [key, setKey] = useState("");
  const [name, setName] = useState("");
  const [ownerEmail, setOwnerEmail] = useState("");
  const [ownerName, setOwnerName] = useState("");
  const [check, setCheck] = useState<KeyCheck | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Key availability, in every casing, once the person stops typing.
  useEffect(() => {
    setCheck(null);
    setCheckError(null);
    if (key.trim().length < 2) return;
    const id = window.setTimeout(() => {
      whGet<KeyCheck>("partner-accounts/check-key", { key }, { silent: true })
        .then(setCheck)
        .catch((err) => setCheckError(errorMessage(err)));
    }, 350);
    return () => window.clearTimeout(id);
  }, [key]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await whPost<{ partner: { name: string }; invitation: InvitationResult }>("partner-accounts", { key, name, ownerEmail, ownerName });
      onDone(res.invitation.delivery.sent ? null : { email: res.invitation.user.email, link: res.invitation.link }, res.partner.name);
      setKey("");
      setName("");
      setOwnerEmail("");
      setOwnerName("");
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Nouveau partenaire"
      footer={
        <>
          <Btn onClick={onClose}>Annuler</Btn>
          <Btn variant="primary" busy={busy} disabled={!name.trim() || !ownerEmail.trim() || !check?.available} onClick={() => void submit()}>
            Créer et inviter
          </Btn>
        </>
      }
    >
      <div className="space-y-3">
        <Field
          label="Clé (majuscules)"
          hint={
            check
              ? check.available
                ? `${check.key} est disponible.`
                : `${check.key} existe déjà (${check.existing.join(", ")}).`
              : checkError
                ? checkError
                : "2 à 20 caractères : lettres, chiffres, tiret."
          }
        >
          <input className={inputCls + " font-mono uppercase"} value={key} onChange={(e) => setKey(e.target.value.toUpperCase())} maxLength={20} autoComplete="off" />
        </Field>
        <Field label="Nom du partenaire">
          <input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} maxLength={120} />
        </Field>
        <Field label="E-mail du propriétaire">
          <input className={inputCls} type="email" value={ownerEmail} onChange={(e) => setOwnerEmail(e.target.value)} autoComplete="off" />
        </Field>
        <Field label="Nom du propriétaire (facultatif)">
          <input className={inputCls} value={ownerName} onChange={(e) => setOwnerName(e.target.value)} maxLength={120} />
        </Field>
        <ErrorNote error={error} />
      </div>
    </Modal>
  );
}

function InviteModal({ partner, onClose, onDone }: { partner: StaffPartnerRow | null; onClose: () => void; onDone: (result: Link | null) => void }) {
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<"OWNER" | "MEMBER">("MEMBER");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (!partner) return;
    setBusy(true);
    setError(null);
    try {
      const res = await whPost<InvitationResult>(`partner-accounts/${encodeURIComponent(partner.id)}/users`, { email, name, role });
      onDone(res.delivery.sent ? null : { email: res.user.email, link: res.link });
      setEmail("");
      setName("");
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={partner !== null}
      onClose={onClose}
      title={`Inviter chez ${partner?.name ?? ""}`}
      footer={
        <>
          <Btn onClick={onClose}>Annuler</Btn>
          <Btn variant="primary" busy={busy} disabled={!email.trim()} onClick={() => void submit()}>
            Envoyer l'invitation
          </Btn>
        </>
      }
    >
      <div className="space-y-3">
        <Field label="Adresse e-mail">
          <input className={inputCls} type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" />
        </Field>
        <Field label="Nom (facultatif)">
          <input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} maxLength={120} />
        </Field>
        <Field label="Rôle">
          <select className={inputCls} value={role} onChange={(e) => setRole(e.target.value === "OWNER" ? "OWNER" : "MEMBER")}>
            <option value="MEMBER">Membre</option>
            <option value="OWNER">Propriétaire</option>
          </select>
        </Field>
        <ErrorNote error={error} />
      </div>
    </Modal>
  );
}

export default function PartnerAccountsPage() {
  const list = useLoad<{ partners: StaffPartnerRow[] }>(() => whGet("partner-accounts"), [], { intervalMs: 60_000 });
  const [creating, setCreating] = useState(false);
  const [inviting, setInviting] = useState<StaffPartnerRow | null>(null);
  const [toRemove, setToRemove] = useState<{ partner: StaffPartnerRow; user: UserRow } | null>(null);
  const [link, setLink] = useState<Link | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const act = async (partner: StaffPartnerRow, user: UserRow, action: UserAction) => {
    setBusy(true);
    setError(null);
    try {
      await whPost(`partner-accounts/${encodeURIComponent(partner.id)}/users/${encodeURIComponent(user.id)}`, { action });
      setToRemove(null);
      await list.reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const togglePartner = async (partner: StaffPartnerRow) => {
    const next = !partner.active;
    const question = next
      ? `Réactiver le partenaire ${partner.key} ? Ses utilisateurs pourront se reconnecter et ses paires être proposées à nouveau.`
      : `Désactiver le partenaire ${partner.key} ? Ses utilisateurs ne pourront plus se connecter et ses paires ne seront plus proposées. Rien n'est supprimé.`;
    if (!window.confirm(question)) return;
    setBusy(true);
    setError(null);
    try {
      await whPost("partner-accounts", { action: "setPartnerActive", partnerId: partner.id, active: next });
      setNotice(next ? `Partenaire ${partner.key} réactivé.` : `Partenaire ${partner.key} désactivé.`);
      await list.reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const resend = async (partner: StaffPartnerRow, user: UserRow) => {
    setError(null);
    try {
      const res = await whPost<InvitationResult>(`partner-accounts/${encodeURIComponent(partner.id)}/users`, { email: user.email, name: user.name, role: user.accountRole });
      setLink(res.delivery.sent ? null : { email: res.user.email, link: res.link });
      setNotice(res.delivery.sent ? `Invitation renvoyée à ${res.user.email}.` : null);
      await list.reload();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader
        title="Comptes partenaires"
        actions={
          <Btn variant="primary" onClick={() => setCreating(true)}>
            Nouveau partenaire
          </Btn>
        }
      />
      <ErrorNote error={list.error} onRetry={() => void list.reload()} />
      {error ? <ErrorNote error={new Error(error)} /> : null}
      {notice ? <Notice tone="green">{notice}</Notice> : null}
      {link ? <LinkNotice result={link} onClose={() => setLink(null)} /> : null}

      {!list.data ? (
        list.loading ? <Loading /> : null
      ) : list.data.partners.length === 0 ? (
        <Card>
          <EmptyState title="Aucun partenaire" />
        </Card>
      ) : (
        list.data.partners.map((p) => (
          <Card
            key={p.id}
            flush
            title={
              <span className="flex flex-wrap items-center gap-2">
                {p.name}
                <span className="rounded bg-slate-100 px-1.5 font-mono text-xs text-slate-600 dark:bg-slate-800 dark:text-slate-300">{p.key}</span>
                {!p.active ? <Chip>Inactif</Chip> : null}
              </span>
            }
            actions={
              <div className="flex flex-wrap gap-1.5">
                <Btn size="sm" onClick={() => setInviting(p)}>
                  Inviter
                </Btn>
                <Btn size="sm" variant="ghost" busy={busy} onClick={() => void togglePartner(p)}>
                  {p.active ? "Désactiver le partenaire" : "Réactiver"}
                </Btn>
              </div>
            }
          >
            {p.users.length === 0 ? (
              <div className="px-4 py-3 text-sm text-slate-500 dark:text-slate-400">Aucun utilisateur.</div>
            ) : (
              <div className="overflow-x-auto">
                <table className={tableCls}>
                  <thead className={theadCls}>
                    <tr>
                      <Th>Utilisateur</Th>
                      <Th>Rôle</Th>
                      <Th>Statut</Th>
                      <Th>Dernière connexion</Th>
                      <Th />
                    </tr>
                  </thead>
                  <tbody>
                    {p.users.map((u) => {
                      const status = STATUS[u.status] ?? STATUS.DISABLED;
                      return (
                        <tr key={u.id} className={rowCls}>
                          <Td>
                            <div className="font-medium text-slate-900 dark:text-slate-100">{u.name || u.email}</div>
                            {u.name ? <div className="text-xs text-slate-500">{u.email}</div> : null}
                          </Td>
                          <Td>
                            <Chip tone={u.accountRole === "OWNER" ? "green" : "slate"}>{u.accountRole === "OWNER" ? "Propriétaire" : "Membre"}</Chip>
                          </Td>
                          <Td>
                            <Chip tone={status.tone}>{status.label}</Chip>
                            {u.status === "INVITED" && u.inviteExpiresAt ? <div className="mt-1 text-xs text-slate-500">jusqu'au {fmtDateTime(u.inviteExpiresAt)}</div> : null}
                          </Td>
                          <Td>{u.lastLoginAt ? fmtDateTime(u.lastLoginAt) : "—"}</Td>
                          <Td className="text-right">
                            <div className="flex flex-wrap justify-end gap-1.5">
                              {u.status === "INVITED" ? (
                                <Btn size="sm" onClick={() => void resend(p, u)}>
                                  Renvoyer
                                </Btn>
                              ) : null}
                              {u.status === "ACTIVE" ? (
                                <>
                                  <Btn size="sm" onClick={() => void act(p, u, "unlock")}>
                                    Déverrouiller
                                  </Btn>
                                  <Btn size="sm" onClick={() => void act(p, u, "disable")}>
                                    Désactiver
                                  </Btn>
                                </>
                              ) : null}
                              {u.status === "DISABLED" ? (
                                <Btn size="sm" onClick={() => void act(p, u, "enable")}>
                                  Réactiver
                                </Btn>
                              ) : null}
                              <Btn size="sm" variant="ghost" onClick={() => setToRemove({ partner: p, user: u })}>
                                Retirer
                              </Btn>
                            </div>
                          </Td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        ))
      )}

      <NewPartnerModal
        open={creating}
        onClose={() => setCreating(false)}
        onDone={(res, partnerName) => {
          setLink(res);
          setNotice(res ? null : `Partenaire ${partnerName} créé, invitation envoyée.`);
          void list.reload();
        }}
      />
      <InviteModal
        partner={inviting}
        onClose={() => setInviting(null)}
        onDone={(res) => {
          setLink(res);
          setNotice(res ? null : "Invitation envoyée.");
          void list.reload();
        }}
      />
      <Modal
        open={toRemove !== null}
        onClose={() => setToRemove(null)}
        title="Retirer cet utilisateur ?"
        tone="red"
        footer={
          <>
            <Btn onClick={() => setToRemove(null)}>Annuler</Btn>
            <Btn variant="danger" busy={busy} onClick={() => toRemove && void act(toRemove.partner, toRemove.user, "remove")}>
              Retirer
            </Btn>
          </>
        }
      >
        <p className="text-sm text-slate-600 dark:text-slate-300">{toRemove?.user.email} perd l'accès à l'espace de {toRemove?.partner.name}.</p>
      </Modal>
    </div>
  );
}
