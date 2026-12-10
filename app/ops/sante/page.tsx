"use client";

import { HeartPulse } from "lucide-react";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ops/patterns";
import { PageBody, PageTitle, TopBar } from "../_components/parts";

export default function HealthPage() {
  return (
    <>
      <TopBar crumbs={[{ label: "Santé" }]} />
      <PageBody>
        <PageTitle title="Santé" description="Feeds, synchronisations, acheteur automatique, sessions : vert, orange ou rouge." />
        <Card>
          <EmptyState
            icon={HeartPulse}
            title="Prévu au lot Santé"
            description="Chaque service avec son dernier passage, le prochain, ce qui casse s'il est rouge et quoi faire."
          />
        </Card>
      </PageBody>
    </>
  );
}
