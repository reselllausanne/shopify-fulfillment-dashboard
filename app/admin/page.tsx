"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { OpenOrdersAnswer } from "@/app/api/admin/open-orders/route";
import { ReturnFileLine } from "@/app/sav/_components/ReturnFileLine";
import { TaskItem } from "@/app/sav/_components/TaskItem";
import { Banner, Btn, btnCls, cardCls } from "@/app/sav/_components/ui";
import { BuyerStatusWord, TodoBody, useTodo } from "@/app/warehouse/orders/Todo";
import type { OpenOrderRow } from "@/lib/admin/openOrderStages";
import { sectionOf } from "@/lib/orderbook/todoEntries";
import type { SavToday } from "@/lib/sav/today";
import { GalaxusPortalProblems } from "./_components/GalaxusPortal";
import { MarginTiles } from "./_components/MarginTiles";
import { usePoll } from "./_components/usePoll";
import { PARTNER_TAB, PartnerRequestList, partnerRequestTabs } from "./_components/PartnerRequests";
import { PostAlertList, postAlertTabs } from "./_components/PostAlerts";
import { OpenOrdersTable } from "./_components/OpenOrdersTable";
import type { PostAlertReport } from "@/lib/lostParcel/postAlerts";
import type { PartnerRequestReport } from "@/app/api/admin/partner-requests/route";
import type { PortalStatus } from "@/lib/galaxus/portalDownload";
import type { PortalSummary } from "@/lib/galaxus/portalReports";

/**
 * The owner's home: only what went wrong and what he can fix. The pairs the automatic buyer could not buy, with
 * its log and the gestures; the pairs still to buy; the purchases on their way (folded: nothing to do but wait);
 * the returns to handle. Packing belongs to the warehouse and is not here; a pair already with the customer is
 * never a problem here. At the bottom, the figures kept from the old /dashboard (sales, margin, net after ads).
 */

const EVERY_MS = 120_000;
const TODAY = new Intl.DateTimeFormat("fr-CH", { timeZone: "Europe/Zurich", weekday: "long", day: "numeric", month: "long" });
const TIME = new Intl.DateTimeFormat("fr-CH", { timeZone: "Europe/Zurich", hour: "2-digit", minute: "2-digit" });
const fmtDate = (iso: string) => new Date(iso).toLocaleDateString("fr-CH", { day: "2-digit", month: "2-digit", year: "2-digit", timeZone: "Europe/Zurich" });

/** The gestures the owner reaches for most, one tap from the home. */
const SHORTCUTS: [string, string, string][] = [
  ["/admin/prix-stock", "Prix du stock", "Repricer, nos paires"],
  ["/admin/prix-stock?vue=ventes", "Ventes du stock", "Ce qui est parti"],
  ["/admin/achats", "À acheter", "Achats et acheteur"],
  ["/admin/commandes", "Commandes", "Toutes les commandes"],
  ["/sav/demandes", "SAV", "Questions et retours"],
  ["/warehouse/partners", "Déposants", "Accords et tarifs"],
  ["/warehouse/partners/accounts", "Comptes", "Accès partenaires"],
  ["/admin/releve-prix", "Prix magasin", "Relevé en boutique"],
  ["/admin/mails", "Mails clients", "Aperçu des mails envoyés"],
];

type Tab = "problemes" | "achats" | "transit" | "retours" | "toutes";
type Today = SavToday & { role: string };

