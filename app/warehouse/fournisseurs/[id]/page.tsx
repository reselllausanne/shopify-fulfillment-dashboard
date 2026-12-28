"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import type { BookReport } from "@/lib/supplierOrders/book";
import { buildWhatsAppMessage, groupLines, whatsappLink } from "@/lib/supplierOrders/message";
import { pictureGroups, picturePages } from "@/lib/supplierOrders/picture";
import type { OrderDto, OrderLineDto, SupplierDto } from "@/lib/supplierOrders/orders";
import { CURRENCIES, PO_STATUS_LABEL, type HistoryEntry, type PoStatus } from "@/lib/supplierOrders/types";
import { fmtDate, fmtDateTime, fmtMoney, plural, type Tone } from "../../_lib/format";
import { useLoad } from "../../_lib/hooks";
import { Btn, Card, Chip, DefList, EmptyState, ErrorNote, Field, Loading, Modal, Notice, PageHeader, Td, Th, Thumb, cx, inputCls, rowCls, tableCls, theadCls } from "../../_components/ui";
import { bookWords, copyText, dateInputValue, soFetch, takeNote, useSupplierOrdersBase } from "../client";
import { OrderPictureModal } from "../OrderPicture";
import { OverflowMenu, StatusChip, ToBuyPicker, receivedWords } from "../parts";

type OrderAnswer = { order: OrderDto; book?: BookReport | null; skipped?: { text: string }[] };
type Flash = { tone: Tone; text: string };
type Method = "POST" | "PATCH" | "DELETE";

// ───────────────────────────── A question before an action ─────────────────────────────

type AskField = {
  key: string;
  label: string;
  initial?: string;
  required?: boolean;
  multiline?: boolean;
  inputMode?: "text" | "numeric" | "decimal";
  placeholder?: string;
  hint?: string;
  /** Half a row on a wide screen. */
  half?: boolean;
};

type Ask = {
  title: string;
  text?: ReactNode;
  fields?: AskField[];
  confirm: string;
  variant?: "primary" | "danger" | "warn";
  tone?: "amber" | "red";
  /** null when it went through (the question closes), else the refusal to show. */
  submit: (values: Record<string, string>) => Promise<string | null>;
};

