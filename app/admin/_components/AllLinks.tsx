"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { navGroupsFor, type NavSection } from "@/app/components/navConfig";
import { cardCls } from "@/app/sav/_components/ui";

/**
 * Every screen of the owner on the home page, grouped, one click away (Théo, 22.12: « juste une page avec des liens,
 * sans passer par le menu en haut »). Built from the same list as the top menu (navConfig), so a page added to the
 * menu shows here too. The SAV screens he uses are added (the SAV view belongs to the SAV account). Old screens stay
 * folded at the bottom.
 */

const SAV_SECTION: NavSection = {
  title: "SAV",
  links: [
    { label: "Fiche commande", href: "/sav/commande" },
    { label: "Retours", href: "/ops/retours" },
    { label: "Règles", href: "/ops/regles" },
  ],
};

function useFlags(): { warehouseEnabled: boolean; shipLive: boolean } {
  const [flags, setFlags] = useState({ warehouseEnabled: true, shipLive: true });
  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      fetch("/api/warehouse/config", { cache: "no-store" })
        .then(async (r) => (r.ok ? (await r.json().catch(() => null))?.ok === true : false))
        .catch(() => false),
      fetch("/api/ops/me", { cache: "no-store" })
        .then(async (r) => (r.ok ? (await r.json().catch(() => null))?.shipLive === true : false))
        .catch(() => false),
    ]).then(([warehouseEnabled, shipLive]) => {
      if (!cancelled) setFlags({ warehouseEnabled, shipLive });
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return flags;
}

function Column({ section }: { section: NavSection }) {
  return (
    <div className="min-w-0">
      <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-400">{section.title}</h3>
      <ul className="space-y-0.5">
        {section.links.map((l) => (
          <li key={l.href}>
            <Link href={l.href} className="block rounded px-1 py-0.5 text-sm text-slate-800 hover:bg-slate-100 hover:underline dark:text-slate-200 dark:hover:bg-slate-800">
              {l.label}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function AllLinks() {
  const { warehouseEnabled, shipLive } = useFlags();
  const groups = navGroupsFor("admin", warehouseEnabled, null, shipLive);
  const sectionsOf = (key: string) => groups.find((g) => g.key === key)?.sections ?? [];
  // The home itself is not a link of the home.
  const admin = sectionsOf("admin").map((s) => ({ ...s, links: s.links.filter((l) => l.href !== "/admin") }));
  const main: NavSection[] = [...admin.slice(0, 2), ...sectionsOf("entrepot"), SAV_SECTION, ...admin.slice(2)].filter((s) => s.links.length > 0);
  const legacy = sectionsOf("legacy");

  return (
    <nav aria-label="Toutes les pages" className={`${cardCls} space-y-3`}>
      <div className="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-3 lg:grid-cols-6">
        {main.map((s) => (
          <Column key={s.title} section={s} />
        ))}
      </div>
      {legacy.length > 0 ? (
        <details className="border-t border-slate-100 pt-2 dark:border-slate-800">
          <summary className="cursor-pointer text-sm text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200">Anciens écrans</summary>
          <div className="mt-3 grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-3 lg:grid-cols-6">
            {legacy.map((s) => (
              <Column key={s.title} section={s} />
            ))}
          </div>
        </details>
      ) : null}
    </nav>
  );
}
