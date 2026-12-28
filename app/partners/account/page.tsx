"use client";

import { useEffect, useState } from "react";
import { Button, ButtonLink } from "../_components/Button";
import { Card, CardHeader } from "../_components/Card";
import { EmptyState } from "../_components/EmptyState";
import { UserIcon } from "../_components/icons";
import { Notice } from "../_components/Notice";
import { PageHeader } from "../_components/PageHeader";
import { PageSkeleton } from "../_components/Skeleton";
import { Chip } from "../_components/StatusChip";
import { FOCUS, HINT, INPUT, LABEL, TEXT, cx } from "../_components/ui";
import { accountApi, type Profile } from "../_lib/accountApi";
import { errorMessage } from "../_lib/api";
import { formatDateTime } from "../_lib/format";
import { usePartnerPortal } from "../_lib/portal";
import { useApi } from "../_lib/useApi";

function ProfileCard({ profile, onSaved }: { profile: Profile; onSaved: (p: Profile) => void }) {
  const [name, setName] = useState(profile.name ?? "");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "success" | "error"; text: string } | null>(null);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      onSaved(await accountApi.updateProfile({ name }));
      setMessage({ tone: "success", text: "Profil enregistré." });
    } catch (err) {
      setMessage({ tone: "error", text: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card as="section" aria-labelledby="profil">
      <CardHeader id="profil" title="Profil" action={<Chip tone={profile.accountRole === "OWNER" ? "green" : "neutral"}>{profile.accountRole === "OWNER" ? "Propriétaire" : "Membre"}</Chip>} />
      <form className="mt-4 space-y-4" onSubmit={save}>
        <div className="space-y-1.5">
          <label htmlFor="email" className={LABEL}>
            Adresse e-mail
          </label>
          <input id="email" className={INPUT} value={profile.email} disabled readOnly />
        </div>
        <div className="space-y-1.5">
          <label htmlFor="name" className={LABEL}>
            Nom
          </label>
          <input id="name" className={INPUT} value={name} onChange={(e) => setName(e.target.value)} maxLength={120} autoComplete="name" />
        </div>
        {profile.lastLoginAt ? <p className={HINT}>Dernière connexion : {formatDateTime(profile.lastLoginAt)}</p> : null}
        {message ? <Notice tone={message.tone}>{message.text}</Notice> : null}
        <Button type="submit" variant="primary" busy={busy}>
          Enregistrer
        </Button>
      </form>
    </Card>
  );
}

function PasswordCard() {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "success" | "error"; text: string } | null>(null);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (next !== confirm) {
      setMessage({ tone: "error", text: "Les deux mots de passe ne sont pas identiques." });
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      await accountApi.changePassword(current, next);
      setCurrent("");
      setNext("");
      setConfirm("");
      setMessage({ tone: "success", text: "Mot de passe modifié. Vos autres sessions sont fermées." });
    } catch (err) {
      setMessage({ tone: "error", text: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card as="section" aria-labelledby="motdepasse">
      <CardHeader id="motdepasse" title="Mot de passe" />
      <form className="mt-4 space-y-4" onSubmit={save}>
        <div className="space-y-1.5">
          <label htmlFor="current" className={LABEL}>
            Mot de passe actuel
          </label>
          <input id="current" type="password" required autoComplete="current-password" className={INPUT} value={current} onChange={(e) => setCurrent(e.target.value)} />
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label htmlFor="next" className={LABEL}>
              Nouveau mot de passe
            </label>
            <input id="next" type="password" required minLength={10} autoComplete="new-password" className={INPUT} value={next} onChange={(e) => setNext(e.target.value)} />
            <p className={HINT}>10 caractères minimum.</p>
          </div>
          <div className="space-y-1.5">
            <label htmlFor="confirm" className={LABEL}>
              Confirmer
            </label>
            <input id="confirm" type="password" required autoComplete="new-password" className={INPUT} value={confirm} onChange={(e) => setConfirm(e.target.value)} />
          </div>
        </div>
        {message ? <Notice tone={message.tone}>{message.text}</Notice> : null}
        <Button type="submit" variant="primary" busy={busy}>
          Changer le mot de passe
        </Button>
      </form>
    </Card>
  );
}

function Preference({ id, label, checked, disabled, onChange }: { id: string; label: string; checked: boolean; disabled: boolean; onChange: (v: boolean) => void }) {
  return (
    <label htmlFor={id} className={cx("flex items-center justify-between gap-4 py-2 text-sm", TEXT)}>
      <span>{label}</span>
      <input id={id} type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} className={cx("h-4 w-4 accent-[#02C73A]", FOCUS)} />
    </label>
  );
}

function NotificationsCard({ profile, onSaved }: { profile: Profile; onSaved: (p: Profile) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const set = async (patch: { notifyOnSale?: boolean; notifyOnPayout?: boolean }) => {
    setBusy(true);
    setError(null);
    try {
      onSaved(await accountApi.updateProfile(patch));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card as="section" aria-labelledby="notifications">
      <CardHeader id="notifications" title="Notifications par e-mail" />
      <div className="mt-2 divide-y divide-[#EEF0EE] dark:divide-slate-800">
        <Preference id="notify-sale" label="À chaque vente" checked={profile.notifyOnSale} disabled={busy} onChange={(v) => void set({ notifyOnSale: v })} />
        <Preference id="notify-payout" label="À chaque versement" checked={profile.notifyOnPayout} disabled={busy} onChange={(v) => void set({ notifyOnPayout: v })} />
      </div>
      {error ? <Notice tone="error" className="mt-3">{error}</Notice> : null}
    </Card>
  );
}

export default function AccountPage() {
  const { user, partnerLoading } = usePartnerPortal();
  const profile = useApi(() => accountApi.profile(), [], Boolean(user));
  const [local, setLocal] = useState<Profile | null>(null);
  useEffect(() => {
    if (profile.data) setLocal(profile.data);
  }, [profile.data]);

  if (!user) {
    if (partnerLoading) return <PageSkeleton />;
    return (
      <div className="space-y-6">
        <PageHeader title="Mon compte" />
        <Card>
          <EmptyState icon={<UserIcon size={22} />} title="Aucun compte personnel">
            Vous êtes connecté avec la clé partenaire. Un compte avec adresse e-mail est créé sur invitation.
          </EmptyState>
        </Card>
      </div>
    );
  }
  if (profile.error) return <Notice tone="error" action={<Button size="sm" onClick={profile.reload}>Réessayer</Button>}>{profile.error.message}</Notice>;
  if (!local) return <PageSkeleton />;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Mon compte"
        actions={
          <>
            <ButtonLink href="/partners/account/terms" variant="secondary">
              Conditions de dépôt
            </ButtonLink>
            {local.accountRole === "OWNER" ? (
              <ButtonLink href="/partners/account/users" variant="secondary">
                Utilisateurs
              </ButtonLink>
            ) : null}
          </>
        }
      />
      <ProfileCard profile={local} onSaved={setLocal} />
      <PasswordCard />
      <NotificationsCard profile={local} onSaved={setLocal} />
    </div>
  );
}
