"use client";

import { useState } from "react";
import { Button } from "../_components/Button";
import { Notice } from "../_components/Notice";
import { PublicLink, PublicShell } from "../_components/PublicShell";
import { FOCUS, HAIRLINE, INPUT, LABEL, TEXT, cx } from "../_components/ui";
import { publicAuthApi } from "../_lib/accountApi";
import { errorMessage } from "../_lib/api";
import {
  APPLICATION_CATEGORIES,
  APPLICATION_VOLUMES,
  CATEGORY_LABELS,
  VOLUME_LABELS,
} from "@/lib/partnerAccounts/applicationOptions";

type Kind = "COMPANY" | "PERSON";

export default function ApplyPage() {
  const [kind, setKind] = useState<Kind>("COMPANY");
  const [companyName, setCompanyName] = useState("");
  const [contactName, setContactName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [volume, setVolume] = useState<string>("");
  const [categories, setCategories] = useState<string[]>([]);
  const [note, setNote] = useState("");
  const [website, setWebsite] = useState(""); // honeypot
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);

  const toggle = (value: string) => setCategories((prev) => (prev.includes(value) ? prev.filter((v) => v !== value) : [...prev, value]));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await publicAuthApi.apply({
        kind,
        companyName: kind === "COMPANY" ? companyName : "",
        contactName,
        email,
        phone,
        expectedVolume: volume,
        categories,
        note,
        website,
      });
      setSent(true);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <PublicShell title="Devenir déposant" wide footer={<PublicLink href="/partners/login">Déjà un compte ? Se connecter</PublicLink>}>
      {sent ? (
        <Notice tone="success">Demande reçue. Nous vous répondons par e-mail.</Notice>
      ) : (
        <form className="space-y-4" onSubmit={submit}>
          <fieldset className="space-y-1.5">
            <legend className={LABEL}>Vous êtes</legend>
            <div className="flex gap-4">
              {(["COMPANY", "PERSON"] as const).map((k) => (
                <label key={k} className={cx("flex items-center gap-2 text-sm", TEXT)}>
                  <input type="radio" name="kind" checked={kind === k} onChange={() => setKind(k)} className={FOCUS} />
                  {k === "COMPANY" ? "Une entreprise" : "Un particulier"}
                </label>
              ))}
            </div>
          </fieldset>

          {kind === "COMPANY" ? (
            <div className="space-y-1.5">
              <label htmlFor="companyName" className={LABEL}>
                Entreprise
              </label>
              <input id="companyName" required className={INPUT} value={companyName} onChange={(e) => setCompanyName(e.target.value)} maxLength={120} />
            </div>
          ) : null}

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label htmlFor="contactName" className={LABEL}>
                Nom du contact
              </label>
              <input id="contactName" required className={INPUT} value={contactName} onChange={(e) => setContactName(e.target.value)} maxLength={120} autoComplete="name" />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="phone" className={LABEL}>
                Téléphone
              </label>
              <input id="phone" type="tel" required className={INPUT} value={phone} onChange={(e) => setPhone(e.target.value)} maxLength={30} autoComplete="tel" />
            </div>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="email" className={LABEL}>
              Adresse e-mail
            </label>
            <input id="email" type="email" required className={INPUT} value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="volume" className={LABEL}>
              Volume attendu
            </label>
            <select id="volume" required className={INPUT} value={volume} onChange={(e) => setVolume(e.target.value)}>
              <option value="">Choisir</option>
              {APPLICATION_VOLUMES.map((v) => (
                <option key={v} value={v}>
                  {VOLUME_LABELS[v]}
                </option>
              ))}
            </select>
          </div>

          <fieldset className="space-y-1.5">
            <legend className={LABEL}>Catégories</legend>
            <div className={cx("flex flex-wrap gap-x-4 gap-y-2 rounded-lg border p-3", HAIRLINE)}>
              {APPLICATION_CATEGORIES.map((c) => (
                <label key={c} className={cx("flex items-center gap-2 text-sm", TEXT)}>
                  <input type="checkbox" checked={categories.includes(c)} onChange={() => toggle(c)} className={FOCUS} />
                  {CATEGORY_LABELS[c]}
                </label>
              ))}
            </div>
          </fieldset>

          <div className="space-y-1.5">
            <label htmlFor="note" className={LABEL}>
              Message <span className="font-normal text-[#6B766E] dark:text-slate-400">(facultatif)</span>
            </label>
            <textarea id="note" rows={3} className={INPUT} value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} />
          </div>

          {/* Honeypot: hidden from people and from assistive technology. */}
          <div aria-hidden="true" className="absolute -left-[9999px] h-0 w-0 overflow-hidden">
            <label>
              Site web
              <input tabIndex={-1} autoComplete="off" value={website} onChange={(e) => setWebsite(e.target.value)} />
            </label>
          </div>

          {error ? <Notice tone="error">{error}</Notice> : null}
          <Button type="submit" variant="primary" busy={busy} disabled={categories.length === 0 || !volume} className="w-full">
            Envoyer la demande
          </Button>
        </form>
      )}
    </PublicShell>
  );
}
