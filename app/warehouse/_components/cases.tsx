"use client";

import type { PrintOutcome } from "@/lib/warehouse/printing";
import type { ScanResolution } from "@/lib/warehouse/units";
import { whUrl } from "../_lib/api";
import { cx } from "./ui";

/** What a box's own journal says, in the words of the floor. */
export const CASE_EVENT_LABELS: Record<string, string> = {
  CREATE: "Boîte créée",
  ADD: "Ajout",
  REMOVE: "Retrait",
  COUNT: "Comptage",
  MOVE: "Déplacement",
  PRINT: "Étiquette",
  RETIRE: "Retirée du service",
};

export function caseHref(code: string): string {
  return `/warehouse/boites/${encodeURIComponent(code)}`;
}

export function caseLabelUrl(code: string): string {
  return whUrl(`cases/${encodeURIComponent(code)}/label`, { format: "pdf" });
}

/** The box a scan designates (its label, the box full or empty), or null. */
export function caseCodeOf(res: ScanResolution): string | null {
  if (res.kind === "CASE") return res.case.code;
  if (res.kind === "UNIT" && res.via === "CASE" && res.case) return res.case.code;
  return null;
}

const digitsOf = (code: string) => code.replace(/\D/g, "").replace(/^0+/, "");

/** A scan that is the barcode of the article (UPC-12 or EAN-13 of the same code compare equal): one piece, no request. */
export function isArticleBarcode(code: string, gtins: (string | null | undefined)[]): boolean {
  if (!/^\d{8,14}$/.test(code.trim())) return false;
  const scanned = digitsOf(code);
  return gtins.some((g) => g && digitsOf(g) === scanned);
}

/** Where the box label went. The PDF stays available in every case. */
export function CasePrintNote({ print, code, className }: { print: PrintOutcome | null | undefined; code: string; className?: string }) {
  const pdf = (
    <a
      href={caseLabelUrl(code)}
      target="_blank"
      rel="noreferrer"
      className="inline-flex min-h-[44px] items-center rounded-lg border border-slate-900/30 bg-white/70 px-3 text-sm font-semibold text-slate-900 underline-offset-2 hover:underline"
    >
      Ouvrir le PDF
    </a>
  );
  return (
    <div className={cx("flex flex-wrap items-center gap-3", className)}>
      {print?.status === "QUEUED" ? (
        <span>
          Étiquette envoyée{print.deduplicated ? " (déjà en file)" : ""} sur <strong>{print.printerName ?? "l'imprimante du poste"}</strong> · poste {print.stationCode}
        </span>
      ) : print ? (
        <span>
          <strong>Étiquette non envoyée à l'imprimante.</strong> {print.message}
        </span>
      ) : null}
      {pdf}
    </div>
  );
}

/** Big − / number / + for a quantity typed with gloves on. */
export function QtyStepper({
  value,
  onChange,
  min = 0,
  max,
  label,
  testId,
}: {
  value: number;
  onChange: (n: number) => void;
  min?: number;
  max: number;
  label: string;
  testId?: string;
}) {
  const clamp = (n: number) => Math.min(max, Math.max(min, n));
  const btn =
    "flex h-14 w-14 items-center justify-center rounded-lg border border-slate-300 bg-white text-2xl font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800";
  return (
    <div className="flex items-center gap-2">
      <button type="button" className={btn} aria-label="Une de moins" disabled={value <= min} onClick={() => onChange(clamp(value - 1))}>
        −
      </button>
      <input
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        value={Number.isFinite(value) ? value : ""}
        aria-label={label}
        data-testid={testId}
        onChange={(e) => {
          const n = Math.floor(Number(e.target.value));
          onChange(Number.isFinite(n) ? clamp(n) : min);
        }}
        className="h-14 w-28 rounded-lg border-2 border-slate-300 bg-white px-3 text-center text-3xl font-bold tabular-nums text-slate-900 focus:border-[#02C73A] focus:outline-none dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100"
      />
      <button type="button" className={btn} aria-label="Une de plus" disabled={value >= max} onClick={() => onChange(clamp(value + 1))}>
        +
      </button>
    </div>
  );
}
