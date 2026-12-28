import Link from "next/link";
import { Suspense } from "react";
import { HAIRLINE, LINK, PAGE_BG, SURFACE, TEXT, TEXT_FAINT, TEXT_MUTED, cx } from "../_components/ui";
import { PartnerLoginForm } from "./PartnerLoginForm";

// The password form is shown by an environment variable read at request time, not at build time.
export const dynamic = "force-dynamic";

const STEPS: { title: string; text: string }[] = [
  {
    title: "Vous déposez vos paires",
    text: "Vous annoncez votre envoi depuis votre espace, puis vous déposez ou expédiez vos paires neuves et authentiques à notre entrepôt de Bussigny (VD).",
  },
  {
    title: "Nous contrôlons et rangeons",
    text: "Chaque paire est vérifiée, étiquetée à son nom et placée en rayon. Vous la suivez en direct : reçue, contrôlée, en vente, vendue.",
  },
  {
    title: "Vous fixez vos prix, nous vendons",
    text: "Vous choisissez le prix de chaque modèle et taille, seul ou par règle automatique. Nous publions sur Galaxus (livraison en 2 jours ouvrés), sur notre boutique en ligne et sur Decathlon ; nous emballons et expédions.",
  },
  {
    title: "Vous êtes versé toutes les deux semaines",
    text: "Commission de 10 % sur le prix de vente, rien d'autre. Relevé détaillé par versement, facture générée en un clic, virement sur votre IBAN.",
  },
];

const INCLUDED: string[] = [
  "Stockage sécurisé dans notre entrepôt suisse",
  "Contrôle d'authenticité et d'état à la réception",
  "Mise en vente sur Galaxus, puis sur notre boutique en ligne",
  "Emballage, étiquette et expédition de chaque commande",
  "Service client, retours et litiges pris en charge",
  "Tableau de bord : stock, prix, ventes, versements, en temps réel",
];

const TERMS: { k: string; v: string }[] = [
  { k: "Commission", v: "10 % du prix de vente, déduite au versement" },
  { k: "Versements", v: "toutes les deux semaines, une fois le délai de retour de 14 jours passé" },
  { k: "Paires acceptées", v: "sneakers neuves, jamais portées, authentiques, dans leur boîte d'origine" },
  { k: "Prix", v: "libres, modifiables à tout moment depuis votre espace" },
  { k: "Retrait", v: "vos paires restent les vôtres : retrait sur simple demande" },
];

