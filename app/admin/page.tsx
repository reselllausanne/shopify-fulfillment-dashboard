"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { OpenOrdersAnswer } from "@/app/api/admin/open-orders/route";
import { ReturnFileLine } from "@/app/sav/_components/ReturnFileLine";
import { TaskItem } from "@/app/sav/_components/TaskItem";
import { Banner, Btn, cardCls } from "@/app/sav/_components/ui";
import { BuyerStatusWord, TodoBody, useTodo } from "@/app/warehouse/orders/Todo";
import type { OpenOrderRow } from "@/lib/admin/openOrderStages";
import { sectionOf } from "@/lib/orderbook/todoEntries";
import type { SavToday } from "@/lib/sav/today";
import { GalaxusPortalProblems } from "./_components/GalaxusPortal";
import { MarginTiles } from "./_components/MarginTiles";
import { OpenOrdersTable } from "./_components/OpenOrdersTable";
import { PARTNER_TAB, PartnerRequestList, partnerRequestTabs } from "./_components/PartnerRequests";
import { PostAlertList, postAlertTabs } from "./_components/PostAlerts";
import { StockTiles } from "./_components/StockTiles";
import { Systems } from "./_components/Systems";
import { usePoll } from "./_components/usePoll";
import type { PostAlertReport } from "@/lib/lostParcel/postAlerts";
import type { PartnerRequestReport } from "@/app/api/admin/partner-requests/route";
import type { PortalStatus } from "@/lib/galaxus/portalDownload";
import type { PortalSummary } from "@/lib/galaxus/portalReports";

/**
 * The owner's home, in reading order: what stopped running (Systèmes), what waits for him (one card per pile),
 * the figures (sales and margin, the warehouse as a depositor would see it), the tools, then the list of the pile
 * chosen above (long lists stay at the bottom so the head of the page always fits on one screen). Only piles he handles himself are here: packing belongs to the warehouse, a pair already with the
 * customer is never a problem, the SAV decides alone inside Gorgias and its order file.
 */

const EVERY_MS = 120_000;
const TODAY = new Intl.DateTimeFormat("fr-CH", { timeZone: "Europe/Zurich", weekday: "long", day: "numeric", month: "long" });
const TIME = new Intl.DateTimeFormat("fr-CH", { timeZone: "Europe/Zurich", hour: "2-digit", minute: "2-digit" });
const fmtDate = (iso: string) => new Date(iso).toLocaleDateString("fr-CH", { day: "2-digit", month: "2-digit", year: "2-digit", timeZone: "Europe/Zurich" });

/** The screens he opens most, one tap from the home. */
const TOOLS: [string, string, string][] = [
  ["/aubonne/scanner", "Scanner magasin", "Code-barres → prix de revente, achat ou pas"],
  ["/admin/prix-stock", "Prix du stock", "Repricer nos paires comme un déposant"],
  ["/admin/prix-stock?vue=ventes", "Ventes du stock", "Ce qui est parti du rayon"],
  ["/admin/achats", "Achats", "Acheteur automatique, sources, achats à la main"],
  ["/admin/commandes", "Commandes", "Toutes les commandes ouvertes"],
  ["/admin/fournisseurs", "Fournisseurs", "Commandes passées à la main"],
  ["/warehouse/partners", "Déposants", "Accords, tarifs, paiements"],
  ["/warehouse/partners/accounts", "Comptes", "Accès des partenaires"],
  ["/admin/releve-prix", "Prix magasin", "Relevés faits en boutique"],
  ["/admin/ads-analytics", "Pubs", "Dépenses et retour des campagnes"],
];

type View = "problemes" | "achats" | "retours" | "transit" | "toutes";
type Today = SavToday & { role: string };
type Tone = "red" | "amber" | "slate";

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
          <Link href={more.href} className="text-sm font-medium text-slate-700 hover:underline dark:text-slate-200">
            {more.label} →
          </Link>
        ) : null}
      </div>
      {children}
    </section>
  );
}

