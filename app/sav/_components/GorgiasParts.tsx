"use client";

import Link from "next/link";
import type { ReactNode, Ref } from "react";
import type { GorgiasTicket } from "@/lib/sav/gorgias";
import { GORGIAS_VARS, SAV_ACTIONS_VAR, type GorgiasEnvStatus } from "@/lib/sav/gorgiasEnv";
import { channelWord } from "@/lib/sav/gorgiasText";
import { Banner, Btn, Chip, btnCls, fmtDayTime } from "./ui";

/** What `GET /api/sav/gorgias/status` answers. */
export type GorgiasStatus = GorgiasEnvStatus & {
  role: "admin" | "sav" | "logistics";
  savActionsEnabled: boolean;
  writesEnabled: boolean;
  check: { ok: true; account: { domain: string | null; status: string | null } } | { ok: false; error: string } | null;
};

export const TICKET_STATUS_WORD: Record<string, string> = { open: "Ouvert", closed: "Fermé" };

/** Gorgias is not wired: exactly which variables to add on the server, and where the key is in Gorgias. */
export function GorgiasNotConfigured({ missing, invalid }: Pick<GorgiasEnvStatus, "missing" | "invalid">) {
  const badOf = (name: string, aliases: string[]) => invalid.find((i) => i.name === name || aliases.includes(i.name)) ?? null;
  const rows = GORGIAS_VARS.filter((v) => missing.includes(v.name) || badOf(v.name, v.aliases));
  return (
    <Banner tone="amber">
      <div className="space-y-2">
        <p className="font-semibold">Gorgias pas branché</p>
        <p>
          Les tickets s&apos;afficheront ici dès que {rows.length > 1 ? "ces variables seront posées" : "cette variable sera posée"} sur le serveur, dans le
          fichier <code className="font-mono">.env</code> de l&apos;app (<code className="font-mono">/opt/resell/.env</code>) :
        </p>
        <ul className="list-disc space-y-1 pl-5">
          {rows.map((v) => {
            const bad = badOf(v.name, v.aliases);
            return (
              <li key={v.name}>
                <code className="font-mono font-semibold">{v.name}</code> : {v.help}
                {bad ? ` (valeur actuelle : ${bad.reason})` : ""}
              </li>
            );
          })}
        </ul>
        <p>
          Où trouver la clé : dans Gorgias, <strong>Settings → REST API</strong> (avec un compte administrateur). La page montre « Base API URL », « Username » et
          « Password » ; bouton « Create API key » s&apos;il n&apos;y a pas encore de clé.
        </p>
        <p>
          Ensuite, relancer l&apos;app (le prochain déploiement suffit). Pour envoyer réponses et notes depuis l&apos;app, il faut en plus{" "}
          <code className="font-mono">{SAV_ACTIONS_VAR}=1</code> ; sans lui, tout reste en aperçu.
        </p>
      </div>
    </Banner>
  );
}

/** From this width (Tailwind's `lg`) the list and the ticket stand side by side; below it, on a phone, one column. */
export const DESK_SIDE_BY_SIDE = "(min-width: 1024px)";

/**
 * The tickets and the open ticket: side by side on a wide screen, the list on the left. In one column the ticket
 * comes first when `ticketFirst`: opened from a task's « Ticket Gorgias » or from the list, it is what the page is
 * for, not something to look for below twenty tickets. `ticketRef` marks its place, for the page to bring it into
 * view, below the sticky menu bar (h-14) rather than under it.
 */
export function GorgiasDeskColumns({ list, ticket, ticketFirst, ticketRef }: { list: ReactNode; ticket: ReactNode; ticketFirst: boolean; ticketRef?: Ref<HTMLDivElement> }) {
  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
      {list}
      <div ref={ticketRef} className={`scroll-mt-16 self-start${ticketFirst ? " order-first lg:order-none" : ""}`}>
        {ticket}
      </div>
    </div>
  );
}

/** One ticket in a list: who, when, what, and the ways to open it. */
export function GorgiasTicketRow({ t, active, onOpen, openHref }: { t: GorgiasTicket; active?: boolean; onOpen?: () => void; openHref?: string }) {
  return (
    <li className={`rounded-lg border px-3 py-2 text-sm ${active ? "border-slate-900 bg-slate-50 dark:border-slate-200 dark:bg-slate-800" : "border-slate-200 dark:border-slate-700"}`}>
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone={t.status === "open" ? "blue" : "slate"}>{TICKET_STATUS_WORD[t.status ?? ""] ?? t.status ?? "Ticket"}</Chip>
        {t.channel ? <Chip>{channelWord(t.channel)}</Chip> : null}
        <span className="text-xs text-slate-500 dark:text-slate-400">
          {t.customerName ?? t.customerEmail ?? "client inconnu"}
          {t.updatedAt ? `, ${fmtDayTime(t.updatedAt)}` : ""}
        </span>
      </div>
      <p className="mt-1 font-medium text-slate-900 dark:text-slate-100">{t.subject ?? `Ticket ${t.id}`}</p>
      {t.excerpt ? <p className="line-clamp-2 text-slate-700 dark:text-slate-300">{t.excerpt}</p> : null}
      <div className="mt-2 flex flex-wrap gap-2">
        {onOpen ? (
          <Btn variant={active ? "plain" : "primary"} disabled={active} onClick={onOpen}>
            {active ? "Affiché" : "Ouvrir"}
          </Btn>
        ) : openHref ? (
          <Link href={openHref} className={btnCls("primary")}>
            Ouvrir
          </Link>
        ) : null}
        <a href={t.url} target="_blank" rel="noreferrer" className={btnCls()}>
          Voir dans Gorgias
        </a>
        {t.customerEmail ? (
          <Link href={`/sav/commande?q=${encodeURIComponent(t.customerEmail)}`} className={btnCls()}>
            Commandes de ce client
          </Link>
        ) : null}
      </div>
    </li>
  );
}
