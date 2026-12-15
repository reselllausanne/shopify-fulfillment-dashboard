import { redirect } from "next/navigation";

/** The shipping screen became two desks: picking, then packing. Old links land on the first. */
export default function ExpeditionPage() {
  redirect("/warehouse/prelevement");
}
