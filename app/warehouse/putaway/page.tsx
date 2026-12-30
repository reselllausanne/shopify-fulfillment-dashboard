"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BatchRow } from "@/lib/warehouse/batches";
import { boxProfileLabel } from "@/lib/warehouse/boxProfiles";
import type { PutawayBacklog } from "@/lib/warehouse/boxRules";
import type { ConfirmPutawayResult, PutawayTaskView, RelocateResult } from "@/lib/warehouse/putaway";
import { isStorageKind, type LocationSummary, type UnitSummary } from "@/lib/warehouse/types";
import type { ScanResolution } from "@/lib/warehouse/units";
import { isWhError, newOpKey, whGet, whPost, SCAN_TIMEOUT_MS } from "../_lib/api";
import { useWarehouse } from "../_lib/context";
import { LOCATION_KIND_LABELS, boxTone, itemTitle, plural } from "../_lib/format";
import { PendingGestureCard, useGesture } from "../_lib/gesture";
import { useLoad, useStockChanged } from "../_lib/hooks";
import { FeedbackBanner, ScanInput, useScanFlow } from "../_components/scan";
import { UnitChips, UnitLine } from "../_components/units";
import { Btn, Card, Chip, EmptyState, ErrorNote, Field, Loading, Modal, Notice, PageHeader, Segmented, Thumb, cx, inputCls } from "../_components/ui";
import { useFillQueue } from "./useFillQueue";

type Queue = { tasks: PutawayTaskView[]; counts: { total: number; reserved: number; pending: number; blocked: number }; backlog: PutawayBacklog };
type Scope = { kind: "site" } | { kind: "batch"; id: string; label: string } | { kind: "cart"; id: string; label: string };
type Mode = "putaway" | "move" | "fill";
type Held = { unit: UnitSummary; task: PutawayTaskView | null };
type ConfirmFlags = { acceptMismatch?: boolean; acceptProfileMismatch?: boolean; acceptManualFull?: boolean };
type Mismatch = { opKey: string; unit: UnitSummary; location: LocationSummary; message: string; plannedShortCode: string | null; flags: ConfirmFlags; kind: "destination" | "profile" | "manualFull" };
type Full = { unit: UnitSummary; location: LocationSummary; message: string; opKey: string };

const HOLD_LABELS: Record<string, string> = {
  LEVEL_FULL: "Niveau signalé plein",
  NO_SLOT: "Aucune place libre",
  FORMAT_CHANGED: "Format changé : nouvelle place à proposer",
  HEALED: "Réparé : nouvelle place à proposer",
  QUARANTINE: "Quarantaine",
};

