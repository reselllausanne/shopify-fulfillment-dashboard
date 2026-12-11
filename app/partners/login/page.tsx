import { Suspense } from "react";
import { PublicLink, PublicShell } from "../_components/PublicShell";
import { PartnerLoginForm } from "./PartnerLoginForm";

// The password form is shown by an environment variable read at request time, not at build time.
export const dynamic = "force-dynamic";

export default function PartnerLoginPage() {
  const passwordLogin = process.env.PARTNER_PASSWORD_LOGIN?.trim() === "1";
  return (
    <PublicShell
      title="Connexion"
      footer={
        <>
          Équipe interne ? <PublicLink href="/login">Connexion principale</PublicLink>
        </>
      }
    >
      <Suspense fallback={<div className="text-sm text-[#56615A] dark:text-slate-400">Chargement…</div>}>
        <PartnerLoginForm passwordLogin={passwordLogin} />
      </Suspense>
    </PublicShell>
  );
}
