"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import type { OrderSummaryDto, SupplierDto } from "@/lib/supplierOrders/orders";
import type { PoStatus } from "@/lib/supplierOrders/types";
import { fmtAge, fmtDate, fmtDateTime, fmtMoney, plural } from "../_lib/format";
import { useLoad } from "../_lib/hooks";
import { Btn, Card, Chip, EmptyState, ErrorNote, Field, Loading, Modal, Notice, PageHeader, Tabs, Td, Th, cx, inputCls, rowCls, tableCls, theadCls } from "../_components/ui";
import { leaveNote, soFetch, useSupplierOrdersBase } from "./client";
import { StatusChip, SupplierModal, ToBuyPicker, receivedWords } from "./parts";

type TabId = "active" | "received" | "cancelled" | "suppliers";
type OrderTab = Exclude<TabId, "suppliers">;
type ListAnswer = { orders: OrderSummaryDto[]; counts: Record<PoStatus, number> };

const TAB_STATUSES: Record<OrderTab, PoStatus[]> = {
  active: ["DRAFT", "ORDERED", "PAID", "SHIPPED"],
  received: ["RECEIVED"],
  cancelled: ["CANCELLED"],
};

const EMPTY: Record<OrderTab, { title: string; text: string }> = {
  active: { title: "Aucune commande en cours", text: "« Créer depuis les commandes ou le stock » prépare un brouillon avec les commandes client en cours ou du réassort du stock." },
  received: { title: "Aucune commande reçue", text: "Les commandes arrivées à l'entrepôt s'affichent ici." },
  cancelled: { title: "Aucune commande annulée", text: "" },
};

function NewOrderModal({ open, suppliers, onClose, onCreated }: { open: boolean; suppliers: SupplierDto[]; onClose: () => void; onCreated: (id: string) => void }) {
  const active = suppliers.filter((s) => s.active);
  const [supplierId, setSupplierId] = useState("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const chosen = active.some((s) => s.id === supplierId) ? supplierId : (active[0]?.id ?? "");

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await soFetch<{ id: string }>("", { method: "POST", body: { supplierId: chosen, notes } });
      setNotes("");
      onCreated(r.id);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Nouvelle commande fournisseur"
      footer={
        <>
          <Btn onClick={onClose}>Annuler</Btn>
          <Btn variant="primary" busy={busy} disabled={!chosen} onClick={() => void create()}>
            Créer le brouillon
          </Btn>
        </>
      }
    >
      <div className="space-y-3">
        <p className="text-sm text-slate-600 dark:text-slate-300">Un brouillon vide : les lignes s&apos;ajoutent ensuite, à la main, depuis les commandes client ou en réassort du stock.</p>
        {error ? <Notice tone="red">{error}</Notice> : null}
        {active.length ? (
          <Field label="Fournisseur">
            <select className={inputCls} value={chosen} onChange={(e) => setSupplierId(e.target.value)}>
              {active.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} · {s.channelLabel} · {s.currency}
                </option>
              ))}
            </select>
          </Field>
        ) : (
          <Notice tone="amber">Aucun fournisseur actif : en ajouter un dans l&apos;onglet Fournisseurs.</Notice>
        )}
        <Field label="Notes">
          <textarea className={cx(inputCls, "min-h-[80px] py-2")} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Facultatif" />
        </Field>
      </div>
    </Modal>
  );
}

