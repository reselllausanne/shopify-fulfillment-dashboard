import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getOpsRoleFromToken } from "@/app/lib/opsActor";
import { isWarehouseModuleEnabled } from "@/lib/warehouse/config";
import LegacyHome from "./LegacyHome";

export const dynamic = "force-dynamic";

/**
 * The root sends each role to its desk: logistics to Emballage (/scan while the warehouse module is off), the SAV to
 * the order file. The owner keeps the old Shopify matching screen here (Reconcile, manual costs): nothing replaced it.
 */
export default async function Home() {
  const role = await getOpsRoleFromToken((await cookies()).get("auth_token")?.value);
  if (role === "logistics") redirect(isWarehouseModuleEnabled() ? "/warehouse/emballage" : "/scan");
  if (role === "sav") redirect("/sav/commande");
  return <LegacyHome />;
}
