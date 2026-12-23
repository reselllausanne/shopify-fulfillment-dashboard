"use client";

import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { SupplierDto } from "@/lib/supplierOrders/orders";
import type { RestockItem, RestockResult } from "@/lib/supplierOrders/restock";
import type { ToBuyGroup, ToBuyResult } from "@/lib/supplierOrders/toBuy";
import { CURRENCIES, PO_STATUS_LABEL, SUPPLIER_CHANNELS, SUPPLIER_CHANNEL_LABEL, type PoStatus } from "@/lib/supplierOrders/types";
import { fmtAge, type Tone } from "../_lib/format";
import { useLoad } from "../_lib/hooks";
import { Btn, Chip, EmptyState, ErrorNote, Field, Loading, Modal, Notice, Segmented, Tabs, Thumb, Toggle, cx, inputCls } from "../_components/ui";
import { soFetch } from "./client";

export const STATUS_TONE: Record<PoStatus, Tone> = { DRAFT: "slate", ORDERED: "blue", PAID: "blue", SHIPPED: "amber", RECEIVED: "green", CANCELLED: "red" };

export function StatusChip({ status, late }: { status: PoStatus; late?: boolean }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <Chip tone={STATUS_TONE[status]}>{PO_STATUS_LABEL[status]}</Chip>
      {late ? <Chip tone="red">En retard</Chip> : null}
    </span>
  );
}

/** Reception progress, filled by the warehouse scans: « 2/3 reçues ». */
export const receivedWords = (received: number, quantity: number): string => `${received}/${quantity} reçue${received > 1 ? "s" : ""}`;

export type OverflowItem = { label: string; onSelect: () => void };

/**
 * « ⋯ »: the rare manual actions, kept out of sight (a scan or a job updates the state by itself; these are the
 * fallbacks). Fixed position, so a table that scrolls sideways never cuts it; closes on a click outside, Escape or
 * scroll.
 */
