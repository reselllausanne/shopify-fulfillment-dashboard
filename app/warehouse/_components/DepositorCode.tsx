import { Chip } from "./ui";

/**
 * W-52: the 3-letter depositor code printed on pair labels. Display only: the code is assigned once, automatically,
 * and never edited from a screen (a code already printed on stocked pairs must not change).
 */
export function DepositorCodeBadge({ code }: { code: string | null }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-sm text-slate-500 dark:text-slate-400" title="Code imprimé en petit sur l'étiquette de chaque paire de ce déposant. Attribué une seule fois, automatiquement.">
      Code étiquette
      {code ? <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-sm font-bold tracking-wider text-slate-900 dark:bg-slate-800 dark:text-slate-100">{code}</span> : <Chip tone="amber">Attribué à la première étiquette</Chip>}
    </span>
  );
}