function OrdersTable({ orders }: { orders: OrderSummaryDto[] }) {
  const router = useRouter();
  const base = useSupplierOrdersBase();
  return (
    <div className="overflow-x-auto">
      <table className={tableCls}>
        <thead className={theadCls}>
          <tr>
            <Th>Commande</Th>
            <Th>Fournisseur</Th>
            <Th>Étape</Th>
            <Th className="text-right">Paires</Th>
            <Th className="text-right">Total</Th>
            <Th>Arrivée prévue</Th>
            <Th>Suivi</Th>
            <Th>Créée</Th>
          </tr>
        </thead>
        <tbody>
          {orders.map((o) => (
            <tr key={o.id} className={cx(rowCls, "cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50")} onClick={() => router.push(`${base}/${o.id}`)}>
              <Td>
                <Link href={`${base}/${o.id}`} className="font-mono font-medium text-slate-900 hover:underline dark:text-slate-100" onClick={(e) => e.stopPropagation()}>
                  {o.reference}
                </Link>
                {o.supplierRef ? <div className="text-xs text-slate-500 dark:text-slate-400">réf. fournisseur {o.supplierRef}</div> : null}
              </Td>
              <Td>{o.supplier.name}</Td>
              <Td>
                <StatusChip status={o.status} late={o.late} />
              </Td>
              <Td className="text-right tabular-nums">
                {o.totals.pairs}
                {o.totals.received && o.status !== "RECEIVED" && o.status !== "CANCELLED" ? (
                  <div className="text-xs font-medium text-[#0A7A2C] dark:text-emerald-300">{receivedWords(o.totals.received, o.totals.pairs)}</div>
                ) : null}
                {o.lastReceivedAt && o.status !== "RECEIVED" && o.status !== "CANCELLED" ? (
                  <div className="text-xs text-slate-500 dark:text-slate-400">dernière {fmtDateTime(o.lastReceivedAt)}</div>
                ) : null}
                {o.linkedCount ? <div className="text-xs text-slate-500 dark:text-slate-400">{plural(o.linkedCount, "pour un client", "pour des clients")}</div> : null}
              </Td>
              <Td className="text-right tabular-nums">
                {fmtMoney(o.totals.total, o.currency)}
                {o.totals.missingPrices && o.status !== "CANCELLED" ? <div className="text-xs text-[#8A5A00] dark:text-amber-300">{plural(o.totals.missingPrices, "ligne sans prix", "lignes sans prix")}</div> : null}
              </Td>
              <Td>{fmtDate(o.expectedAt)}</Td>
              <Td className="font-mono text-xs">{o.trackingNumber ?? "—"}</Td>
              <Td className="text-xs text-slate-500 dark:text-slate-400">{fmtAge(o.createdAt)}</Td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SuppliersTable({ suppliers, onEdit }: { suppliers: SupplierDto[]; onEdit: (s: SupplierDto) => void }) {
  return (
    <div className="overflow-x-auto">
      <table className={tableCls}>
        <thead className={theadCls}>
          <tr>
            <Th>Fournisseur</Th>
            <Th>Commande par</Th>
            <Th>Numéro</Th>
            <Th>Monnaie</Th>
            <Th className="text-right">Délai</Th>
            <Th className="text-right">Frais de port</Th>
            <Th className="text-right">Commandes</Th>
            <Th />
          </tr>
        </thead>
        <tbody>
          {suppliers.map((s) => (
            <tr key={s.id} className={cx(rowCls, !s.active && "opacity-60")}>
              <Td>
                <div className="font-medium text-slate-900 dark:text-slate-100">{s.name}</div>
                {s.notes ? <div className="max-w-xs truncate text-xs text-slate-500 dark:text-slate-400">{s.notes}</div> : null}
              </Td>
              <Td>
                <span className="inline-flex flex-wrap items-center gap-1">
                  {s.channelLabel}
                  {!s.active ? <Chip>Désactivé</Chip> : null}
                </span>
              </Td>
              <Td>
                {s.phone ? <span className="font-mono text-xs">{s.phone}</span> : "—"}
                {s.channel === "WHATSAPP" && !s.whatsapp ? (
                  <div className="text-xs text-[#8A5A00] dark:text-amber-300">pas au format international</div>
                ) : null}
              </Td>
              <Td>{s.currency}</Td>
              <Td className="text-right tabular-nums">{s.leadTimeDays != null ? plural(s.leadTimeDays, "jour", "jours") : "—"}</Td>
              <Td className="text-right tabular-nums">{fmtMoney(s.shippingFee, s.currency)}</Td>
              <Td className="text-right tabular-nums">{s.orders}</Td>
              <Td className="text-right">
                <Btn size="sm" onClick={() => onEdit(s)}>
                  Modifier
                </Btn>
              </Td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function SupplierOrdersPage() {
  const router = useRouter();
  const base = useSupplierOrdersBase();
  const [tab, setTab] = useState<TabId>("active");
  const [lastOrderTab, setLastOrderTab] = useState<OrderTab>("active");
  const orderTab: OrderTab = tab === "suppliers" ? lastOrderTab : tab;
  const list = useLoad<ListAnswer>(() => soFetch<ListAnswer>(`?status=${TAB_STATUSES[orderTab].join(",")}`), [orderTab]);
  const suppliers = useLoad<{ suppliers: SupplierDto[] }>(() => soFetch<{ suppliers: SupplierDto[] }>("/suppliers?all=1"), []);
  const [picker, setPicker] = useState(false);
  const [newOrder, setNewOrder] = useState(false);
  const [editing, setEditing] = useState<{ supplier: SupplierDto | null } | null>(null);

  const allSuppliers = useMemo(() => suppliers.data?.suppliers ?? [], [suppliers.data]);
  const anyActive = allSuppliers.some((s) => s.active);
  const counts = list.data?.counts;
  const activeCount = counts ? counts.DRAFT + counts.ORDERED + counts.PAID + counts.SHIPPED : null;

  const changeTab = (id: TabId) => {
    setTab(id);
    if (id !== "suppliers") setLastOrderTab(id);
  };

  const open = (id: string) => router.push(`${base}/${id}`);

  return (
    <div className="mx-auto max-w-7xl">
      <PageHeader
        title="Commandes fournisseur"
        subtitle="Les commandes passées à la main chez un fournisseur (Chine sur WhatsApp) : commande, paiement, envoi, arrivée. L'application n'envoie rien au fournisseur."
        actions={
          <>
            <Btn onClick={() => setNewOrder(true)} disabled={!anyActive}>
              Nouvelle commande
            </Btn>
            <Btn variant="primary" onClick={() => setPicker(true)} disabled={!anyActive}>
              Créer depuis les commandes ou le stock
            </Btn>
          </>
        }
      />

      {suppliers.data && !anyActive ? (
        <Notice tone="amber" className="mb-3">
          Aucun fournisseur actif.{" "}
          <button type="button" className="font-semibold underline" onClick={() => setEditing({ supplier: null })}>
            Ajouter le fournisseur
          </button>{" "}
          (nom, numéro WhatsApp, monnaie, délai) avant la première commande.
        </Notice>
      ) : null}

      <Tabs<TabId>
        value={tab}
        onChange={changeTab}
        tabs={[
          { id: "active", label: "En cours", count: activeCount, tone: counts?.SHIPPED ? "amber" : undefined },
          { id: "received", label: "Reçues", count: counts?.RECEIVED ?? null },
          { id: "cancelled", label: "Annulées", count: counts?.CANCELLED ?? null },
          { id: "suppliers", label: "Fournisseurs", count: suppliers.data ? allSuppliers.length : null },
        ]}
      />

      <div className="mt-4 space-y-3">
        {tab === "suppliers" ? (
          <Card
            flush
            title="Fournisseurs"
            subtitle="Un fournisseur avec des commandes se désactive au lieu d'être supprimé."
            actions={
              <Btn size="sm" variant="primary" onClick={() => setEditing({ supplier: null })}>
                Nouveau fournisseur
              </Btn>
            }
          >
            <ErrorNote error={suppliers.error} onRetry={() => void suppliers.reload()} className="m-4" />
            {suppliers.loading && !suppliers.data ? <Loading /> : null}
            {suppliers.data && !allSuppliers.length ? <EmptyState title="Aucun fournisseur">Ajouter le fournisseur en Chine : nom, numéro WhatsApp, monnaie des prix, délai habituel.</EmptyState> : null}
            {allSuppliers.length ? <SuppliersTable suppliers={allSuppliers} onEdit={(s) => setEditing({ supplier: s })} /> : null}
          </Card>
        ) : (
          <Card flush>
            <ErrorNote error={list.error} onRetry={() => void list.reload()} className="m-4" />
            {list.loading && !list.data ? <Loading /> : null}
            {list.data && !list.data.orders.length ? <EmptyState title={EMPTY[orderTab].title}>{EMPTY[orderTab].text || null}</EmptyState> : null}
            {list.data?.orders.length ? <OrdersTable orders={list.data.orders} /> : null}
          </Card>
        )}
      </div>

      <ToBuyPicker
        open={picker}
        onClose={() => setPicker(false)}
        suppliers={allSuppliers}
        onCreated={(r) => {
          setPicker(false);
          if (r.skipped.length) leaveNote(r.id, `${plural(r.skipped.length, "paire non ajoutée", "paires non ajoutées")} : ${r.skipped.map((s) => s.text).join(" · ")}`);
          open(r.id);
        }}
      />
      <NewOrderModal
        open={newOrder}
        suppliers={allSuppliers}
        onClose={() => setNewOrder(false)}
        onCreated={(id) => {
          setNewOrder(false);
          open(id);
        }}
      />
      <SupplierModal
        open={editing !== null}
        supplier={editing?.supplier ?? null}
        onClose={() => setEditing(null)}
        onSaved={() => {
          setEditing(null);
          void suppliers.reload();
          void list.reload();
        }}
      />
    </div>
  );
}
