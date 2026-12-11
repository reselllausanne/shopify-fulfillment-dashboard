import Link from "next/link";
import type { ReactNode } from "react";
import { HAIRLINE, LINK, PAGE_BG, SURFACE, TEXT, TEXT_MUTED, cx } from "./ui";

/** Centered card of the pages visited before signing in (login, application, password). */
export function PublicShell({ title, children, footer, wide }: { title: string; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  return (
    <div lang="fr" className={cx("flex min-h-screen items-center justify-center px-4 py-10", PAGE_BG, TEXT)}>
      <div className={cx("w-full", wide ? "max-w-xl" : "max-w-md")}>
        <div className="mb-5 flex items-center gap-2.5">
          <span
            aria-hidden="true"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#02C73A] text-[13px] font-bold tracking-tight text-[#04220D]"
          >
            RL
          </span>
          <span className={cx("text-sm font-semibold", TEXT)}>Espace partenaire</span>
        </div>
        <div className={cx("rounded-lg border p-5 sm:p-6", SURFACE, HAIRLINE)}>
          <h1 className={cx("text-xl font-semibold tracking-tight", TEXT)}>{title}</h1>
          <div className="mt-5">{children}</div>
        </div>
        {footer ? <div className={cx("mt-4 text-center text-sm", TEXT_MUTED)}>{footer}</div> : null}
      </div>
    </div>
  );
}

export function PublicLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link href={href} className={LINK}>
      {children}
    </Link>
  );
}