export function OverflowMenu({ items, label = "Plus d'actions", disabled }: { items: OverflowItem[]; label?: string; disabled?: boolean }) {
  const [place, setPlace] = useState<CSSProperties | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!place) return;
    const close = () => setPlace(null);
    const outside = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) close();
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("mousedown", outside);
    document.addEventListener("keydown", escape);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("keydown", escape);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [place]);
  if (!items.length) return null;
  const toggle = (anchor: DOMRect) =>
    setPlace((open) => (open ? null : { position: "fixed", top: anchor.bottom + 4, right: Math.max(8, window.innerWidth - anchor.right) }));
  return (
    <div ref={box} className="inline-block">
      <Btn
        size="sm"
        variant="ghost"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={Boolean(place)}
        disabled={disabled}
        onClick={(e) => toggle(e.currentTarget.getBoundingClientRect())}
      >
        <span aria-hidden className="text-base leading-none">
          ⋯
        </span>
      </Btn>
      {place ? (
        <div role="menu" style={place} className="z-50 min-w-[220px] rounded-lg border border-slate-200 bg-white py-1 text-left shadow-lg dark:border-slate-700 dark:bg-slate-900">
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              className="block min-h-[40px] w-full whitespace-nowrap px-3 text-left text-sm text-slate-700 hover:bg-slate-50 focus:bg-slate-50 focus:outline-none dark:text-slate-200 dark:hover:bg-slate-800 dark:focus:bg-slate-800"
              onClick={() => {
                setPlace(null);
                item.onSelect();
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

// ───────────────────────────── Supplier form ─────────────────────────────

type SupplierForm = { name: string; channel: string; phone: string; email: string; website: string; currency: string; leadTimeDays: string; shippingFee: string; notes: string; active: boolean };

const formOf = (s: SupplierDto | null): SupplierForm => ({
  name: s?.name ?? "",
  channel: s?.channel ?? "WHATSAPP",
  phone: s?.phone ?? "",
  email: s?.email ?? "",
  website: s?.website ?? "",
  currency: s?.currency ?? "USD",
  leadTimeDays: s?.leadTimeDays != null ? String(s.leadTimeDays) : "",
  shippingFee: s?.shippingFee != null ? String(s.shippingFee) : "",
  notes: s?.notes ?? "",
  active: s?.active ?? true,
});

/** Add or change a supplier. `supplier` null: a new one. */
export function SupplierModal({ open, supplier, onClose, onSaved }: { open: boolean; supplier: SupplierDto | null; onClose: () => void; onSaved: (s: SupplierDto | null) => void }) {
  const [form, setForm] = useState<SupplierForm>(formOf(supplier));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      setForm(formOf(supplier));
      setError(null);
    }
  }, [open, supplier]);
  const set = <K extends keyof SupplierForm>(k: K, v: SupplierForm[K]) => setForm((f) => ({ ...f, [k]: v }));

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const body = { ...form, leadTimeDays: form.leadTimeDays.trim() || null, shippingFee: form.shippingFee.trim() || null };
      const r = supplier
        ? await soFetch<{ supplier: SupplierDto }>(`/suppliers/${supplier.id}`, { method: "PATCH", body })
        : await soFetch<{ supplier: SupplierDto }>("/suppliers", { method: "POST", body });
      onSaved(r.supplier);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!supplier || !window.confirm(`Supprimer « ${supplier.name} » ?`)) return;
    setBusy(true);
    setError(null);
    try {
      await soFetch(`/suppliers/${supplier.id}`, { method: "DELETE" });
      onSaved(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const phoneHint =
    form.channel === "WHATSAPP" ? "Au format international (+86 138 0013 8000) : le lien WhatsApp ouvre alors directement la discussion." : "Facultatif.";

  return (
    <Modal
      open={open}
      onClose={onClose}
      wide
      title={supplier ? `Fournisseur · ${supplier.name}` : "Nouveau fournisseur"}
      footer={
        <>
          {supplier && supplier.orders === 0 ? (
            <Btn variant="ghost" className="mr-auto text-red-600" disabled={busy} onClick={() => void remove()}>
              Supprimer
            </Btn>
          ) : null}
          <Btn onClick={onClose}>Annuler</Btn>
          <Btn variant="primary" busy={busy} disabled={!form.name.trim()} onClick={() => void save()}>
            Enregistrer
          </Btn>
        </>
      }
    >
      <div className="space-y-3">
        {error ? <Notice tone="red">{error}</Notice> : null}
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Nom">
            <input className={inputCls} value={form.name} onChange={(e) => set("name", e.target.value)} placeholder="Fournisseur Chine" autoFocus />
          </Field>
          <Field label="Commande par">
            <select className={inputCls} value={form.channel} onChange={(e) => set("channel", e.target.value)}>
              {SUPPLIER_CHANNELS.map((c) => (
                <option key={c} value={c}>
                  {SUPPLIER_CHANNEL_LABEL[c]}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Numéro WhatsApp / téléphone" hint={phoneHint}>
            <input className={inputCls} value={form.phone} onChange={(e) => set("phone", e.target.value)} placeholder="+86 …" inputMode="tel" />
          </Field>
          <Field label="E-mail">
            <input className={inputCls} value={form.email} onChange={(e) => set("email", e.target.value)} inputMode="email" />
          </Field>
          <Field label="Site web">
            <input className={inputCls} value={form.website} onChange={(e) => set("website", e.target.value)} placeholder="https://…" />
          </Field>
          <Field label="Monnaie des prix">
            <select className={inputCls} value={form.currency} onChange={(e) => set("currency", e.target.value)}>
              {CURRENCIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Délai habituel (jours)" hint="Date d'arrivée prévue d'une nouvelle commande.">
            <input className={inputCls} value={form.leadTimeDays} onChange={(e) => set("leadTimeDays", e.target.value)} inputMode="numeric" placeholder="21" />
          </Field>
          <Field label="Frais de port habituels" hint={`Par commande, en ${form.currency}.`}>
            <input className={inputCls} value={form.shippingFee} onChange={(e) => set("shippingFee", e.target.value)} inputMode="decimal" placeholder="0.00" />
          </Field>
        </div>
        <Field label="Notes">
          <textarea className={cx(inputCls, "min-h-[80px] py-2")} value={form.notes} onChange={(e) => set("notes", e.target.value)} placeholder="Paiement, contact, conditions…" />
        </Field>
        <Toggle checked={!form.active} onChange={(v) => set("active", !v)} label="Désactivé : plus proposé pour une nouvelle commande" />
      </div>
    </Modal>
  );
}

// ───────────────────────────── Pairs to buy ─────────────────────────────

/**
 * The customer pairs nobody has bought yet (« À acheter » of the Commandes page), to put on a supplier order.
 * `suppliers` given: a new draft (choose the supplier); absent: lines added to the draft `orderId`.
 */
type PickerTab = "orders" | "restock";
type Show = "all" | "toBuy";

/** Pure: does a group or row answer the filter (name, size, barcode, style code, order number). */
const matches = (q: string, values: (string | null | undefined)[]) => !q || values.some((v) => String(v ?? "").toLowerCase().includes(q));

export function ToBuyPicker({
  open,
  onClose,
  suppliers,
  orderId,
  onCreated,
  onAdded,
}: {
  open: boolean;
  onClose: () => void;
  suppliers?: SupplierDto[];
  orderId?: string;
  onCreated?: (r: { id: string; reference: string; skipped: { text: string }[] }) => void;
  onAdded?: (r: { added: number; skipped: { text: string }[] }) => void;
}) {
  const [tab, setTab] = useState<PickerTab>("orders");
  const data = useLoad<ToBuyResult>(() => soFetch<ToBuyResult & { ok: boolean }>("/to-buy"), [], { enabled: open });
  const stock = useLoad<RestockResult>(() => soFetch<RestockResult & { ok: boolean }>("/restock"), [], { enabled: open && tab === "restock" });
  const [picked, setPicked] = useState<Set<string>>(new Set());
  /** Restock quantities by warehouse article. */
  const [qty, setQty] = useState<Record<string, number>>({});
  const [show, setShow] = useState<Show>("all");
  const [onlyMany, setOnlyMany] = useState(true);
  const [supplierId, setSupplierId] = useState("");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const active = useMemo(() => (suppliers ?? []).filter((s) => s.active), [suppliers]);
  // The supplier chosen, or the first active one while none is (or the chosen one went away).
  const chosen = active.some((s) => s.id === supplierId) ? supplierId : (active[0]?.id ?? "");

  useEffect(() => {
    if (!open) return;
    setPicked(new Set());
    setQty({});
    setError(null);
    setQuery("");
    setTab("orders");
  }, [open]);

  const q = query.trim().toLowerCase();
  const groups = useMemo(() => {
    const all = (data.data?.groups ?? [])
      .map((g) => (show === "toBuy" ? { ...g, units: g.units.filter((u) => u.toBuy) } : g))
      .filter((g) => g.units.length);
    return all.filter((g) => matches(q, [g.productName, g.sizeLabel, g.gtin, g.styleCode, ...g.units.map((u) => u.orderRef)]));
  }, [data.data, query, show]); // eslint-disable-line react-hooks/exhaustive-deps

  const items = useMemo(() => {
    const all = stock.data?.items ?? [];
    return all.filter((i) => (!onlyMany || i.received > 1 || (qty[i.itemId] ?? 0) > 0) && matches(q, [i.name, i.brand, i.styleCode, i.sizeLabel, i.gtin]));
  }, [stock.data, query, onlyMany, qty]); // eslint-disable-line react-hooks/exhaustive-deps

  const unitsById = useMemo(() => new Map((data.data?.groups ?? []).flatMap((g) => g.units.map((u) => [u.id, u] as const))), [data.data]);
  const restockPicked = useMemo(() => {
    const byId = new Map((stock.data?.items ?? []).map((i) => [i.itemId, i]));
    return Object.entries(qty)
      .filter(([, n]) => n > 0)
      .map(([id, n]) => ({ item: byId.get(id), n }))
      .filter((x): x is { item: RestockItem; n: number } => Boolean(x.item));
  }, [qty, stock.data]);
  const restockPieces = restockPicked.reduce((s, x) => s + x.n, 0);
  const asRestock = [...picked].filter((id) => unitsById.get(id) && !unitsById.get(id)?.links).length;

  const free = (g: ToBuyGroup) => g.units.filter((u) => !u.onOrder);
  const toggle = (ids: string[], on: boolean) =>
    setPicked((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  const setItemQty = (id: string, n: number) => setQty((prev) => ({ ...prev, [id]: Math.max(0, Math.min(999, Math.floor(Number.isFinite(n) ? n : 0))) }));

  const total = picked.size + restockPieces;
  const creating = Boolean(suppliers);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const unitIds = [...picked];
      const lines = restockPicked.map(({ item, n }) => ({
        productName: item.name,
        sizeLabel: item.sizeLabel,
        gtin: item.gtin,
        sku: item.styleCode,
        imageUrl: item.imageUrl,
        quantity: n,
        unitPrice: null,
        note: "Réassort stock entrepôt",
      }));
      if (creating) {
        const r = await soFetch<{ id: string; reference: string; skipped: { text: string }[] }>("", { method: "POST", body: { supplierId: chosen, unitIds, lines } });
        onCreated?.(r);
      } else {
        const r = await soFetch<{ added: number; skipped: { text: string }[] }>(`/${orderId}/lines`, { method: "POST", body: { unitIds, lines } });
        onAdded?.(r);
      }
    } catch (err) {
      setError((err as Error).message);
      void data.reload();
    } finally {
      setBusy(false);
    }
  };

  const allToBuy = groups.flatMap((g) => free(g).filter((u) => u.toBuy).map((u) => u.id));
  const everything = allToBuy.length > 0 && allToBuy.every((id) => picked.has(id));
  const pieces = (n: number) => `${n} ${n > 1 ? "pièces" : "pièce"}`;

  return (
    <Modal
      open={open}
      onClose={onClose}
      wide
      title={creating ? "Créer depuis les commandes ou le stock" : "Ajouter des commandes ou du réassort"}
      footer={
        <>
          <Btn onClick={onClose}>Annuler</Btn>
          <Btn variant="primary" busy={busy} disabled={!total || (creating && !chosen)} onClick={() => void submit()}>
            {creating ? `Créer le brouillon (${pieces(total)})` : `Ajouter ${pieces(total)}`}
          </Btn>
        </>
      }
    >
      <div className="space-y-3">
        {creating ? (
          active.length ? (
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
          )
        ) : null}
        <Tabs
          tabs={[
            { id: "orders", label: "Commandes client", count: data.data ? data.data.total : null },
            { id: "restock", label: "Réassort du stock", count: restockPieces || null, tone: "blue" },
          ]}
          value={tab}
          onChange={setTab}
        />
        {error ? <Notice tone="red">{error}</Notice> : null}
        <div className="flex flex-wrap items-center gap-2">
          <input className={cx(inputCls, "max-w-xs")} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filtrer : modèle, référence, taille, commande…" />
          {tab === "orders" ? (
            <>
              <Segmented
                value={show}
                onChange={setShow}
                options={[
                  { value: "all", label: `Toutes${data.data ? ` (${data.data.total})` : ""}` },
                  { value: "toBuy", label: `À acheter${data.data ? ` (${data.data.count})` : ""}` },
                ]}
              />
              <Btn size="sm" disabled={!allToBuy.length} onClick={() => toggle(allToBuy, !everything)}>
                {everything ? "Tout désélectionner" : "Sélectionner tout l'« à acheter »"}
              </Btn>
            </>
          ) : (
            <Toggle checked={onlyMany} onChange={setOnlyMany} label="Articles stockés en plusieurs pièces" />
          )}
        </div>

        {tab === "orders" ? (
          <>
            <p className="text-sm text-slate-600 dark:text-slate-300">
              Toutes les commandes client en cours. Une paire que personne n&apos;a achetée reste reliée à sa commande. Une paire déjà achetée (StockX ou ailleurs) va sur la
              commande fournisseur comme réassort : elle arrivera en stock, la commande client garde son achat.
            </p>
            {data.data?.warnings.map((w) => (
              <Notice key={w} tone="amber">
                {w}
              </Notice>
            ))}
            {asRestock ? <Notice tone="blue">{`${asRestock} paire(s) choisie(s) déjà achetée(s) : ajoutée(s) comme réassort, pour le stock.`}</Notice> : null}
            {data.loading && !data.data ? <Loading label="Lecture du carnet de commandes…" /> : null}
            <ErrorNote error={data.error} onRetry={() => void data.reload()} />
            {data.data && !groups.length ? <EmptyState title="Aucune commande">{q ? "Rien ne correspond au filtre." : "Aucune commande client en cours."}</EmptyState> : null}
            <div className="divide-y divide-slate-100 rounded-lg border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
              {groups.map((g) => {
                const ids = free(g).map((u) => u.id);
                const all = ids.length > 0 && ids.every((id) => picked.has(id));
                const some = ids.some((id) => picked.has(id));
                const buy = g.units.filter((u) => u.toBuy).length;
                return (
                  <div key={g.key} className="p-3">
                    <label className="flex cursor-pointer items-center gap-3">
                      <input
                        type="checkbox"
                        className="h-5 w-5 accent-[#02C73A]"
                        checked={all}
                        ref={(el) => {
                          if (el) el.indeterminate = some && !all;
                        }}
                        disabled={!ids.length}
                        onChange={(e) => toggle(ids, e.target.checked)}
                      />
                      <Thumb src={g.imageUrl} size={40} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium text-slate-900 dark:text-slate-100">{g.productName}</span>
                        <span className="block text-xs text-slate-500 dark:text-slate-400">
                          {g.sizeLabel ? `Taille ${g.sizeLabel}` : "Taille non précisée"}
                          {g.styleCode ? <span className="ml-2 font-mono">{g.styleCode}</span> : null}
                          {g.gtin ? <span className="ml-2 font-mono">{g.gtin}</span> : null}
                        </span>
                      </span>
                      {g.express ? <Chip tone="amber">Express</Chip> : null}
                      {buy ? <Chip tone="blue">{`${buy} à acheter`}</Chip> : null}
                      <Chip tone="slate">× {g.units.length}</Chip>
                    </label>
                    <ul className="mt-2 space-y-1 pl-8">
                      {g.units.map((u) => (
                        <li key={u.id} className="flex flex-wrap items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
                          <input type="checkbox" className="h-4 w-4 accent-[#02C73A]" checked={picked.has(u.id)} disabled={Boolean(u.onOrder)} onChange={(e) => toggle([u.id], e.target.checked)} />
                          <span className="font-medium text-slate-800 dark:text-slate-100">{u.orderRef}</span>
                          <span>{u.channelLabel}</span>
                          {u.customerName ? <span>· {u.customerName}</span> : null}
                          <span>· {fmtAge(u.orderedAt)}</span>
                          {u.express ? <Chip tone="amber">Express</Chip> : null}
                          {u.issue === "SUPPLIER_CANCELLED" ? <Chip tone="red">Achat annulé</Chip> : u.toBuy ? <Chip tone="blue">À acheter</Chip> : <Chip tone="slate">{u.stateText}</Chip>}
                          {!u.links && picked.has(u.id) ? <Chip tone="green">réassort</Chip> : null}
                          {u.onOrder ? <Chip tone="slate">déjà sur {u.onOrder.reference}</Chip> : null}
                        </li>
                      ))}
                    </ul>
                  </div>
                );
              })}
            </div>
          </>
        ) : (
          <>
            <p className="text-sm text-slate-600 dark:text-slate-300">
              Les articles de notre stock entrepôt (pas ceux des déposants), commandés ou non : choisir la quantité à recommander. Ils vont sur la commande fournisseur comme
              réassort, sans commande client.
            </p>
            {stock.loading && !stock.data ? <Loading label="Lecture du stock de l'entrepôt…" /> : null}
            <ErrorNote error={stock.error} onRetry={() => void stock.reload()} />
            {stock.data && !items.length ? <EmptyState title="Aucun article">{q ? "Rien ne correspond au filtre." : "Aucun article de notre stock."}</EmptyState> : null}
            <div className="divide-y divide-slate-100 rounded-lg border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
              {items.slice(0, 400).map((i) => (
                <div key={i.itemId} className="flex items-center gap-3 p-3">
                  <Thumb src={i.imageUrl} size={40} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-slate-900 dark:text-slate-100">{i.name}</span>
                    <span className="block text-xs text-slate-500 dark:text-slate-400">
                      {i.sizeLabel ? `Taille ${i.sizeLabel}` : "Taille non précisée"}
                      {i.styleCode ? <span className="ml-2 font-mono">{i.styleCode}</span> : null}
                      {i.gtin ? <span className="ml-2 font-mono">{i.gtin}</span> : null}
                    </span>
                  </span>
                  <Chip tone={i.onShelf ? "green" : "red"}>{`${i.onShelf} en rayon`}</Chip>
                  <Chip tone="slate">{`${i.received} reçue${i.received > 1 ? "s" : ""}`}</Chip>
                  {i.ordered ? <Chip tone="blue">{`${i.ordered} à acheter`}</Chip> : null}
                  <input
                    type="number"
                    min={0}
                    max={999}
                    inputMode="numeric"
                    aria-label={`Quantité à recommander : ${i.name}`}
                    className={cx(inputCls, "w-20 text-right")}
                    value={qty[i.itemId] ? String(qty[i.itemId]) : ""}
                    placeholder="0"
                    onChange={(e) => setItemQty(i.itemId, Number(e.target.value))}
                  />
                </div>
              ))}
            </div>
            {items.length > 400 ? <p className="text-xs text-slate-500 dark:text-slate-400">{`${items.length - 400} autres articles : affiner le filtre.`}</p> : null}
          </>
        )}
      </div>
    </Modal>
  );
}
