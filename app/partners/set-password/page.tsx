"use client";

import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Button, ButtonLink } from "../_components/Button";
import { Notice } from "../_components/Notice";
import { PublicShell } from "../_components/PublicShell";
import { HINT, INPUT, LABEL } from "../_components/ui";
import { publicAuthApi } from "../_lib/accountApi";
import { errorMessage } from "../_lib/api";

type Preview = { kind: "INVITE" | "RESET"; email: string; partnerName: string };

function SetPasswordForm() {
  const token = useSearchParams().get("token") ?? "";
  const [preview, setPreview] = useState<Preview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  useEffect(() => {
    let active = true;
    if (!token) {
      setLoadError("Ce lien n'est plus valable. Demandez un nouveau lien.");
      return;
    }
    publicAuthApi
      .previewToken(token)
      .then((p) => active && setPreview(p))
      .catch((err) => active && setLoadError(errorMessage(err)));
    return () => {
      active = false;
    };
  }, [token]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (password !== confirm) {
      setError("Les deux mots de passe ne sont pas identiques.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await publicAuthApi.setPassword(token, password);
      setDone(true);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <div className="space-y-4">
        <Notice tone="success">Mot de passe enregistré.</Notice>
        <ButtonLink href="/partners/login" variant="primary" className="w-full">
          Se connecter
        </ButtonLink>
      </div>
    );
  }
  if (loadError) {
    return (
      <div className="space-y-4">
        <Notice tone="error">{loadError}</Notice>
        <ButtonLink href="/partners/forgot-password" className="w-full">
          Demander un nouveau lien
        </ButtonLink>
      </div>
    );
  }
  if (!preview) return <div className="text-sm text-[#56615A] dark:text-slate-400">Vérification du lien…</div>;

  return (
    <form className="space-y-4" onSubmit={submit}>
      <div className="text-sm text-[#56615A] dark:text-slate-400">
        {preview.email} · {preview.partnerName}
      </div>
      <div className="space-y-1.5">
        <label htmlFor="password" className={LABEL}>
          Mot de passe
        </label>
        <input id="password" type="password" required minLength={10} autoComplete="new-password" className={INPUT} value={password} onChange={(e) => setPassword(e.target.value)} />
        <p className={HINT}>10 caractères minimum.</p>
      </div>
      <div className="space-y-1.5">
        <label htmlFor="confirm" className={LABEL}>
          Confirmer le mot de passe
        </label>
        <input id="confirm" type="password" required autoComplete="new-password" className={INPUT} value={confirm} onChange={(e) => setConfirm(e.target.value)} />
      </div>
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Button type="submit" variant="primary" busy={busy} className="w-full">
        Enregistrer
      </Button>
    </form>
  );
}

export default function SetPasswordPage() {
  return (
    <PublicShell title="Choisir un mot de passe">
      <Suspense fallback={<div className="text-sm text-[#56615A] dark:text-slate-400">Chargement…</div>}>
        <SetPasswordForm />
      </Suspense>
    </PublicShell>
  );
}
