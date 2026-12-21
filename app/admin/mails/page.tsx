"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { AdminFrame } from "../_components/AdminFrame";

/**
 * Mails clients (Admin): every mail the app sends to a customer, as the customer sees it, in the three
 * languages, with a made-up order. Read-only: the only action sends the sample to the shop's own inbox.
 */

type Lang = "fr" | "de" | "en";
type Item = { id: string; title: string; group: string; when: string };
type Rendered = { subject: string; html: string; text: string };

const LANGS: [Lang, string][] = [
  ["fr", "Français"],
  ["de", "Allemand"],
  ["en", "Anglais"],
];

export default function MailsPage() {
  const [items, setItems] = useState<Item[]>([]);
  const [testTo, setTestTo] = useState<string | null>(null);
  const [id, setId] = useState<string | null>(null);
  const [lang, setLang] = useState<Lang>("fr");
  const [view, setView] = useState<"html" | "text">("html");
  const [narrow, setNarrow] = useState(false);
  const [mail, setMail] = useState<Rendered | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  useEffect(() => {
    fetch("/api/admin/mails")
      .then((r) => r.json())
      .then((j) => {
        if (!j.ok) throw new Error(j.error || "Lecture impossible.");
        setItems(j.mails);
        setTestTo(j.testTo);
        setId((cur) => cur ?? j.mails[0]?.id ?? null);
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  useEffect(() => {
    if (!id) return;
    let live = true;
    setSent(null);
    fetch(`/api/admin/mails?id=${encodeURIComponent(id)}&lang=${lang}`)
      .then((r) => r.json())
      .then((j) => {
        if (!live) return;
        if (!j.ok) throw new Error(j.error || "Lecture impossible.");
        setMail({ subject: j.subject, html: j.html, text: j.text });
        setError(null);
      })
      .catch((e) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
  }, [id, lang]);

  const groups = useMemo(() => {
    const by = new Map<string, Item[]>();
    for (const it of items) by.set(it.group, [...(by.get(it.group) ?? []), it]);
    return [...by.entries()];
  }, [items]);
  const current = items.find((i) => i.id === id) ?? null;

  const sendTest = useCallback(async () => {
    if (!id) return;
    setSending(true);
    setSent(null);
    try {
      const r = await fetch("/api/admin/mails", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, lang }),
      });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || "Envoi impossible.");
      setSent(`Envoyé à ${j.to}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  }, [id, lang]);

  const pill = (on: boolean) =>
    `rounded-md px-3 py-1.5 text-sm font-medium ${on ? "bg-slate-900 text-white dark:bg-white dark:text-slate-900" : "bg-white text-slate-700 ring-1 ring-slate-200 hover:bg-slate-50 dark:bg-slate-900 dark:text-slate-200 dark:ring-slate-700"}`;

  return (
    <AdminFrame>
      <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">Mails clients</h1>
      <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
        Chaque mail envoyé par l&apos;application, tel que le client le reçoit. Les commandes affichées sont inventées.
      </p>
      {error && <p className="mt-3 rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

      <div className="mt-5 grid gap-5 lg:grid-cols-[300px_1fr]">
        <nav className="space-y-4">
          {groups.map(([group, list]) => (
            <div key={group}>
              <div className="px-1 text-xs font-semibold uppercase tracking-wide text-slate-500">{group}</div>
              <ul className="mt-1 space-y-1">
                {list.map((it) => (
                  <li key={it.id}>
                    <button
                      type="button"
                      onClick={() => setId(it.id)}
                      className={`w-full rounded-md px-3 py-2 text-left text-sm ${it.id === id ? "bg-slate-900 text-white dark:bg-white dark:text-slate-900" : "bg-white text-slate-800 ring-1 ring-slate-200 hover:bg-slate-50 dark:bg-slate-900 dark:text-slate-200 dark:ring-slate-700"}`}
                    >
                      {it.title}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>

        <section>
          <div className="flex flex-wrap items-center gap-2">
            {LANGS.map(([code, label]) => (
              <button key={code} type="button" className={pill(lang === code)} onClick={() => setLang(code)}>
                {label}
              </button>
            ))}
            <span className="mx-1 h-5 w-px bg-slate-300" />
            <button type="button" className={pill(view === "html" && !narrow)} onClick={() => { setView("html"); setNarrow(false); }}>
              Ordinateur
            </button>
            <button type="button" className={pill(view === "html" && narrow)} onClick={() => { setView("html"); setNarrow(true); }}>
              Téléphone
            </button>
            <button type="button" className={pill(view === "text")} onClick={() => setView("text")}>
              Texte seul
            </button>
            <span className="grow" />
            <button
              type="button"
              disabled={!testTo || sending || !id}
              onClick={sendTest}
              title={testTo ? `Envoie cet exemple à ${testTo}` : "Aucune adresse de test configurée (MAIL_PREVIEW_TO)"}
              className="rounded-md bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {sending ? "Envoi…" : "M'envoyer un test"}
            </button>
          </div>
          {sent && <p className="mt-2 text-sm text-emerald-700">{sent}</p>}

          {current && <p className="mt-3 text-sm text-slate-600 dark:text-slate-400">Envoi : {current.when}</p>}
          {mail && (
            <>
              <div className="mt-2 rounded-t-lg bg-white px-4 py-3 text-sm ring-1 ring-slate-200 dark:bg-slate-900 dark:ring-slate-700">
                <span className="text-slate-500">Objet : </span>
                <span className="font-medium text-slate-900 dark:text-slate-100">{mail.subject}</span>
              </div>
              {view === "html" ? (
                <div className="rounded-b-lg bg-slate-200 p-3 ring-1 ring-slate-200 dark:bg-slate-800 dark:ring-slate-700">
                  <iframe
                    title="Aperçu du mail"
                    sandbox=""
                    srcDoc={mail.html}
                    className="mx-auto block h-[900px] rounded-md bg-white"
                    style={{ width: narrow ? 390 : "100%", maxWidth: "100%" }}
                  />
                </div>
              ) : (
                <pre className="whitespace-pre-wrap rounded-b-lg bg-white p-4 text-sm text-slate-800 ring-1 ring-slate-200 dark:bg-slate-900 dark:text-slate-200 dark:ring-slate-700">{mail.text}</pre>
              )}
            </>
          )}
        </section>
      </div>
    </AdminFrame>
  );
}
