"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { BoardLine, SaleBoard, SyncResult } from "@/lib/warehouse/saleLines";
import type { SaleAllocationView, SaleCandidate } from "@/lib/warehouse/sales";
import type { ScanResolution } from "@/lib/warehouse/units";
import { newOpKey, whGesture, whGet, whPost } from "../_lib/api";
import { useWarehouse } from "../_lib/context";
import { fmtAge, fmtDateTime, itemTitle, ownerLabel, ownerTone, plural } from "../_lib/format";
import { useLoad } from "../_lib/hooks";
import { PairRef, ReasonModal, ReturnModal, saleChannelName } from "../_components/sales";
import { FeedbackBanner, ScanInput, useScanFlow } from "../_components/scan";
import { Btn, Card, Chip, EmptyState, ErrorNote, Loading, Notice, PageHeader, Tabs, Thumb, cx, inputCls } from "../_components/ui";
import { Todo } from "./Todo";

type BoardResponse = { board: SaleBoard; lastSync: SyncResult | null };
type ScanAnswer = { scan: ScanResolution; sale: { active: SaleAllocationView | null; lastSale: SaleAllocationView | null } | null };
type TabId = "prepare" | "name" | "putback" | "elsewhere" | "dismissed" | "recent";

type Ask = {
  title: string;
  text?: string;
  initial?: string;
  confirmLabel: string;
  optional?: boolean;
  danger?: boolean;
  run: (reason: string) => Promise<void>;
};

function LineHead({ line }: { line: BoardLine }) {
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-base font-semibold text-slate-900 dark:text-slate-100">{line.orderRef}</span>
        <Chip>{saleChannelName(line.channel)}</Chip>
        {line.express ? <Chip tone="amber">Express</Chip> : null}
        {line.quantity > 1 ? <Chip tone="blue">{line.quantity} unités</Chip> : null}
      </div>
      <div className="mt-0.5 truncate text-xs text-slate-500 dark:text-slate-400">
        {line.customerName ?? "Client non précisé"} · commandée {fmtAge(line.orderDate ?? line.firstSeenAt)}
      </div>
    </div>
  );
}

function LineArticle({ line }: { line: BoardLine }) {
  const image = line.candidates[0]?.itemImageUrl ?? line.reserved[0]?.itemImageUrl ?? line.shipped[0]?.itemImageUrl ?? null;
  return (
    <div className="flex min-w-0 items-center gap-3">
      <Thumb src={image} size={44} />
      <div className="min-w-0">
        <div className="truncate text-sm font-medium text-slate-900 dark:text-slate-100">{line.productName}</div>
        <div className="text-xs text-slate-500 dark:text-slate-400">
          {line.sizeLabel ? `Taille ${line.sizeLabel}` : "Taille non précisée"}
          {line.gtin ? <span className="ml-2 font-mono">{line.gtin}</span> : null}
        </div>
      </div>
    </div>
  );
}

function CandidateRow({ c, action, onPick, disabled }: { c: SaleCandidate; action: string; onPick: () => void; disabled: boolean }) {
  const blocked = c.blockers.length > 0;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <PairRef unitId={c.unitId} shortRef={c.shortRef} location={c.locationCode ?? "Sans emplacement"} />
      <Chip tone={ownerTone(c.ownerKind)}>{ownerLabel(c.ownerKind, c.ownerName)}</Chip>
      {c.blockers.map((b) => (
        <Chip key={b} tone="red">
          {b}
        </Chip>
      ))}
      {c.warnings.length ? (
        <Chip tone="amber" title={c.warnings.join(" ")}>
          dépôt en stockage seul
        </Chip>
      ) : null}
      <Btn size="sm" variant={blocked ? "secondary" : "primary"} disabled={disabled || blocked} onClick={onPick} title={blocked ? `Paire non utilisable : ${c.blockers.join(", ")}` : undefined}>
        {action}
      </Btn>
    </div>
  );
}

function Row({ children }: { children: ReactNode }) {
  return <li className="grid gap-3 border-b border-slate-100 px-4 py-3 last:border-0 dark:border-slate-800 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)_minmax(0,2.3fr)] lg:items-center">{children}</li>;
}

