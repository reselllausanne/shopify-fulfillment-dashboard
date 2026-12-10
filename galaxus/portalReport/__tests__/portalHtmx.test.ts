import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildInteractionBody,
  classifyDownloadState,
  findStlName,
  interactionHeaders,
  parseFragmentRoot,
  parseStlState,
} from "../portalHtmx";

const fx = (name: string) => readFileSync(join(__dirname, "fixtures", name), "utf8");

describe("portal htmx flow (sanitised fixtures)", () => {
  const root = parseFragmentRoot(fx("button-partial.json"));

  it("parses the fragment root from the JSON-wrapped partial", () => {
    expect(root.fragment).toBe("InteractiveDownloadButton");
    expect(root.post).toContain("/_framework/stateless/v1/render/");
    expect(root.post).toContain("DownloadButtonInteractive");
    expect(Object.keys(root.vals).some((k) => k.startsWith("__context."))).toBe(true);
  });

  it("reads stl-state inputs and the button name", () => {
    const loaded = fx("load.html");
    const state = parseStlState(loaded);
    expect(state.find(([k]) => k.endsWith(".ExcelGenerated"))?.[1]).toBe("false");
    expect(findStlName(loaded, /DownloadReportButton$/)).toBe("InteractiveDownloadButton.DownloadReportButton");
  });

  it("builds load / click / poll bodies", () => {
    const state = parseStlState(fx("load.html"));
    const load = buildInteractionBody(root, "load", state, {});
    expect(load.get("__fragment")).toBe("InteractiveDownloadButton");
    expect(load.get("__event")).toBe("load");
    expect(load.get("__trigger")).toBeNull();
    const click = buildInteractionBody(root, "click", state, { button: "InteractiveDownloadButton.DownloadReportButton" });
    expect(click.get("__event")).toBe("click");
    expect(click.get("__trigger")).toBe("InteractiveDownloadButton.DownloadReportButton");
    expect(click.get("__event-value")).toContain("click");
    expect(() => buildInteractionBody(root, "click", state, {})).toThrow(/button/);
    const poll = buildInteractionBody(root, "poll", state, {});
    expect(poll.get("__event")).toBe("load");
    expect(poll.get("__trigger")).toBe("InteractiveDownloadButton.PollTimer");
    expect([...load.keys()].filter((k) => k.startsWith("__state.")).length).toBe(state.length);
  });

  it("builds htmx headers without cookie", () => {
    const h = interactionHeaders(root, "https://partner.galaxus.ch/en/ui/x");
    expect(h["hx-request"]).toBe("true");
    expect(h["hx-target"]).toBe("InteractiveDownloadButton");
    expect(Object.keys(h)).not.toContain("cookie");
  });

  it("classifies idle, in-progress and done states", () => {
    const idle = classifyDownloadState(fx("load.html"));
    expect(idle).toMatchObject({ generated: false, failed: false, filePath: null });
    const prog = classifyDownloadState(fx("poll-progress.html"));
    expect(prog.generated).toBe(false);
    expect(prog.filePath).toBeNull();
    const done = classifyDownloadState(fx("poll-done.html"));
    expect(done).toMatchObject({
      generated: true,
      failed: false,
      pollAttempts: 17,
      filePath: "CatalogueItemIssues/1234567/2026.12.02.115057_AssortmentErrors.xlsx",
    });
  });

  it("fixtures hold no secrets", () => {
    for (const f of ["button-partial.json", "load.html", "click.html", "poll-done.html", "poll-progress.html"]) {
      const t = fx(f);
      expect(t).not.toMatch(/br:(?!SANITIZED)[A-Za-z0-9+/=]{20,}/);
      expect(t).not.toMatch(/14206883/);
    }
  });
});
