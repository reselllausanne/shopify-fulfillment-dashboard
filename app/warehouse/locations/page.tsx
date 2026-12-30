"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { BOX_PROFILE_LABEL, LEVEL_BADGE, LEVEL_PROFILES } from "@/lib/warehouse/boxProfiles";
import type { PutawayIssue } from "@/lib/warehouse/heal";
import type { CounterDrift, SiteStructure } from "@/lib/warehouse/locations";
import { LEVEL_FAMILIES, LEVEL_FAMILY_LABEL, familyLabel, type LevelFamily } from "@/lib/warehouse/productFamily";
import type { PrintOutcome } from "@/lib/warehouse/printing";
import type { LocationSummary, UnitSummary } from "@/lib/warehouse/types";
import { errorMessage, newOpKey, whGet, whPatch, whPost, whUrl } from "../_lib/api";
import { useWarehouse } from "../_lib/context";
import { LOCATION_KIND_LABELS, LOCATION_STATUS, boxTone, plural } from "../_lib/format";
import { useLoad } from "../_lib/hooks";
import CsvImport from "../_components/CsvImport";
import { UnitChips, UnitLine } from "../_components/units";
import { Btn, Card, Chip, Drawer, EmptyState, ErrorNote, Field, KpiTile, Loading, Modal, Notice, OccupancyBar, PageHeader, Td, Th, cx, inputCls, rowCls, tableCls, theadCls } from "../_components/ui";

type RowKey = { sector: string; rowNo: number };
type Tool = "generate" | "special" | "import" | "reconcile" | null;
type Flash = { tone: "green" | "red" | "amber"; text: string } | null;

const pad2 = (n: number) => String(n).padStart(2, "0");
/** Rack short code (A-01-01) = level short code without its last segment. */
const rackShortCode = (l: LocationSummary) => (l.shortCode.includes("-") ? l.shortCode.replace(/-[^-]*$/, "") : l.shortCode);

function levelTone(l: LocationSummary): { box: string; icon: string | null; label: string } {
  if (l.status === "RETIRED") return { box: "border-slate-200 bg-slate-100 opacity-60 dark:border-slate-700 dark:bg-slate-800", icon: "✕", label: "retiré" };
  if (l.status === "BLOCKED") return { box: "border-red-300 bg-red-50 dark:border-red-500/50 dark:bg-red-950/30", icon: "⛔", label: "bloqué" };
  if (l.manuallyFull) return { box: "border-violet-400 bg-violet-100 dark:border-violet-500/60 dark:bg-violet-950/40", icon: "▣", label: "plein (manuel)" };
  const cap = l.capacity;
  if (cap !== null && cap > 0 && l.occupiedCount >= cap) return { box: "border-red-200 bg-red-50/60 dark:border-red-500/40 dark:bg-red-950/20", icon: null, label: "complet" };
  if (l.reservedCount > 0) return { box: "border-amber-300 bg-amber-50 dark:border-amber-500/50 dark:bg-amber-950/20", icon: null, label: "réservé" };
  if (l.occupiedCount > 0) return { box: "border-emerald-300 bg-emerald-50/70 dark:border-emerald-600/50 dark:bg-emerald-950/20", icon: null, label: "partiellement occupé" };
  return { box: "border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900", icon: null, label: "libre" };
}

const SPECIAL_KINDS = ["STORAGE", "RECEIVING", "CART", "PACKING", "RETURNS", "QUARANTINE"] as const;

// ───────────── level drawer ─────────────

