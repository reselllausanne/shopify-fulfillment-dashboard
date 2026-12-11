"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { GorgiasTicket } from "@/lib/sav/gorgias";
import { DESK_SIDE_BY_SIDE, GorgiasDeskColumns, GorgiasNotConfigured, GorgiasTicketRow, type GorgiasStatus } from "../_components/GorgiasParts";
import { GorgiasTicketView } from "../_components/GorgiasTicketView";
import { Banner, Btn, btnCls, cardCls, fieldCls, savApi } from "../_components/ui";

type ListAnswer = { items: GorgiasTicket[]; email: string | null; order: string | null; note?: string | null };

const REFRESH_MS = 90_000;

const pageUrl = (query: string, ticket: number | null) => {
  const sp = new URLSearchParams();
  if (query.trim()) sp.set("q", query.trim());
  if (ticket) sp.set("ticket", String(ticket));
  const s = sp.toString();
  return `/sav/gorgias${s ? `?${s}` : ""}`;
};

function GorgiasDesk() {
  const router = useRouter();
  const params = useSearchParams();
  const [status, setStatus] = useState<GorgiasStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [q, setQ] = useState(params.get("q") ?? "");
  /** The search whose tickets are on screen ("" = the open tickets). */
  const [shown, setShown] = useState((params.get("q") ?? "").trim());
  const [list, setList] = useState<ListAnswer | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<number | null>(() => {
    const n = Number(params.get("ticket"));
    return Number.isInteger(n) && n > 0 ? n : null;
  });
  /** On a phone, above the list: the ticket just opened (from a task's link or the list); a search puts the list back on top. */
  const [ticketFirst, setTicketFirst] = useState(selected !== null);
  const ticketRef = useRef<HTMLDivElement>(null);
  const lastCall = useRef(0);

  const loadStatus = useCallback(async (check = false) => {
    try {
      const s = await savApi<GorgiasStatus>(`/api/sav/gorgias/status${check ? "?check=1" : ""}`);
      setStatus(s);
      setStatusError(null);
      return s;
    } catch (err) {
      setStatusError((err as Error).message);
      return null;
    }
  }, []);

  /** `fresh`: « Actualiser » asks Gorgias again instead of the server's one-minute memory. */
  const search = useCallback(async (query: string, fresh = false) => {
    const text = query.trim();
    const call = ++lastCall.current;
    setBusy(true);
    setListError(null);
    try {
      const qs = [text ? `q=${encodeURIComponent(text)}` : "", fresh ? "fresh=1" : ""].filter(Boolean).join("&");
      const r = await savApi<ListAnswer>(`/api/sav/gorgias/tickets${qs ? `?${qs}` : ""}`);
      // A slower earlier search must not overwrite a newer one.
      if (call !== lastCall.current) return;
      setList(r);
      setShown(text);
    } catch (err) {
      if (call !== lastCall.current) return;
      setList(null);
      setListError((err as Error).message);
    } finally {
      if (call === lastCall.current) setBusy(false);
    }
  }, []);

  // On arrival: the status first, the tickets only when Gorgias is wired.
  const first = useRef(true);
  useEffect(() => {
    if (!first.current) return;
    first.current = false;
    void (async () => {
      const s = await loadStatus();
      if (s?.configured) await search(q);
    })();
    // Only on arrival, with what the link carried.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The list follows the mailbox while the page is in front.
  useEffect(() => {
    if (!status?.configured) return;
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void search(shown);
    }, REFRESH_MS);
    return () => clearInterval(t);
  }, [status?.configured, shown, search]);

  const open = (id: number) => {
    // In its place first (above the list on a phone), then brought into view: the tap was lower down, in the list.
    flushSync(() => {
      setSelected(id);
      setTicketFirst(true);
    });
    router.replace(pageUrl(shown, id), { scroll: false });
    if (!window.matchMedia(DESK_SIDE_BY_SIDE).matches) ticketRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  const find = (query: string) => {
    setTicketFirst(false);
    router.replace(pageUrl(query, selected), { scroll: false });
    void search(query);
  };
  const testConnection = async () => {
    setChecking(true);
    await loadStatus(true);
    setChecking(false);
  };

  const title = shown ? `Tickets de ${list?.email ?? shown}${list?.order ? ` (commande ${list.order})` : ""}` : "Tickets ouverts";

  return (
    <div className="mx-auto max-w-6xl space-y-4 p-4">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">Tickets Gorgias</h1>
          <p className="text-sm text-slate-600 dark:text-slate-300">Les messages des clients avec leurs commandes : lire, noter, répondre sans quitter l&apos;app.</p>
        </div>
        {status?.configured ? (
          <div className="flex flex-wrap gap-2">
            {status.domain ? (
              <a href={`https://${status.domain}.gorgias.com/app`} target="_blank" rel="noreferrer" className={btnCls()}>
                Ouvrir Gorgias
              </a>
            ) : null}
            <Btn busy={checking} onClick={() => void testConnection()}>
              Tester la connexion
            </Btn>
            <Btn busy={busy} onClick={() => void search(shown, true)}>
              Actualiser
            </Btn>
          </div>
        ) : null}
      </div>

      {statusError ? <Banner tone="red">{statusError}</Banner> : null}
      {status === null && !statusError ? <div className="text-sm text-slate-500">Chargement…</div> : null}
      {status && !status.configured ? <GorgiasNotConfigured missing={status.missing} invalid={status.invalid} /> : null}
      {status?.check ? (
        status.check.ok ? (
          <Banner tone="green">
            Connexion vérifiée : {status.check.account.domain ?? status.domain}.gorgias.com répond{status.check.account.status ? ` (compte ${status.check.account.status})` : ""}.
          </Banner>
        ) : (
          <Banner tone="red">Test de connexion : {status.check.error}</Banner>
        )
      ) : null}
      {status?.configured && !status.writesEnabled ? (
        <Banner tone="blue">Lecture seulement : les réponses et les notes restent en aperçu tant que SAV_ACTIONS_ENABLED n&apos;est pas activé. Copier le texte dans Gorgias.</Banner>
      ) : null}

      {status?.configured ? (
        <>
          <form
            className={`${cardCls} flex flex-wrap items-end gap-3`}
            onSubmit={(e) => {
              e.preventDefault();
              find(q);
            }}
          >
            <label className="min-w-[14rem] flex-1 text-sm">
              <span className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300">E-mail du client ou numéro de commande (vide : les tickets ouverts)</span>
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="client@exemple.ch ou #8101" className={fieldCls} />
            </label>
            <Btn type="submit" variant="primary" busy={busy}>
              Chercher
            </Btn>
            {shown ? (
              <Btn
                onClick={() => {
                  setQ("");
                  find("");
                }}
              >
                Tickets ouverts
              </Btn>
            ) : null}
          </form>

          {listError ? <Banner tone="red">{listError}</Banner> : null}
          {list?.note ? <Banner tone="amber">{list.note}</Banner> : null}

          <GorgiasDeskColumns
            ticketFirst={ticketFirst && selected !== null}
            ticketRef={ticketRef}
            list={
              <section className={`${cardCls} space-y-3 self-start`}>
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                  {title} <span className="text-slate-500 dark:text-slate-400">({list?.items.length ?? 0})</span>
                </h2>
                {list === null && busy ? <p className="text-sm text-slate-500">Chargement…</p> : null}
                {list && list.items.length === 0 && !list.note ? (
                  <p className="text-sm text-slate-600 dark:text-slate-300">{shown ? "Aucun ticket pour ce client." : "Aucun ticket ouvert."}</p>
                ) : null}
                <ul className="space-y-2">
                  {list?.items.map((t) => (
                    <GorgiasTicketRow key={t.id} t={t} active={selected === t.id} onOpen={() => open(t.id)} />
                  ))}
                </ul>
              </section>
            }
            ticket={
              selected ? (
                <GorgiasTicketView key={selected} ticketId={selected} onChanged={() => void search(shown)} />
              ) : (
                <div className={`${cardCls} text-sm text-slate-600 dark:text-slate-300`}>Choisir un ticket dans la liste : les messages, les commandes du client et les boutons pour répondre s&apos;affichent ici.</div>
              )
            }
          />
        </>
      ) : null}
    </div>
  );
}

export default function SavGorgiasPage() {
  return (
    <Suspense fallback={<div className="p-4 text-sm text-slate-500">Chargement…</div>}>
      <GorgiasDesk />
    </Suspense>
  );
}
