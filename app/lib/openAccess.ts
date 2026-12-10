/**
 * Local open access: on a Mac of the warehouse (local database, wifi only) nobody types a password.
 * `LOCAL_OPEN_ACCESS_ROLE=admin` makes every request that role, with no login and no cookie.
 *
 * Guard: honoured only when DATABASE_URL points at this machine (localhost / 127.0.0.1). On any other
 * server (VPS, production database) the variable is ignored and said once in the log. Never set it there.
 * Edge-safe: reads the environment only.
 */
export type OpenAccessRole = "admin" | "logistics" | "sav";

let warned = false;

export function openAccessRole(): OpenAccessRole | null {
  const raw = String(process.env.LOCAL_OPEN_ACCESS_ROLE || "")
    .trim()
    .toLowerCase();
  if (!raw) return null;
  const role: OpenAccessRole | null = raw === "admin" || raw === "logistics" || raw === "sav" ? raw : null;
  if (!role) return null;
  const db = String(process.env.DATABASE_URL || "");
  const local = /@(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//.test(db);
  if (!local) {
    if (!warned) {
      warned = true;
      console.warn("[auth] LOCAL_OPEN_ACCESS_ROLE ignoré : la base de données n'est pas locale.");
    }
    return null;
  }
  return role;
}
