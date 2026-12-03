"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import type { UnitDetail } from "@/lib/warehouse/units";
import { errorMessage, isWhError, newOpKey, whGesture } from "../_lib/api";
import { useWarehouse } from "../_lib/context";
import { fmtDateTime } from "../_lib/format";
import { Btn, Card, Chip, Field, Notice, inputCls } from "./ui";

/**
 * « GTIN liés » of the pair's article, and the gesture « Lier un autre GTIN »: scan (the reader types the digits then Enter)
 * or type a GTIN of another country (Asia, US, EU…) for the same model and size. Scanning it later finds this article.
 * Refused, with the other article named, when the code already designates one.
 */
export default function LinkGtin({ detail, onDone }: { detail: UnitDetail; onDone: () => void }) {
  const { readOnly } = useWarehouse();
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "green" | "red" | "amber"; text: string; owner?: { id: string; name: string } } | null>(null);
  // One action key per typed code: a retry after a lost answer reuses it (no double write), a new code gets a new key.
  const key = useRef<{ gtin: string; opKey: string } | null>(null);
  const itemId = detail.unit.itemId;

  const submit = async () => {
    const gtin = value.replace(/\s+/g, "");
    if (!/^\d{8,14}$/.test(gtin)) {
      setMsg({ tone: "red", text: "GTIN attendu : 8 à 14 chiffres." });
      return;
    }
    if (!key.current || key.current.gtin !== gtin) key.current = { gtin, opKey: newOpKey("item-gtin") };
    setBusy(true);
    setMsg(null);
    try {
      const r = await whGesture<{ linked: boolean }>(`items/${itemId}/gtin`, { opKey: key.current.opKey, gtin });
      setMsg({ tone: "green", text: r.linked ? `GTIN ${gtin} lié à cet article : le scanner le retrouve maintenant.` : `GTIN ${gtin} était déjà lié à cet article.` });
      setValue("");
      key.current = null;
      onDone();
    } catch (err) {
      const d = isWhError(err) ? err.details : null;
      setMsg({
        tone: isWhError(err) && err.code === "GTIN_BOUND_ELSEWHERE" ? "amber" : "red",
        text: errorMessage(err),
        owner: d && typeof d.ownerItemId === "string" ? { id: d.ownerItemId, name: String(d.ownerItemName ?? "") } : undefined,
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card title="GTIN liés" subtitle="Tous les codes-barres de ce modèle dans cette pointure (US, EU, Asie…) : scanner n'importe lequel retrouve cet article.">
      <ul className="mb-3 space-y-1.5">
        {detail.itemGtins.length === 0 ? <li className="text-sm text-slate-500 dark:text-slate-400">Aucun GTIN lié.</li> : null}
        {detail.itemGtins.map((g) => (
          <li key={g.gtin} className="flex flex-wrap items-center gap-2 text-sm">
            <span className="font-mono text-xs">{g.gtin}</span>
            {g.primary ? <Chip tone="green">Principal</Chip> : <Chip>Lié</Chip>}
            <span className="text-xs text-slate-500">{fmtDateTime(g.linkedAt)}</span>
          </li>
        ))}
      </ul>
      <form
        className="flex flex-col gap-2 sm:flex-row sm:items-end"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field label="Lier un autre GTIN" className="flex-1">
          <input
            value={value}
            onChange={(e) => setValue(e.target.value)}
            inputMode="numeric"
            autoComplete="off"
            placeholder="Scanner ou taper le code-barres"
            className={inputCls + " font-mono"}
            disabled={readOnly || busy}
          />
        </Field>
        <Btn variant="primary" type="submit" busy={busy} disabled={readOnly || !value.trim()}>
          Lier ce GTIN
        </Btn>
      </form>
      {msg ? (
        <Notice tone={msg.tone} className="mt-3">
          {msg.text}
          {msg.owner ? (
            <>
              {" "}
              <Link href={`/warehouse/stock?search=${encodeURIComponent(msg.owner.name)}`} className="font-semibold underline">
                Voir le stock de cet article
              </Link>
            </>
          ) : null}
        </Notice>
      ) : null}
    </Card>
  );
}
