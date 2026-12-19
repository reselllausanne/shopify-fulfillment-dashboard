"use client";

import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { Button } from "../_components/Button";
import { Notice } from "../_components/Notice";
import { PublicLink, PublicShell } from "../_components/PublicShell";
import { HINT, INPUT, LABEL, TEXT_MUTED, cx } from "../_components/ui";
import { publicAuthApi } from "../_lib/accountApi";
import { errorMessage } from "../_lib/api";

/** Sign-up from the link we send: one form, the account is created and opened at once. */
function SignupForm() {
  const params = useSearchParams();
  const code = params.get("code") ?? "";
  const [open, setOpen] = useState<boolean | null>(null);
  const [name, setName] = useState("");
  const [contactName, setContactName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [website, setWebsite] = useState(""); // honeypot
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void publicAuthApi.signupOpen().then(setOpen);
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { redirect } = await publicAuthApi.signup({ name, contactName, email, password, code, website });
      window.location.assign(redirect);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  if (open === false || (open && !code)) {
    return (
      <div className="space-y-4">
        <Notice tone="info">L&apos;inscription se fait avec le lien que nous vous envoyons. Sans lien, faites une demande d&apos;accès : nous revenons vers vous rapidement.</Notice>
        <PublicLink href="/partners/apply">Demander un accès</PublicLink>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      <p className={cx("text-sm", TEXT_MUTED)}>Créez votre espace déposant en une minute. Vous pourrez ensuite annoncer votre premier envoi et fixer vos prix.</p>
      <div>
        <label className={LABEL} htmlFor="s-name">
          Entreprise ou nom d&apos;enseigne
        </label>
        <input id="s-name" className={INPUT} value={name} onChange={(e) => setName(e.target.value)} autoComplete="organization" required maxLength={120} />
        <p className={HINT}>Un code de trois lettres est attribué à partir de ce nom : il figure sur l&apos;étiquette de chacune de vos paires.</p>
      </div>
      <div>
        <label className={LABEL} htmlFor="s-contact">
          Votre nom
        </label>
        <input id="s-contact" className={INPUT} value={contactName} onChange={(e) => setContactName(e.target.value)} autoComplete="name" required maxLength={120} />
      </div>
      <div>
        <label className={LABEL} htmlFor="s-email">
          Adresse e-mail
        </label>
        <input id="s-email" type="email" className={INPUT} value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" required />
      </div>
      <div>
        <label className={LABEL} htmlFor="s-password">
          Mot de passe
        </label>
        <input id="s-password" type="password" className={INPUT} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" required minLength={10} />
        <p className={HINT}>10 caractères au moins.</p>
      </div>
      <div className="hidden" aria-hidden="true">
        <label htmlFor="s-website">Site web</label>
        <input id="s-website" tabIndex={-1} autoComplete="off" value={website} onChange={(e) => setWebsite(e.target.value)} />
      </div>
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Button type="submit" variant="primary" busy={busy} className="w-full">
        Créer mon espace
      </Button>
      <p className={cx("text-xs", TEXT_MUTED)}>En créant votre espace, vous acceptez les conditions du dépôt-vente (commission de 10 %, versement toutes les deux semaines).</p>
    </form>
  );
}

export default function PartnerSignupPage() {
  return (
    <PublicShell title="Devenir déposant" footer={<PublicLink href="/partners/login">Déjà un compte ? Se connecter</PublicLink>}>
      <Suspense fallback={<div className={cx("text-sm", TEXT_MUTED)}>Chargement…</div>}>
        <SignupForm />
      </Suspense>
    </PublicShell>
  );
}
