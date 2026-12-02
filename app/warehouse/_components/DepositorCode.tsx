"use client";

import { useEffect, useState } from "react";
import type { DepositorCodeInfo } from "@/lib/warehouse/depositorCodes";
import { errorMessage, isWhError, newOpKey, whGet, whPost } from "../_lib/api";
import { Btn, Chip, Field, Modal, Notice, inputCls } from "./ui";

/** Same rule as the server (`normalizeDepositorCode`): 3 letters A-Z. */
const CODE_RE = /^[A-Z]{3}$/;
const FORMAT_MESSAGE = "Le code fait exactement 3 lettres de A à Z (sans chiffre ni accent), par exemple TON.";

/**
 * W-52: 3-letter depositor code printed on the pair labels. Shown next to the partner name; the administrator edits it
 * (suggestion pre-filled, uniqueness checked by the server, reprint warning when pairs already carry the old code).
 */
export function DepositorCodeEditor({ partnerId, code, canEdit, onSaved }: { partnerId: string; code: string | null; canEdit: boolean; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <span className="inline-flex items-center gap-1.5 text-sm text-slate-500 dark:text-slate-400" title="Code imprimé en petit sur l'étiquette de chaque paire de ce déposant">
        Code étiquette
        {code ? <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-sm font-bold tracking-wider text-slate-900 dark:bg-slate-800 dark:text-slate-100">{code}</span> : <Chip tone="amber">À attribuer</Chip>}
        {canEdit ? (
          <button type="button" onClick={() => setOpen(true)} className="rounded px-1.5 py-0.5 text-xs font-semibold text-slate-700 underline hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800">
            {code ? "Modifier" : "Attribuer"}
          </button>
        ) : null}
      </span>
      {open ? <DepositorCodeModal partnerId={partnerId} current={code} onClose={() => setOpen(false)} onSaved={onSaved} /> : null}
    </>
  );
}

function DepositorCodeModal({ partnerId, current, onClose, onSaved }: { partnerId: string; current: string | null; onClose: () => void; onSaved: () => void }) {
  const [info, setInfo] = useState<DepositorCodeInfo | null>(null);
  const [value, setValue] = useState(current ?? "");
  const [opKey, setOpKey] = useState(() => newOpKey("dcode"));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsConfirm, setNeedsConfirm] = useState(false);

  useEffect(() => {
    let live = true;
    whGet<DepositorCodeInfo>(`partners/${partnerId}/code`)
      .then((i) => {
        if (!live) return;
        setInfo(i);
        setValue((v) => v || i.suggestion || "");
      })
      .catch((err) => live && setError(errorMessage(err)));
    return () => {
      live = false;
    };
  }, [partnerId]);

  const code = value.trim().toUpperCase();
  const formatOk = CODE_RE.test(code);
  const reserved = info?.reserved.includes(code) ?? false;
  const unchanged = code === current;
  const hint = !code ? null : !formatOk ? FORMAT_MESSAGE : reserved ? `Le code ${code} est réservé (stock propre ou fournisseur).` : null;

  const save = async (confirmRelabel: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await whPost(`partners/${partnerId}/code`, { opKey, code, confirmRelabel });
      onSaved();
      onClose();
    } catch (err) {
      if (isWhError(err) && err.code === "CONFIRMATION_REQUIRED") setNeedsConfirm(true);
      else {
        setNeedsConfirm(false);
        // A refusal means nothing was written: a new key for the next try (the same key would replay the refusal).
        setOpKey(newOpKey("dcode"));
      }
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      title="Code étiquette du déposant"
      onClose={onClose}
      footer={
        <>
          <Btn onClick={onClose}>Annuler</Btn>
          {needsConfirm ? (
            <Btn variant="primary" busy={busy} onClick={() => void save(true)}>
              Confirmer le changement
            </Btn>
          ) : (
            <Btn variant="primary" busy={busy} disabled={!formatOk || reserved || unchanged || !info} onClick={() => void save(false)}>
              Enregistrer
            </Btn>
          )}
        </>
      }
    >
      <div className="space-y-3">
        <p className="text-sm text-slate-600 dark:text-slate-300">
          Trois lettres, imprimées en petit dans le coin de chaque étiquette de paire, pour reconnaître le propriétaire d'un coup d'œil. Un code ne sert qu'à un déposant. Le QR ne change pas.
        </p>
        <Field label="Code (3 lettres)" hint={info ? `Réservés : ${info.reserved.join(", ")} (stock propre : ${info.ownCode}).` : undefined}>
          <input
            value={value}
            onChange={(e) => {
              setValue(e.target.value.toUpperCase().replace(/[^A-Z]/g, "").slice(0, 3));
              setNeedsConfirm(false);
              setError(null);
            }}
            maxLength={3}
            autoCapitalize="characters"
            autoComplete="off"
            spellCheck={false}
            className={inputCls + " w-28 font-mono text-lg font-bold uppercase tracking-widest"}
            aria-invalid={Boolean(hint)}
          />
        </Field>
        {info?.suggestion && code !== info.suggestion ? (
          <button type="button" onClick={() => setValue(info.suggestion ?? "")} className="text-xs font-semibold text-slate-700 underline dark:text-slate-200">
            Utiliser la suggestion : {info.suggestion}
          </button>
        ) : null}
        {hint ? <Notice tone="amber">{hint}</Notice> : null}
        {error ? <Notice tone={needsConfirm ? "amber" : "red"}>{error}</Notice> : null}
        {info && info.pairsHeld > 0 && current ? (
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {info.pairsHeld} paire(s) en stock portent {current} sur leur étiquette : après un changement, les réimprimer depuis la fiche de la paire.
          </p>
        ) : null}
      </div>
    </Modal>
  );
}
