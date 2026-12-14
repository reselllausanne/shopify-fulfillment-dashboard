import { redirect } from "next/navigation";

/** The list is a tab of the dashboard. */
export default function OpenOrdersPage() {
  redirect("/admin?tab=toutes");
}