function AskModal({ ask, onClose }: { ask: Ask | null; onClose: () => void }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setValues(Object.fromEntries((ask?.fields ?? []).map((f) => [f.key, f.initial ?? ""])));
    setError(null);
    setBusy(false);
  }, [ask]);
  if (!ask) return null;
  const fields = ask.fields ?? [];
  const missing = fields.some((f) => f.required && !String(values[f.key] ?? "").trim());
  const submit = async () => {
    if (missing || busy) return;
    setBusy(true);
    setError(null);
    const refusal = await ask.submit(values);
    setBusy(false);
    if (refusal) setError(refusal);
    else onClose();
  };
  return (
    <Modal
      open
      title={ask.title}
      tone={ask.tone}
      wide={fields.length > 3}
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={
        <>
          <Btn onClick={onClose} disabled={busy}>
            Retour
          </Btn>
          <Btn variant={ask.variant ?? "primary"} busy={busy} disabled={missing} onClick={() => void submit()}>
            {ask.confirm}
          </Btn>
        </>
      }
    >
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        {ask.text ? <div className="space-y-2 text-sm text-slate-600 dark:text-slate-300">{ask.text}</div> : null}
        {error ? <Notice tone="red">{error}</Notice> : null}
        {fields.length ? (
          <div className="grid gap-3 sm:grid-cols-2">
            {fields.map((f, i) => (
              <Field key={f.key} label={f.label} hint={f.hint} className={f.half ? "" : "sm:col-span-2"}>
                {f.multiline ? (
                  <textarea
                    className={cx(inputCls, "min-h-[80px] py-2")}
                    value={values[f.key] ?? ""}
                    placeholder={f.placeholder}
                    autoFocus={i === 0}
                    onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
                  />
                ) : (
                  <input
                    className={inputCls}
                    value={values[f.key] ?? ""}
                    placeholder={f.placeholder}
                    inputMode={f.inputMode}
                    autoFocus={i === 0}
                    onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
                  />
                )}
              </Field>
            ))}
          </div>
        ) : null}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

// ───────────────────────────── Pieces ─────────────────────────────

const STEP_LABEL: Record<PoStatus, string> = {
  DRAFT: "Brouillon",
  ORDERED: "Marquer commandée",
  PAID: "Marquer payée",
  SHIPPED: "Marquer expédiée",
  RECEIVED: "Marquer reçue",
  CANCELLED: "Annuler la commande",
};

const LINE_TONE: Record<string, Tone> = { OPEN: "blue", RECEIVED: "green", CANCELLED: "red" };

const ACTION_LABEL: Record<string, string> = {
  CREATE: "Brouillon créé",
  LINES_ADDED: "Lignes ajoutées",
  DETACH: "Ligne détachée",
  EDIT: "Modifiée",
  STATUS: "Étape",
  PAID_LATE: "Paiement noté",
  RECEIVE: "Réception à la main",
  RECEIVE_AUTO: "Réception automatique",
  RECEIVE_UNDONE: "Scan annulé à l'entrepôt",
  CANCEL_LINE: "Ligne annulée",
};

const pairWord = (n: number) => plural(n, "paire", "paires");
const linkCls =
  "inline-flex min-h-[44px] items-center justify-center gap-2 whitespace-nowrap rounded-lg border px-4 text-sm font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-[#02C73A]";

function HistoryList({ entries }: { entries: HistoryEntry[] }) {
  if (!entries.length) return <p className="text-sm text-slate-500 dark:text-slate-400">Rien encore.</p>;
  return (
    <ol className="space-y-2">
      {[...entries].reverse().map((e, i) => (
        <li key={`${e.at}-${i}`} className="text-sm">
          <div className="flex flex-wrap items-center gap-x-2 text-xs text-slate-500 dark:text-slate-400">
            <span>{fmtDateTime(e.at)}</span>
            {e.by ? <span>· {e.by}</span> : null}
          </div>
          <div className="text-slate-800 dark:text-slate-200">
            <span className="font-medium">{ACTION_LABEL[e.action] ?? e.action}</span>
            {e.from && e.to && e.from !== e.to ? ` : ${PO_STATUS_LABEL[e.from] ?? e.from} → ${PO_STATUS_LABEL[e.to] ?? e.to}` : ""}
            {e.note ? <span className="text-slate-600 dark:text-slate-300"> · {e.note}</span> : null}
          </div>
        </li>
      ))}
    </ol>
  );
}

function LineCustomer({ line }: { line: OrderLineDto }) {
  if (!line.orderBookUnitId) return <span className="text-xs text-slate-500 dark:text-slate-400">Pour le stock</span>;
  return (
    <div className="space-y-1">
      {line.unit ? (
        <div className="flex flex-wrap items-center gap-1">
          <span className="font-medium text-slate-900 dark:text-slate-100">{line.unit.orderRef}</span>
          <Chip>{line.unit.channelLabel}</Chip>
          {line.unit.express ? <Chip tone="amber">Express</Chip> : null}
        </div>
      ) : (
        <span className="text-xs text-slate-500 dark:text-slate-400">Commande client</span>
      )}
      {line.unit ? (
        <div className="text-xs text-slate-500 dark:text-slate-400">
          {line.unit.customerName ? `${line.unit.customerName} · ` : ""}carnet : {line.unit.stateLabel.toLowerCase()}
        </div>
      ) : null}
      {line.warning ? <Chip tone="amber">{line.warning}</Chip> : null}
    </div>
  );
}

// ───────────────────────────── The order's own fields ─────────────────────────────

type HeaderForm = { supplierId: string; currency: string; shippingFee: string; supplierRef: string; carrier: string; trackingNumber: string; expectedAt: string; notes: string };

const headerOf = (o: OrderDto): HeaderForm => ({
  supplierId: o.supplier.id,
  currency: o.currency,
  shippingFee: o.shippingFee != null ? String(o.shippingFee) : "",
  supplierRef: o.supplierRef ?? "",
  carrier: o.carrier ?? "",
  trackingNumber: o.trackingNumber ?? "",
  expectedAt: dateInputValue(o.expectedAt),
  notes: o.notes ?? "",
});

function DetailsCard({
  order,
  suppliers,
  save,
}: {
  order: OrderDto;
  suppliers: SupplierDto[];
  save: (patch: Partial<HeaderForm>) => Promise<string | null>;
}) {
  const [form, setForm] = useState<HeaderForm>(headerOf(order));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setForm(headerOf(order));
    setError(null);
  }, [order]);
  const can = (k: keyof HeaderForm) => (order.editable.header as readonly string[]).includes(k);
  const initial = headerOf(order);
  const changed = (Object.keys(form) as (keyof HeaderForm)[]).filter((k) => can(k) && form[k] !== initial[k]);
  const set = (k: keyof HeaderForm, v: string) => setForm((f) => ({ ...f, [k]: v }));
  const choices = suppliers.some((s) => s.id === order.supplier.id) ? suppliers : [{ id: order.supplier.id, name: order.supplier.name, active: order.supplier.active } as SupplierDto, ...suppliers];

  const submit = async () => {
    setBusy(true);
    setError(null);
    const refusal = await save(Object.fromEntries(changed.map((k) => [k, form[k]])));
    setBusy(false);
    if (refusal) setError(refusal);
  };

  const text = (k: keyof HeaderForm, label: string, opts: { placeholder?: string; inputMode?: "decimal" } = {}) => (
    <Field label={label}>
      <input className={inputCls} value={form[k]} disabled={!can(k)} placeholder={opts.placeholder} inputMode={opts.inputMode} onChange={(e) => set(k, e.target.value)} />
    </Field>
  );

  return (
    <Card
      title="Suivi"
      subtitle={order.status === "DRAFT" ? "Le fournisseur et la monnaie changent tant que la commande est un brouillon." : undefined}
      actions={
        changed.length ? (
          <Btn size="sm" variant="primary" busy={busy} onClick={() => void submit()}>
            Enregistrer
          </Btn>
        ) : null
      }
    >
      <div className="space-y-3">
        {error ? <Notice tone="red">{error}</Notice> : null}
        <div className="grid gap-3 sm:grid-cols-2">
          {can("supplierId") ? (
            <Field label="Fournisseur" className="sm:col-span-2">
              <select className={inputCls} value={form.supplierId} onChange={(e) => set("supplierId", e.target.value)}>
                {choices.map((s) => (
                  <option key={s.id} value={s.id} disabled={!s.active && s.id !== order.supplier.id}>
                    {s.name}
                    {!s.active ? " (désactivé)" : ""}
                  </option>
                ))}
              </select>
            </Field>
          ) : null}
          {can("currency") ? (
            <Field label="Monnaie">
              <select className={inputCls} value={form.currency} onChange={(e) => set("currency", e.target.value)}>
                {CURRENCIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </Field>
          ) : null}
          {text("shippingFee", `Frais de port (${order.currency})`, { placeholder: "0.00", inputMode: "decimal" })}
          {text("supplierRef", "Référence du fournisseur", { placeholder: "N° de commande chez lui" })}
          {text("carrier", "Transporteur", { placeholder: "DHL, EMS…" })}
          {text("trackingNumber", "Numéro de suivi")}
          <Field label="Arrivée prévue">
            <input type="date" className={inputCls} value={form.expectedAt} disabled={!can("expectedAt")} onChange={(e) => set("expectedAt", e.target.value)} />
          </Field>
        </div>
        <Field label="Notes">
          <textarea className={cx(inputCls, "min-h-[72px] py-2")} value={form.notes} disabled={!can("notes")} onChange={(e) => set("notes", e.target.value)} />
        </Field>
      </div>
    </Card>
  );
}