function LocationDrawer({ id, onClose, onChanged }: { id: string | null; onClose: () => void; onChanged: () => void }) {
  const { isAdmin, readOnly, station, stationValid } = useWarehouse();
  const detail = useLoad<{ location: LocationSummary; units: UnitSummary[]; hasMore: boolean }>(() => whGet(`locations/${id}`), [id], { enabled: Boolean(id) });
  const [capacity, setCapacity] = useState("");
  const [reason, setReason] = useState("");
  const [fullReason, setFullReason] = useState("");
  const [newCode, setNewCode] = useState("");
  const [newShort, setNewShort] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [flash, setFlash] = useState<Flash>(null);

  const loc = detail.data && detail.data.location.id === id ? detail.data.location : null;
  useEffect(() => {
    if (loc) {
      setCapacity(loc.capacity === null ? "" : String(loc.capacity));
      setNewCode(loc.code);
      setNewShort(loc.shortCode);
    }
    setReason("");
    setFullReason("");
    setRenaming(false);
    setFlash(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loc?.id]);

  const run = async (key: string, fn: () => Promise<unknown>, ok?: string) => {
    setBusy(key);
    setFlash(null);
    try {
      await fn();
      if (ok) setFlash({ tone: "green", text: ok });
      await detail.reload();
      onChanged();
    } catch (err) {
      setFlash({ tone: "red", text: errorMessage(err) });
    } finally {
      setBusy(null);
    }
  };

  const setStatus = (status: "ACTIVE" | "BLOCKED" | "RETIRED") => {
    if (!loc) return;
    if (status !== "ACTIVE" && reason.trim().length < 3) {
      setFlash({ tone: "amber", text: "Indiquez le motif avant de bloquer ou de retirer cet emplacement." });
      return;
    }
    if (status === "RETIRED" && !window.confirm(`Retirer ${loc.code} ? Il ne recevra plus de paires. Son code reste lisible.`)) return;
    void run(`status-${status}`, () => whPost(`locations/${loc.id}/status`, { status, reason: reason.trim() || null }), status === "ACTIVE" ? "Emplacement débloqué." : status === "BLOCKED" ? "Emplacement bloqué : ses places réservées sont libérées." : "Emplacement retiré.");
  };

  const printLabel = () => {
    if (!loc) return;
    void run("print", async () => {
      const r = await whPost<{ queued: number; notQueued: number; jobs: PrintOutcome[] }>("locations/print-labels", { opKey: newOpKey("loc"), locationIds: [loc.id] });
      const first = r.jobs[0];
      setFlash(r.queued > 0 ? { tone: "green", text: `Étiquette envoyée sur ${first?.status === "QUEUED" ? first.printerName ?? "l'imprimante du poste" : "le poste"}.` } : { tone: "amber", text: first && first.status === "NOT_QUEUED" ? first.message : "Étiquette non envoyée : ouvrez le PDF." });
    });
  };

  const st = loc ? LOCATION_STATUS[loc.status] ?? { label: loc.status, tone: "slate" as const } : null;

  return (
    <Drawer
      open={Boolean(id)}
      onClose={onClose}
      title={
        loc ? (
          <span className="flex flex-wrap items-center gap-3">
            <span className="font-mono text-2xl font-bold tracking-tight">{loc.shortCode}</span>
            <span className="flex items-center gap-1 font-mono text-xs font-normal text-slate-500">
              {loc.code}
              <button type="button" className="rounded border border-slate-300 px-1.5 py-0.5 text-[11px] hover:bg-slate-50 dark:border-slate-600 dark:hover:bg-slate-800" onClick={() => void navigator.clipboard?.writeText(loc.code)} title="Copier le code complet (celui du QR)">
                Copier
              </button>
            </span>
          </span>
        ) : (
          "Emplacement"
        )
      }
    >
      {!loc ? (
        detail.loading ? (
          <Loading />
        ) : (
          <ErrorNote error={detail.error} onRetry={() => void detail.reload()} />
        )
      ) : (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center gap-2">
            <Chip>{LOCATION_KIND_LABELS[loc.kind] ?? loc.kind}</Chip>
            {st ? <Chip tone={st.tone}>{st.label}</Chip> : null}
            {loc.manuallyFull ? <Chip className="border-violet-300 bg-violet-100 text-violet-800 dark:border-violet-500/50 dark:bg-violet-950/40 dark:text-violet-200">Plein (manuel)</Chip> : null}
            {loc.statusReason ? <span className="text-xs text-slate-500">{loc.statusReason}</span> : null}
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div className="rounded-lg border border-slate-200 px-3 py-2 dark:border-slate-700">
              <div className="text-xs text-slate-500 dark:text-slate-400">Occupées</div>
              <div className="text-2xl font-semibold tabular-nums text-slate-900 dark:text-slate-100">{loc.occupiedCount}</div>
            </div>
            <div className="rounded-lg border border-slate-200 px-3 py-2 dark:border-slate-700">
              <div className="text-xs text-slate-500 dark:text-slate-400">Réservées</div>
              <div className="text-2xl font-semibold tabular-nums text-slate-900 dark:text-slate-100">{loc.reservedCount}</div>
            </div>
            <div className="rounded-lg border border-slate-200 px-3 py-2 dark:border-slate-700">
              <div className="text-xs text-slate-500 dark:text-slate-400">Capacité</div>
              <div className="text-2xl font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                {loc.capacity !== null && loc.capacity !== loc.storedCapacity ? "≈ " : ""}
                {loc.capacity ?? "∞"}
              </div>
              {loc.freeCount !== null ? <div className="text-xs text-slate-500 dark:text-slate-400">libre : {loc.freeCount}</div> : null}
              {loc.capacity !== null && loc.capacity !== loc.storedCapacity ? (
                <div className="text-xs text-slate-500 dark:text-slate-400" title="Personne n'a donné la taille de ce niveau : il est pris aussi grand que le plus grand niveau de sa rangée. « Pas de place ici » ou une capacité tapée la fixent.">
                  estimée (rangée)
                </div>
              ) : null}
            </div>
          </div>
          <OccupancyBar occupied={loc.occupiedCount} reserved={loc.reservedCount} capacity={loc.capacity} />
          {flash ? <Notice tone={flash.tone}>{flash.text}</Notice> : null}

          <div className="flex flex-wrap gap-2">
            <Btn busy={busy === "print"} disabled={readOnly} onClick={printLabel} title={station && stationValid ? undefined : "Ce navigateur n'est pas appairé : utilisez le PDF."}>
              Imprimer l'étiquette
            </Btn>
            <a
              href={whUrl("locations/labels", { ids: loc.id, format: "pdf" })}
              target="_blank"
              rel="noreferrer"
              className="inline-flex min-h-[44px] items-center rounded-lg border border-slate-300 bg-white px-4 text-sm font-semibold text-slate-800 hover:bg-slate-50 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800"
            >
              Ouvrir le PDF
            </a>
            <Link
              href={`/warehouse/stock?locationId=${loc.id}&tab=present`}
              className="inline-flex min-h-[44px] items-center rounded-lg border border-slate-300 bg-white px-4 text-sm font-semibold text-slate-800 hover:bg-slate-50 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800"
            >
              Voir dans le stock
            </Link>
          </div>

          {loc.kind === "LEVEL" && loc.status !== "RETIRED" ? (
            <section className={cx("rounded-lg border p-3", loc.manuallyFull ? "border-violet-300 bg-violet-50 dark:border-violet-500/50 dark:bg-violet-950/30" : "border-slate-200 dark:border-slate-700")}>
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Plein à la main</h3>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Plus rien ne rentre sur l'étagère : ce niveau n'est plus proposé au rangement. Les paires déjà dedans restent. <strong>Se libère tout seul dès qu'une paire en sort</strong> (vendue, déplacée, introuvable).
              </p>
              {loc.manuallyFull ? (
                <p className="mt-2 text-xs text-violet-800 dark:text-violet-200">
                  Marqué plein{loc.fullSetAt ? ` le ${new Date(loc.fullSetAt).toLocaleString("fr-CH")}` : ""}
                  {loc.fullReason ? ` · ${loc.fullReason}` : ""}.
                </p>
              ) : (
                <Field label="Motif (facultatif)" className="mt-2">
                  <input value={fullReason} onChange={(e) => setFullReason(e.target.value)} className={inputCls} placeholder="ex. boîtes trop grandes" maxLength={200} />
                </Field>
              )}
              <div className="mt-3">
                {loc.manuallyFull ? (
                  <Btn variant="primary" busy={busy === "full"} disabled={readOnly} onClick={() => void run("full", () => whPost("locations/full", { opKey: newOpKey("lvf"), ids: [loc.id], full: false }), "Niveau libéré : il peut de nouveau recevoir des paires.")}>
                    Libérer
                  </Btn>
                ) : (
                  <Btn variant="warn" busy={busy === "full"} disabled={readOnly || loc.status !== "ACTIVE"} onClick={() => void run("full", () => whPost("locations/full", { opKey: newOpKey("lvf"), ids: [loc.id], full: true, reason: fullReason.trim() || null }), "Niveau marqué plein : il ne sera plus proposé.")}>
                    Marquer plein
                  </Btn>
                )}
              </div>
            </section>
          ) : null}

          {loc.status !== "RETIRED" ? (
            <section className="rounded-lg border border-slate-200 p-3 dark:border-slate-700">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Bloquer, débloquer</h3>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">Un emplacement bloqué ne reçoit plus de rangement proposé. Les paires déjà dedans ne bougent pas.</p>
              {loc.status === "ACTIVE" ? (
                <Field label="Motif (obligatoire pour bloquer ou retirer)" className="mt-2">
                  <input value={reason} onChange={(e) => setReason(e.target.value)} className={inputCls} placeholder="ex. étagère abîmée, zone en travaux" />
                </Field>
              ) : null}
              <div className="mt-3 flex flex-wrap gap-2">
                {loc.status === "ACTIVE" ? (
                  <Btn variant="warn" busy={busy === "status-BLOCKED"} disabled={readOnly} onClick={() => setStatus("BLOCKED")}>
                    Bloquer
                  </Btn>
                ) : (
                  <Btn variant="primary" busy={busy === "status-ACTIVE"} disabled={readOnly} onClick={() => setStatus("ACTIVE")}>
                    Débloquer
                  </Btn>
                )}
                {isAdmin ? (
                  <Btn variant="ghost" busy={busy === "status-RETIRED"} disabled={readOnly} onClick={() => setStatus("RETIRED")}>
                    Retirer définitivement
                  </Btn>
                ) : null}
              </div>
              {loc.status === "BLOCKED" && isAdmin ? (
                <Field label="Motif du retrait" className="mt-3">
                  <input value={reason} onChange={(e) => setReason(e.target.value)} className={inputCls} />
                </Field>
              ) : null}
            </section>
          ) : isAdmin ? (
            <Btn busy={busy === "status-ACTIVE"} disabled={readOnly} onClick={() => setStatus("ACTIVE")}>
              Remettre en service
            </Btn>
          ) : null}

          {isAdmin ? (
            <section className="rounded-lg border border-slate-200 p-3 dark:border-slate-700">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Capacité</h3>
              <div className="mt-2 flex flex-wrap items-end gap-2">
                <Field label="Nombre de paires (vide = sans limite)">
                  <input inputMode="numeric" value={capacity} onChange={(e) => setCapacity(e.target.value.replace(/[^0-9]/g, ""))} className={inputCls + " w-40 tabular-nums"} />
                </Field>
                <Btn
                  busy={busy === "capacity"}
                  disabled={readOnly || capacity === (loc.capacity === null ? "" : String(loc.capacity))}
                  onClick={() => void run("capacity", () => whPatch(`locations/${loc.id}`, { capacity: capacity === "" ? null : Number(capacity) }), "Capacité enregistrée.")}
                >
                  Enregistrer
                </Btn>
              </div>
              {capacity !== "" && Number(capacity) < loc.occupiedCount + loc.reservedCount ? (
                <p className="mt-2 text-xs text-amber-700 dark:text-amber-400">Inférieure aux paires déjà présentes ou réservées : aucun nouveau rangement n'y sera proposé.</p>
              ) : null}

              {loc.kind === "LEVEL" ? (
                <>
                  <h3 className="mt-4 text-sm font-semibold text-slate-900 dark:text-slate-100">Format de boîte (indication)</h3>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {LEVEL_PROFILES.map((value) => (
                      <Btn
                        key={value}
                        size="sm"
                        variant={loc.sizeProfile === value ? "primary" : "secondary"}
                        busy={busy === `profile-${value}`}
                        disabled={readOnly || loc.sizeProfile === value}
                        onClick={() => void run(`profile-${value}`, () => whPatch(`locations/${loc.id}`, { sizeProfile: value }), "Format enregistré.")}
                      >
                        {BOX_PROFILE_LABEL[value]}
                      </Btn>
                    ))}
                  </div>
                  <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">Indication seulement : toutes les boîtes y sont proposées, quel que soit leur format. Ça sert à regrouper les boîtes semblables d'un coup d'œil. Un niveau qui paraît plein se marque « Plein » à la main.</p>
                </>
              ) : null}

              <h3 className="mt-4 text-sm font-semibold text-slate-900 dark:text-slate-100">Code</h3>
              {!renaming ? (
                <Btn size="sm" className="mt-2" disabled={readOnly} onClick={() => setRenaming(true)}>
                  Renommer
                </Btn>
              ) : (
                <div className="mt-2 space-y-2">
                  <p className="text-xs text-slate-500 dark:text-slate-400">L'ancien code reste lisible par la douchette (alias). Une nouvelle étiquette est à coller.</p>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <Field label="Nouveau code">
                      <input value={newCode} onChange={(e) => setNewCode(e.target.value.toUpperCase())} className={inputCls + " font-mono"} />
                    </Field>
                    <Field label="Code court">
                      <input value={newShort} onChange={(e) => setNewShort(e.target.value.toUpperCase())} className={inputCls + " font-mono"} />
                    </Field>
                  </div>
                  <div className="flex gap-2">
                    <Btn
                      variant="primary"
                      busy={busy === "rename"}
                      disabled={readOnly || !newCode.trim() || (newCode.trim() === loc.code && newShort.trim() === loc.shortCode)}
                      onClick={() => void run("rename", () => whPost(`locations/${loc.id}/rename`, { newCode: newCode.trim(), newShortCode: newShort.trim() || undefined }), "Emplacement renommé.")}
                    >
                      Renommer
                    </Btn>
                    <Btn onClick={() => setRenaming(false)}>Annuler</Btn>
                  </div>
                </div>
              )}
            </section>
          ) : null}

          <section>
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Paires présentes ({detail.data?.units.length ?? 0}
              {detail.data?.hasMore ? "+" : ""})
            </h3>
            {detail.data && detail.data.units.length === 0 ? (
              <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">Aucune paire enregistrée ici.</p>
            ) : (
              <ul className="mt-1 divide-y divide-slate-100 dark:divide-slate-800">
                {(detail.data?.units ?? []).map((u) => (
                  <li key={u.id}>
                    <UnitLine unit={u} right={<UnitChips unit={u} />} />
                  </li>
                ))}
              </ul>
            )}
            {detail.data?.hasMore ? <p className="mt-2 text-xs text-slate-500">Liste limitée aux 200 premières : ouvrez le stock pour tout voir.</p> : null}
          </section>
        </div>
      )}
    </Drawer>
  );
}

// ───────────── admin tools ─────────────

function GenerateModal({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const { siteId, site } = useWarehouse();
  const [f, setF] = useState({ sector: "A", rowFrom: "1", rowTo: "1", racksPerRow: "4", levelsPerRack: "5", capacityPerLevel: "", serpentine: true, productFamily: "SHOES" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ created: number; skipped: number; levelCodes: string[]; retiredSkipped: number } | null>(null);

  useEffect(() => {
    if (open) {
      setError(null);
      setResult(null);
    }
  }, [open]);

  const n = (v: string) => (/^[0-9]+$/.test(v) ? Number(v) : NaN);
  const rowFrom = n(f.rowFrom);
  const rowTo = n(f.rowTo);
  const racks = n(f.racksPerRow);
  const levels = n(f.levelsPerRack);
  // Empty: the level is filled until someone says « Plein » at the shelf, which gives its real size.
  const cap = f.capacityPerLevel === "" ? null : n(f.capacityPerLevel);
  const sector = f.sector.trim().toUpperCase();
  const problems: string[] = [];
  if (!/^[A-Z0-9]{1,4}$/.test(sector)) problems.push("Secteur : 1 à 4 lettres ou chiffres.");
  if (!(rowFrom >= 1 && rowTo >= rowFrom && rowTo <= 99)) problems.push("Rangées : de 1 à 99, la dernière après la première.");
  if (!(racks >= 1 && racks <= 99)) problems.push("Racks par rangée : 1 à 99.");
  if (!(levels >= 1 && levels <= 20)) problems.push("Niveaux par rack : 1 à 20.");
  if (cap !== null && !(cap >= 0)) problems.push("Paires par niveau : entier positif, ou vide.");
  const total = problems.length ? 0 : (rowTo - rowFrom + 1) * racks * levels;
  if (total > 20000) problems.push("20 000 niveaux au maximum par génération.");
  const code = (row: number, rack: number, level: number) => `${site?.code ?? "SITE"}-${sector}-R${pad2(row)}-T${pad2(rack)}-N${pad2(level)}`;

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await whPost<{ created: number; skipped: number; levelCodes: string[]; retiredSkipped: number }>(
        "locations/generate",
        { siteId, sector, rowFrom, rowTo, racksPerRow: racks, levelsPerRack: levels, capacityPerLevel: cap, serpentine: f.serpentine, productFamily: f.productFamily },
        { timeoutMs: 180_000 }
      );
      setResult(r);
      onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const num = (key: "rowFrom" | "rowTo" | "racksPerRow" | "levelsPerRack" | "capacityPerLevel", label: string) => (
    <Field label={label}>
      <input inputMode="numeric" value={f[key]} onChange={(e) => setF({ ...f, [key]: e.target.value.replace(/[^0-9]/g, "") })} className={inputCls + " tabular-nums"} />
    </Field>
  );

  return (
    <Modal
      open={open}
      onClose={onClose}
      wide
      title="Générer des racks"
      footer={
        result ? (
          <Btn variant="primary" onClick={onClose}>
            Fermer
          </Btn>
        ) : (
          <>
            <Btn onClick={onClose}>Annuler</Btn>
            <Btn variant="primary" busy={busy} disabled={problems.length > 0} onClick={() => void submit()}>
              Créer {total > 0 ? plural(total, "niveau", "niveaux") : ""}
            </Btn>
          </>
        )
      }
    >
      {result && result.levelCodes.length === 0 ? (
        <Notice tone="amber">
          <div className="font-semibold">Aucun nouveau niveau : ces emplacements existent déjà (secteur {sector}, rangée{rowTo > rowFrom ? `s ${rowFrom} à ${rowTo}` : ` ${rowFrom}`}).</div>
          <div className="mt-1">
            Rien n&apos;a changé, le type de rack non plus. Pour un nouveau rack, prenez un autre code de secteur (par ex. « JEU ») ou une rangée libre.
          </div>
        </Notice>
      ) : result ? (
        <Notice tone="green">
          <div className="font-semibold">
            {result.created} emplacement(s) créé(s), {result.skipped} déjà existant(s).
          </div>
          {result.retiredSkipped > 0 ? (
            <div className="mt-1 text-amber-800 dark:text-amber-300">
              {plural(result.retiredSkipped, "adresse", "adresses")} de cette zone {result.retiredSkipped > 1 ? "sont retirées" : "est retirée"} et ne {result.retiredSkipped > 1 ? "sont" : "est"} pas recréée{result.retiredSkipped > 1 ? "s" : ""} : un code retiré
              ne se réutilise jamais, une étiquette collée doit toujours désigner le même endroit. Prenez un autre numéro de rack.
            </div>
          ) : null}
          <div className="mt-1">Sélectionnez ensuite les niveaux pour imprimer leurs étiquettes.</div>
        </Notice>
      ) : (
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Secteur">
              <input value={f.sector} onChange={(e) => setF({ ...f, sector: e.target.value.toUpperCase() })} className={inputCls + " font-mono"} maxLength={4} />
            </Field>
            {num("rowFrom", "Première rangée")}
            {num("rowTo", "Dernière rangée")}
            {num("racksPerRow", "Racks par rangée")}
            {num("levelsPerRack", "Niveaux par rack")}
            {num("capacityPerLevel", "Paires par niveau (si connu)")}
            <Field label="Type de rack">
              <select value={f.productFamily} onChange={(e) => setF({ ...f, productFamily: e.target.value })} className={inputCls}>
                {LEVEL_FAMILIES.map((v) => (
                  <option key={v} value={v}>{LEVEL_FAMILY_LABEL[v]}</option>
                ))}
              </select>
            </Field>
          </div>
          <label className="flex min-h-[44px] items-center gap-2 text-sm text-slate-700 dark:text-slate-200">
            <input type="checkbox" className="h-5 w-5" checked={f.serpentine} onChange={(e) => setF({ ...f, serpentine: e.target.checked })} />
            Ordre de marche en serpentin (les rangées paires se parcourent en sens inverse)
          </label>

          <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 dark:border-slate-700 dark:bg-slate-800/50">
            <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Aperçu</div>
            {problems.length > 0 ? (
              <ul className="mt-1 list-inside list-disc text-sm text-amber-700 dark:text-amber-400">
                {problems.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            ) : (
              <div className="mt-1 grid gap-3 sm:grid-cols-3">
                <div>
                  <div className="text-2xl font-semibold tabular-nums text-slate-900 dark:text-slate-100">{total.toLocaleString("fr-CH")}</div>
                  <div className="text-xs text-slate-500 dark:text-slate-400">
                    niveaux{cap === null ? "" : ` · ${(total * cap).toLocaleString("fr-CH")} places`}
                  </div>
                </div>
                <div>
                  <div className="font-mono text-sm font-semibold text-slate-900 dark:text-slate-100">{code(rowFrom, 1, 1)}</div>
                  <div className="text-xs text-slate-500 dark:text-slate-400">premier code</div>
                </div>
                <div>
                  <div className="font-mono text-sm font-semibold text-slate-900 dark:text-slate-100">{code(rowTo, racks, levels)}</div>
                  <div className="text-xs text-slate-500 dark:text-slate-400">dernier code</div>
                </div>
              </div>
            )}
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400">Relancer la même génération n'ajoute que ce qui manque : aucun niveau existant n'est modifié.</p>
          {error ? <Notice tone="red">{error}</Notice> : null}
        </div>
      )}
    </Modal>
  );
}

function SpecialModal({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const { siteId } = useWarehouse();
  const [kind, setKind] = useState<(typeof SPECIAL_KINDS)[number]>("STORAGE");
  const [number, setNumber] = useState("");
  const [capacity, setCapacity] = useState("");
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) setError(null);
  }, [open]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await whPost("locations/special", { siteId, kind, number: number ? Number(number) : undefined, capacity: capacity ? Number(capacity) : null, label: label.trim() || undefined });
      onDone();
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Ajouter une zone"
      footer={
        <>
          <Btn onClick={onClose}>Annuler</Btn>
          <Btn variant="primary" busy={busy} onClick={() => void submit()}>
            Créer la zone
          </Btn>
        </>
      }
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Type" className="sm:col-span-2">
          <select value={kind} onChange={(e) => setKind(e.target.value as (typeof SPECIAL_KINDS)[number])} className={inputCls}>
            {SPECIAL_KINDS.map((k) => (
              <option key={k} value={k}>
                {LOCATION_KIND_LABELS[k]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Numéro (facultatif)" hint="Vide = numéro suivant.">
          <input inputMode="numeric" value={number} onChange={(e) => setNumber(e.target.value.replace(/[^0-9]/g, ""))} className={inputCls + " tabular-nums"} />
        </Field>
        <Field label="Capacité (facultatif)" hint="Vide = sans limite.">
          <input inputMode="numeric" value={capacity} onChange={(e) => setCapacity(e.target.value.replace(/[^0-9]/g, ""))} className={inputCls + " tabular-nums"} />
        </Field>
        <Field
          label="Libellé (facultatif)"
          className="sm:col-span-2"
          hint={kind === "STORAGE" ? "Le nom lu à l'écran et sur l'étiquette, ex. PALETTE-1. Une zone de stockage garde les paires durablement, sans rack ni niveau ; on y range en scannant son code." : undefined}
        >
          <input value={label} onChange={(e) => setLabel(e.target.value)} className={inputCls} />
        </Field>
      </div>
      {error ? (
        <Notice tone="red" className="mt-3">
          {error}
        </Notice>
      ) : null}
    </Modal>
  );
}

function ReconcileModal({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const { siteId, readOnly } = useWarehouse();
  type Reconciled = { checked: number; drifts: CounterDrift[]; fixed: number; taskIssues: PutawayIssue[]; tasksFixed: number };
  const [data, setData] = useState<Reconciled | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = useCallback(
    async (fix: boolean) => {
      setBusy(true);
      setError(null);
      try {
        const r = await whPost<Reconciled>("locations/reconcile", { siteId, fix }, { timeoutMs: 120_000 });
        setData(r);
        if (fix) onDone();
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setBusy(false);
      }
    },
    [siteId, onDone]
  );

  useEffect(() => {
    if (open) {
      setData(null);
      void run(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  return (
    <Modal
      open={open}
      onClose={onClose}
      wide
      title="Vérifier les compteurs et les rangements"
      footer={
        <>
          <Btn onClick={onClose}>Fermer</Btn>
          {data && data.drifts.length + data.taskIssues.length > 0 && data.fixed === 0 && data.tasksFixed === 0 ? (
            <Btn variant="primary" busy={busy} disabled={readOnly} onClick={() => void run(true)}>
              Corriger ({data.drifts.length} compteur(s), {data.taskIssues.length} rangement(s))
            </Btn>
          ) : null}
        </>
      }
    >
      <p className="mb-3 text-sm text-slate-600 dark:text-slate-300">Compare les compteurs « occupées / réservées » de chaque emplacement avec les paires et les rangements réellement enregistrés, et cherche les rangements bloqués : paire sortie ou en quarantaine, place sur un niveau bloqué ou d'un autre format, boîte oubliée sur un chariot. Aucune paire n'est déplacée ni modifiée.</p>
      {error ? <Notice tone="red">{error}</Notice> : null}
      {!data ? (
        busy ? (
          <Loading label="Vérification…" />
        ) : null
      ) : data.fixed > 0 || data.tasksFixed > 0 ? (
        <Notice tone="green">
          {data.fixed} compteur(s) et {data.tasksFixed} rangement(s) corrigé(s) d'après la réalité enregistrée.
        </Notice>
      ) : data.drifts.length === 0 && data.taskIssues.length === 0 ? (
        <Notice tone="green">{data.checked} emplacement(s) vérifié(s) : compteurs justes, aucun rangement bloqué.</Notice>
      ) : (
        <>
          <Notice tone="amber" className="mb-3">
            {data.drifts.length} compteur(s) faux sur {data.checked} emplacement(s) · {data.taskIssues.length} rangement(s) à réparer.
          </Notice>
          {data.taskIssues.length > 0 ? (
            <ul className="mb-3 max-h-40 list-inside list-disc overflow-auto text-sm text-slate-700 dark:text-slate-200">
              {data.taskIssues.slice(0, 50).map((i, n) => (
                <li key={`${i.unitId}-${n}`}>
                  <span className="font-mono text-xs">{i.unitId.slice(0, 8).toUpperCase()}</span> · {i.detail}
                </li>
              ))}
            </ul>
          ) : null}
          <div className="max-h-[50vh] overflow-auto rounded-lg border border-slate-200 dark:border-slate-700">
            <table className={tableCls}>
              <thead className={theadCls + " sticky top-0"}>
                <tr>
                  <Th>Emplacement</Th>
                  <Th className="text-right">Occupées (compteur)</Th>
                  <Th className="text-right">Occupées (réel)</Th>
                  <Th className="text-right">Réservées (compteur)</Th>
                  <Th className="text-right">Réservées (réel)</Th>
                </tr>
              </thead>
              <tbody>
                {data.drifts.map((d) => (
                  <tr key={d.locationId} className={rowCls}>
                    <Td className="font-mono text-xs">{d.code}</Td>
                    <Td className="text-right tabular-nums">{d.occupiedCount}</Td>
                    <Td className="text-right font-semibold tabular-nums">{d.actualOccupied}</Td>
                    <Td className="text-right tabular-nums">{d.reservedCount}</Td>
                    <Td className="text-right font-semibold tabular-nums">{d.actualReserved}</Td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Modal>
  );
}

function RetireModal({ open, levels, onClose, onDone }: { open: boolean; levels: LocationSummary[]; onClose: () => void; onDone: (retired: number) => void }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setReason("");
      setError(null);
    }
  }, [open]);

  const occupied = levels.filter((l) => l.status !== "RETIRED" && l.occupiedCount > 0);
  const racks = new Set(levels.map((l) => l.rackNo)).size;
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await whPost<{ retired: number }>("locations/retire", { ids: levels.map((l) => l.id), reason: reason.trim() });
      onDone(r.retired);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`Retirer ${plural(levels.length, "niveau", "niveaux")}`}
      footer={
        <>
          <Btn onClick={onClose}>Annuler</Btn>
          <Btn variant="danger" busy={busy} disabled={occupied.length > 0 || reason.trim().length < 3} onClick={() => void submit()}>
            Retirer {plural(levels.length, "niveau", "niveaux")}
          </Btn>
        </>
      }
    >
      <div className="space-y-3">
        <p className="text-sm text-slate-700 dark:text-slate-200">
          {levels.length > 0 ? `${levels[0].code}${levels.length > 1 ? ` … ${levels[levels.length - 1].code}` : ""}` : ""} · {plural(racks, "rack", "racks")}
        </p>
        {occupied.length > 0 ? (
          <Notice tone="red">
            {plural(occupied.length, "niveau", "niveaux")} {occupied.length > 1 ? "contiennent" : "contient"} encore des paires ({occupied.slice(0, 4).map((l) => l.shortCode).join(", ")}
            {occupied.length > 4 ? "…" : ""}). Déplacez-les d'abord : rien ne peut être retiré tant qu'une paire y est.
          </Notice>
        ) : (
          <Notice tone="amber">
            Ces niveaux ne recevront plus de paires. Leur code reste lisible à la douchette et n'est jamais réutilisé, car une étiquette collée doit toujours désigner le même endroit. Ce retrait ne
            s'annule pas.
          </Notice>
        )}
        <Field label="Motif (obligatoire)">
          <input value={reason} onChange={(e) => setReason(e.target.value)} className={inputCls} placeholder="Ex. rack de test démonté" maxLength={200} />
        </Field>
        {error ? <Notice tone="red">{error}</Notice> : null}
      </div>
    </Modal>
  );
}

function CapacityModal({ open, levels, onClose, onDone }: { open: boolean; levels: LocationSummary[]; onClose: () => void; onDone: (n: number, capacity: number | null) => void }) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      setValue(levels.length > 0 && levels.every((l) => l.capacity === levels[0].capacity) && levels[0].capacity !== null ? String(levels[0].capacity) : "");
      setError(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const cap = value === "" ? null : Number(value);
  const tooLow = cap !== null ? levels.filter((l) => l.occupiedCount + l.reservedCount > cap) : [];
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await whPost("locations/capacity", { ids: levels.map((l) => l.id), capacity: cap });
      onDone(levels.length, cap);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`Capacité de ${plural(levels.length, "niveau", "niveaux")}`}
      footer={
        <>
          <Btn onClick={onClose}>Annuler</Btn>
          <Btn variant="primary" busy={busy} disabled={levels.length === 0} onClick={() => void submit()}>
            Appliquer
          </Btn>
        </>
      }
    >
      <div className="space-y-3">
        <p className="text-sm text-slate-700 dark:text-slate-200">{levels.length > 0 ? `${levels[0].shortCode}${levels.length > 1 ? ` … ${levels[levels.length - 1].shortCode}` : ""}` : ""}</p>
        <Field label="Nombre de paires par niveau (vide = sans limite)">
          <input inputMode="numeric" value={value} onChange={(e) => setValue(e.target.value.replace(/[^0-9]/g, ""))} className={inputCls + " w-40 tabular-nums"} />
        </Field>
        {tooLow.length > 0 ? <Notice tone="amber">{plural(tooLow.length, "niveau contient", "niveaux contiennent")} déjà plus de paires (ou de places réservées) : aucun nouveau rangement n'y sera proposé.</Notice> : null}
        {error ? <Notice tone="red">{error}</Notice> : null}
      </div>
    </Modal>
  );
}

/** Bulk « format de boîte accepté » for the selected levels (W-50), same gesture as the bulk capacity. */
function FormatModal({ open, levels, onClose, onDone }: { open: boolean; levels: LocationSummary[]; onClose: () => void; onDone: (n: number, profile: string, released: number) => void }) {
  const [value, setValue] = useState<string>("STANDARD");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      setValue(levels.length > 0 && levels.every((l) => l.sizeProfile === levels[0].sizeProfile) ? levels[0].sizeProfile : "STANDARD");
      setError(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const withPairs = levels.filter((l) => l.occupiedCount > 0 && l.sizeProfile !== value && value !== "ANY");
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await whPost<{ updated: number; releasedReservations: number }>("locations/format", { ids: levels.map((l) => l.id), sizeProfile: value });
      onDone(r.updated, value, r.releasedReservations);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`Format de boîte de ${plural(levels.length, "niveau", "niveaux")}`}
      footer={
        <>
          <Btn onClick={onClose}>Annuler</Btn>
          <Btn variant="primary" busy={busy} disabled={levels.length === 0} onClick={() => void submit()}>
            Appliquer
          </Btn>
        </>
      }
    >
      <div className="space-y-3">
        <p className="text-sm text-slate-700 dark:text-slate-200">{levels.length > 0 ? `${levels[0].shortCode}${levels.length > 1 ? ` … ${levels[levels.length - 1].shortCode}` : ""}` : ""}</p>
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Format de boîte accepté">
          {LEVEL_PROFILES.map((p) => (
            <Btn key={p} variant={value === p ? "primary" : "secondary"} onClick={() => setValue(p)} aria-pressed={value === p}>
              {BOX_PROFILE_LABEL[p]}
            </Btn>
          ))}
        </div>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          Grande = pointure 46 et plus, Yeezy, bottes · Petite = Birkenstock, enfants · Autre = hors chaussures (Pokémon, cartes). Indication seulement : toutes les boîtes restent proposées sur ces niveaux, quel que soit leur format. Les paires déjà rangées ne bougent pas.
        </p>
        {withPairs.length > 0 ? <Notice tone="amber">{plural(withPairs.length, "niveau contient", "niveaux contiennent")} déjà des paires d'un autre format : elles restent en place.</Notice> : null}
        {error ? <Notice tone="red">{error}</Notice> : null}
      </div>
    </Modal>
  );
}

// ───────────── page ─────────────

function FamilyModal({ open, levels, onClose, onDone }: { open: boolean; levels: LocationSummary[]; onClose: () => void; onDone: (n: number, family: LevelFamily) => void }) {
  const [value, setValue] = useState<LevelFamily>("SHOES");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const occupied = levels.reduce((n, l) => n + l.occupiedCount, 0);
  const apply = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await whPost<{ updated: number }>("locations/family", { ids: levels.map((l) => l.id), productFamily: value });
      onDone(r.updated, value);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} onClose={onClose} title={`Type de rack : ${plural(levels.length, "niveau", "niveaux")}`}>
      <div className="space-y-3">
        <Field label="Réservé à" hint="Seuls les articles de ce type seront rangés sur ces niveaux, et ils n'iront pas ailleurs. « Boîtes » : uniquement des boîtes de pièces identiques, jamais de paires.">
          <select value={value} onChange={(e) => setValue(e.target.value as LevelFamily)} className={inputCls}>
            {LEVEL_FAMILIES.map((f) => (
              <option key={f} value={f}>{LEVEL_FAMILY_LABEL[f]}</option>
            ))}
          </select>
        </Field>
        {occupied > 0 ? <Notice tone="amber">{plural(occupied, "article déjà posé", "articles déjà posés")} sur ces niveaux : rien ne bouge, à déplacer à la main si besoin.</Notice> : null}
        {error ? <Notice tone="red">{error}</Notice> : null}
        <div className="flex justify-end gap-2">
          <Btn variant="ghost" onClick={onClose}>Annuler</Btn>
          <Btn variant="primary" busy={busy} disabled={levels.length === 0} onClick={() => void apply()}>Enregistrer</Btn>
        </div>
      </div>
    </Modal>
  );
}

function LocationsInner() {
  const router = useRouter();
  const params = useSearchParams();
  const { siteId, site, isAdmin, readOnly } = useWarehouse();
  const [row, setRow] = useState<RowKey | null>(null);
  const [levels, setLevels] = useState<LocationSummary[]>([]);
  const [levelsCursor, setLevelsCursor] = useState<string | null>(null);
  const [levelsLoading, setLevelsLoading] = useState(false);
  const [levelsError, setLevelsError] = useState<unknown>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [drawer, setDrawer] = useState<string | null>(params.get("level"));
  const [tool, setTool] = useState<Tool>(null);
  const [flash, setFlash] = useState<Flash>(null);
  const [printBusy, setPrintBusy] = useState(false);
  const [deletingRack, setDeletingRack] = useState<number | null>(null);
  const [familyOpen, setFamilyOpen] = useState(false);
  const [retireOpen, setRetireOpen] = useState(false);
  const [capacityOpen, setCapacityOpen] = useState(false);
  const [formatOpen, setFormatOpen] = useState(false);
  const [query, setQuery] = useState("");

  const structure = useLoad<SiteStructure>(() => whGet<SiteStructure>("locations/structure", { siteId }), [siteId], { enabled: Boolean(siteId) });

  const levelParam = params.get("level");
  useEffect(() => {
    if (levelParam) setDrawer(levelParam);
  }, [levelParam]);

  useEffect(() => {
    setRow(null);
    setLevels([]);
    setSelected(new Set());
  }, [siteId]);

  const loadLevels = useCallback(
    async (key: RowKey, cursor: string | null) => {
      if (!siteId) return;
      setLevelsLoading(true);
      try {
        const res = await whGet<{ items: LocationSummary[]; nextCursor: string | null }>("locations", { siteId, kinds: "LEVEL", sector: key.sector, rowNo: key.rowNo, hideRetired: true, limit: 200, cursor });
        setLevels((prev) => (cursor ? [...prev, ...res.items] : res.items));
        setLevelsCursor(res.nextCursor);
        setLevelsError(null);
      } catch (err) {
        setLevelsError(err);
      } finally {
        setLevelsLoading(false);
      }
    },
    [siteId]
  );

  const openRow = (key: RowKey) => {
    setRow(key);
    setLevels([]);
    setSelected(new Set());
    void loadLevels(key, null);
  };

  const refresh = () => {
    void structure.reload();
    if (row) void loadLevels(row, null);
  };

  const closeDrawer = () => {
    setDrawer(null);
    if (levelParam) router.replace("/warehouse/locations");
  };

  const selectedIds = useMemo(() => [...selected], [selected]);
  const setFullFor = async (ids: string[], full: boolean) => {
    setFlash(null);
    try {
      await whPost("locations/full", { opKey: newOpKey("lvf"), ids, full });
      setFlash({ tone: "green", text: full ? `${plural(ids.length, "niveau marqué plein", "niveaux marqués pleins")} : plus proposé au rangement. Se libère tout seul dès qu'une paire en sort.` : `${plural(ids.length, "niveau libéré", "niveaux libérés")}.` });
      refresh();
    } catch (err) {
      setFlash({ tone: "red", text: errorMessage(err) });
    }
  };
  const queueLabels = async () => {
    setPrintBusy(true);
    setFlash(null);
    try {
      const r = await whPost<{ queued: number; notQueued: number; jobs: PrintOutcome[] }>("locations/print-labels", { opKey: newOpKey("loc"), locationIds: selectedIds });
      const refused = r.jobs.find((j) => j.status === "NOT_QUEUED");
      setFlash(
        r.notQueued === 0
          ? { tone: "green", text: `${r.queued} étiquette(s) envoyée(s) à l'imprimante du poste.` }
          : { tone: "amber", text: `${r.queued} envoyée(s), ${r.notQueued} non envoyée(s). ${refused && refused.status === "NOT_QUEUED" ? refused.message : ""} Utilisez « Ouvrir le PDF ».` }
      );
    } catch (err) {
      setFlash({ tone: "red", text: errorMessage(err) });
    } finally {
      setPrintBusy(false);
    }
  };

  const s = structure.data;
  const allSelected = levels.length > 0 && levels.every((l) => selected.has(l.id));
  const selectedLevels = levels.filter((l) => selected.has(l.id));
  const retirable = selectedLevels.filter((l) => l.status !== "RETIRED");
  // One group per rack (grouped client-side over the loaded pages), racks and levels in numeric order.
  const rackGroups = useMemo(() => {
    const map = new Map<number | null, LocationSummary[]>();
    for (const l of levels) {
      const g = map.get(l.rackNo);
      if (g) g.push(l);
      else map.set(l.rackNo, [l]);
    }
    return [...map.entries()]
      .map(([rackNo, ls]) => ({ rackNo, levels: ls.sort((x, y) => (x.levelNo ?? 0) - (y.levelNo ?? 0)) }))
      .sort((x, y) => (x.rackNo ?? 0) - (y.rackNo ?? 0));
  }, [levels]);
  const visibleGroups = useMemo(() => {
    const q = query.trim().toUpperCase();
    if (!q) return rackGroups;
    return rackGroups.filter((g) => g.levels.some((l) => l.shortCode.toUpperCase().includes(q) || l.code.toUpperCase().includes(q)));
  }, [rackGroups, query]);
  const removeRack = async (rackNo: number) => {
    if (!row || !siteId) return;
    setDeletingRack(rackNo);
    try {
      await whPost("locations/delete-rack", { siteId, sector: row.sector, rowNo: row.rowNo, rackNo });
      setFlash({ tone: "green", text: `Rack ${row.sector}-${pad2(row.rowNo)}-${pad2(rackNo)} supprimé.` });
      setSelected(new Set());
      await loadLevels(row, null);
      structure.reload();
    } catch (err) {
      setFlash({ tone: "red", text: errorMessage(err) });
    } finally {
      setDeletingRack(null);
    }
  };

  const toggleRack = (ids: string[], on: boolean) => {
    const next = new Set(selected);
    for (const id of ids) {
      if (on) next.add(id);
      else next.delete(id);
    }
    setSelected(next);
  };

  return (
    <div className="space-y-4">
      <PageHeader
        title="Emplacements"
        subtitle={site ? `${site.code} · secteurs, rangées, racks, niveaux et zones` : undefined}
        actions={
          isAdmin ? (
            <>
              <Btn disabled={readOnly} onClick={() => setTool("generate")}>
                Générer des racks
              </Btn>
              <Btn disabled={readOnly} onClick={() => setTool("special")}>
                Ajouter une zone
              </Btn>
              <Btn disabled={readOnly} onClick={() => setTool("import")}>
                Importer un CSV
              </Btn>
              <Link
                href="/warehouse/locations/rules"
                className="inline-flex min-h-[40px] items-center rounded-lg border border-slate-300 px-3 text-sm font-semibold text-slate-800 hover:bg-slate-50 dark:border-slate-600 dark:text-slate-100 dark:hover:bg-slate-800"
              >
                Règles de format
              </Link>
              <Btn onClick={() => setTool("reconcile")}>Vérifier les compteurs</Btn>
            </>
          ) : undefined
        }
      />
      {flash ? <Notice tone={flash.tone}>{flash.text}</Notice> : null}
      <ErrorNote error={structure.error} onRetry={() => void structure.reload()} />

      {!s ? (
        structure.loading ? (
          <Loading />
        ) : null
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
            <KpiTile label="Niveaux" value={s.totals.levels.toLocaleString("fr-CH")} />
            <KpiTile label="Capacité" value={s.totals.capacity.toLocaleString("fr-CH")} sub="paires" />
            <KpiTile label="Occupées" value={s.totals.occupied.toLocaleString("fr-CH")} tone="green" />
            <KpiTile label="Réservées" value={s.totals.reserved.toLocaleString("fr-CH")} tone={s.totals.reserved > 0 ? "amber" : undefined} />
            <KpiTile label="Niveaux bloqués" value={s.totals.blocked.toLocaleString("fr-CH")} tone={s.totals.blocked > 0 ? "red" : undefined} />
          </div>

          <div className="grid gap-4 xl:grid-cols-[380px_minmax(0,1fr)]">
            <div className="space-y-4">
              <Card title="Rayonnages" subtitle="Choisissez une rangée pour voir ses niveaux." flush>
                {s.sectors.length === 0 ? (
                  <EmptyState title="Aucun rayonnage">{isAdmin ? "Utilisez « Générer des racks » pour créer la structure." : "La structure n'est pas encore créée."}</EmptyState>
                ) : (
                  s.sectors.map((sec) => (
                    <div key={sec.sector} className="border-b border-slate-200 last:border-0 dark:border-slate-800">
                      <div className="flex items-baseline justify-between bg-slate-50 px-4 py-2 dark:bg-slate-800/50">
                        <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">Secteur {sec.sector}</span>
                        <span className="text-xs text-slate-500 dark:text-slate-400">{plural(sec.rows.length, "rangée", "rangées")}</span>
                      </div>
                      <ul>
                        {sec.rows.map((r) => {
                          const active = row?.sector === sec.sector && row.rowNo === r.rowNo;
                          return (
                            <li key={r.rowNo}>
                              <button
                                type="button"
                                onClick={() => openRow({ sector: sec.sector, rowNo: r.rowNo })}
                                className={cx(
                                  "block w-full border-l-4 px-4 py-3 text-left transition",
                                  active ? "border-[#02C73A] bg-[#E6F9EB]/60 dark:bg-emerald-950/30" : "border-transparent hover:bg-slate-50 dark:hover:bg-slate-800/50"
                                )}
                              >
                                <div className="flex items-baseline justify-between gap-2">
                                  <span className="font-mono text-base font-semibold text-slate-900 dark:text-slate-100">
                                    {sec.sector}-{pad2(r.rowNo)}
                                  </span>
                                  <span className="text-sm tabular-nums text-slate-600 dark:text-slate-300">
                                    {r.occupied + r.reserved} / {r.capacity}
                                  </span>
                                </div>
                                <OccupancyBar className="mt-1.5" occupied={r.occupied} reserved={r.reserved} capacity={r.capacity} />
                                <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                                  {r.racks} racks · {r.levels} niveaux{r.reserved > 0 ? ` · ${r.reserved} réservée(s)` : ""}
                                  {r.blocked > 0 ? <span className="text-amber-700 dark:text-amber-400"> · {r.blocked} bloqué(s)</span> : null}
                                </div>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  ))
                )}
              </Card>

              <Card title="Zones" subtitle="Réception, chariots, quarantaine…" flush>
                {s.special.length === 0 ? (
                  <EmptyState title="Aucune zone" />
                ) : (
                  <ul className="divide-y divide-slate-100 dark:divide-slate-800">
                    {s.special.map((z) => {
                      const st = LOCATION_STATUS[z.status] ?? { label: z.status, tone: "slate" as const };
                      return (
                        <li key={z.id}>
                          <button type="button" onClick={() => setDrawer(z.id)} className="flex min-h-[56px] w-full items-center gap-3 px-4 py-2 text-left hover:bg-slate-50 dark:hover:bg-slate-800/50">
                            <span className="min-w-0 flex-1">
                              <span className="block font-mono text-sm font-semibold text-slate-900 dark:text-slate-100" title={z.code}>{z.shortCode}</span>
                              <span className="block text-xs text-slate-500 dark:text-slate-400">{LOCATION_KIND_LABELS[z.kind] ?? z.kind}</span>
                            </span>
                            {z.status !== "ACTIVE" ? <Chip tone={st.tone}>{st.label}</Chip> : null}
                            <span className="text-base font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                              {z.occupiedCount}
                              {z.capacity !== null ? <span className="text-sm font-normal text-slate-400"> / {z.capacity}</span> : null}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </Card>
            </div>

            <Card
              title={row ? `Rangée ${row.sector}-${pad2(row.rowNo)}` : "Niveaux"}
              subtitle={row ? `${levels.length} niveau(x) affiché(s)${selected.size ? ` · ${selected.size} sélectionné(s)` : ""}` : undefined}
              actions={
                row && selected.size > 0 ? (
                  <>
                    <Btn size="sm" variant="primary" busy={printBusy} disabled={readOnly} onClick={() => void queueLabels()}>
                      Imprimer les étiquettes ({selected.size})
                    </Btn>
                    <a
                      href={whUrl("locations/labels", { ids: selectedIds.slice(0, 500).join(","), format: "pdf" })}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex min-h-[36px] items-center rounded-lg border border-slate-300 px-3 text-xs font-semibold text-slate-800 hover:bg-slate-50 dark:border-slate-600 dark:text-slate-100 dark:hover:bg-slate-800"
                    >
                      Ouvrir le PDF
                    </a>
                    <Btn size="sm" variant="warn" disabled={readOnly} onClick={() => void setFullFor(selectedIds, true)}>
                      Marquer plein ({selected.size})
                    </Btn>
                    <Btn size="sm" disabled={readOnly} onClick={() => void setFullFor(selectedIds, false)}>
                      Libérer
                    </Btn>
                    {isAdmin ? (
                      <Btn size="sm" disabled={readOnly} onClick={() => setCapacityOpen(true)}>
                        Capacité…
                      </Btn>
                    ) : null}
                    {isAdmin ? (
                      <Btn size="sm" disabled={readOnly} onClick={() => setFormatOpen(true)}>
                        Format de boîte…
                      </Btn>
                    ) : null}
                    {isAdmin ? (
                      <Btn size="sm" disabled={readOnly} onClick={() => setFamilyOpen(true)}>
                        Type de rack…
                      </Btn>
                    ) : null}
                    {isAdmin && retirable.length > 0 ? (
                      <Btn size="sm" variant="ghost" disabled={readOnly} onClick={() => setRetireOpen(true)}>
                        Retirer ({retirable.length})
                      </Btn>
                    ) : null}
                  </>
                ) : undefined
              }
              flush
            >
              {!row ? (
                <EmptyState title="Choisissez une rangée">Chaque niveau affiche son code, sa capacité et son occupation.</EmptyState>
              ) : levels.length === 0 ? (
                levelsLoading ? (
                  <Loading />
                ) : levelsError ? (
                  <ErrorNote error={levelsError} className="m-3" onRetry={() => void loadLevels(row, null)} />
                ) : (
                  <EmptyState title="Aucun niveau dans cette rangée" />
                )
              ) : (
                <>
                  <div className="border-b border-slate-200 px-3 py-2 dark:border-slate-800">
                    <input
                      type="search"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder="Chercher un code (court ou complet)"
                      aria-label="Chercher un emplacement"
                      className={inputCls + " w-full sm:max-w-xs"}
                    />
                  </div>
                  <div className="flex items-center gap-2 border-b border-slate-200 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-600 dark:border-slate-800 dark:bg-slate-800/50 dark:text-slate-300">
                    <input type="checkbox" aria-label="Tout sélectionner" className="h-5 w-5" checked={allSelected} onChange={(e) => setSelected(e.target.checked ? new Set(levels.map((l) => l.id)) : new Set())} />
                    <span>
                      Rangée {row.sector}-{pad2(row.rowNo)} · {plural(visibleGroups.length, "rack", "racks")}
                    </span>
                    <span className="ml-auto hidden font-normal text-slate-500 sm:inline">niveaux 1 → {Math.max(...levels.map((l) => l.levelNo ?? 0))} · occupées / capacité</span>
                  </div>
                  {visibleGroups.length === 0 ? <EmptyState title="Aucun code ne correspond" /> : null}
                  <ul className="divide-y divide-slate-100 dark:divide-slate-800">
                    {visibleGroups.map((group) => {
                      const groupIds = group.levels.map((l) => l.id);
                      const groupAll = groupIds.every((id) => selected.has(id));
                      const groupSome = !groupAll && groupIds.some((id) => selected.has(id));
                      const live = group.levels.filter((l) => l.status !== "RETIRED");
                      const cap = live.reduce((n, l) => n + (l.capacity ?? 0), 0);
                      const occ = live.reduce((n, l) => n + l.occupiedCount, 0);
                      const res = live.reduce((n, l) => n + l.reservedCount, 0);
                      const rackShort = rackShortCode(group.levels[0]);
                      return (
                        <li key={group.rackNo ?? "none"} className="flex flex-wrap items-stretch gap-x-4 gap-y-2 px-3 py-3">
                          <div className="flex min-w-[8.5rem] flex-1 items-center gap-2 sm:flex-none">
                            <input
                              type="checkbox"
                              aria-label={`Sélectionner tout le rack ${rackShort}`}
                              className="h-5 w-5 shrink-0"
                              checked={groupAll}
                              ref={(el) => {
                                if (el) el.indeterminate = groupSome;
                              }}
                              onChange={(e) => toggleRack(groupIds, e.target.checked)}
                            />
                            <div className="leading-tight">
                              <div className="font-mono text-base font-bold text-slate-900 dark:text-slate-100">{rackShort}</div>
                              <div className="text-xs text-slate-500 dark:text-slate-400">Rack {group.rackNo ?? "—"}</div>
                              {[...new Set(live.map((l) => l.productFamily))].filter((f) => f !== "SHOES").map((f) => (
                                <div key={f} className="text-xs font-bold text-sky-700 dark:text-sky-300">{familyLabel(f)}</div>
                              ))}
                            </div>
                          </div>
                          <div className="order-last grid w-full grid-cols-[repeat(auto-fill,minmax(4.5rem,1fr))] gap-2 sm:order-none sm:w-auto sm:min-w-0 sm:flex-1 sm:grid-cols-[repeat(auto-fill,minmax(4.5rem,5.25rem))]">
                            {group.levels.map((l) => {
                              const tone = levelTone(l);
                              const on = selected.has(l.id);
                              return (
                                <div key={l.id} className={cx("relative rounded-lg border px-2 pb-1.5 pt-1", tone.box, on && "ring-2 ring-sky-500")}>
                                  <div className="flex items-center justify-between">
                                    <label className="flex items-center gap-1 text-xs font-semibold text-slate-600 dark:text-slate-300">
                                      <input
                                        type="checkbox"
                                        aria-label={`Sélectionner ${l.shortCode}`}
                                        className="h-4 w-4"
                                        checked={on}
                                        onChange={(e) => {
                                          const next = new Set(selected);
                                          if (e.target.checked) next.add(l.id);
                                          else next.delete(l.id);
                                          setSelected(next);
                                        }}
                                      />
                                      {l.levelNo ?? "?"}
                                    </label>
                                    {l.productFamily !== "SHOES" ? (
                                      <Chip tone="amber" title={`Réservé à : ${familyLabel(l.productFamily)}`} className="!px-1 !py-0 !text-[10px]">
                                        {l.productFamily === "POKEMON" ? "Poké" : l.productFamily === "APPAREL" ? "Vêt." : l.productFamily === "BOXES" ? "Boîtes" : l.productFamily === "CROCS" ? "Crocs" : "Jeux"}
                                      </Chip>
                                    ) : null}
                                    {LEVEL_BADGE[l.sizeProfile] ? (
                                      <Chip tone={boxTone(l.sizeProfile)} title={`Accepte : ${BOX_PROFILE_LABEL[l.sizeProfile]}`} className="!px-1 !py-0 !text-[10px]">
                                        {LEVEL_BADGE[l.sizeProfile]}
                                      </Chip>
                                    ) : null}
                                    {tone.icon ? (
                                      <span aria-hidden className="text-xs">
                                        {tone.icon}
                                      </span>
                                    ) : null}
                                  </div>
                                  <button
                                    type="button"
                                    onClick={() => setDrawer(l.id)}
                                    title={`${l.shortCode} · ${l.code} · ${tone.label}${l.statusReason ? ` (${l.statusReason})` : ""}`}
                                    aria-label={`Ouvrir ${l.shortCode}, ${l.occupiedCount} sur ${l.capacity ?? "illimité"}, ${tone.label}`}
                                    className="mt-0.5 block min-h-[32px] w-full text-left"
                                  >
                                    <div className="text-sm font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                                      {l.occupiedCount}
                                      <span className="font-normal text-slate-500">/{l.capacity !== null && l.capacity !== l.storedCapacity ? "≈" : ""}{l.capacity ?? "∞"}</span>
                                      {l.reservedCount > 0 ? <span className="ml-1 text-xs font-medium text-amber-600 dark:text-amber-400">+{l.reservedCount}</span> : null}
                                    </div>
                                    <div className={cx("text-[10px] font-semibold leading-tight", l.manuallyFull ? "text-violet-700 dark:text-violet-300" : "text-slate-500 dark:text-slate-400")}>
                                      {l.manuallyFull ? "Plein (manuel)" : l.freeCount !== null && l.status === "ACTIVE" ? `libre ${l.freeCount}` : "\u00a0"}
                                    </div>
                                    <OccupancyBar className="mt-1 !h-1.5" occupied={l.occupiedCount} reserved={l.reservedCount} capacity={l.capacity} />
                                  </button>
                                  {l.status === "ACTIVE" && !readOnly ? (
                                    <button
                                      type="button"
                                      onClick={() => void setFullFor([l.id], !l.manuallyFull)}
                                      aria-label={`${l.manuallyFull ? "Libérer" : "Marquer plein"} ${l.shortCode}`}
                                      title={l.manuallyFull ? "Libérer ce niveau" : "Marquer ce niveau plein (se libère tout seul dès qu'une paire en sort)"}
                                      className="mt-1 min-h-[28px] w-full rounded border border-slate-300 bg-white/70 px-1 text-[11px] font-semibold text-slate-700 hover:bg-white dark:border-slate-600 dark:bg-slate-900/60 dark:text-slate-200"
                                    >
                                      {l.manuallyFull ? "Libérer" : "Plein"}
                                    </button>
                                  ) : null}
                                </div>
                              );
                            })}
                          </div>
                          <div className="ml-auto flex items-center gap-3 self-center text-right sm:order-last">
                            {isAdmin && occ + res === 0 && group.rackNo !== null && row ? (
                              <Btn
                                size="sm"
                                variant="danger"
                                busy={deletingRack === group.rackNo}
                                disabled={readOnly}
                                onClick={() => void removeRack(group.rackNo as number)}
                              >
                                Supprimer
                              </Btn>
                            ) : null}
                            <div className="text-xs leading-tight text-slate-500 dark:text-slate-400">
                              <div className="text-sm font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                                {occ} / {cap}
                              </div>
                              <div>{res > 0 ? `${res} réservée(s)` : "capacité"}</div>
                            </div>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 border-t border-slate-200 px-3 py-2 text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
                    <span>Cellule = niveau : occupées/capacité</span>
                    <span>⛔ bloqué</span>
                    <span>▣ violet = plein à la main (se libère dès qu'une paire sort)</span>
                    <span>badge Grande / Petite / Autre = format de boîte accepté (rien = standard ou tous)</span>
                    <span>complet = rouge</span>
                    <span>réservé = ambre</span>
                    <span>Clic = ouvrir (code complet dans le détail)</span>
                  </div>
                  {levelsCursor ? (
                    <div className="flex justify-center border-t border-slate-200 p-3 dark:border-slate-800">
                      <Btn busy={levelsLoading} onClick={() => void loadLevels(row, levelsCursor)}>
                        Charger plus
                      </Btn>
                    </div>
                  ) : null}
                </>
              )}
            </Card>
          </div>
        </>
      )}

      <LocationDrawer id={drawer} onClose={closeDrawer} onChanged={refresh} />
      <GenerateModal open={tool === "generate"} onClose={() => setTool(null)} onDone={refresh} />
      <RetireModal
        open={retireOpen}
        levels={retirable}
        onClose={() => setRetireOpen(false)}
        onDone={(retired) => {
          setRetireOpen(false);
          setSelected(new Set());
          setFlash({ tone: "green", text: `${plural(retired, "niveau retiré", "niveaux retirés")}. Leurs codes restent lisibles, mais ne reçoivent plus de paires.` });
          refresh();
        }}
      />
      <CapacityModal
        open={capacityOpen}
        levels={selectedLevels.filter((l) => l.status !== "RETIRED")}
        onClose={() => setCapacityOpen(false)}
        onDone={(n, cap) => {
          setCapacityOpen(false);
          setFlash({ tone: "green", text: `Capacité ${cap === null ? "illimitée" : cap} appliquée à ${plural(n, "niveau", "niveaux")}.` });
          refresh();
        }}
      />
      <FamilyModal
        open={familyOpen}
        levels={selectedLevels.filter((l) => l.status !== "RETIRED")}
        onClose={() => setFamilyOpen(false)}
        onDone={(n, family) => {
          setFamilyOpen(false);
          setSelected(new Set());
          setFlash({ tone: "green", text: `${plural(n, "niveau", "niveaux")} : type « ${LEVEL_FAMILY_LABEL[family]} ».` });
          if (row) void loadLevels(row, null);
        }}
      />
      <FormatModal
        open={formatOpen}
        levels={selectedLevels.filter((l) => l.status !== "RETIRED")}
        onClose={() => setFormatOpen(false)}
        onDone={(n, profile, released) => {
          setFormatOpen(false);
          setFlash({
            tone: "green",
            text: `Format « ${BOX_PROFILE_LABEL[profile] ?? profile} » appliqué à ${plural(n, "niveau", "niveaux")}${released > 0 ? ` · ${plural(released, "place réservée rendue", "places réservées rendues")}, reproposées ailleurs` : ""}.`,
          });
          refresh();
        }}
      />
      <SpecialModal open={tool === "special"} onClose={() => setTool(null)} onDone={refresh} />
      <ReconcileModal open={tool === "reconcile"} onClose={() => setTool(null)} onDone={refresh} />
      <Modal open={tool === "import"} onClose={() => setTool(null)} wide title="Importer des emplacements (CSV)" footer={<Btn onClick={() => setTool(null)}>Fermer</Btn>}>
        {siteId ? (
          <CsvImport
            kind="LOCATIONS"
            targetId={siteId}
            disabled={readOnly}
            columns="secteur, rangée, rack (ou travée), niveau, capacité, profil (facultatif)"
            example={"secteur;rangee;rack;niveau;capacite\nB;1;1;1;12\nB;1;1;2;12"}
            onApplied={refresh}
          />
        ) : null}
      </Modal>
    </div>
  );
}

export default function LocationsPage() {
  return (
    <Suspense fallback={<Loading />}>
      <LocationsInner />
    </Suspense>
  );
}
