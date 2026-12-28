"use client";

import { useState } from "react";
import { Button } from "../_components/Button";
import { Notice } from "../_components/Notice";
import { PublicLink, PublicShell } from "../_components/PublicShell";
import { INPUT, LABEL } from "../_components/ui";
import { publicAuthApi } from "../_lib/accountApi";
import { errorMessage } from "../_lib/api";

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await publicAuthApi.forgot(email);
      setSent(true);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <PublicShell title="Mot de passe oublié" footer={<PublicLink href="/partners/login">Retour à la connexion</PublicLink>}>
      {sent ? (
        <Notice tone="success">Si un compte existe pour cette adresse, un e-mail part dans la minute. Le lien est valable 1 heure. Rien reçu ? Écrivez-nous.</Notice>
      ) : (
        <form className="space-y-4" onSubmit={submit}>
          <div className="space-y-1.5">
            <label htmlFor="email" className={LABEL}>
              Adresse e-mail
            </label>
            <input id="email" type="email" required autoComplete="email" className={INPUT} value={email} onChange={(e) => setEmail(e.target.value)} />
          </div>
          {error ? <Notice tone="error">{error}</Notice> : null}
          <Button type="submit" variant="primary" busy={busy} className="w-full">
            Envoyer le lien
          </Button>
        </form>
      )}
    </PublicShell>
  );
}
