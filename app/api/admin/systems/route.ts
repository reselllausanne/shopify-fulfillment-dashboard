import { NextResponse, type NextRequest } from "next/server";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { judgeSystems, sortChecks, type SystemCheck } from "@/lib/admin/systems";
import { readSystemFacts } from "@/lib/admin/systemsRead";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export type SystemsAnswer = { ok: true; at: string; checks: SystemCheck[] };

const TTL_MS = 60_000;
let cached: { at: number; body: SystemsAnswer } | null = null;

/** What runs and what does not, for the owner's home. One answer a minute, whoever asks. */
export async function GET(req: NextRequest) {
  const role = await getStaffRoleFromRequest(req);
  if (role !== "admin") return NextResponse.json({ ok: false, error: "Réservé à l'admin." }, { status: role ? 403 : 401 });
  const now = Date.now();
  if (cached && now - cached.at < TTL_MS) return NextResponse.json(cached.body, { headers: { "Cache-Control": "no-store" } });
  const facts = await readSystemFacts(new Date(now));
  const body: SystemsAnswer = { ok: true, at: new Date(now).toISOString(), checks: sortChecks(judgeSystems(facts)) };
  cached = { at: now, body };
  return NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });
}
