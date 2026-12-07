"use client";

import * as React from "react";
import { toast } from "sonner";
import { Inbox, Plus, Trash2 } from "lucide-react";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Checkbox, Kbd, Label, RadioCard, RadioGroup, Segmented, Skeleton } from "@/components/ui/misc";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DescriptionList, EmptyState, KpiCard, Stepper, Timeline } from "@/components/ops/patterns";
import { LINE_STATE, TASK_TYPE } from "../_lib/vocabulary";
import type { LineState, TaskType } from "../_lib/types";
import { ChannelTag, LineStateBadge, PageBody, PageTitle, TaskTypeBadge, TopBar } from "../_components/parts";

const SWATCHES = [
  ["background", "bg-background"],
  ["canvas", "bg-canvas"],
  ["card", "bg-card"],
  ["muted", "bg-muted"],
  ["border", "bg-border"],
  ["primary", "bg-primary"],
  ["success", "bg-success"],
  ["warning", "bg-warning"],
  ["danger", "bg-danger"],
  ["info", "bg-info"],
  ["stock", "bg-stock"],
] as const;

function Block({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

export default function DesignSystemPage() {
  const [seg, setSeg] = React.useState("a");
  return (
    <>
      <TopBar crumbs={[{ label: "Design system" }]} />
      <PageBody>
        <PageTitle
          title="Design system"
          description="Les briques de la console. Toute nouvelle page se construit avec elles, rien d'autre."
        />
        <div className="grid gap-4 lg:grid-cols-2">
          <Block title="Couleurs (tokens)">
            <div className="grid grid-cols-4 gap-3 sm:grid-cols-6">
              {SWATCHES.map(([name, cls]) => (
                <div key={name} className="text-center">
                  <div className={`h-10 rounded-md border ${cls}`} />
                  <div className="mt-1 text-[11px] text-muted-foreground">{name}</div>
                </div>
              ))}
            </div>
          </Block>

          <Block title="Typographie">
            <div className="space-y-2">
              <div className="text-xl font-semibold tracking-tight">Titre de page · 20/600</div>
              <div className="text-sm font-semibold">Titre de section · 14/600</div>
              <div className="text-sm">Texte courant · 14/400</div>
              <div className="text-xs text-muted-foreground">Légende, aide · 12/400 atténué</div>
              <div className="text-sm tabular-nums">Chiffres alignés : CHF 1’234.50 · 98.10</div>
            </div>
          </Block>

          <Block title="Boutons">
            <div className="flex flex-wrap gap-2">
              <Button>
                <Plus />
                Principal
              </Button>
              <Button variant="secondary">Secondaire</Button>
              <Button variant="subtle">Discret</Button>
              <Button variant="ghost">Fantôme</Button>
              <Button variant="destructive">
                <Trash2 />
                Danger
              </Button>
              <Button size="sm">Petit</Button>
              <Button disabled>Désactivé</Button>
            </div>
            <p className="mt-3 text-xs text-muted-foreground">
              Un seul bouton principal par zone. Les actions destructrices passent toujours par une confirmation avec motif.
            </p>
          </Block>

          <Block title="Statuts de ligne (une seule définition)">
            <div className="flex flex-wrap gap-2">
              {(Object.keys(LINE_STATE) as LineState[]).map((s) => (
                <LineStateBadge key={s} state={s} />
              ))}
            </div>
          </Block>

          <Block title="Types de tâche">
            <div className="flex flex-wrap gap-2">
              {(Object.keys(TASK_TYPE) as TaskType[]).map((t) => (
                <TaskTypeBadge key={t} type={t} />
              ))}
            </div>
          </Block>

          <Block title="Badges et canaux">
            <div className="flex flex-wrap items-center gap-2">
              {(["neutral", "success", "warning", "danger", "info", "stock", "primary", "outline"] as BadgeTone[]).map((t) => (
                <Badge key={t} tone={t}>
                  {t}
                </Badge>
              ))}
            </div>
            <div className="mt-3 flex flex-wrap gap-4">
              <ChannelTag channel="shopify" />
              <ChannelTag channel="galaxus_dd" />
              <ChannelTag channel="galaxus_wh" />
              <ChannelTag channel="decathlon" />
            </div>
          </Block>

          <Block title="Formulaires">
            <div className="grid gap-3">
              <div className="grid gap-1.5">
                <Label>Champ texte</Label>
                <Input placeholder="Ex. #58231" />
              </div>
              <div className="grid gap-1.5">
                <Label>Liste</Label>
                <Select>
                  <SelectTrigger>
                    <SelectValue placeholder="Choisir…" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="a">Option A</SelectItem>
                    <SelectItem value="b">Option B</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <label className="flex items-center gap-2 text-sm">
                <Checkbox defaultChecked /> Case à cocher
              </label>
              <Segmented
                value={seg}
                onChange={setSeg}
                options={[
                  { value: "a", label: "Jour" },
                  { value: "b", label: "Semaine" },
                  { value: "c", label: "Mois" },
                ]}
              />
              <RadioGroup defaultValue="x" className="grid gap-2">
                <RadioCard value="x" title="Choix en carte" description="Pour les décisions importantes, avec explication." />
                <RadioCard value="y" title="Autre choix" />
              </RadioGroup>
            </div>
          </Block>

          <Block title="Indicateurs">
            <div className="grid grid-cols-2 gap-3">
              <KpiCard label="Ouvertes" value={12} hint="hors reportées" />
              <KpiCard label="Urgentes" value={3} tone="danger" hint="client en jeu" />
            </div>
          </Block>

          <Block title="Progression">
            <div className="space-y-6">
              <Stepper steps={["Payée", "Achetée", "En transit", "Reçue", "Expédiée"]} current={2} />
              <Stepper steps={["Payée", "Achetée", "En transit", "Reçue", "Expédiée"]} current={1} failedAt={1} />
            </div>
          </Block>

          <Block title="Chronologie">
            <Timeline
              items={[
                { id: "1", title: "Commande payée", meta: "07 déc. 09:12", tone: "neutral" },
                { id: "2", title: "Acheté chez le fournisseur", detail: "146.00 CHF · Express", meta: "07 déc. 09:40", tone: "info" },
                { id: "3", title: "Étiquette refusée", detail: "NPA invalide", meta: "07 déc. 11:02", tone: "danger" },
              ]}
            />
          </Block>

          <Block title="Détails clé / valeur">
            <DescriptionList
              items={[
                { label: "Prix de vente", value: "CHF 189.00" },
                { label: "N° d'achat", value: "75330021-75230010", mono: true },
                { label: "Marge", value: <span className="font-medium text-success">23 %</span> },
                { label: "Responsable", value: "Inès" },
              ]}
            />
          </Block>

          <Block title="États vides et chargement">
            <div className="rounded-lg border">
              <EmptyState
                icon={Inbox}
                title="Rien à traiter"
                description="Un état vide dit toujours ce qui se passe et quoi faire."
                className="py-8"
              />
            </div>
            <div className="mt-3 space-y-2">
              <Skeleton className="h-4 w-2/3" />
              <Skeleton className="h-4 w-1/2" />
            </div>
          </Block>

          <Block title="Retours d'action et raccourcis">
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" onClick={() => toast.success("Tâche résolue", { action: { label: "Annuler", onClick: () => {} } })}>
                Succès + annuler
              </Button>
              <Button variant="secondary" onClick={() => toast.warning("Escaladée à Théo")}>
                Avertissement
              </Button>
              <Button variant="secondary" onClick={() => toast.error("Étiquette non générée")}>
                Erreur
              </Button>
            </div>
            <div className="mt-4 grid grid-cols-2 gap-2 text-sm text-muted-foreground">
              <span className="flex items-center gap-1.5">
                <Kbd>⌘</Kbd>
                <Kbd>K</Kbd> recherche
              </span>
              <span className="flex items-center gap-1.5">
                <Kbd>⌘</Kbd>
                <Kbd>B</Kbd> menu réduit
              </span>
              <span className="flex items-center gap-1.5">
                <Kbd>G</Kbd>
                <Kbd>T</Kbd> À traiter
              </span>
              <span className="flex items-center gap-1.5">
                <Kbd>J</Kbd>
                <Kbd>K</Kbd> ligne suivante / précédente
              </span>
            </div>
          </Block>
        </div>
      </PageBody>
    </>
  );
}
