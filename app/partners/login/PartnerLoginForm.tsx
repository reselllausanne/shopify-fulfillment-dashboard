"use client";

import { useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Button } from "../_components/Button";
import { Notice } from "../_components/Notice";
import { PublicLink } from "../_components/PublicShell";
import { HAIRLINE, INPUT, LABEL, TEXT_FAINT, cx } from "../_components/ui";
import { publicAuthApi } from "../_lib/accountApi";

/** Only a path inside the partner portal: never an address on another site. */
function safeCallback(value: string | null): string | null {
  if (!value || !value.startsWith("/partners") || value.startsWith("//") || value.startsWith("/partners/login")) return null;
  return value;
}

function PasswordForm({ onDone }: { onDone: (redirect: string) => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { redirect } = await publicAuthApi.login(email, password);
      onDone(redirect);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Connexion impossible.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="space-y-4" onSubmit={submit}>
      <div className="space-y-1.5">
        <label htmlFor="email" className={LABEL}>
          Adresse e-mail
        </label>
        <input id="email" name="email" type="email" required autoComplete="email" className={INPUT} value={email} onChange={(e) => setEmail(e.target.value)} />
      </div>
      <div className="space-y-1.5">
        <label htmlFor="password" className={LABEL}>
          Mot de passe
        </label>
        <input
          id="password"
          name="password"
          type="password"
          required
          autoComplete="current-password"
          className={INPUT}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </div>
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Button type="submit" variant="primary" busy={busy} className="w-full">
        {busy ? "Connexion…" : "Se connecter"}
      </Button>
      <div className="flex flex-wrap justify-between gap-2 text-sm">
        <PublicLink href="/partners/forgot-password">Mot de passe oublié</PublicLink>
        <PublicLink href="/partners/apply">Demander un accès</PublicLink>
      </div>
    </form>
  );
}

function QuickAccessForm({ onDone }: { onDone: (redirect: string) => void }) {
  const [partnerKey, setPartnerKey] = useState("");
  const [accessCode, setAccessCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/partners/auth/quick", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ partnerKey, accessCode: accessCode.trim() ? accessCode : undefined }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setError(data.error || "Accès impossible.");
        return;
      }
      onDone(data.redirect || "/partners/dashboard");
    } catch {
      setError("Accès impossible. Réessayez.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="space-y-3" onSubmit={submit}>
      <div className="space-y-1.5">
        <label htmlFor="partnerKey" className={LABEL}>
          Clé partenaire
        </label>
        <input id="partnerKey" className={INPUT} value={partnerKey} onChange={(e) => setPartnerKey(e.target.value)} required />
      </div>
      <div className="space-y-1.5">
        <label htmlFor="accessCode" className={LABEL}>
          Code d'accès
        </label>
        <input id="accessCode" type="password" className={INPUT} value={accessCode} onChange={(e) => setAccessCode(e.target.value)} autoComplete="off" required />
      </div>
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Button type="submit" variant={"secondary"} busy={busy} className="w-full">
        {busy ? "Connexion…" : "Accès rapide"}
      </Button>
    </form>
  );
}

export function PartnerLoginForm({ passwordLogin }: { passwordLogin: boolean }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const callback = safeCallback(searchParams.get("callbackUrl"));

  const done = (redirect: string) => {
    router.push(callback ?? redirect);
    router.refresh();
  };

  if (passwordLogin) {
    return (
      <div className="space-y-6">
        <PasswordForm onDone={done} />
        <div className={cx("border-t pt-5", HAIRLINE)}>
          <div className={cx("mb-3 text-xs font-semibold uppercase tracking-wide", TEXT_FAINT)}>Accès rapide</div>
          <QuickAccessForm onDone={done} />
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <QuickAccessForm onDone={done} />
      <details className={cx("rounded-lg border p-3", HAIRLINE)}>
        <summary className={cx("cursor-pointer text-xs font-semibold uppercase tracking-wide", TEXT_FAINT)}>Connexion par e-mail</summary>
        <div className="mt-3">
          <PasswordForm onDone={done} />
        </div>
      </details>
    </div>
  );
}