// ───────────────────────────── The page ─────────────────────────────

export default function SupplierOrderPage() {
  const params = useParams<{ id: string }>();
  const id = params.id;
  const router = useRouter();
  const base = useSupplierOrdersBase();
  const load = useLoad<{ order: OrderDto }>(() => soFetch<{ order: OrderDto }>(`/${id}`), [id]);
  const order = load.data?.order ?? null;
  const draft = order?.status === "DRAFT";
  const suppliers = useLoad<{ suppliers: SupplierDto[] }>(() => soFetch<{ suppliers: SupplierDto[] }>("/suppliers"), [], { enabled: draft });
  const [flash, setFlash] = useState<Flash[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [picker, setPicker] = useState(false);
  const [picture, setPicture] = useState(false);
  /** Sizes made of several lines whose detail is open. */
  const [opened, setOpened] = useState<Set<string>>(new Set());

  useEffect(() => {
    const note = takeNote(id);
    if (note) setFlash([{ tone: "amber", text: note }]);
  }, [id]);

  const message = useMemo(
    () =>
      order
        ? buildWhatsAppMessage({
            reference: order.reference,
            lines: order.lines.map((l) => ({ productName: l.productName, sizeLabel: l.sizeLabel, sku: l.sku, gtin: l.gtin, quantity: l.quantity, status: l.status })),
          })
        : "",
    [order]
  );
  const wa = useMemo(() => whatsappLink(order?.supplier.phone ?? null, message), [order, message]);
  const noSize = useMemo(() => (order ? order.lines.filter((l) => l.status !== "CANCELLED" && !l.sizeLabel).length : 0), [order]);
  const picturePageCount = useMemo(
    () => (order ? picturePages(pictureGroups(order.lines.map((l) => ({ productName: l.productName, sizeLabel: l.sizeLabel, sku: l.sku, gtin: l.gtin, quantity: l.quantity, status: l.status }))).length) : 1),
    [order]
  );

  /** One block per model, one row per size: the pairs sold and the ones for the stock are added up. */
  const models = useMemo(() => groupLines(order?.lines ?? []), [order]);

  const apply = (r: OrderAnswer, done?: string) => {
    load.setData({ order: r.order });
    const notes: Flash[] = [];
    if (done) notes.push({ tone: "green", text: done });
    if (r.skipped?.length) notes.push({ tone: "amber", text: `${plural(r.skipped.length, "paire non ajoutée", "paires non ajoutées")} : ${r.skipped.map((s) => s.text).join(" · ")}` });
    const words = bookWords(r.book);
    if (words) notes.push(words);
    setFlash(notes);
  };

  /** One change; null when it went through, else the refusal (the order is read again: it may have moved). */
  const call = async (path: string, method: Method, body?: unknown, done?: string): Promise<string | null> => {
    try {
      apply(await soFetch<OrderAnswer>(`/${id}${path}`, { method, body }), done);
      return null;
    } catch (err) {
      void load.reload();
      return (err as Error).message;
    }
  };

  /** A button without a question: the refusal goes to the top of the page. */
  const press = async (key: string, path: string, body?: unknown, done?: string) => {
    setBusy(key);
    setFlash([]);
    const refusal = await call(path, "POST", body, done);
    if (refusal) setFlash([{ tone: "red", text: refusal }]);
    setBusy(null);
  };

  if (!order) {
    return (
      <div className="mx-auto max-w-7xl">
        <BackLink />
        {load.loading ? <Loading /> : null}
        <ErrorNote error={load.error} onRetry={() => void load.reload()} />
      </div>
    );
  }

  const openLines = order.lines.filter((l) => l.status === "OPEN");
  const openPairs = openLines.reduce((n, l) => n + l.quantity, 0);
  const linkedOpen = openLines.filter((l) => l.orderBookUnitId).length;
  const moving = order.status === "ORDERED" || order.status === "PAID" || order.status === "SHIPPED";
  const lineFields = order.editable.lines as readonly string[];
  // A draft is deleted rather than cancelled; a payment noted after the parcel left is not the main step. The
  // reception comes by itself from the warehouse scans: « Marquer reçue » is only a fallback, in « ⋯ ».
  const steps = order.next.filter((to) => !(draft && to === "CANCELLED") && !(moving && to === "RECEIVED"));
  const receiveByHand = moving && order.next.includes("RECEIVED");
  const latePayment = order.status === "SHIPPED" || order.status === "RECEIVED";
  const primary = steps.find((to) => to !== "CANCELLED" && !(to === "PAID" && latePayment));

  const step = (to: PoStatus) => {
    switch (to) {
      case "ORDERED":
        return setAsk({
          title: "Marquer commandée",
          confirm: "Oui, la commande est envoyée",
          text: (
            <>
              <p>À faire une fois le message envoyé au fournisseur : l&apos;application n&apos;envoie rien elle-même.</p>
              {linkedOpen ? (
                <p>
                  {plural(linkedOpen, "paire de commande client passe", "paires de commandes client passent")} « achetée » dans le carnet, et l&apos;acheteur automatique StockX laisse ces
                  lignes de côté pour ne pas les acheter une deuxième fois.
                </p>
              ) : null}
              <p>Ensuite les lignes ne s&apos;ajoutent plus.</p>
            </>
          ),
          submit: () => call("/status", "POST", { to }, "Commande passée en « Commandée »."),
        });
      case "PAID":
        return setAsk({
          title: "Marquer payée",
          confirm: "Marquer payée",
          text: <p>La commande est payée au fournisseur{order.totals.total != null ? ` (${fmtMoney(order.totals.total, order.currency)} sur la commande)` : ""} ?</p>,
          submit: () => call("/status", "POST", { to }, "Paiement noté."),
        });
      case "SHIPPED":
        return setAsk({
          title: "Marquer expédiée",
          confirm: "Marquer expédiée",
          text: <p>Le fournisseur a envoyé le colis. Le numéro de suivi est noté sur les paires des commandes client dans le carnet.</p>,
          fields: [
            { key: "trackingNumber", label: "Numéro de suivi", initial: order.trackingNumber ?? "", placeholder: "Facultatif" },
            { key: "carrier", label: "Transporteur", initial: order.carrier ?? "", placeholder: "DHL, EMS…" },
          ],
          submit: (v) => call("/status", "POST", { to, trackingNumber: v.trackingNumber, carrier: v.carrier }, "Commande passée en « Expédiée »."),
        });
      case "RECEIVED":
        return setAsk({
          title: "Marquer reçue (secours)",
          confirm: `Tout est arrivé (${pairWord(openPairs)})`,
          text: (
            <>
              <p>
                Normalement inutile : chaque paire scannée en réception (lot « Fournisseur ») ferme sa ligne, et la commande passe « Reçue » toute seule
                quand tout est là. Des paires à mettre en stock se scannent en réception, sans passer par ici.
              </p>
              <p>
                Ce secours sert aux paires qui ne passent pas par la réception. Toutes les lignes encore attendues passent en reçues ; si une partie manque,
                utiliser plutôt « ⋯ › Marquer reçu (secours) » ligne par ligne.
              </p>
              {linkedOpen ? <p>Les paires des commandes client deviennent « arrivées » dans le carnet.</p> : null}
              <p>Si ces paires sont quand même scannées dans les 30 jours, elles se rattachent à ces lignes, sans fermer celles d&apos;une autre commande.</p>
            </>
          ),
          submit: () => call("/status", "POST", { to }, "Commande reçue."),
        });
      case "CANCELLED":
        return setAsk({
          title: "Annuler la commande",
          confirm: "Annuler la commande",
          variant: "danger",
          tone: "red",
          text: (
            <>
              <p>La commande ne viendra pas. Elle reste dans la liste « Annulées » avec son historique.</p>
              {linkedOpen ? (
                <p>
                  Les paires des commandes client qu&apos;elle achetait redeviennent « à acheter ». L&apos;acheteur automatique StockX n&apos;est pas relâché : s&apos;il doit
                  les acheter, les relâcher dans Commandes.
                </p>
              ) : null}
            </>
          ),
          fields: [{ key: "reason", label: "Pourquoi ?", required: true, placeholder: "Rupture chez le fournisseur, erreur…" }],
          submit: (v) => call("/status", "POST", { to, reason: v.reason }, "Commande annulée."),
        });
      default:
        return undefined;
    }
  };

  const removeDraft = () =>
    setAsk({
      title: "Supprimer le brouillon",
      confirm: "Supprimer",
      variant: "danger",
      tone: "red",
      text: <p>Le brouillon {order.reference} et ses lignes disparaissent. Les paires des commandes client restent « à acheter ».</p>,
      submit: async () => {
        try {
          await soFetch(`/${id}`, { method: "DELETE" });
          router.push(base);
          return null;
        } catch (err) {
          void load.reload();
          return (err as Error).message;
        }
      },
    });

  const receiveLine = (l: OrderLineDto) =>
    setAsk({
      title: `Marquer reçu (secours) · ligne ${l.lineNo}`,
      confirm: "Marquer reçu",
      text: (
        <>
          <p>
            Seulement pour une paire qui ne passe pas par la réception : une paire scannée dans un lot « Fournisseur » ferme sa ligne toute seule. Scannée
            quand même dans les 30 jours, elle se rattache à cette ligne, sans fermer celle d&apos;une autre commande.
          </p>
          <p>
            {l.productName}
            {l.sizeLabel ? `, taille ${l.sizeLabel}` : ""}
            {l.scanned ? ` : ${receivedWords(l.scanned, l.quantity)} au scan` : ""}.
          </p>
          {l.orderBookUnitId ? <p>La paire de la commande client {l.unit?.orderRef ?? ""} devient « arrivée » dans le carnet.</p> : null}
          {l.quantity > 1 ? <p>Une partie seulement ? Indiquer le nombre arrivé en tout : le reste reste attendu sur une nouvelle ligne.</p> : null}
        </>
      ),
      fields:
        l.quantity > 1
          ? [
              {
                key: "quantity",
                label: `Paires arrivées en tout (sur ${l.quantity}${l.scanned ? `, dont ${l.scanned} déjà scannée${l.scanned > 1 ? "s" : ""}` : ""})`,
                initial: String(l.quantity),
                inputMode: "numeric",
                required: true,
              },
            ]
          : [],
      submit: (v) =>
        call(
          "/receive",
          "POST",
          { lineIds: [l.id], quantity: l.quantity > 1 ? v.quantity : null },
          l.quantity > 1 ? `Ligne ${l.lineNo} : ${pairWord(Number(v.quantity) || 0)} reçue(s).` : `Ligne ${l.lineNo} reçue.`
        ),
    });

  const cancelLine = (l: OrderLineDto) =>
    setAsk({
      title: `Annuler la ligne ${l.lineNo}`,
      confirm: "Annuler la ligne",
      variant: "danger",
      tone: "red",
      text: (
        <>
          <p>
            {l.productName}
            {l.sizeLabel ? `, taille ${l.sizeLabel}` : ""} ne viendra pas.
          </p>
          {l.scanned ? (
            <p>
              {plural(l.scanned, "paire déjà scannée reste reçue", "paires déjà scannées restent reçues")} :{" "}
              {l.quantity - l.scanned > 1 ? `seules les ${l.quantity - l.scanned} autres sont annulées.` : "seule la dernière est annulée."}
            </p>
          ) : null}
          {l.orderBookUnitId ? (
            <p>
              La paire de la commande client {l.unit?.orderRef ?? ""} redevient « à acheter ». L&apos;acheteur automatique StockX n&apos;est pas relâché : s&apos;il doit
              l&apos;acheter, la relâcher dans Commandes.
            </p>
          ) : null}
        </>
      ),
      fields: [{ key: "reason", label: "Pourquoi ?", placeholder: "Facultatif : rupture, taille indisponible…" }],
      submit: (v) => call(`/lines/${l.id}/cancel`, "POST", { reason: v.reason }, `Ligne ${l.lineNo} annulée.`),
    });

  const removeLine = (l: OrderLineDto) =>
    setAsk({
      title: `Retirer la ligne ${l.lineNo}`,
      confirm: "Retirer",
      variant: "danger",
      text: <p>{l.orderBookUnitId ? `La paire de la commande client ${l.unit?.orderRef ?? ""} reste « à acheter ».` : "La ligne disparaît du brouillon."}</p>,
      submit: () => call(`/lines/${l.id}`, "DELETE", undefined, `Ligne ${l.lineNo} retirée.`),
    });

  const detachLine = (l: OrderLineDto) =>
    setAsk({
      title: `Détacher la ligne ${l.lineNo}`,
      confirm: "Détacher",
      variant: "warn",
      text: (
        <p>
          La ligne reste sur la commande mais devient une paire pour le stock. La paire de la commande client {l.unit?.orderRef ?? ""} reste « à acheter ».
        </p>
      ),
      submit: () => call(`/lines/${l.id}`, "PATCH", { orderBookUnitId: null }, `Ligne ${l.lineNo} détachée.`),
    });

  const LINE_FORM: AskField[] = [
    { key: "productName", label: "Modèle", required: true, placeholder: "Nike Dunk Low Panda" },
    { key: "sizeLabel", label: "Taille", half: true, placeholder: "42.5" },
    { key: "quantity", label: "Quantité", half: true, inputMode: "numeric" },
    { key: "sku", label: "Référence (style)", half: true, placeholder: "DD1391-100" },
    { key: "gtin", label: "Code-barres", half: true, inputMode: "numeric" },
    { key: "unitPrice", label: `Prix unitaire (${order.currency})`, half: true, inputMode: "decimal", placeholder: "0.00" },
    { key: "note", label: "Note", half: true },
  ];

  const lineValue = (l: OrderLineDto, key: string): string => {
    const v = (l as unknown as Record<string, unknown>)[key];
    return v === null || v === undefined ? "" : String(v);
  };

  const editLine = (l: OrderLineDto) => {
    const fields = LINE_FORM.filter((f) => lineFields.includes(f.key) && !(f.key === "quantity" && l.orderBookUnitId)).map((f) => ({ ...f, initial: lineValue(l, f.key) }));
    setAsk({
      title: `Ligne ${l.lineNo}`,
      confirm: "Enregistrer",
      text: !draft ? <p>Commande passée : seuls le prix, la référence et la note changent encore.</p> : l.orderBookUnitId ? <p>Reliée à une commande client : une seule paire.</p> : undefined,
      fields,
      submit: async (v) => {
        const patch = Object.fromEntries(fields.filter((f) => v[f.key] !== f.initial).map((f) => [f.key, v[f.key]]));
        if (!Object.keys(patch).length) return null;
        return call(`/lines/${l.id}`, "PATCH", patch, `Ligne ${l.lineNo} enregistrée.`);
      },
    });
  };

  const addLine = () =>
    setAsk({
      title: "Ajouter une ligne",
      confirm: "Ajouter",
      text: <p>Une paire pour le stock (sans commande client). Pour une commande client ou du réassort du stock, passer par « Ajouter des commandes ou du réassort ».</p>,
      fields: LINE_FORM.map((f) => (f.key === "quantity" ? { ...f, initial: "1" } : f)),
      submit: (v) => call("/lines", "POST", { lines: [v] }, "Ligne ajoutée."),
    });

  const saveHeader = (patch: Partial<HeaderForm>) => call("", "PATCH", patch, "Enregistré.");

  const copy = async () => {
    const copied = await copyText(message);
    setFlash([
      {
        tone: copied ? "green" : "amber",
        text: copied
          ? `Message copié : le coller dans WhatsApp et l'envoyer${draft ? ", puis « Marquer commandée »" : ""}.`
          : "Copie automatique impossible : copier le texte affiché.",
      },
    ]);
  };

  const t = order.totals;

  const lineRow = (l: OrderLineDto, sizeLabel: string | null, detail: boolean) => (
    <tr key={l.id} className={cx(rowCls, detail && "bg-slate-50 dark:bg-slate-950/40", l.status === "CANCELLED" && "opacity-60")}>
      <Td className="text-xs text-slate-500 dark:text-slate-400">{l.lineNo}</Td>
      <Td>
        <div className="min-w-[180px] pl-2 text-xs text-slate-500 dark:text-slate-400">
          {l.gtin ? <span className="font-mono">{l.gtin}</span> : null}
          {l.note ? <div>{l.note}</div> : null}
        </div>
      </Td>
      <Td>{sizeLabel ?? <span className="text-amber-700 dark:text-amber-400">manquante</span>}</Td>
      <Td className="text-right tabular-nums">{l.quantity}</Td>
      <Td className="text-right tabular-nums">
        {fmtMoney(l.unitPrice, order.currency)}
        {l.quantity > 1 && l.total != null ? <div className="text-xs text-slate-500 dark:text-slate-400">{fmtMoney(l.total, order.currency)}</div> : null}
      </Td>
      <Td>
        <LineCustomer line={l} />
      </Td>
      <Td>
        <Chip tone={LINE_TONE[l.status] ?? "slate"}>{l.statusLabel}</Chip>
        {l.status !== "CANCELLED" && (l.quantity > 1 || (l.status === "OPEN" && l.scanned > 0)) ? (
          <div className="mt-1 text-xs font-medium text-slate-700 dark:text-slate-200">{receivedWords(l.received, l.quantity)}</div>
        ) : null}
        {l.lastReceivedAt ? (
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {fmtDateTime(l.lastReceivedAt)}
            {l.lastBatchRef ? <span className="font-mono"> · {l.lastBatchRef}</span> : null}
          </div>
        ) : null}
      </Td>
      <Td className="text-right">
        <div className="flex flex-wrap justify-end gap-1">
          {l.status !== "CANCELLED" && order.status !== "CANCELLED" ? (
            <Btn size="sm" onClick={() => editLine(l)}>
              Modifier
            </Btn>
          ) : null}
          {draft && l.orderBookUnitId ? (
            <Btn size="sm" variant="ghost" onClick={() => detachLine(l)}>
              Détacher
            </Btn>
          ) : null}
          {draft ? (
            <Btn size="sm" variant="ghost" className="text-red-600 dark:text-red-400" onClick={() => removeLine(l)}>
              Retirer
            </Btn>
          ) : null}
          {moving && l.status === "OPEN" ? (
            <Btn size="sm" variant="ghost" className="text-red-600 dark:text-red-400" onClick={() => cancelLine(l)}>
              Annuler
            </Btn>
          ) : null}
          {moving && l.status === "OPEN" ? <OverflowMenu items={[{ label: "Marquer reçu (secours)", onSelect: () => receiveLine(l) }]} /> : null}
        </div>
      </Td>
    </tr>
  );

  /** A size bought for customers and for the stock at once: one row with the total, its lines behind « Détail ». */
  const sizeRows = (modelKey: string, size: (typeof models)[number]["sizes"][number]) => {
    if (size.lines.length === 1) return lineRow(size.lines[0], size.sizeLabel, false);
    const live = size.lines.filter((l) => l.status !== "CANCELLED");
    const sum = (list: OrderLineDto[]) => list.reduce((n, l) => n + l.quantity, 0);
    const total = sum(live);
    const forClients = sum(live.filter((l) => l.orderBookUnitId));
    const received = live.reduce((n, l) => n + l.received, 0);
    const warnings = live.filter((l) => l.warning).length;
    const prices = [...new Set(live.map((l) => l.unitPrice))];
    const key = `${modelKey}|${size.sizeLabel ?? ""}`;
    const open = opened.has(key);
    const toggle = () =>
      setOpened((prev) => {
        const next = new Set(prev);
        if (!next.delete(key)) next.add(key);
        return next;
      });
    return (
      <Fragment key={key}>
        <tr className={cx(rowCls, !live.length && "opacity-60")}>
          <Td className="text-xs text-slate-500 dark:text-slate-400">{size.lines.map((l) => l.lineNo).join(", ")}</Td>
          <Td>
            <span className="pl-2 font-mono text-xs text-slate-500 dark:text-slate-400">{size.lines.find((l) => l.gtin)?.gtin ?? ""}</span>
          </Td>
          <Td>{size.sizeLabel ?? <span className="text-amber-700 dark:text-amber-400">manquante</span>}</Td>
          <Td className="text-right font-semibold tabular-nums">{total}</Td>
          <Td className="text-right tabular-nums">{prices.length === 1 ? fmtMoney(prices[0], order.currency) : prices.length ? "plusieurs" : "—"}</Td>
          <Td>
            <div className="text-xs text-slate-700 dark:text-slate-200">
              {[forClients ? `${forClients} pour des clients` : null, total - forClients ? `${total - forClients} pour le stock` : null].filter(Boolean).join(" + ")}
            </div>
            {warnings ? <Chip tone="amber">{`${warnings} à regarder`}</Chip> : null}
          </Td>
          <Td>
            {live.length ? <div className="text-xs font-medium text-slate-700 dark:text-slate-200">{receivedWords(received, total)}</div> : <Chip tone="red">Annulées</Chip>}
          </Td>
          <Td className="text-right">
            <Btn size="sm" aria-expanded={open} onClick={toggle}>
              {open ? "Fermer" : `Détail (${size.lines.length})`}
            </Btn>
          </Td>
        </tr>
        {open ? size.lines.map((l) => lineRow(l, size.sizeLabel, true)) : null}
      </Fragment>
    );
  };

  return (
    <div className="mx-auto max-w-7xl">
      <BackLink />
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-2">
            <span className="font-mono">{order.reference}</span>
            <StatusChip status={order.status} late={order.late} />
          </span>
        }
        subtitle={
          <>
            {order.supplier.name} · {pairWord(t.pairs)}
            {moving || t.received ? ` · ${receivedWords(t.received, t.pairs)}` : ""}
            {order.lastReceivedAt ? `, dernière le ${fmtDateTime(order.lastReceivedAt)}` : ""} · {fmtMoney(t.total, order.currency)}
            {order.linkedCount ? ` · ${plural(order.linkedCount, "ligne pour un client", "lignes pour des clients")}` : ""}
          </>
        }
        actions={
          <>
            {steps.map((to) => (
              <Btn
                key={to}
                variant={to === "CANCELLED" ? "ghost" : to === primary ? "primary" : "secondary"}
                className={to === "CANCELLED" ? "text-red-600 dark:text-red-400" : undefined}
                disabled={busy !== null}
                onClick={() => step(to)}
              >
                {STEP_LABEL[to]}
              </Btn>
            ))}
            {draft ? (
              <Btn variant="ghost" className="text-red-600 dark:text-red-400" disabled={busy !== null} onClick={removeDraft}>
                Supprimer le brouillon
              </Btn>
            ) : null}
            {receiveByHand ? <OverflowMenu disabled={busy !== null} items={[{ label: "Marquer reçue (secours)", onSelect: () => step("RECEIVED") }]} /> : null}
          </>
        }
      />

      <div className="mb-3 space-y-2">
        {flash.map((f, i) => (
          <Notice key={i} tone={f.tone}>
            {f.text}
          </Notice>
        ))}
        {order.status === "CANCELLED" && order.cancelReason ? <Notice tone="red">Annulée : {order.cancelReason}</Notice> : null}
        {draft && !order.supplier.active ? <Notice tone="amber">Fournisseur désactivé : en choisir un autre dans Suivi, ou le réactiver.</Notice> : null}
        <ErrorNote error={load.error} onRetry={() => void load.reload()} />
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          <Card
            flush
            title="Lignes"
            subtitle={
              [
                moving ? "Chaque paire scannée en réception (lot « Fournisseur ») ferme sa ligne toute seule." : null,
                t.missingPrices && order.status !== "CANCELLED" ? `${plural(t.missingPrices, "ligne", "lignes")} sans prix : le total est incomplet.` : null,
              ]
                .filter(Boolean)
                .join(" ") || undefined
            }
            actions={
              <>
                {draft ? (
                  <>
                    <Btn size="sm" onClick={addLine}>
                      Ajouter une ligne
                    </Btn>
                    <Btn size="sm" variant="primary" onClick={() => setPicker(true)}>
                      Ajouter des commandes ou du réassort
                    </Btn>
                  </>
                ) : null}
                {!draft && order.linkedCount ? (
                  <Btn size="sm" variant="ghost" busy={busy === "sync"} disabled={busy !== null} onClick={() => void press("sync", "/sync", undefined, "Carnet relu.")}>
                    Resynchroniser le carnet
                  </Btn>
                ) : null}
              </>
            }
          >
            {!order.lines.length ? (
              <EmptyState title="Aucune ligne">« Ajouter des commandes ou du réassort » reprend les commandes client en cours ou des articles du stock.</EmptyState>
            ) : (
              <div className="overflow-x-auto">
                <table className={tableCls}>
                  <thead className={theadCls}>
                    <tr>
                      <Th>#</Th>
                      <Th>Article</Th>
                      <Th>Taille</Th>
                      <Th className="text-right">Qté</Th>
                      <Th className="text-right">Prix</Th>
                      <Th>Pour</Th>
                      <Th>État</Th>
                      <Th />
                    </tr>
                  </thead>
                  <tbody>
                    {models.map((m) => {
                      const lines = m.sizes.flatMap((x) => x.lines);
                      return (
                        <Fragment key={m.key}>
                          <tr className="border-t border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-900/60">
                            <Td colSpan={8}>
                              <div className="flex items-center gap-3">
                                <Thumb src={lines.find((l) => l.imageUrl)?.imageUrl ?? null} size={40} />
                                <div className="min-w-0">
                                  <div className="font-medium text-slate-900 dark:text-slate-100">{m.productName}</div>
                                  <div className="text-xs text-slate-500 dark:text-slate-400">
                                    {m.sku ? <span className="mr-2 font-mono">{m.sku}</span> : null}
                                    {pairWord(lines.reduce((n, l) => n + (l.status === "CANCELLED" ? 0 : l.quantity), 0))}
                                  </div>
                                </div>
                              </div>
                            </Td>
                          </tr>
                          {m.sizes.map((x) => sizeRows(m.key, x))}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            {order.lines.length ? (
              <div className="flex flex-wrap justify-end gap-x-6 gap-y-1 border-t border-slate-200 px-4 py-3 text-sm dark:border-slate-800">
                <span>
                  Marchandise : <span className="font-medium tabular-nums">{fmtMoney(t.goods, order.currency)}</span>
                </span>
                <span>
                  Port : <span className="font-medium tabular-nums">{fmtMoney(order.shippingFee, order.currency)}</span>
                </span>
                <span>
                  Total : <span className="font-semibold tabular-nums">{fmtMoney(t.total, order.currency)}</span>
                </span>
              </div>
            ) : null}
          </Card>

          {order.status !== "CANCELLED" && order.lines.some((l) => l.status !== "CANCELLED") ? (
            <Card
              title="Message WhatsApp"
              subtitle="L'application n'envoie rien : copier le message ou ouvrir WhatsApp, et joindre l'image avec photos, puis appuyer soi-même sur Envoyer."
              actions={
                <>
                  <Btn size="sm" variant="primary" onClick={() => void copy()}>
                    Copier le message WhatsApp
                  </Btn>
                  <Btn size="sm" onClick={() => setPicture(true)}>
                    Image avec photos
                  </Btn>
                  <a
                    href={wa.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={cx(linkCls, "min-h-[36px] px-3 text-xs", "border-slate-300 bg-white text-slate-800 hover:bg-slate-50 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800")}
                  >
                    Ouvrir WhatsApp
                  </a>
                </>
              }
            >
              <div className="space-y-3">
                {noSize ? (
                  <Notice tone="amber">
                    {noSize} {noSize === 1 ? "ligne n'a" : "lignes n'ont"} pas de taille : le fournisseur ne saura pas quoi envoyer. Ajouter la taille sur la ligne
                    (Modifier) avant d'envoyer, sauf article sans taille (sac, LEGO…).
                  </Notice>
                ) : null}
                {!wa.direct ? (
                  <Notice tone="amber">
                    Numéro WhatsApp du fournisseur absent ou pas au format international (+86…) : WhatsApp demandera à qui envoyer. Le corriger dans Fournisseurs.
                  </Notice>
                ) : null}
                {wa.url.length > 2000 ? <Notice tone="slate">Message long : si WhatsApp le coupe, utiliser « Copier le message WhatsApp ».</Notice> : null}
                <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-lg border border-slate-200 bg-slate-50 p-3 font-sans text-sm text-slate-800 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200">
                  {message}
                </pre>
              </div>
            </Card>
          ) : null}
        </div>

        <div className="space-y-4">
          <DetailsCard order={order} suppliers={suppliers.data?.suppliers ?? []} save={saveHeader} />
          <Card title="Dates">
            <DefList
              rows={[
                ["Créée", `${fmtDateTime(order.createdAt)}${order.createdBy ? ` · ${order.createdBy}` : ""}`],
                ["Commandée", fmtDateTime(order.orderedAt)],
                ["Payée", fmtDateTime(order.paidAt)],
                ["Expédiée", fmtDateTime(order.shippedAt)],
                [
                  "Arrivée prévue",
                  <span key="eta" className="inline-flex flex-wrap items-center gap-2">
                    {fmtDate(order.expectedAt)}
                    {order.late ? <Chip tone="red">En retard</Chip> : null}
                  </span>,
                ],
                ["Reçue", fmtDateTime(order.receivedAt)],
                ...(order.cancelledAt ? ([["Annulée", fmtDateTime(order.cancelledAt)]] as [ReactNode, ReactNode][]) : []),
              ]}
            />
          </Card>
          <Card title="Historique">
            <HistoryList entries={order.history} />
          </Card>
        </div>
      </div>

      <AskModal ask={ask} onClose={() => setAsk(null)} />
      <OrderPictureModal open={picture} onClose={() => setPicture(false)} orderId={order.id} reference={order.reference} pages={picturePageCount} />
      {draft ? (
        <ToBuyPicker
          open={picker}
          orderId={order.id}
          onClose={() => setPicker(false)}
          onAdded={(r) => {
            setPicker(false);
            void load.reload();
            const notes: Flash[] = [{ tone: "green", text: `${plural(r.added, "ligne ajoutée", "lignes ajoutées")}.` }];
            if (r.skipped.length) notes.push({ tone: "amber", text: `${plural(r.skipped.length, "paire non ajoutée", "paires non ajoutées")} : ${r.skipped.map((s) => s.text).join(" · ")}` });
            setFlash(notes);
          }}
        />
      ) : null}
    </div>
  );
}

function BackLink() {
  const base = useSupplierOrdersBase();
  return (
    <Link href={base} className="mb-2 inline-flex min-h-[36px] items-center text-sm text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200">
      ← Commandes fournisseur
    </Link>
  );
}