function PutawayInner() {
  const router = useRouter();
  const search = useSearchParams();
  const { siteId, site, readOnly, isAdmin } = useWarehouse();

  const [mode, setMode] = useState<Mode>("putaway");
  const [scope, setScope] = useState<Scope | null>(null);
  const [held, setHeld] = useState<Held | null>(null);
  const [mismatch, setMismatch] = useState<Mismatch | null>(null);
  const [full, setFull] = useState<Full | null>(null);
  const [moveReason, setMoveReason] = useState("");
  const [reasonFor, setReasonFor] = useState<{ unit: UnitSummary } | null>(null);
  const [reassignReason, setReassignReason] = useState("");
  const [proposeNote, setProposeNote] = useState<string | null>(null);
  // A level scanned with no pair in hand: « combien de places libres ici ? » (the app only knows what was counted).
  const [roomFor, setRoomFor] = useState<LocationSummary | null>(null);

  const zones = useLoad<{ items: LocationSummary[] }>(() => whGet("locations", { siteId, kinds: "RECEIVING,CART", limit: 200 }), [siteId], { enabled: Boolean(siteId) });
  const batches = useLoad<BatchRow[]>(() => whGet<BatchRow[]>("batches", { siteId, status: "OPEN,PAUSED,CLOSED", limit: 50 }), [siteId], { enabled: Boolean(siteId) });

  // The counts on the cart / zone / batch buttons follow each recorded gesture.
  useStockChanged(() => {
    void zones.reload();
    void batches.reload();
  });

  const scopeQuery = useMemo(
    () => ({ siteId, batchId: scope?.kind === "batch" ? scope.id : undefined, cartLocationId: scope?.kind === "cart" ? scope.id : undefined }),
    [siteId, scope]
  );
  const queue = useLoad<Queue>(() => whGet<Queue>("putaway", { ...scopeQuery, limit: 500 }), [scopeQuery], { enabled: Boolean(siteId) && scope !== null, intervalMs: 30_000 });

  // Scope from the URL (?batch= / ?cart=), once the reference data is there.
  const batchParam = search.get("batch");
  const cartParam = search.get("cart");
  useEffect(() => {
    if (scope) return;
    if (batchParam && batches.data) {
      const b = batches.data.find((x) => x.id === batchParam);
      setScope({ kind: "batch", id: batchParam, label: b?.reference ?? "Lot" });
    } else if (cartParam && zones.data) {
      const z = zones.data.items.find((x) => x.id === cartParam);
      if (z) setScope({ kind: "cart", id: z.id, label: z.code });
    }
  }, [batchParam, cartParam, batches.data, zones.data, scope]);

  // A place was freed (a sale, « Libérer », a new level): boxes that were waiting get proposed without a click.
  const autoProposed = useRef<string>("");
  useEffect(() => {
    const q = queue.data;
    if (!q || !scope || readOnly || !siteId) return;
    const canPlace = q.backlog.rows.some((r) => r.waiting > r.noRoom);
    const sig = `${scope.kind}:${"id" in scope ? scope.id : ""}:${q.counts.pending}:${q.backlog.rows.map((r) => `${r.profile}${r.waiting}${r.freePlaces}`).join(",")}`;
    if (!canPlace || autoProposed.current === sig) return;
    autoProposed.current = sig;
    void propose(scope).then(() => queue.reload());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queue.data, scope, readOnly, siteId]);

  const flow = useScanFlow((code) => handleScan(code));
  const gesture = useGesture<ConfirmPutawayResult | RelocateResult>("warehouse.pending.putaway", flow, (result) => {
    setHeld(null);
    const where = "locationCode" in result ? result.locationCode : result.unit.currentLocationCode;
    flow.notify("ok", `Paire ${result.unit.shortRef} enregistrée en ${where ?? "—"}.`);
    void queue.reload();
  });
  // « Remplir un niveau »: the level scanned once, then every labelled pair put on it, at scanner speed (useFillQueue).
  const fill = useFillQueue({
    enabled: !readOnly && Boolean(siteId),
    onFailed: (item) => flow.notify("error", `${item.shortRef ?? item.code} : ${item.text}`, "Les scans suivants continuent. Rescannez celle-ci une fois réglée."),
  });
  // Scans left waiting by a previous page (reload, lost connection): back to the mode that sends them.
  const fillResumed = useRef(false);
  useEffect(() => {
    if (fillResumed.current || fill.counts.waiting === 0) return;
    fillResumed.current = true;
    setMode("fill");
  }, [fill.counts.waiting]);

  const propose = useCallback(
    async (next: Scope, unitIds?: string[]) => {
      if (!siteId || readOnly) return;
      const r = await whPost<{ reserved: number; noSlot: number; remainingPending: number }>("putaway/propose", {
        siteId,
        batchId: next.kind === "batch" ? next.id : null,
        cartLocationId: next.kind === "cart" ? next.id : null,
        unitIds,
      });
      setProposeNote(
        r.noSlot > 0 || r.remainingPending > 0
          ? `${r.remainingPending} paire(s) sans place proposée${r.noSlot > 0 ? " : plus de niveau libre compatible" : ""}. Scannez le niveau de votre choix pour les ranger.`
          : null
      );
    },
    [siteId, readOnly]
  );

  const chooseScope = (next: Scope) =>
    flow.run(async () => {
      setHeld(null);
      setScope(next);
      // Self-heal first (a pair that left, a level blocked since, a box forgotten on a cart), then propose places.
      if (!readOnly && siteId) await whPost("putaway/heal", { siteId }).catch(() => undefined);
      await propose(next);
      flow.notify("ok", next.kind === "site" ? "Rangement de tout le site lancé." : `Rangement lancé : ${next.label}.`);
    });

  const pickUnit = async (unit: UnitSummary) => {
    if (mode === "move") {
      setHeld({ unit, task: null });
      setMoveReason("");
      flow.notify("warn", `Paire ${unit.shortRef} en main : scannez la destination.`, `${itemTitle(unit.itemBrand, unit.itemName)} · ${unit.itemSizeLabel ?? "—"} · actuellement en ${unit.currentLocationCode ?? "—"}`);
      return;
    }
    if (unit.presence !== "PRESENT") {
      flow.notify("error", "Cette paire n'est pas présente en stock : elle ne se range pas. Ouvrez sa fiche.", `${unit.shortRef}`);
      return;
    }
    let task = (queue.data?.tasks ?? []).find((t) => t.unit.id === unit.id) ?? null;
    if (!task || !task.proposedLocationId) {
      // Outside the loaded scope, or no place yet: ask for a proposal for this pair only.
      if (!readOnly && siteId) await whPost("putaway/propose", { siteId, unitIds: [unit.id] }).catch(() => undefined);
      const fresh = await whGet<Queue>("putaway", { siteId, limit: 500 });
      task = fresh.tasks.find((t) => t.unit.id === unit.id) ?? null;
    }
    if (!task) {
      flow.notify("warn", `Aucun rangement en attente pour ${unit.shortRef} (elle est en ${unit.currentLocationShortCode ?? unit.currentLocationCode ?? "—"}).`, "Pour la changer de place, utilisez « Déplacer une paire ».");
      return;
    }
    setHeld({ unit, task });
    if (task.proposedLocationShortCode) flow.notify("ok", `Rangez en ${task.proposedLocationShortCode}, puis scannez le niveau.`, `${itemTitle(unit.itemBrand, unit.itemName)} · ${unit.itemSizeLabel ?? "—"}`);
    else {
      // A box format no compatible level can take is the usual cause: say so, with the way out.
      const row = queue.data?.backlog.rows.find((r) => r.profile === unit.boxProfile && r.noRoom > 0);
      const why = row?.message ?? (task.holdReason ? HOLD_LABELS[task.holdReason] ?? task.holdReason : undefined);
      flow.notify("warn", "Aucune place proposée pour cette paire : scannez le niveau où vous la posez.", why);
    }
  };

  const afterMoved = async (r: ConfirmPutawayResult | RelocateResult, location: LocationSummary) => {
    setHeld(null);
    setMismatch(null);
    setFull(null);
    setMoveReason("");
    const fresh = scope ? await whGet<Queue>("putaway", { ...scopeQuery, limit: 500 }).catch(() => null) : null;
    if (fresh) queue.setData(fresh);
    const left = fresh?.counts.total;
    if (r.result === "ALREADY_THERE") {
      flow.notify("ok", `Paire ${r.unit.shortRef} déjà enregistrée en ${location.shortCode} : rien à faire.`);
      return;
    }
    const deviated = "deviated" in r && r.deviated;
    const over = "overCapacity" in r && r.overCapacity;
    const what = r.unit.caseCode ? `Boîte ${r.unit.caseCode}` : `Paire ${r.unit.shortRef}`;
    flow.notify(
      over ? "warn" : "ok",
      `${what} ${mode === "move" ? (r.unit.caseCode ? "déplacée entière" : "déplacée") : "rangée"} en ${location.shortCode}${deviated ? " (autre place que prévu)" : ""}${over ? " — capacité dépassée, écart ouvert" : ""}`,
      left !== undefined && mode === "putaway" ? (left === 0 ? "Plus rien à ranger ici." : `Reste ${plural(left, "paire", "paires")} à ranger.`) : undefined
    );
  };

  const confirmAt = async (h: Held, location: LocationSummary, opts: { opKey: string; flags?: ConfirmFlags; force?: boolean }) => {
    const flags = opts.flags ?? {};
    try {
      if (mode === "move") {
        if ((isStorageKind(h.unit.currentLocationKind) || opts.force) && moveReason.trim().length < 3) {
          // Nothing is sent without the reason the server would refuse anyway.
          flow.notify("warn", "Indiquez le motif du déplacement (bouton ou champ sous la paire), puis rescannez la destination.");
          return;
        }
        const r = await gesture.send(
          `units/${h.unit.id}/relocate`,
          { toLocationId: location.id, reason: moveReason.trim() || null, force: opts.force ? true : undefined, acceptProfileMismatch: flags.acceptProfileMismatch ? true : undefined, acceptManualFull: true, expectedVersion: h.unit.version },
          `Déplacement de ${h.unit.shortRef} vers ${location.shortCode}`,
          { prefix: "mov", opKey: opts.opKey }
        );
        if (r) await afterMoved(r, location);
        return;
      }
      // No question at the shelf (2026-12-30): the person standing there sees the level. Another place than proposed, or a
      // level the app took for full, is recorded as it is; the banner says so and the level's size follows.
      const r = await gesture.send(
        "putaway/confirm",
        { unitId: h.unit.id, locationId: location.id, acceptMismatch: true, acceptProfileMismatch: flags.acceptProfileMismatch ? true : undefined, acceptManualFull: true },
        `Rangement de ${h.unit.shortRef} en ${location.shortCode}`,
        { prefix: "put", opKey: opts.opKey }
      );
      if (r) await afterMoved(r, location);
    } catch (err) {
      if (!isWhError(err)) throw err;
      if (err.code === "DESTINATION_MISMATCH") {
        setMismatch({ opKey: opts.opKey, unit: h.unit, location, message: err.message, plannedShortCode: (err.details?.plannedShortCode as string) ?? null, flags, kind: "destination" });
        flow.notify("warn", err.message);
        return;
      }
      if (err.code === "SIZE_PROFILE_MISMATCH" && !flags.acceptProfileMismatch) {
        // Box format and level format differ: same key, resent with the explicit confirmation.
        setMismatch({ opKey: opts.opKey, unit: h.unit, location, message: err.message, plannedShortCode: null, flags, kind: "profile" });
        flow.notify("warn", err.message);
        return;
      }
      if (err.code === "LEVEL_FULL" && err.details?.confirm === "acceptManualFull" && !flags.acceptManualFull) {
        // Level marked full by hand: same key, resent with the explicit confirmation.
        setMismatch({ opKey: opts.opKey, unit: h.unit, location, message: err.message, plannedShortCode: null, flags, kind: "manualFull" });
        flow.notify("warn", err.message);
        return;
      }
      if (err.code === "LEVEL_FULL") {
        setMismatch(null);
        setFull({ unit: h.unit, location, message: err.message, opKey: opts.opKey });
        flow.notify("error", err.message);
        return;
      }
      if (err.code === "INVALID_INPUT" && mode === "move" && /motif/i.test(err.message)) {
        setReasonFor({ unit: h.unit });
        flow.notify("warn", err.message);
        return;
      }
      setMismatch(null);
      throw err;
    }
  };

  /** « Il reste N places ici »: the real size of the level, said by the person who sees it. Waiting pairs get a place at once. */
  const saveRoom = async (loc: LocationSummary, free: number) => {
    const r = await whPost<{ locationCode: string; free: number }>("putaway/level-room", { opKey: newOpKey("rom"), locationId: loc.id, free });
    setRoomFor(null);
    if (free > 0) {
      if (scope) await propose(scope).catch(() => undefined);
      else if (siteId) await whPost("putaway/propose", { siteId }).catch(() => undefined);
    }
    void queue.reload();
    flow.notify("ok", free === 0 ? `${r.locationCode} : plein.` : `${r.locationCode} : ${plural(free, "place libre", "places libres")}.`, "Niveau suivant : scannez son étiquette. Une paire : scannez-la.");
  };

  async function handleScan(code: string) {
    if (readOnly) {
      flow.notify("error", "Lecture seule : aucun geste n'est enregistré.");
      return;
    }
    if (mode === "fill") {
      // Written down at once, sent behind: the next label can be scanned right away.
      const a = fill.enqueue(code);
      if (a.message) flow.notify(a.tone, a.message, a.detail);
      return;
    }
    if (gesture.pending) {
      flow.notify("warn", "Une action attend d'être vérifiée : utilisez « Vérifier » avant de scanner.");
      return;
    }
    if (roomFor) {
      // A short number typed after a level is the places seen free there (no label is that short). Any other code
      // closes the question and is read as the scan it is.
      const asked = roomFor;
      if (/^\d{1,3}$/.test(code.trim())) return saveRoom(asked, Number(code.trim()));
      setRoomFor(null);
    }
    const res = await whGet<ScanResolution>("scan", { code }, { timeoutMs: SCAN_TIMEOUT_MS });
    switch (res.kind) {
      case "EMPTY":
        return;
      case "UNIT":
        if (held && held.unit.id === res.unit.id) {
          flow.notify("info", `Paire ${res.unit.shortRef} déjà en main : scannez ${mode === "move" ? "la destination" : "le niveau"}.`);
          return;
        }
        return pickUnit(res.unit);
      case "LOCATION": {
        const loc = res.location;
        if (!held) {
          if (mode === "putaway" && (loc.kind === "CART" || loc.kind === "RECEIVING")) {
            setScope({ kind: "cart", id: loc.id, label: loc.code });
            await propose({ kind: "cart", id: loc.id, label: loc.code });
            flow.notify("ok", `Rangement lancé : ${loc.code}. Scannez l'étiquette d'une paire.`);
            return;
          }
          if (loc.kind === "LEVEL") {
            setRoomFor(loc);
            flow.notify("info", `${loc.shortCode} : ${plural(loc.occupiedCount, "paire", "paires")} ici. Combien de places libres ?`, "Touchez un nombre ou tapez-le (0 = plein). Pour ranger une paire, scannez d'abord son étiquette.");
            return;
          }
          flow.notify("error", "Scannez d'abord l'étiquette de la paire.", `${loc.code} est un emplacement : il se scanne après la paire.`);
          return;
        }
        return confirmAt(held, loc, { opKey: newOpKey(mode === "move" ? "mov" : "put") });
      }
      case "GTIN":
        flow.notify("error", held ? "Scannez le niveau de destination." : "Scannez d'abord l'étiquette de la paire.", "Ce code est le code-barres de la boîte (GTIN) : il ne désigne pas une paire précise.");
        return;
      default:
        flow.notify("error", "hint" in res ? res.hint : "Code non reconnu.", `Code lu : ${code}`);
    }
  }

  const reassign = (unit: UnitSummary, reason: string) =>
    flow.run(async () => {
      const r = await whPost<{ proposedLocationCode: string | null; proposedLocationShortCode: string | null; noSlot: boolean }>("putaway/reassign", {
        opKey: newOpKey("rea"),
        unitId: unit.id,
        reason,
      });
      setFull(null);
      setReassignReason("");
      const fresh = await whGet<Queue>("putaway", { ...scopeQuery, limit: 500 });
      queue.setData(fresh);
      const all = fresh.tasks.find((t) => t.unit.id === unit.id) ?? (await whGet<Queue>("putaway", { siteId, limit: 500 })).tasks.find((t) => t.unit.id === unit.id) ?? null;
      setHeld({ unit, task: all });
      if (r.noSlot || !r.proposedLocationShortCode) flow.notify("warn", "Aucune autre place libre : scannez le niveau où vous posez la paire.");
      else flow.notify("ok", `Nouvelle place : ${r.proposedLocationShortCode}. Scannez ce niveau.`);
    });

  /** « Pas de place ici »: mark the level full (it frees itself when a pair leaves) and propose the next one, in one operation. */
  const noRoom = (unit: UnitSummary, locationId: string | null) =>
    flow.run(async () => {
      const r = await whPost<{ fullLocationCode: string | null; proposedLocationShortCode: string | null; noSlot: boolean }>("putaway/no-room", {
        opKey: newOpKey("nor"),
        unitId: unit.id,
        locationId: locationId || undefined,
      });
      setFull(null);
      // The other pairs that held a place on this level are proposed elsewhere right away.
      if (scope) await propose(scope);
      else if (siteId) await whPost("putaway/propose", { siteId }).catch(() => undefined);
      const fresh = await whGet<Queue>("putaway", { siteId, limit: 500 });
      queue.setData(fresh);
      setHeld({ unit, task: fresh.tasks.find((t) => t.unit.id === unit.id) ?? null });
      await queue.reload();
      if (r.noSlot || !r.proposedLocationShortCode) flow.notify("warn", `${r.fullLocationCode ?? "Niveau"} marqué plein. Aucune autre place libre : scannez le niveau où vous posez la paire.`, "Le niveau se libère tout seul dès qu'une paire en sort.");
      else flow.notify("ok", `${r.fullLocationCode ?? "Niveau"} marqué plein. Nouvelle place : ${r.proposedLocationShortCode}. Scannez ce niveau.`, "Le niveau se libère tout seul dès qu'une paire en sort.");
    });

  // ----- render -----

  const tasks = queue.data?.tasks ?? [];
  const groups = useMemo(() => {
    const map = new Map<string, { key: string; shortCode: string | null; code: string | null; tasks: PutawayTaskView[] }>();
    for (const t of tasks) {
      const key = t.proposedLocationId ?? "none";
      const g = map.get(key) ?? { key, shortCode: t.proposedLocationShortCode, code: t.proposedLocationCode, tasks: [] };
      g.tasks.push(t);
      map.set(key, g);
    }
    return [...map.values()];
  }, [tasks]);

  const remaining = queue.data?.counts.total ?? null;
  // Pairs still without a proposed place, live: the note below follows the queue, not the last proposal.
  const pendingLeft = queue.data?.counts.pending ?? null;
  const prompt = gesture.pending
    ? "Vérifiez l'action en attente"
    : roomFor && mode !== "fill"
      ? `Places libres en ${roomFor.shortCode} : tapez le nombre`
    : mode === "fill"
      ? fill.levelShort
        ? `Scannez les paires posées sur ${fill.levelShort}, à la suite`
        : "Scannez l'étiquette du niveau"
      : held
      ? mode === "move"
        ? "Scannez la destination"
        : "Scannez le niveau"
      : "Scannez l'étiquette de la paire";
  const moveNeedsReason = mode === "move" && isStorageKind(held?.unit.currentLocationKind);

  return (
    <div className="space-y-4">
      <PageHeader
        title="Rangement"
        subtitle={site ? `${site.code} · de la zone de réception ou du chariot vers le rayon` : undefined}
        actions={
          <Segmented<Mode>
            value={mode}
            onChange={(m) => {
              setMode(m);
              setHeld(null);
              setRoomFor(null);
              fill.closeLevel();
              flow.clearFeedback();
            }}
            options={[
              { value: "putaway", label: "Ranger" },
              { value: "fill", label: "Remplir un niveau" },
              { value: "move", label: "Déplacer une paire" },
            ]}
          />
        }
      />

      {mode === "putaway" ? (
        <Card title="Que rangez-vous ?" subtitle="Choisissez, ou scannez le code du chariot / de la zone.">
          <div className="flex flex-wrap gap-2">
            {(zones.data?.items ?? [])
              .filter((z) => z.status !== "RETIRED")
              .map((z) => {
                const active = scope?.kind === "cart" && scope.id === z.id;
                return (
                  <button
                    key={z.id}
                    type="button"
                    disabled={flow.busy}
                    onClick={() => void chooseScope({ kind: "cart", id: z.id, label: z.code })}
                    className={cx(
                      "flex min-h-[56px] items-center gap-3 rounded-lg border px-4 text-left transition disabled:opacity-50",
                      active ? "border-[#02C73A] bg-[#E6F9EB] dark:bg-emerald-950/50" : "border-slate-300 bg-white hover:bg-slate-50 dark:border-slate-600 dark:bg-slate-900 dark:hover:bg-slate-800"
                    )}
                  >
                    <span>
                      <span className="block font-mono text-sm font-semibold text-slate-900 dark:text-slate-100">{z.code}</span>
                      <span className="block text-xs text-slate-500 dark:text-slate-400">{LOCATION_KIND_LABELS[z.kind] ?? z.kind}</span>
                    </span>
                    <span className="text-xl font-semibold tabular-nums text-slate-900 dark:text-slate-100">{z.occupiedCount}</span>
                  </button>
                );
              })}
            {(batches.data ?? [])
              .filter((b) => b.toPutAwayCount > 0)
              .map((b) => {
                const active = scope?.kind === "batch" && scope.id === b.id;
                return (
                  <button
                    key={b.id}
                    type="button"
                    disabled={flow.busy}
                    onClick={() => void chooseScope({ kind: "batch", id: b.id, label: b.reference })}
                    className={cx(
                      "flex min-h-[56px] items-center gap-3 rounded-lg border px-4 text-left transition disabled:opacity-50",
                      active ? "border-[#02C73A] bg-[#E6F9EB] dark:bg-emerald-950/50" : "border-slate-300 bg-white hover:bg-slate-50 dark:border-slate-600 dark:bg-slate-900 dark:hover:bg-slate-800"
                    )}
                  >
                    <span>
                      <span className="block font-mono text-sm font-semibold text-slate-900 dark:text-slate-100">{b.reference}</span>
                      <span className="block text-xs text-slate-500 dark:text-slate-400">Lot{b.title ? ` · ${b.title}` : ""}</span>
                    </span>
                    <span className="text-xl font-semibold tabular-nums text-slate-900 dark:text-slate-100">{b.toPutAwayCount}</span>
                  </button>
                );
              })}
            <button
              type="button"
              disabled={flow.busy}
              onClick={() => void chooseScope({ kind: "site" })}
              className={cx(
                "min-h-[56px] rounded-lg border px-4 text-sm font-semibold transition disabled:opacity-50",
                scope?.kind === "site" ? "border-[#02C73A] bg-[#E6F9EB] text-slate-900 dark:bg-emerald-950/50 dark:text-slate-100" : "border-slate-300 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
              )}
            >
              Tout le site
            </button>
          </div>
          <ErrorNote error={zones.error ?? batches.error} className="mt-3" />
          {scope && (batchParam || cartParam) ? (
            <button type="button" className="mt-3 text-xs text-slate-500 underline" onClick={() => router.replace("/warehouse/putaway")}>
              Oublier le lot de l'adresse
            </button>
          ) : null}
        </Card>
      ) : null}

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_420px]">
        <div className="min-w-0 space-y-3">
          <div className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
            <ScanInput
              prompt={prompt}
              busy={flow.busy}
              disabled={readOnly}
              onScan={flow.submit}
              onEscape={() => {
                if (roomFor) setRoomFor(null);
                if (held && !flow.busy) {
                  setHeld(null);
                  flow.notify("info", "Paire reposée : rien n'a été enregistré.");
                }
              }}
              hint={mode === "fill" ? "Les paires sont déjà sur le rayon : le niveau une fois, puis chaque étiquette, à la suite sans attendre. Les scans partent derrière, dans l'ordre. Rien n'est imprimé. Un autre niveau scanné devient le niveau en cours." : held ? "Le niveau se scanne après la paire. Échap repose la paire." : mode === "move" ? "Étiquette de la paire à déplacer, puis emplacement de destination." : "Étiquette collée sur la boîte (QR), puis étiquette du niveau."}
            />
          </div>
          {roomFor && mode !== "fill" ? (
            <Card
              title={`${roomFor.shortCode} · ${plural(roomFor.occupiedCount, "paire", "paires")} ici`}
              subtitle="Combien de paires peut-on encore y poser ? Ce nombre devient la vraie taille du niveau."
              actions={
                <Btn size="sm" variant="ghost" onClick={() => setRoomFor(null)}>
                  Fermer
                </Btn>
              }
            >
              <div className="grid grid-cols-4 gap-2 sm:grid-cols-6">
                {[0, 1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20].map((n) => (
                  <Btn key={n} size="lg" variant={n === 0 ? "warn" : "primary"} disabled={flow.busy} onClick={() => void flow.run(() => saveRoom(roomFor, n))}>
                    {n === 0 ? "Plein" : n}
                  </Btn>
                ))}
              </div>
            </Card>
          ) : null}
          <FeedbackBanner feedback={flow.feedback} />
          <PendingGestureCard gesture={gesture} />

          {held ? (
            <div className="rounded-lg border-2 border-[#02C73A] bg-white p-4 dark:bg-slate-900">
              <div className="flex flex-col gap-4 md:flex-row md:items-center">
                <div className="flex min-w-0 flex-1 items-center gap-4">
                  <Thumb src={held.unit.itemImageUrl} size={96} />
                  <div className="min-w-0">
                    <div className="truncate text-xl font-semibold text-slate-900 dark:text-slate-100">{itemTitle(held.unit.itemBrand, held.unit.itemName)}</div>
                    <div className="text-lg font-semibold text-slate-700 dark:text-slate-200">Pointure {held.unit.itemSizeLabel ?? "—"}</div>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-sm">
                      <span className="font-mono font-medium text-[#0A7A2C] dark:text-emerald-400">{held.unit.shortRef}</span>
                      <span className="text-slate-500 dark:text-slate-400">en {held.unit.currentLocationCode ?? "—"}</span>
                      <UnitChips unit={held.unit} />
                    </div>
                  </div>
                </div>
                <div className="shrink-0 text-center md:text-right">
                  <div className="text-xs font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">{mode === "move" ? "Destination" : "À ranger en"}</div>
                  <div className="font-mono text-6xl font-bold leading-none tracking-tight text-slate-900 dark:text-slate-100 md:text-7xl">
                    {mode === "move" ? "?" : held.task?.proposedLocationShortCode ?? "?"}
                  </div>
                  <div className="mt-1 font-mono text-xs text-slate-500 dark:text-slate-400">
                    {mode === "move" ? "Scannez l'emplacement" : held.task?.proposedLocationCode ?? "Aucune place proposée : scannez le niveau choisi"}
                  </div>
                </div>
              </div>
              {moveNeedsReason ? (
                <div className="mt-4">
                  <div className="mb-1 text-xs font-medium text-slate-600 dark:text-slate-300">Motif du déplacement (obligatoire pour sortir une paire de son niveau)</div>
                  <div className="mb-2 flex flex-wrap gap-2">
                    {["Regroupement des pointures", "Niveau à libérer", "Erreur de rangement", "Contrôle demandé"].map((r) => (
                      <button
                        key={r}
                        type="button"
                        onClick={() => setMoveReason(r)}
                        className={cx(
                          "min-h-[44px] rounded-lg border px-3 text-sm font-medium",
                          moveReason === r ? "border-[#02C73A] bg-[#E6F9EB] text-slate-900 dark:bg-emerald-950/50 dark:text-slate-100" : "border-slate-300 text-slate-700 hover:bg-slate-50 dark:border-slate-600 dark:text-slate-200 dark:hover:bg-slate-800"
                        )}
                      >
                        {r}
                      </button>
                    ))}
                  </div>
                  <input
                    value={moveReason}
                    onChange={(e) => setMoveReason(e.target.value)}
                    onKeyDown={(e) => {
                      // Enter leaves the field so the next scan goes to the scan input.
                      if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                    }}
                    placeholder="Autre motif"
                    aria-label="Motif du déplacement"
                    className={inputCls}
                  />
                </div>
              ) : null}
              <div className="mt-4 flex flex-wrap gap-2">
                {mode === "putaway" && held.task?.proposedLocationId ? (
                  <Btn variant="warn" busy={flow.busy} disabled={readOnly} onClick={() => void noRoom(held.unit, held.task?.proposedLocationId ?? null)} title="Marque ce niveau plein et propose le suivant. Il se libère tout seul dès qu'une paire en sort.">
                    Pas de place ici
                  </Btn>
                ) : null}
                {mode === "putaway" && held.task ? (
                  <Btn disabled={flow.busy || readOnly} onClick={() => setFull({ unit: held.unit, location: { shortCode: held.task?.proposedLocationShortCode ?? "", code: held.task?.proposedLocationCode ?? "", id: held.task?.proposedLocationId ?? "" } as LocationSummary, message: "", opKey: "" })}>
                    Autre place…
                  </Btn>
                ) : null}
                <Btn
                  variant="ghost"
                  disabled={flow.busy}
                  onClick={() => {
                    setHeld(null);
                    flow.notify("info", "Paire reposée : rien n'a été enregistré.");
                  }}
                >
                  Reposer la paire
                </Btn>
              </div>
            </div>
          ) : null}

          {mode === "putaway" && scope && remaining === 0 && !held ? (
            <div className="rounded-lg border border-[#BDEFCB] bg-[#E6F9EB] px-6 py-10 text-center dark:border-emerald-800 dark:bg-emerald-950/40">
              <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-[#02C73A] text-slate-950">
                <svg viewBox="0 0 24 24" className="h-7 w-7" fill="none" stroke="currentColor" strokeWidth="3">
                  <path strokeLinecap="round" strokeLinejoin="round" d="m5 12 5 5 9-10" />
                </svg>
              </div>
              <div className="mt-3 text-2xl font-semibold text-slate-900 dark:text-slate-100">{scope.kind === "cart" ? "Chariot vide" : "Tout est rangé"}</div>
              <p className="mt-1 text-sm text-slate-700 dark:text-slate-300">Aucune paire en attente de rangement {scope.kind === "site" ? "sur ce site" : `pour ${scope.label}`}.</p>
            </div>
          ) : null}
          {mode === "putaway"
            ? (queue.data?.backlog.rows ?? [])
                .filter((r) => r.noRoom > 0 && r.message)
                .map((r) => (
                  <Notice key={r.profile} tone="amber" className="text-base" >
                    <span data-testid={`no-level-${r.profile}`}>{r.message}</span>
                    <span className="mt-1 block text-sm text-amber-800 dark:text-amber-200">
                      Ça se débloque tout seul dès qu'une place se libère (vente, « Libérer ») ou qu'un niveau est créé. Le format de la boîte ne bloque rien : un niveau qui paraît plein se marque « Plein » à la main.
                    </span>
                  </Notice>
                ))
            : null}
          {proposeNote && mode === "putaway" && pendingLeft !== 0 && (queue.data?.backlog.noRoomTotal ?? 0) === 0 ? (
            <Notice tone="amber">
              {pendingLeft === null ? proposeNote : `${plural(pendingLeft, "paire", "paires")} sans place proposée : plus de niveau libre compatible. Scannez le niveau de votre choix pour les ranger.`}
            </Notice>
          ) : null}
        </div>

        {mode === "fill" ? (
          <Card
            title={fill.levelShort ? `Niveau ${fill.levelShort}` : "Aucun niveau ouvert"}
            subtitle={`${plural(fill.counts.ok, "paire enregistrée", "paires enregistrées")}${fill.counts.waiting ? ` · ${fill.counts.waiting} en cours d'envoi` : ""}${fill.counts.errors ? ` · ${plural(fill.counts.errors, "refus", "refus")}` : ""}`}
            flush
          >
            {fill.stopped ? (
              <Notice tone="amber" className="m-3">
                {fill.stopped}{" "}
                <Btn size="sm" onClick={fill.resume}>
                  Reprendre l'envoi
                </Btn>
              </Notice>
            ) : fill.offline ? (
              <Notice tone="amber" className="m-3">
                {fill.offline}
              </Notice>
            ) : null}
            {fill.items.length === 0 ? (
              <EmptyState title={fill.levelShort ? "Scannez la première paire" : "Remplir un niveau"}>
                Pour des paires déjà étiquetées et posées sur le rayon : chaque paire scannée est enregistrée sur ce niveau, où qu'elle ait été avant, et sa place prévue ailleurs est libérée.
              </EmptyState>
            ) : (
              <>
                <ul className="divide-y divide-slate-100 dark:divide-slate-800">
                  {[...fill.items].reverse().map((f) => (
                    <li key={f.key} className="flex items-center gap-3 px-4 py-2">
                      {f.kind === "LEVEL" ? (
                        <div className="min-w-0 flex-1 text-sm font-semibold text-slate-900 dark:text-slate-100">Niveau {f.levelShort ?? f.levelCode}</div>
                      ) : (
                        <>
                          <Thumb src={f.unit?.itemImageUrl ?? null} size={40} />
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-sm font-medium text-slate-900 dark:text-slate-100">{f.unit ? itemTitle(f.unit.itemBrand, f.unit.itemName) : "Paire scannée"}</div>
                            <div className="text-xs text-slate-500 dark:text-slate-400">
                              <span className="font-mono">{f.unit?.shortRef ?? f.shortRef ?? f.code}</span>
                              {f.unit ? ` · ${f.unit.itemSizeLabel ?? "—"}` : ""}
                            </div>
                          </div>
                        </>
                      )}
                      <span
                        className={cx(
                          "max-w-[45%] text-right text-xs",
                          f.status === "ok" ? "text-[#0A7A2C] dark:text-emerald-400" : f.status === "error" ? "text-red-600" : "text-slate-500 dark:text-slate-400"
                        )}
                      >
                        {f.status === "sending" ? "envoi…" : f.text}
                      </span>
                    </li>
                  ))}
                </ul>
                {fill.counts.waiting === 0 ? (
                  <div className="px-4 py-2 text-right">
                    <Btn size="sm" variant="ghost" onClick={fill.clearDone}>
                      Vider la liste
                    </Btn>
                  </div>
                ) : null}
              </>
            )}
          </Card>
        ) : null}

        {mode === "putaway" ? (
          <Card
            title={scope ? (scope.kind === "site" ? "Tout le site" : scope.label) : "Paires à ranger"}
            subtitle={queue.data ? `${plural(queue.data.counts.total, "paire restante", "paires restantes")} · ${queue.data.counts.reserved} avec place · ${queue.data.counts.pending} sans place` : "Dans l'ordre de marche"}
            flush
          >
            {!scope ? (
              <EmptyState title="Choisissez un chariot, une zone ou un lot">La liste s'affiche par niveau de destination, dans l'ordre de marche.</EmptyState>
            ) : !queue.data ? (
              queue.loading ? (
                <Loading />
              ) : (
                <ErrorNote error={queue.error} className="m-3" onRetry={() => void queue.reload()} />
              )
            ) : groups.length === 0 ? (
              <EmptyState title="Rien à ranger" />
            ) : (
              <div className="max-h-[70vh] overflow-y-auto">
                {groups.map((g) => (
                  <div key={g.key} className="border-b border-slate-200 last:border-0 dark:border-slate-800">
                    <div className="flex items-baseline justify-between gap-2 bg-slate-50 px-4 py-2 dark:bg-slate-800/50">
                      <div>
                        <span className="font-mono text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100">{g.shortCode ?? "Sans place"}</span>
                        {g.code ? <span className="ml-2 font-mono text-xs text-slate-500 dark:text-slate-400">{g.code}</span> : null}
                      </div>
                      <Chip tone={g.shortCode ? "green" : "amber"}>{plural(g.tasks.length, "paire", "paires")}</Chip>
                    </div>
                    <ul className="divide-y divide-slate-100 px-4 dark:divide-slate-800">
                      {g.tasks.map((t) => (
                        <li key={t.taskId} className={held?.unit.id === t.unit.id ? "bg-[#E6F9EB]/60 dark:bg-emerald-950/30" : ""}>
                          <UnitLine
                            unit={t.unit}
                            right={
                              <>
                                <span className="font-mono text-xs text-slate-500 dark:text-slate-400">{t.fromLocationCode}</span>
                                {t.unit.boxProfile && t.unit.boxProfile !== "STANDARD" ? <Chip tone={boxTone(t.unit.boxProfile)}>{boxProfileLabel(t.unit.boxProfile)}</Chip> : null}
                                {t.holdReason ? <Chip tone="amber">{HOLD_LABELS[t.holdReason] ?? t.holdReason}</Chip> : null}
                              </>
                            }
                          />
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            )}
          </Card>
        ) : (
          <Card title="Déplacer une paire">
            <ol className="list-inside list-decimal space-y-2 text-sm text-slate-700 dark:text-slate-200">
              <li>Scannez l'étiquette de la paire.</li>
              <li>Scannez l'emplacement où vous la posez : niveau, chariot, zone de réception, quarantaine.</li>
            </ol>
            <p className="mt-3 text-sm text-slate-500 dark:text-slate-400">
              Vers un chariot ou une zone de réception, la paire repart en rangement. Vers la quarantaine, elle est bloquée à la vente. Sortir une paire de son niveau demande un motif.
            </p>
          </Card>
        )}
      </div>

      {/* Deviation */}
      <Modal
        open={Boolean(mismatch)}
        tone="amber"
        title="Ranger ici quand même ?"
        onClose={() => {
          setMismatch(null);
          flow.notify("info", "Rangement non enregistré : la paire est toujours à ranger.");
        }}
        footer={
          <>
            <Btn
              size="lg"
              onClick={() => {
                setMismatch(null);
                flow.notify("info", "Rangement non enregistré : la paire est toujours à ranger.");
              }}
            >
              {mismatch?.kind === "profile" || mismatch?.kind === "manualFull" ? "Non, je choisis un autre niveau" : `Non, je vais en ${mismatch?.plannedShortCode ?? "place prévue"}`}
            </Btn>
            <Btn
              variant="warn"
              size="lg"
              busy={flow.busy}
              onClick={() => {
                const m = mismatch;
                if (m && held) void flow.run(() => confirmAt(held, m.location, { opKey: m.opKey, flags: { ...m.flags, ...(m.kind === "profile" ? { acceptProfileMismatch: true } : m.kind === "manualFull" ? { acceptManualFull: true } : { acceptMismatch: true }) } }));
              }}
            >
              Ranger en {mismatch?.location.shortCode}
            </Btn>
          </>
        }
      >
        <p className="text-base text-slate-800 dark:text-slate-100">{mismatch?.message}</p>
        <div className={mismatch?.kind === "profile" || mismatch?.kind === "manualFull" ? "hidden" : "mt-4 grid grid-cols-2 gap-3 text-center"}>
          <div className="rounded-lg border border-slate-200 p-3 dark:border-slate-700">
            <div className="text-xs text-slate-500 dark:text-slate-400">Prévu</div>
            <div className="font-mono text-3xl font-bold text-slate-900 dark:text-slate-100">{mismatch?.plannedShortCode ?? "—"}</div>
          </div>
          <div className="rounded-lg border-2 border-amber-400 p-3">
            <div className="text-xs text-slate-500 dark:text-slate-400">Scanné</div>
            <div className="font-mono text-3xl font-bold text-slate-900 dark:text-slate-100">{mismatch?.location.shortCode}</div>
          </div>
        </div>
      </Modal>

      {/* Level full / place does not fit */}
      <Modal
        open={Boolean(full)}
        tone={full?.message ? "red" : undefined}
        title={full?.message ? "Niveau plein" : "Cette place ne convient pas"}
        onClose={() => setFull(null)}
        footer={<Btn onClick={() => setFull(null)}>Fermer</Btn>}
      >
        {full ? (
          <div className="space-y-4">
            {full.message ? <p className="text-base text-slate-800 dark:text-slate-100">{full.message}</p> : null}
            <p className="text-sm text-slate-600 dark:text-slate-300">La paire n'a pas bougé : elle reste enregistrée en {full.unit.currentLocationCode ?? "—"}.</p>
            {mode === "putaway" ? (
              <div className="rounded-lg border border-slate-200 p-3 dark:border-slate-700">
                <Field label="Motif (obligatoire)">
                  <input value={reassignReason} onChange={(e) => setReassignReason(e.target.value)} placeholder={full.message ? "Niveau plein" : "ex. boîte trop grande, niveau encombré"} className={inputCls} />
                </Field>
                <Btn variant="primary" size="lg" className="mt-3 w-full" busy={flow.busy} onClick={() => void reassign(full.unit, reassignReason.trim() || (full.message ? "Niveau plein" : ""))} disabled={!full.message && reassignReason.trim().length < 3}>
                  Proposer une autre place
                </Btn>
              </div>
            ) : null}
            {full.location.id && (full.location.kind === "LEVEL" || !full.location.kind) ? (
              <div className="rounded-lg border border-slate-200 p-3 dark:border-slate-700">
                <p className="text-sm text-slate-600 dark:text-slate-300">
                  Si <span className="font-mono font-semibold">{full.location.shortCode}</span> est physiquement plein : il ne sera plus proposé. Il se libère tout seul dès qu'une paire en sort.
                </p>
                <Btn variant="warn" size="lg" className="mt-3 w-full" busy={flow.busy} onClick={() => void noRoom(full.unit, full.location.id)}>
                  Pas de place ici
                </Btn>
              </div>
            ) : null}
            {mode === "move" && isAdmin && full.opKey ? (
              <div className="rounded-lg border border-slate-200 p-3 dark:border-slate-700">
                <p className="text-sm text-slate-600 dark:text-slate-300">Gestionnaire : enregistrer la réalité même si le niveau dépasse sa capacité (motif obligatoire, un écart est ouvert).</p>
                <Field label="Motif" className="mt-2">
                  <input value={moveReason} onChange={(e) => setMoveReason(e.target.value)} className={inputCls} />
                </Field>
                <Btn
                  variant="danger"
                  className="mt-3 w-full"
                  busy={flow.busy}
                  disabled={moveReason.trim().length < 3}
                  onClick={() => {
                    const f = full;
                    if (held) void flow.run(() => confirmAt(held, f.location, { opKey: f.opKey, force: true }));
                  }}
                >
                  Enregistrer quand même
                </Btn>
              </div>
            ) : null}
          </div>
        ) : null}
      </Modal>

      <Modal open={Boolean(reasonFor)} tone="amber" title="Motif requis" onClose={() => setReasonFor(null)} footer={<Btn onClick={() => setReasonFor(null)}>J'ai compris</Btn>}>
        <p className="text-base text-slate-800 dark:text-slate-100">Indiquez le motif du déplacement dans le champ sous la paire, puis rescannez la destination.</p>
      </Modal>
    </div>
  );
}

export default function PutawayPage() {
  return (
    <Suspense fallback={<Loading />}>
      <PutawayInner />
    </Suspense>
  );
}