function Mark() {
  return (
    <span aria-hidden="true" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[#02C73A] text-[14px] font-bold tracking-tight text-[#04220D]">
      RL
    </span>
  );
}

/**
 * Public page of the depositor programme: what we offer, how it works, the terms, and the sign-in card. Nothing here
 * reads a session; a depositor lands here from the link we send him.
 */
export default function PartnerLoginPage() {
  const passwordLogin = process.env.PARTNER_PASSWORD_LOGIN?.trim() === "1";
  return (
    <div lang="fr" className={cx("min-h-screen", PAGE_BG, TEXT)}>
      <header className={cx("border-b", HAIRLINE, SURFACE)}>
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-4 sm:px-6">
          <div className="flex items-center gap-2.5">
            <Mark />
            <div>
              <div className="text-sm font-semibold leading-tight">Resell Lausanne</div>
              <div className={cx("text-xs", TEXT_MUTED)}>Dépôt-vente de sneakers</div>
            </div>
          </div>
          <nav className="flex items-center gap-4 text-sm">
            <a href="#fonctionnement" className={cx("hidden sm:inline", LINK)}>
              Comment ça marche
            </a>
            <a href="#conditions" className={cx("hidden sm:inline", LINK)}>
              Conditions
            </a>
            <a href="#connexion" className="inline-flex min-h-[40px] items-center rounded-lg bg-[#02C73A] px-4 text-sm font-semibold text-[#04220D] hover:bg-[#02b534]">
              Se connecter
            </a>
          </nav>
        </div>
      </header>

      <main>
        <section className="mx-auto grid max-w-6xl gap-10 px-4 py-12 sm:px-6 lg:grid-cols-[1.1fr_minmax(0,420px)] lg:items-start lg:py-16">
          <div>
            <p className={cx("text-xs font-semibold uppercase tracking-wider", TEXT_FAINT)}>Programme déposants</p>
            <h1 className="mt-3 text-3xl font-semibold tracking-tight sm:text-4xl">Vendez vos sneakers sans vous en occuper.</h1>
            <p className={cx("mt-4 max-w-xl text-base leading-7", TEXT_MUTED)}>
              Vous déposez vos paires, vous fixez vos prix. Nous stockons, contrôlons, publions sur Galaxus, expédions et gérons le service client. Vous
              êtes versé toutes les deux semaines, commission de 10 %, le reste est pour vous.
            </p>
            <ul className="mt-6 grid gap-2 text-sm sm:grid-cols-2">
              {INCLUDED.map((x) => (
                <li key={x} className="flex items-start gap-2">
                  <span aria-hidden className="mt-1 inline-block h-4 w-4 shrink-0 rounded-full bg-[#E6F9EB] text-center text-[10px] font-bold leading-4 text-[#017723]">
                    ✓
                  </span>
                  <span>{x}</span>
                </li>
              ))}
            </ul>
            <div className="mt-8 flex flex-wrap gap-3">
              <Link href="/partners/apply" className="inline-flex min-h-[44px] items-center rounded-lg bg-[#141A16] px-5 text-sm font-semibold text-white hover:bg-black dark:bg-white dark:text-[#141A16]">
                Demander un accès
              </Link>
              <a href="#fonctionnement" className={cx("inline-flex min-h-[44px] items-center rounded-lg border px-5 text-sm font-semibold", HAIRLINE, SURFACE)}>
                Voir le fonctionnement
              </a>
            </div>
          </div>

          <div id="connexion" className={cx("rounded-xl border p-5 shadow-sm sm:p-6", SURFACE, HAIRLINE)}>
            <h2 className="text-xl font-semibold tracking-tight">Connexion</h2>
            <p className={cx("mt-1 text-sm", TEXT_MUTED)}>Espace réservé aux déposants. Vous avez reçu vos accès de notre part.</p>
            <div className="mt-5">
              <Suspense fallback={<div className={cx("text-sm", TEXT_MUTED)}>Chargement…</div>}>
                <PartnerLoginForm passwordLogin={passwordLogin} />
              </Suspense>
            </div>
            <p className={cx("mt-4 text-center text-xs", TEXT_FAINT)}>
              Pas encore déposant ?{" "}
              <Link href="/partners/apply" className={LINK}>
                Demander un accès
              </Link>
            </p>
          </div>
        </section>

        <section id="fonctionnement" className={cx("border-y", HAIRLINE, SURFACE)}>
          <div className="mx-auto max-w-6xl px-4 py-12 sm:px-6">
            <h2 className="text-2xl font-semibold tracking-tight">Comment ça marche</h2>
            <ol className="mt-8 grid gap-6 md:grid-cols-2 lg:grid-cols-4">
              {STEPS.map((s, i) => (
                <li key={s.title} className="relative">
                  <div className="flex h-9 w-9 items-center justify-center rounded-full bg-[#02C73A] text-sm font-bold text-[#04220D]">{i + 1}</div>
                  <h3 className="mt-4 text-base font-semibold">{s.title}</h3>
                  <p className={cx("mt-2 text-sm leading-6", TEXT_MUTED)}>{s.text}</p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section id="conditions" className="mx-auto max-w-6xl px-4 py-12 sm:px-6">
          <div className="grid gap-8 lg:grid-cols-[1fr_1fr]">
            <div>
              <h2 className="text-2xl font-semibold tracking-tight">Conditions, en clair</h2>
              <dl className={cx("mt-6 divide-y rounded-xl border", HAIRLINE, SURFACE, "divide-[#EEF0EE] dark:divide-slate-800")}>
                {TERMS.map((t) => (
                  <div key={t.k} className="grid gap-1 px-4 py-3 sm:grid-cols-[150px_1fr] sm:gap-4">
                    <dt className="text-sm font-semibold">{t.k}</dt>
                    <dd className={cx("text-sm", TEXT_MUTED)}>{t.v}</dd>
                  </div>
                ))}
              </dl>
            </div>
            <div>
              <h2 className="text-2xl font-semibold tracking-tight">Un exemple</h2>
              <div className={cx("mt-6 rounded-xl border p-5", HAIRLINE, SURFACE)}>
                <p className={cx("text-sm", TEXT_MUTED)}>Vous déposez une paire et fixez son prix à</p>
                <p className="mt-1 text-3xl font-semibold tabular-nums">CHF 200.00</p>
                <dl className="mt-4 space-y-2 text-sm">
                  <div className="flex justify-between">
                    <dt className={TEXT_MUTED}>Vendue sur Galaxus, expédiée par nous</dt>
                    <dd className="tabular-nums">CHF 200.00</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className={TEXT_MUTED}>Commission 10 %</dt>
                    <dd className="tabular-nums">− CHF 20.00</dd>
                  </div>
                  <div className={cx("flex justify-between border-t pt-2 font-semibold", HAIRLINE)}>
                    <dt>Versé sur votre compte</dt>
                    <dd className="tabular-nums">CHF 180.00</dd>
                  </div>
                </dl>
                <p className={cx("mt-4 text-xs", TEXT_FAINT)}>Stockage, contrôle, emballage, expédition et service client compris. Aucun frais si la paire ne se vend pas.</p>
              </div>
            </div>
          </div>
        </section>
      </main>

      <footer className={cx("border-t", HAIRLINE)}>
        <div className={cx("mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-6 text-xs sm:px-6", TEXT_FAINT)}>
          <span>Resell Lausanne · Entrepôt de Bussigny (VD), Suisse</span>
          <span>
            Équipe interne ?{" "}
            <Link href="/login" className={LINK}>
              Connexion principale
            </Link>
          </span>
        </div>
      </footer>
    </div>
  );
}
