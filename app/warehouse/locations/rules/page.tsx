"use client";

import Link from "next/link";
import { useState } from "react";
import { BOX_PROFILES, boxProfileLabel, formatLine, type BoxProfileResolution } from "@/lib/warehouse/boxProfiles";
import type { BoxRuleRow } from "@/lib/warehouse/boxRules";
import { errorMessage, whGet, whPatch, whPost } from "../../_lib/api";
import { useWarehouse } from "../../_lib/context";
import { boxTone, plural } from "../../_lib/format";
import { useLoad } from "../../_lib/hooks";
import { Btn, Card, Chip, EmptyState, ErrorNote, Field, Loading, Notice, PageHeader, Td, Th, inputCls, rowCls, tableCls, theadCls } from "../../_components/ui";

const EMPTY = { label: "", brandContains: "", nameContains: "", sizeEuMin: "", sizeEuMax: "", sizeTokens: "", profile: "LARGE", priority: "100" };

/** W-50 — the box-format rule table (admin): list, add, edit priority / format, disable, delete, test an item. */
export default function BoxRulesPage() {
  const { siteId, isAdmin, readOnly } = useWarehouse();
  const rules = useLoad<BoxRuleRow[]>(() => whGet<BoxRuleRow[]>("box-rules", { siteId }), [siteId], { enabled: Boolean(siteId) });
  const [form, setForm] = useState(EMPTY);
  const [busy, setBusy] = useState<string | null>(null);
  const [flash, setFlash] = useState<{ tone: "green" | "red" | "amber"; text: string } | null>(null);
  const [probe, setProbe] = useState({ brand: "", name: "", sizeLabel: "" });
  const [probed, setProbed] = useState<BoxProfileResolution | null>(null);

  const run = async (key: string, fn: () => Promise<unknown>, ok: string) => {
    setBusy(key);
    setFlash(null);
    try {
      await fn();
      setFlash({ tone: "green", text: ok });
      await rules.reload();
    } catch (err) {
      setFlash({ tone: "red", text: errorMessage(err) });
    } finally {
      setBusy(null);
    }
  };

  const add = () =>
    run(
      "add",
      async () => {
        await whPost("box-rules", {
          label: form.label,
          brandContains: form.brandContains,
          nameContains: form.nameContains,
          sizeEuMin: form.sizeEuMin === "" ? null : form.sizeEuMin,
          sizeEuMax: form.sizeEuMax === "" ? null : form.sizeEuMax,
          sizeTokens: form.sizeTokens,
          profile: form.profile,
          priority: Number(form.priority),
        });
        setForm(EMPTY);
      },
      "Règle ajoutée. Elle s'applique aux prochaines réceptions."
    );

  const test = async () => {
    try {
      setProbed(await whGet<BoxProfileResolution>("box-rules/resolve", { siteId, brand: probe.brand, name: probe.name, sizeLabel: probe.sizeLabel }));
    } catch (err) {
      setFlash({ tone: "red", text: errorMessage(err) });
    }
  };

  if (!isAdmin) {
    return (
      <div className="space-y-4">
        <PageHeader title="Règles de format de boîte" />
        <Notice tone="amber">Réservé à l'administration.</Notice>
      </div>
    );
  }

  const set = (k: keyof typeof EMPTY) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value });
  const list = rules.data ?? [];

  return (
    <div className="space-y-4">
      <PageHeader
        title="Règles de format de boîte"
        subtitle="Proposent le format écrit à la réception (grande, petite, autre). C'est une indication : il ne choisit pas la place de rangement. La première règle qui correspond gagne (priorité la plus petite d'abord)."
        actions={
          <>
            <Link
              href="/warehouse/locations"
              className="inline-flex min-h-[40px] items-center rounded-lg border border-slate-300 px-3 text-sm font-semibold text-slate-800 hover:bg-slate-50 dark:border-slate-600 dark:text-slate-100 dark:hover:bg-slate-800"
            >
              Emplacements
            </Link>
            <Btn
              busy={busy === "defaults"}
              disabled={readOnly}
              onClick={() => void run("defaults", async () => { const r = await whPost<{ added: number; updated: number }>("box-rules/defaults"); if (r.added === 0 && r.updated === 0) throw new Error("Toutes les règles par défaut sont déjà là."); }, "Règles par défaut rétablies.")}
            >
              Rétablir les règles par défaut
            </Btn>
            <Btn
              busy={busy === "reapply"}
              disabled={readOnly}
              onClick={() =>
                void run(
                  "reapply",
                  async () => {
                    const r = await whPost<{ checked: number; changed: number }>("box-rules/reapply", { siteId });
                    setFlash({ tone: "green", text: `${r.checked} boîte(s) en attente de rangement revues, ${r.changed} changée(s) de format (celles réglées à la main ne bougent jamais).` });
                  },
                  ""
                )
              }
            >
              Réappliquer aux boîtes en attente
            </Btn>
          </>
        }
      />
      {flash && flash.text ? <Notice tone={flash.tone}>{flash.text}</Notice> : null}
      <ErrorNote error={rules.error} onRetry={() => void rules.reload()} />

      <Card title="Règles" subtitle={`${plural(list.length, "règle", "règles")}`} flush>
        {!rules.data ? (
          rules.loading ? <Loading /> : null
        ) : list.length === 0 ? (
          <EmptyState title="Aucune règle">Toutes les boîtes sont proposées en « Standard ». Ajoutez une règle ou rétablissez les règles par défaut.</EmptyState>
        ) : (
          <div className="overflow-x-auto">
            <table className={tableCls}>
              <thead className={theadCls}>
                <tr>
                  <Th>Priorité</Th>
                  <Th>Règle</Th>
                  <Th>Format</Th>
                  <Th>Active</Th>
                  <Th className="text-right">Actions</Th>
                </tr>
              </thead>
              <tbody>
                {list.map((r) => (
                  <tr key={r.id} className={rowCls + (r.active ? "" : " opacity-50")}>
                    <Td>
                      <input
                        aria-label={`Priorité de ${r.label ?? r.summary}`}
                        inputMode="numeric"
                        defaultValue={r.priority}
                        disabled={readOnly}
                        className={inputCls + " !w-20 tabular-nums"}
                        onBlur={(e) => {
                          const v = Number(e.target.value);
                          if (Number.isInteger(v) && v !== r.priority) void run(`p-${r.id}`, () => whPatch(`box-rules/${r.id}`, { priority: v }), "Priorité enregistrée.");
                        }}
                      />
                    </Td>
                    <Td>
                      <div className="font-medium text-slate-900 dark:text-slate-100">{r.label ?? r.summary}</div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">si {r.summary}</div>
                    </Td>
                    <Td>
                      <select
                        aria-label={`Format de ${r.label ?? r.summary}`}
                        value={r.profile}
                        disabled={readOnly}
                        className={inputCls}
                        onChange={(e) => void run(`f-${r.id}`, () => whPatch(`box-rules/${r.id}`, { profile: e.target.value }), "Format enregistré.")}
                      >
                        {BOX_PROFILES.map((p) => (
                          <option key={p} value={p}>
                            {boxProfileLabel(p)}
                          </option>
                        ))}
                      </select>
                    </Td>
                    <Td>
                      <input
                        type="checkbox"
                        aria-label={`Active : ${r.label ?? r.summary}`}
                        className="h-5 w-5"
                        checked={r.active}
                        disabled={readOnly}
                        onChange={(e) => void run(`a-${r.id}`, () => whPatch(`box-rules/${r.id}`, { active: e.target.checked }), e.target.checked ? "Règle activée." : "Règle désactivée.")}
                      />
                    </Td>
                    <Td className="text-right">
                      <Btn size="sm" variant="ghost" disabled={readOnly} busy={busy === `d-${r.id}`} onClick={() => void run(`d-${r.id}`, () => whPost(`box-rules/${r.id}/delete`), "Règle supprimée.")}>
                        Supprimer
                      </Btn>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <div className="grid gap-4 xl:grid-cols-2">
        <Card title="Ajouter une règle" subtitle="Tous les critères remplis doivent correspondre. Virgule = « ou » (ex. pokemon, tcg).">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Nom de la règle (facultatif)">
              <input value={form.label} onChange={set("label")} className={inputCls} placeholder="ex. Dr. Martens" />
            </Field>
            <Field label="Format attribué">
              <select value={form.profile} onChange={set("profile")} className={inputCls}>
                {BOX_PROFILES.map((p) => (
                  <option key={p} value={p}>
                    {boxProfileLabel(p)}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="La marque contient">
              <input value={form.brandContains} onChange={set("brandContains")} className={inputCls} placeholder="ex. yeezy" />
            </Field>
            <Field label="Le nom contient">
              <input value={form.nameContains} onChange={set("nameContains")} className={inputCls} placeholder="ex. boot, pokemon, tcg" />
            </Field>
            <Field label="Pointure EU à partir de">
              <input inputMode="decimal" value={form.sizeEuMin} onChange={set("sizeEuMin")} className={inputCls} placeholder="ex. 46" />
            </Field>
            <Field label="Pointure EU jusqu'à">
              <input inputMode="decimal" value={form.sizeEuMax} onChange={set("sizeEuMax")} className={inputCls} placeholder="ex. 35" />
            </Field>
            <Field label="Pointure marquée (enfants)" hint="Lettres de la pointure : TD (toddler) et PS (preschool) = petites boîtes ; C = pointure enfant 10C. Les GS (grade school, 3.5Y à 7Y) ont une boîte normale : ne pas les mettre ici.">
              <input value={form.sizeTokens} onChange={set("sizeTokens")} className={inputCls} placeholder="ex. TD, PS, C" />
            </Field>
            <Field label="Priorité" hint="Le plus petit passe en premier.">
              <input inputMode="numeric" value={form.priority} onChange={set("priority")} className={inputCls + " tabular-nums"} />
            </Field>
          </div>
          <Btn variant="primary" className="mt-4" busy={busy === "add"} disabled={readOnly} onClick={() => void add()}>
            Ajouter la règle
          </Btn>
        </Card>

        <Card title="Tester" subtitle="Quel format serait proposé pour cet article ?">
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Marque">
              <input value={probe.brand} onChange={(e) => setProbe({ ...probe, brand: e.target.value })} className={inputCls} placeholder="Birkenstock" />
            </Field>
            <Field label="Nom">
              <input value={probe.name} onChange={(e) => setProbe({ ...probe, name: e.target.value })} className={inputCls} placeholder="Arizona" />
            </Field>
            <Field label="Pointure">
              <input value={probe.sizeLabel} onChange={(e) => setProbe({ ...probe, sizeLabel: e.target.value })} className={inputCls} placeholder="46 ou 10.5C" />
            </Field>
          </div>
          <Btn className="mt-4" onClick={() => void test()}>
            Tester
          </Btn>
          {probed ? (
            <div className="mt-3 flex flex-wrap items-center gap-2" data-testid="probe-result">
              <Chip tone={boxTone(probed.profile)} className="!text-sm">
                {boxProfileLabel(probed.profile)}
              </Chip>
              <span className="text-sm text-slate-700 dark:text-slate-200">{formatLine(probed)}</span>
            </div>
          ) : null}
        </Card>
      </div>
    </div>
  );
}