/** One pile: its size, and whether it opens below (button) or elsewhere (link). */
function Pile({ label, count, tone, hint, active, onClick, href }: { label: string; count: number | null; tone: Tone; hint: string; active?: boolean; onClick?: () => void; href?: string }) {
  const badge =
    count === null || count === 0
      ? "bg-slate-200 text-slate-600 dark:bg-slate-700 dark:text-slate-300"
      : tone === "red"
        ? "bg-red-500 text-white"
        : tone === "amber"
          ? "bg-amber-500 text-white"
          : "bg-slate-500 text-white";
  const cls = `${cardCls} flex w-full items-start justify-between gap-2 !p-3 text-left transition ${active ? "!border-slate-900 dark:!border-[#55b3f3]" : "hover:border-slate-400 dark:hover:border-slate-500"}`;
  const body = (
    <>
      <span className="min-w-0">
        <span className="block text-sm font-semibold text-slate-900 dark:text-slate-100">{label}</span>
        <span className="block text-xs text-slate-500 dark:text-slate-400">{hint}</span>
      </span>
      <span className={`min-w-[1.75rem] shrink-0 rounded-full px-2 text-center text-sm font-semibold leading-6 ${badge}`}>{count ?? "…"}</span>
    </>
  );
  return href ? (
    <Link href={href} className={cls}>
      {body}
    </Link>
  ) : (
    <button type="button" onClick={onClick} aria-pressed={active} className={cls}>
      {body}
    </button>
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
  const questions = usePoll<{ ok: true; open: number; requests: number; tasks: number }>("/api/sav/requests?count=1", EVERY_MS);
  const portal = usePoll<{ ok: true; summary: PortalSummary | null; status: PortalStatus | null }>("/api/admin/galaxus-portal", 10 * 60_000);
  const post = usePoll<{ ok: true } & PostAlertReport>("/api/admin/post-alerts", 10 * 60_000);
  const partnerReq = usePoll<{ ok: true } & PartnerRequestReport>("/api/admin/partner-requests", 5 * 60_000);
  const [view, setView] = useState<View>("problemes");
  const [failure, setFailure] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  useEffect(() => {
    const tab = new URLSearchParams(window.location.search).get("tab");
    if (tab === "toutes" || tab === "achats" || tab === "retours" || tab === "transit") setView(tab);
  }, []);

  const units = todo.data?.units;
  const problems = useMemo(() => (units ?? []).filter((u) => sectionOf(u) === "PROBLEM").length, [units]);
  const toBuy = (units?.length ?? 0) - problems;
  const transit = useMemo(() => (orders.data?.rows ?? []).filter((r) => (r.base === "BOUGHT" || r.base === "IN_TRANSIT") && r.stage !== "PROBLEM"), [orders.data]);
  const returnTasks = sav.data?.tasks ?? [];
  const returnFiles = sav.data?.returnFiles ?? [];
  const otherProblems = (post.data?.alerts.length ?? 0) + (partnerReq.data?.requests.length ?? 0) + (portal.data?.summary?.differences ?? 0);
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

  const listRef = useRef<HTMLDivElement | null>(null);
  const open = (v: View) => () => {
    setView(v);
    requestAnimationFrame(() => listRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }));
  };

  return (
    <div className="mx-auto max-w-6xl space-y-4 p-4">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">Pilotage</h1>
          <p className="text-sm text-slate-600 dark:text-slate-300">
            {TODAY.format(now)}
            {readAt ? ` · carnet lu à ${readAt}` : ""}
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
              if (view === "transit" || view === "retours") setView("toutes");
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

      <Systems />

      {todoError ? <Banner tone="red">Carnet indisponible : {todoError}</Banner> : null}
      {failure ? <Banner tone="red">{failure}</Banner> : null}
      {todo.data?.warnings.map((w) => (
        <Banner key={w} tone="amber">
          {w}
        </Banner>
      ))}

      <nav aria-label="À faire" className="grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-6">
        <Pile label="Problèmes" count={todo.data ? problems + otherProblems : null} tone="red" hint="Achats coincés, colis muets, écarts Galaxus" active={view === "problemes"} onClick={open("problemes")} />
        <Pile label="À acheter" count={todo.data ? toBuy : null} tone="amber" hint="Paires pas encore achetées" active={view === "achats"} onClick={open("achats")} />
        <Pile label="Retours" count={sav.data ? returnTasks.length + returnFiles.length : null} tone="amber" hint="À décider ou en cours" active={view === "retours"} onClick={open("retours")} />
        <Pile label="Questions du SAV" count={questions.data ? questions.data.requests : null} tone="amber" hint="Ce que la SAV te demande" href="/sav/demandes" />
        <Pile label="En route" count={orders.data ? transit.length : null} tone="slate" hint="Achetées, pas encore arrivées" active={view === "transit"} onClick={open("transit")} />
        <Pile label="Toutes" count={orders.data ? orders.data.rows.length : null} tone="slate" hint="Commandes ouvertes" active={view === "toutes"} onClick={open("toutes")} />
      </nav>

      <MarginTiles />

      <section className="space-y-2" aria-label="Stock">
        <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Stock de l&apos;entrepôt</h2>
        <StockTiles />
      </section>

      <nav aria-label="Outils" className="space-y-2">
        <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">Outils</h2>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
          {TOOLS.map(([href, label, hint]) => (
            <Link key={href} href={href} className={`${cardCls} block !p-3 transition hover:border-slate-400 dark:hover:border-slate-500`}>
              <span className="block text-sm font-semibold text-slate-900 dark:text-slate-100">{label}</span>
              <span className="block text-xs text-slate-500 dark:text-slate-400">{hint}</span>
            </Link>
          ))}
        </div>
      </nav>

      <div ref={listRef} className="scroll-mt-4 space-y-4">
      {view === "problemes" ? (
        <Section
          title="Problèmes"
          count={problems + otherProblems}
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

      {view === "achats" ? (
        <Section title="À acheter" count={toBuy} hint="Toutes les paires pas encore achetées ou annulées par le fournisseur, avec le journal de l'acheteur automatique." more={{ href: "/admin/achats", label: "Vue achats" }}>
          <TodoBody isAdmin search={search} section="TO_BUY" todo={todo} onChanged={reloadOrders} />
        </Section>
      ) : null}

      {view === "transit" ? (
        <Section title="En route" count={transit.length} hint="Achetées et pas encore arrivées, sans retard. Rien à faire : elles basculent en « Problèmes » si la promesse passe ou si le colis n'a pas de numéro.">
          {orders.error ? <Banner tone="red">Liste indisponible : {orders.error}</Banner> : null}
          <TransitTable rows={transit} />
        </Section>
      ) : null}

      {view === "toutes" ? <OpenOrdersTable orders={orders} q={search} /> : null}

      {view === "retours" ? (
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

      </div>
    </div>
  );
}