/**
 * Owner only: warehouse staff are here for the logistics, not the purchases. Any other role is sent to its own
 * screen: Emballage once it really ships (WAREHOUSE_SHIP_LIVE=1), /scan before. The owner reaches the page from
 * the staff menu's Legacy group.
 */
export default function WarehouseOrdersPage() {
  const wh = useWarehouse();
  const router = useRouter();
  const role = wh.role;
  useEffect(() => {
    if (!role || role === "admin") return;
    let cancelled = false;
    fetch("/api/ops/me", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .catch(() => null)
      .then((body) => {
        if (!cancelled) router.replace(body?.shipLive === true ? "/warehouse/emballage" : "/scan");
      });
    return () => {
      cancelled = true;
    };
  }, [role, router]);
  if (role !== "admin") return <Loading label={role ? "Page réservée à l'admin, redirection…" : "Chargement…"} />;
  return <WarehouseOrdersBoard />;
}

function WarehouseOrdersBoard() {
  const wh = useWarehouse();
  const [tab, setTab] = useState<TabId>("prepare");
  const [ask, setAsk] = useState<Ask | null>(null);
  const [returning, setReturning] = useState<SaleAllocationView | null>(null);
  const [recentSearch, setRecentSearch] = useState("");

  // Every visit asks the channels once (the server answers from memory when it was asked less than 20 s ago).
  const state = useLoad<BoardResponse>(() => whPost<BoardResponse>("sales/sync", {}), [], { intervalMs: 60_000 });
  const board = state.data?.board ?? null;
  const refresh = useCallback(async () => {
    state.setData(await whGet<BoardResponse>("sales/board"));
  }, [state]);

  const recent = useLoad<{ items: SaleAllocationView[] }>(() => whGet("sales/recent", { q: recentSearch.trim() || null, limit: 60 }), [recentSearch, tab], { enabled: tab === "recent" });

  const flow = useScanFlow(async (code) => {
    const res = await whGet<ScanAnswer>("sales/scan", { code });
    if (res.scan.kind !== "UNIT") {
      flow.notify("warn", "Scanner l'étiquette d'une paire.", "hint" in res.scan ? res.scan.hint : undefined);
      return;
    }
    const unit = res.scan.unit;
    if (res.sale?.active) {
      flow.notify("info", `Paire déjà réservée pour la commande ${res.sale.active.orderRef}.`);
      return;
    }
    if (unit.presence === "OUT" && unit.outReason === "SOLD" && res.sale?.lastSale) {
      setReturning(res.sale.lastSale);
      flow.notify("info", `Paire vendue (commande ${res.sale.lastSale.orderRef}) : enregistrer son retour ?`);
      return;
    }
    if (unit.presence !== "PRESENT") {
      flow.notify("warn", "Cette paire n'est pas comptée en stock : ouvrir sa fiche pour la retrouver.");
      return;
    }
    const waiting = (l: BoardLine) => l.missing > 0 && l.candidates.some((c) => c.unitId === unit.id);
    const toPrepare = board?.toPrepare.find(waiting);
    if (toPrepare) {
      await reserve(toPrepare, unit.id);
      return;
    }
    const toName = board?.toName.find(waiting);
    if (toName) {
      await shipDirect(toName, unit.id);
      return;
    }
    flow.notify("warn", "Aucune commande n'attend cette paire.", `${itemTitle(unit.itemBrand, unit.itemName)} ${unit.itemSizeLabel ?? ""}`);
  });

  const reserve = async (line: BoardLine, unitId: string) => {
    const r = await whGesture<{ warnings: string[] }>("sales/reserve", { opKey: newOpKey("rs"), unitId, channel: line.channel, lineRef: line.lineRef });
    flow.notify(r.warnings.length ? "warn" : "ok", `Paire réservée pour la commande ${line.orderRef}.`, r.warnings.join(" ") || "La prendre en rayon depuis « Prélèvement ».");
    await refresh();
  };
  const shipDirect = async (line: BoardLine, unitId: string) => {
    const r = await whGesture<{ warnings: string[] }>("sales/ship-direct", { opKey: newOpKey("sd"), unitId, channel: line.channel, lineRef: line.lineRef });
    flow.notify(r.warnings.length ? "warn" : "ok", `Sortie enregistrée pour la commande ${line.orderRef}.`, r.warnings.join(" ") || undefined);
    await refresh();
  };
  const allocationAction = async (a: SaleAllocationView, action: "release" | "ship" | "cancel-shipment", reason: string, done: string) => {
    await whGesture(`sales/allocations/${a.id}/${action}`, { opKey: newOpKey("al"), reason, note: reason || null });
    flow.notify("ok", done);
    await Promise.all([refresh(), tab === "recent" ? recent.reload() : Promise.resolve()]);
  };

  const askRelease = (a: SaleAllocationView, initial = "") =>
    setAsk({
      title: `Libérer la paire ${a.shortRef.toUpperCase()}`,
      text: "La paire reste à sa place et redevient disponible pour une autre commande.",
      initial,
      confirmLabel: "Libérer la paire",
      run: (reason) => allocationAction(a, "release", reason, "Réservation libérée : la paire est de nouveau disponible."),
    });
  const askShip = (a: SaleAllocationView) =>
    setAsk({
      title: `La paire ${a.shortRef.toUpperCase()} est partie ?`,
      text: `Enregistre la sortie du stock pour la commande ${a.orderRef}. À utiliser quand le colis est parti mais que l'expédition n'est pas remontée toute seule.`,
      confirmLabel: "Enregistrer la sortie",
      optional: true,
      run: (reason) => allocationAction(a, "ship", reason, "Sortie enregistrée."),
    });
  const askCancelShipment = (a: SaleAllocationView) =>
    setAsk({
      title: `Annuler la sortie de ${a.shortRef.toUpperCase()}`,
      text: "La paire n'est pas partie (mauvaise paire scannée, colis pas remis). Elle retourne à sa place d'avant, dans l'état d'avant. Pour une paire revenue d'un client, utiliser « Retour ».",
      confirmLabel: "Annuler la sortie",
      danger: true,
      run: (reason) => allocationAction(a, "cancel-shipment", reason, "Sortie annulée : la paire est de nouveau en stock."),
    });
  const askDismiss = (line: BoardLine, initial: string) =>
    setAsk({
      title: `Écarter la commande ${line.orderRef}`,
      text: "La ligne ne demandera plus de paire du stock étiqueté. Elle reste visible dans « Écartées » et peut être rétablie.",
      initial,
      confirmLabel: "Écarter",
      run: async (reason) => {
        await whPost("sales/lines/dismiss", { channel: line.channel, lineRef: line.lineRef, reason });
        flow.notify("ok", "Ligne écartée.");
        await refresh();
      },
    });
  const restore = (line: BoardLine) =>
    flow.run(async () => {
      await whPost("sales/lines/restore", { channel: line.channel, lineRef: line.lineRef });
      flow.notify("ok", "Ligne rétablie.");
      await refresh();
    });

  // Land on the first tab that asks for something.
  const [landed, setLanded] = useState(false);
  useEffect(() => {
    if (!board || landed) return;
    setLanded(true);
    if (board.toPrepare.length === 0) {
      if (board.toName.length) setTab("name");
      else if (board.toPutBack.length) setTab("putback");
    }
  }, [board, landed]);

  if (state.loading && !board) return <Loading label="Lecture des commandes…" />;
  if (state.error && !board) return <ErrorNote error={state.error} onRetry={() => void state.reload()} />;
  if (!board) return null;

  if (!board.enabled) {
    return (
      <>
        <PageHeader title="Commandes" subtitle="Ce qu'il y a à traiter aujourd'hui, puis quelle paire part pour quelle commande." />
        {/* Purchases, buyer verdicts and customer mail hints are the owner's: never on a warehouse-staff screen. */}
        {wh.role === "admin" ? <Todo /> : null}
        <Notice tone="amber">
          Le lien entre les commandes et le stock étiqueté n'est pas encore activé sur ce serveur. Une fois activé, cette page liste aussi les commandes à servir depuis le stock, l'emplacement de chaque
          paire, et enregistre la sortie de la bonne paire quand le colis part. L'expédition se fait depuis <Link className="font-semibold underline" href="/warehouse/emballage">Emballage</Link>.
        </Notice>
      </>
    );
  }

  const busy = flow.busy || wh.readOnly;
  const sync = state.data?.lastSync ?? null;
  const problems = sync?.problems ?? [];

  const reservedList = (line: BoardLine, opts: { release?: string; ship?: boolean }) =>
    line.reserved.map((a) => (
      <div key={a.id} className="flex flex-wrap items-center gap-2">
        <PairRef unitId={a.unitId} shortRef={a.shortRef} location={a.locationCode ?? (a.presence === "PRESENT" ? "Sans emplacement" : "Introuvable")} />
        <Chip tone={a.presence === "PRESENT" ? "green" : "red"}>{a.presence === "PRESENT" ? "Réservée" : "Réservée, paire introuvable"}</Chip>
        <Chip tone={ownerTone(a.ownerKind)}>{ownerLabel(a.ownerKind, a.ownerName)}</Chip>
        {opts.ship ? (
          <Btn size="sm" disabled={busy} onClick={() => askShip(a)}>
            Partie
          </Btn>
        ) : null}
        <Btn size="sm" variant={opts.release ? "primary" : "ghost"} disabled={busy} onClick={() => askRelease(a, opts.release ?? "")}>
          {opts.release ? "Remise en place" : "Libérer"}
        </Btn>
      </div>
    ));

  return (
    <>
      <PageHeader
        title="Commandes"
        subtitle="Ce qu'il y a à traiter aujourd'hui, puis quelle paire part pour quelle commande : préparer, sortir, remettre en place."
        actions={
          <>
            <span className="text-xs text-slate-500 dark:text-slate-400">{sync ? `Commandes lues ${fmtAge(sync.at)}` : "Commandes non lues"}</span>
            <Btn busy={state.loading} onClick={() => void whPost<BoardResponse>("sales/sync", { force: true }).then(state.setData).catch(flow.notifyError)}>
              Actualiser
            </Btn>
            <Link href="/warehouse/prelevement" className="inline-flex min-h-[44px] items-center rounded-lg border border-[#02B334] bg-[#02C73A] px-4 text-sm font-semibold text-slate-950 hover:bg-[#02B334]">
              Prélever
            </Link>
          </>
        }
      />

      {/* Purchases, buyer verdicts and customer mail hints are the owner's: never on a warehouse-staff screen. */}
      {wh.role === "admin" ? <Todo /> : null}

      <div className="mb-4 space-y-3">
        <ScanInput prompt="Scanner une paire" hint="Paire en stock : elle est réservée pour la commande qui l'attend. Paire vendue : son retour est proposé." busy={flow.busy} disabled={wh.readOnly} onScan={flow.submit} />
        <FeedbackBanner feedback={flow.feedback} />
        {problems.length ? (
          <Notice tone="red">
            {plural(problems.length, "Une paire réservée n'a pas pu sortir", `${problems.length} paires réservées n'ont pas pu sortir`)} alors que le colis est parti (commande {problems.map((p) => p.orderRef).join(", ")}) : voir «
            Parties sans paire ».
          </Notice>
        ) : null}
      </div>

      <Tabs<TabId>
        value={tab}
        onChange={setTab}
        tabs={[
          { id: "prepare", label: "À préparer", count: board.toPrepare.length, tone: board.counts.toPick ? "amber" : "green" },
          { id: "name", label: "Parties sans paire", count: board.toName.length, tone: board.toName.length ? "red" : "slate" },
          { id: "putback", label: "À remettre en place", count: board.toPutBack.length, tone: board.toPutBack.length ? "red" : "slate" },
          { id: "elsewhere", label: "Hors stock étiqueté", count: board.elsewhere.length },
          { id: "dismissed", label: "Écartées", count: board.dismissed.length },
          { id: "recent", label: "Sorties et retours" },
        ]}
      />

      <Card flush className="mt-3">
        {tab === "prepare" ? (
          board.toPrepare.length === 0 ? (
            <EmptyState title="Rien à préparer">Aucune commande n'attend une paire du stock étiqueté.</EmptyState>
          ) : (
            <ul>
              {board.toPrepare.map((line) => (
                <Row key={line.id}>
                  <LineHead line={line} />
                  <LineArticle line={line} />
                  <div className="space-y-2">
                    {reservedList(line, { ship: true })}
                    {line.missing > 0 ? (
                      line.candidates.length ? (
                        <>
                          {line.candidates.slice(0, 3).map((c) => (
                            <CandidateRow key={c.unitId} c={c} action="Réserver" disabled={busy} onPick={() => void flow.run(() => reserve(line, c.unitId))} />
                          ))}
                          {line.candidates.length > 3 ? <div className="text-xs text-slate-500">+ {line.candidates.length - 3} autres paires de ce modèle en stock</div> : null}
                        </>
                      ) : (
                        <Notice tone="amber">Plus de paire libre de ce modèle dans le stock étiqueté.</Notice>
                      )
                    ) : (
                      <div className="text-xs font-medium text-[#0A7A2C] dark:text-emerald-300">Prête : la sortie s'enregistre toute seule quand le colis part.</div>
                    )}
                    {line.reserved.length === 0 ? (
                      <Btn size="sm" variant="ghost" disabled={busy} onClick={() => askDismiss(line, "Servie depuis un autre stock")}>
                        Pas servie depuis ce stock
                      </Btn>
                    ) : null}
                  </div>
                </Row>
              ))}
            </ul>
          )
        ) : null}

        {tab === "name" ? (
          board.toName.length === 0 ? (
            <EmptyState title="Tout est en ordre">Chaque colis parti a sa paire sortie du stock.</EmptyState>
          ) : (
            <ul>
              {board.toName.map((line) => (
                <Row key={line.id}>
                  <div>
                    <LineHead line={line} />
                    <div className="mt-1 text-xs text-slate-500">Colis parti {fmtAge(line.closedAt)}</div>
                  </div>
                  <LineArticle line={line} />
                  <div className="space-y-2">
                    {reservedList(line, { ship: true })}
                    {line.missing > 0 && line.candidates.length ? (
                      <>
                        <div className="text-xs font-medium text-slate-600 dark:text-slate-300">Le colis est parti sans qu'une paire soit sortie du stock. Laquelle était dedans ?</div>
                        {line.candidates.slice(0, 4).map((c) => (
                          <CandidateRow key={c.unitId} c={c} action="C'est celle-ci" disabled={busy} onPick={() => void flow.run(() => shipDirect(line, c.unitId))} />
                        ))}
                      </>
                    ) : null}
                    <Btn size="sm" variant="ghost" disabled={busy} onClick={() => askDismiss(line, "Aucune paire du stock étiqueté dans ce colis")}>
                      Aucune de ces paires
                    </Btn>
                  </div>
                </Row>
              ))}
            </ul>
          )
        ) : null}

        {tab === "putback" ? (
          board.toPutBack.length === 0 ? (
            <EmptyState title="Rien à remettre en place">Aucune commande annulée ne garde une paire réservée.</EmptyState>
          ) : (
            <ul>
              {board.toPutBack.map((line) => (
                <Row key={line.id}>
                  <div>
                    <LineHead line={line} />
                    <div className="mt-1 text-xs font-medium text-red-700 dark:text-red-300">{line.stateNote ?? "Commande annulée"}</div>
                  </div>
                  <LineArticle line={line} />
                  <div className="space-y-2">
                    <div className="text-xs text-slate-600 dark:text-slate-300">Rien ne partira : remettre la paire à sa place, puis confirmer.</div>
                    {reservedList(line, { release: "Commande annulée, paire remise en place", ship: true })}
                  </div>
                </Row>
              ))}
            </ul>
          )
        ) : null}

        {tab === "elsewhere" ? (
          board.elsewhere.length === 0 ? (
            <EmptyState title="Aucune ligne">Toutes les commandes en cours ont une paire dans le stock étiqueté.</EmptyState>
          ) : (
            <ul>
              {board.elsewhere.map((line) => (
                <Row key={line.id}>
                  <LineHead line={line} />
                  <LineArticle line={line} />
                  <div className="text-sm text-slate-600 dark:text-slate-300">
                    Aucune paire étiquetée de ce modèle : la commande est servie depuis un autre stock (ancien stock, magasin). L'expédier depuis{" "}
                    <Link href="/warehouse/emballage" className="font-semibold underline">
                      Emballage
                    </Link>
                    .
                  </div>
                </Row>
              ))}
            </ul>
          )
        ) : null}

        {tab === "dismissed" ? (
          board.dismissed.length === 0 ? (
            <EmptyState title="Aucune ligne écartée" />
          ) : (
            <ul>
              {board.dismissed.map((line) => (
                <Row key={line.id}>
                  <LineHead line={line} />
                  <LineArticle line={line} />
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm text-slate-600 dark:text-slate-300">
                      Écartée {fmtAge(line.dismissedAt)} : {line.dismissReason}
                    </span>
                    {reservedList(line, { ship: true })}
                    <Btn size="sm" disabled={busy} onClick={() => void restore(line)}>
                      Rétablir
                    </Btn>
                  </div>
                </Row>
              ))}
            </ul>
          )
        ) : null}

        {tab === "recent" ? (
          <div>
            <div className="border-b border-slate-100 p-3 dark:border-slate-800">
              <input value={recentSearch} onChange={(e) => setRecentSearch(e.target.value)} placeholder="Commande, modèle, GTIN ou début du code de la paire" className={cx(inputCls, "max-w-md")} />
            </div>
            {recent.loading && !recent.data ? (
              <Loading />
            ) : recent.error ? (
              <ErrorNote error={recent.error} onRetry={() => void recent.reload()} className="m-3" />
            ) : (recent.data?.items.length ?? 0) === 0 ? (
              <EmptyState title="Aucune sortie pour vente" />
            ) : (
              <ul>
                {recent.data?.items.map((a) => {
                  const returned = Boolean(a.terms?.returnedAt);
                  const out = a.presence === "OUT" && a.outReason === "SOLD";
                  return (
                    <li key={a.id} className="grid gap-3 border-b border-slate-100 px-4 py-3 last:border-0 dark:border-slate-800 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1.6fr)_minmax(0,1.7fr)] lg:items-center">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-slate-900 dark:text-slate-100">{a.orderRef}</span>
                          <Chip>{saleChannelName(a.channel)}</Chip>
                        </div>
                        <div className="text-xs text-slate-500">Sortie le {fmtDateTime(a.shippedAt)}</div>
                      </div>
                      <div className="flex min-w-0 items-center gap-3">
                        <Thumb src={a.itemImageUrl} size={44} />
                        <div className="min-w-0">
                          <div className="truncate text-sm font-medium text-slate-900 dark:text-slate-100">{itemTitle(a.itemBrand, a.itemName)}</div>
                          <div className="text-xs text-slate-500">{a.itemSizeLabel ? `Taille ${a.itemSizeLabel}` : ""}</div>
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <PairRef unitId={a.unitId} shortRef={a.shortRef} location={out ? null : a.locationCode} />
                        <Chip tone={ownerTone(a.ownerKind)}>{ownerLabel(a.ownerKind, a.ownerName)}</Chip>
                        {returned ? <Chip tone="blue">Revenue le {fmtDateTime(String(a.terms?.returnedAt))}</Chip> : null}
                        {out ? (
                          <>
                            <Btn size="sm" disabled={busy} onClick={() => setReturning(a)}>
                              Retour
                            </Btn>
                            <Btn size="sm" variant="ghost" disabled={busy} onClick={() => askCancelShipment(a)}>
                              Annuler la sortie
                            </Btn>
                          </>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        ) : null}
      </Card>

      <ReasonModal
        open={ask !== null}
        title={ask?.title ?? ""}
        text={ask?.text}
        initial={ask?.initial}
        confirmLabel={ask?.confirmLabel ?? "Confirmer"}
        optional={ask?.optional}
        danger={ask?.danger}
        onClose={() => setAsk(null)}
        onSubmit={(reason) => (ask ? ask.run(reason) : Promise.resolve())}
      />
      <ReturnModal
        sale={returning}
        onClose={() => setReturning(null)}
        onDone={(message) => {
          flow.notify("ok", message);
          void refresh();
          if (tab === "recent") void recent.reload();
        }}
      />
    </>
  );
}