function Section({ title, count, hint, more, children }: { title: string; count: number; hint?: string; more?: { href: string; label: string }; children: React.ReactNode }) {
  return (
    <section className={`${cardCls} space-y-3`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            {title} <span className="text-slate-500 dark:text-slate-400">({count})</span>
          </h2>
          {hint ? <p className="text-xs text-slate-500 dark:text-slate-400">{hint}</p> : null}
        </div>
        {more ? (
          <Link href={more.href} className={btnCls()}>
            {more.label}
          </Link>
        ) : null}
      </div>
      {children}
    </section>
  );
}

/** Purchases on their way: one line per order, oldest first. Nothing to do here but know. */
function TransitTable({ rows }: { rows: OpenOrderRow[] }) {
  if (rows.length === 0) return <p className="text-sm text-slate-600 dark:text-slate-300">Aucun achat en route.</p>;
  return (
    <div className="-mx-4 overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="border-b border-slate-200 text-left text-xs uppercase tracking-wide text-slate-400 dark:border-slate-800">
          <tr>
            <th className="px-4 py-2">Canal</th>
            <th className="px-3 py-2">Commande</th>
            <th className="px-3 py-2">Date</th>
            <th className="px-3 py-2 text-right">Articles</th>
            <th className="px-3 py-2">Étape</th>
            <th className="px-3 py-2 text-right">Âge</th>
            <th className="px-4 py-2" />
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key} className="border-b border-slate-100 last:border-0 dark:border-slate-800">
              <td className="whitespace-nowrap px-4 py-2 text-slate-600 dark:text-slate-300">{r.channelLabel}</td>
              <td className="px-3 py-2">
                <div className="font-mono font-medium text-slate-900 dark:text-slate-100">
                  <span className="select-all">{r.galaxusRef ?? r.orderName}</span>
                  {r.express ? <span className="ml-2 rounded bg-amber-100 px-1.5 text-[11px] font-sans text-amber-800 dark:bg-amber-900/50 dark:text-amber-300">Express</span> : null}
                </div>
                {r.galaxusRef ? <div className="font-mono text-xs text-slate-500 dark:text-slate-400">bon de livraison {r.orderName}</div> : null}
                {r.customerName ? <div className="text-xs text-slate-500 dark:text-slate-400">{r.customerName}</div> : null}
              </td>
              <td className="whitespace-nowrap px-3 py-2 tabular-nums text-slate-600 dark:text-slate-300">{fmtDate(r.orderedAt)}</td>
              <td className="px-3 py-2 text-right tabular-nums">{r.items}</td>
              <td className="px-3 py-2 text-slate-600 dark:text-slate-300">{r.stageLabel}</td>
              <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums text-slate-600 dark:text-slate-300">{r.ageDays} j</td>
              <td className="whitespace-nowrap px-4 py-2 text-right">
                <Link href={r.detailHref} className="text-sm font-medium text-slate-700 hover:underline dark:text-slate-200">
                  Fiche client →
                </Link>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function AdminDashboard() {
  const todo = useTodo({ intervalMs: EVERY_MS });
  const orders = usePoll<Extract<OpenOrdersAnswer, { ok: true }>>("/api/admin/open-orders", EVERY_MS);
  const sav = usePoll<Today>("/api/sav/today", EVERY_MS);
  const portal = usePoll<{ ok: true; summary: PortalSummary | null; status: PortalStatus | null }>("/api/admin/galaxus-portal", 10 * 60_000);
  const [tab, setTab] = useState<Tab>("problemes");
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("tab") === "toutes") setTab("toutes");
  }, []);
  const [failure, setFailure] = useState<string | null>(null);
  const post = usePoll<{ ok: true } & PostAlertReport>("/api/admin/post-alerts", 10 * 60_000);
  const partnerReq = usePoll<{ ok: true } & PartnerRequestReport>("/api/admin/partner-requests", 5 * 60_000);
  const [search, setSearch] = useState("");

  const units = todo.data?.units;
  const problems = useMemo(() => (units ?? []).filter((u) => sectionOf(u) === "PROBLEM").length, [units]);
  const toBuy = (units?.length ?? 0) - problems;
  const transit = useMemo(() => (orders.data?.rows ?? []).filter((r) => (r.base === "BOUGHT" || r.base === "IN_TRANSIT") && r.stage !== "PROBLEM"), [orders.data]);
  const returnTasks = sav.data?.tasks ?? [];
  const returnFiles = sav.data?.returnFiles ?? [];
  const reloadTodo = todo.reload;
  const reloadOrders = orders.reload;
  const reloadSav = sav.reload;
  const reloadAll = useCallback(() => {
    void reloadTodo();
    reloadOrders();
    reloadSav();
  }, [reloadTodo, reloadOrders, reloadSav]);

  const now = new Date();
  const readAt = todo.data?.at ? TIME.format(new Date(todo.data.at)) : null;
  const todoError = todo.error ? (todo.error instanceof Error ? todo.error.message : String(todo.error)) : null;
  const tabs: Array<[Tab, string, number | null, "red" | "amber" | "slate"]> = [
    ["problemes", "Problèmes", todo.data ? problems + (post.data?.alerts.length ?? 0) + (partnerReq.data?.requests.length ?? 0) : null, "red"],
    ["achats", "À acheter", todo.data ? toBuy : null, "amber"],
    ["transit", "En route", orders.data ? transit.length : null, "slate"],
    ["retours", "Retours", sav.data ? returnTasks.length + returnFiles.length : null, "amber"],
    ["toutes", "Toutes les commandes", orders.data ? orders.data.rows.length : null, "slate"],
  ];

  return (
    <div className="mx-auto max-w-6xl space-y-4 p-4">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">Tableau de bord</h1>
          <p className="text-sm text-slate-600 dark:text-slate-300">
            {TODAY.format(now)}
            {readAt ? ` · carnet lu à ${readAt}` : ""}. Ce qui a coincé et ce que tu peux régler, rien d&apos;autre.
          </p>
          {todo.data?.buyer ? (
            <p className="text-xs text-slate-500 dark:text-slate-400">
              <BuyerStatusWord buyer={todo.data.buyer} />
            </p>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-2">
          <input
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              // The problems and purchases lists filter themselves; elsewhere the search opens every order.
              if (tab === "transit" || tab === "retours") setTab("toutes");
            }}
            placeholder="Chercher : n° de commande ou client"
            aria-label="Chercher une commande"
            className="w-72 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm dark:border-slate-700 dark:bg-slate-900"
          />
          <Btn onClick={reloadAll} busy={todo.loading}>
            Actualiser
          </Btn>
        </div>
      </div>

      <nav aria-label="Raccourcis" className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-8">
        {SHORTCUTS.map(([href, label, hint]) => (
          <Link key={href} href={href} className={`${cardCls} block !p-3 transition hover:border-slate-400 dark:hover:border-slate-500`}>
            <span className="block text-sm font-semibold text-slate-900 dark:text-slate-100">{label}</span>
            <span className="block text-xs text-slate-500 dark:text-slate-400">{hint}</span>
          </Link>
        ))}
      </nav>

      {todoError ? <Banner tone="red">Carnet indisponible : {todoError}</Banner> : null}
      {failure ? <Banner tone="red">{failure}</Banner> : null}
      {todo.data?.warnings.map((w) => (
        <Banner key={w} tone="amber">
          {w}
        </Banner>
      ))}

      <div className="flex flex-wrap gap-2 border-b border-slate-200 pb-3 dark:border-slate-700" role="tablist">
        {tabs.map(([key, label, count, tone]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            onClick={() => setTab(key)}
            className={`inline-flex items-center gap-2 rounded-lg border px-4 py-2 text-sm font-medium transition ${
              tab === key
                ? "border-slate-900 bg-slate-900 text-white dark:border-[#55b3f3] dark:bg-[#55b3f3] dark:text-slate-950"
                : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            }`}
          >
            {label}
            <span
              className={`min-w-[1.5rem] rounded-full px-1.5 text-center text-xs font-semibold leading-5 ${
                count === null || count === 0 ? "bg-slate-200 text-slate-600 dark:bg-slate-700 dark:text-slate-300" : tone === "red" ? "bg-red-500 text-white" : tone === "amber" ? "bg-amber-500 text-white" : "bg-slate-500 text-white"
              }`}
            >
              {count ?? "…"}
            </span>
          </button>
        ))}
      </div>

      {tab === "problemes" ? (
        <Section
          title="Problèmes"
          count={problems}
          hint="Après l'achat : colis sans numéro, livraisons en retard, écarts avec Galaxus et colis La Poste qui ne bougent pas. Le statut StockX dit si l'achat est parti. Une paire déjà chez le client n'est jamais ici."
          more={{ href: "/admin/achats", label: "Vue achats" }}
        >
          <GalaxusPortalProblems summary={portal.data?.summary ?? null} status={portal.data?.status ?? null} />
          <TodoBody
            isAdmin
            search={search}
            section="PROBLEM"
            todo={todo}
            onChanged={reloadOrders}
            extra={{
              tabs: [...postAlertTabs(post.data ?? null), ...partnerRequestTabs(partnerReq.data ?? null)],
              render: (id) => (id === PARTNER_TAB ? <PartnerRequestList report={partnerReq.data ?? null} error={partnerReq.error ?? null} /> : <PostAlertList report={post.data ?? null} error={post.error ?? null} tab={id} />),
            }}
          />
        </Section>
      ) : null}

      {tab === "achats" ? (
        <Section title="À acheter" count={toBuy} hint="Toutes les paires pas encore achetées ou annulées par le fournisseur, avec le journal de l'acheteur automatique." more={{ href: "/admin/achats", label: "Vue achats" }}>
          <TodoBody isAdmin search={search} section="TO_BUY" todo={todo} onChanged={reloadOrders} />
        </Section>
      ) : null}

      {tab === "transit" ? (
        <Section title="En route" count={transit.length} hint="Achetées et pas encore arrivées, sans retard. Rien à faire : elles basculent en « Problèmes » si la promesse passe ou si le colis n'a pas de numéro." >
          {orders.error ? <Banner tone="red">Liste indisponible : {orders.error}</Banner> : null}
          <TransitTable rows={transit} />
        </Section>
      ) : null}

      {tab === "toutes" ? <OpenOrdersTable orders={orders} q={search} /> : null}

      {tab === "retours" ? (
        <>
          {sav.error ? <Banner tone="red">Retours indisponibles : {sav.error}</Banner> : null}
          <Section title="Retours à décider" count={returnTasks.length} hint="Une paire est revenue (scan à l'entrepôt ou carnet) : écrire ce que le client reçoit. Rien n'est remboursé d'ici." more={{ href: "/sav/taches", label: "Toutes les tâches" }}>
            {returnTasks.length === 0 ? <p className="text-sm text-slate-600 dark:text-slate-300">Aucun retour en attente de décision.</p> : null}
            <ul className="space-y-3">
              {returnTasks.map((t) => (
                <TaskItem key={t.id} item={t} gorgiasUrl={sav.data?.gorgiasLinks[t.id]} onChanged={reloadSav} onError={setFailure} />
              ))}
            </ul>
          </Section>
          <Section
            title="Dossiers de retour ouverts"
            count={returnFiles.length}
            hint="Retours ouverts par le client ou le SAV (Shopify, Decathlon). « Entrepôt » = l'étiquette est partie, le colis n'est pas encore scanné ; « SAV » = arrivé et contrôlé, ou dossier à remettre à plat."
            more={{ href: "/ops/retours", label: "Tous les retours" }}
          >
            {returnFiles.length === 0 ? <p className="text-sm text-slate-600 dark:text-slate-300">Aucun dossier ouvert.</p> : null}
            <ul className="space-y-3">
              {returnFiles.map((r) => (
                <ReturnFileLine key={r.id} r={r} />
              ))}
            </ul>
          </Section>
        </>
      ) : null}

      <MarginTiles />
    </div>
  );
}
