import { describe, expect, it } from "vitest";
import { planOpencodeProviders } from "../../../src/adapters/opencode/plan.js";
import type { CatalogReport, Vendor } from "../../../src/catalog.js";
import { DEFAULT_SELECTION } from "../../../src/selection.js";

function ready(vendor: Vendor, entries: CatalogReport["groups"][number]["entries"]): CatalogReport {
  return {
    vendor,
    path: `/tmp/${vendor}.json`,
    state: "ready",
    groups: [{ label: "all", ids: entries.map((e) => e.id), entries }],
  };
}

const kiro = ready("kiro", [
  {
    id: "claude-sonnet-5-5",
    name: "Sonnet 5.5",
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    input: ["text", "image"],
  },
  {
    id: "claude-sonnet-5-5",
    name: "Sonnet 5.5",
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    input: ["text", "image"],
  },
  { id: "no-window", name: "No window" },
]);

describe("planOpencodeProviders", () => {
  it("lists each model once, drops models with no window, and sizes the window for OpenCode's 15% buffer", () => {
    const [plan] = planOpencodeProviders([kiro], DEFAULT_SELECTION);
    expect(plan?.vendor).toBe("kiro");
    expect(plan?.models.map((model) => model.id)).toEqual(["claude-sonnet-5-5"]);
    const model = plan?.models[0];
    // 1M Claude compacts at 150,000; the registered window must make OpenCode's rule land there.
    const window = model?.contextWindow ?? 0;
    expect(window - Math.max(Math.floor(window * 0.15), 16_384)).toBeGreaterThanOrEqual(150_000);
    expect(window - 1 - Math.max(Math.floor((window - 1) * 0.15), 16_384)).toBeLessThan(150_000);
    expect(model?.image).toBe(true);
    expect(model?.maxOutputTokens).toBe(128_000);
  });

  it("skips vendors that are off or have no catalog", () => {
    const missing: CatalogReport = { vendor: "devin", path: "/tmp/devin.json", state: "missing", groups: [] };
    const empty = ready("grok", [{ id: "grok-4" }]);
    const plans = planOpencodeProviders([kiro, missing, empty], { ...DEFAULT_SELECTION, kiro: false });
    expect(plans).toEqual([]);
  });

  it("offers max for every vendor except grok", () => {
    const entry = [{ id: "m", contextWindow: 200_000 }];
    const plans = planOpencodeProviders([ready("kiro", entry), ready("grok", entry)], DEFAULT_SELECTION);
    expect(plans.find((plan) => plan.vendor === "kiro")?.models[0]?.levels).toContain("max");
    expect(plans.find((plan) => plan.vendor === "grok")?.models[0]?.levels).not.toContain("max");
  });
});
