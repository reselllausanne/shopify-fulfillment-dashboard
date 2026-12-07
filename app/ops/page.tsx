import { redirect } from "next/navigation";
import { OPS_PROTOTYPE } from "./_lib/flags";

export default function OpsIndex() {
  redirect(OPS_PROTOTYPE ? "/ops/a-traiter" : "/ops/retours");
}
