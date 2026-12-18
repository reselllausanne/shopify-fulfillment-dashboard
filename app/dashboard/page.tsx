import { redirect } from "next/navigation";

/** The old dashboard: its sales and margin figures now sit at the bottom of the admin home. */
export default function DashboardPage() {
  redirect("/admin");
}
