"use client";

import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { SupplierDto } from "@/lib/supplierOrders/orders";
import type { ToBuyGroup, ToBuyResult } from "@/lib/supplierOrders/toBuy";
import { CURRENCIES, PO_STATUS_LABEL, SUPPLIER_CHANNELS, SUPPLIER_CHANNEL_LABEL, type PoStatus } from "@/lib/supplierOrders/types";
import { fmtAge, type Tone } from "../_lib/format";
import { useLoad } from "../_lib/hooks";
import { Btn, Chip, EmptyState, ErrorNote, Field, Loading, Modal, Notice, Thumb, Toggle, cx, inputCls } from "../_components/ui";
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
  const data = useLoad<ToBuyResult>(() => soFetch<ToBuyResult & { ok: boolean }>("/to-buy"), [], { enabled: open });
  const [picked, setPicked] = useState<Set<string>>(new Set());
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
    setError(null);
    setQuery("");
  }, [open]);

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const all = data.data?.groups ?? [];
    if (!q) return all;
    return all.filter((g) => [g.productName, g.sizeLabel, g.gtin, ...g.units.map((u) => u.orderRef)].some((v) => String(v ?? "").toLowerCase().includes(q)));
  }, [data.data, query]);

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

  const creating = Boolean(suppliers);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const unitIds = [...picked];
      if (creating) {
        const r = await soFetch<{ id: string; reference: string; skipped: { text: string }[] }>("", { method: "POST", body: { supplierId: chosen, unitIds } });
        onCreated?.(r);
      } else {
        const r = await soFetch<{ added: number; skipped: { text: string }[] }>(`/${orderId}/lines`, { method: "POST", body: { unitIds } });
        onAdded?.(r);
      }
    } catch (err) {
      setError((err as Error).message);
      void data.reload();
    } finally {
      setBusy(false);
    }
  };

  const allFree = groups.flatMap((g) => free(g).map((u) => u.id));
  const everything = allFree.length > 0 && allFree.every((id) => picked.has(id));

  return (
    <Modal
      open={open}
      onClose={onClose}
      wide
      title={creating ? "Créer depuis les commandes à acheter" : "Ajouter des commandes à acheter"}
      footer={
        <>
          <Btn onClick={onClose}>Annuler</Btn>
          <Btn variant="primary" busy={busy} disabled={!picked.size || (creating && !chosen)} onClick={() => void submit()}>
            {creating ? `Créer le brouillon (${picked.size} ${picked.size > 1 ? "paires" : "paire"})` : `Ajouter ${picked.size} ${picked.size > 1 ? "paires" : "paire"}`}
          </Btn>
        </>
      }
    >
      <div className="space-y-3">
        <p className="text-sm text-slate-600 dark:text-slate-300">
          Les paires des commandes client que personne n&apos;a achetées et qu&apos;aucune paire en rayon ne sert. Une ligne par paire : elle reste reliée à sa commande client.
        </p>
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
        {error ? <Notice tone="red">{error}</Notice> : null}
        {data.data?.warnings.map((w) => (
          <Notice key={w} tone="amber">
            {w}
          </Notice>
        ))}
        <div className="flex flex-wrap items-center gap-2">
          <input className={cx(inputCls, "max-w-xs")} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filtrer : modèle, taille, commande…" />
          <Btn size="sm" disabled={!allFree.length} onClick={() => toggle(allFree, !everything)}>
            {everything ? "Tout désélectionner" : "Tout sélectionner"}
          </Btn>
          <span className="text-xs text-slate-500 dark:text-slate-400">{data.data ? `${data.data.free} paire(s) à acheter libre(s) sur ${data.data.count}` : null}</span>
        </div>
        {data.loading && !data.data ? <Loading label="Lecture du carnet de commandes…" /> : null}
        <ErrorNote error={data.error} onRetry={() => void data.reload()} />
        {data.data && !groups.length ? <EmptyState title="Rien à acheter">Toutes les paires des commandes client sont achetées ou servies par le stock.</EmptyState> : null}
        <div className="divide-y divide-slate-100 rounded-lg border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
          {groups.map((g) => {
            const ids = free(g).map((u) => u.id);
            const all = ids.length > 0 && ids.every((id) => picked.has(id));
            const some = ids.some((id) => picked.has(id));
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
                      {g.gtin ? <span className="ml-2 font-mono">{g.gtin}</span> : null}
                    </span>
                  </span>
                  {g.express ? <Chip tone="amber">Express</Chip> : null}
                  <Chip tone={ids.length ? "blue" : "slate"}>× {g.units.length}</Chip>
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
                      {u.issue === "SUPPLIER_CANCELLED" ? <Chip tone="red">Achat annulé</Chip> : null}
                      {u.onOrder ? <Chip tone="slate">déjà sur {u.onOrder.reference}</Chip> : null}
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </div>
      </div>
    </Modal>
  );
}
