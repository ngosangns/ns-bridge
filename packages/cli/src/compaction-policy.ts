/**
 * Where ns-bridge compacts, per vendor and model, and the effort ladder each
 * vendor offers. Hosts that ask for a window instead of a threshold (ZCode,
 * OpenCode) derive it here, so every host lands on the same trigger.
 */

import type { CatalogEntry, Vendor } from "./catalog.js";

type SizedEntry = CatalogEntry & { contextWindow: number };

/**
 * Kiro compaction thresholds for models whose catalog entry records none,
 * copied from kiro-core `long-context.ts`. Copied rather than imported: tsc
 * emits dist/*.js verbatim, and the published CLI ships no runtime
 * dependency on the cores — scripts/build.mjs bundles the only entries allowed
 * to import them.
 */
export const KIRO_CLAUDE_COMPACTION_TARGET = 150000;
const KIRO_LONG_CONTEXT_THRESHOLDS: Readonly<Record<string, number>> = {
  "gpt-5-6-luna": 272000,
  "gpt-5-6-sol": 272000,
  "gpt-5-6-terra": 272000,
};

/**
 * Arnict's GLM 5.3 compaction policy, copied from ns-arnict-core for the same
 * reason kiro's is copied above: every id the `zai/glm-5.3` prefix covers runs
 * in the vendor's 400K agentic standard window, compacting with the shared
 * 16,384 reserve, while Arnict serves those ids against a native 1,048,576
 * window. `arnictGlm53Id` mirrors isArnictGlm53Id.
 */
export const ARNICT_GLM_STANDARD_CONTEXT_WINDOW = 400_000;
export const ARNICT_GLM_NATIVE_CONTEXT_WINDOW = 1_048_576;

export function arnictGlm53Id(id: string): boolean {
  return /^zai\/glm-5\.3(?:[-.:/].*)?$/i.test(id);
}

/**
 * Where ns-bridge's per-model policy compacts a model whose catalog recorded
 * no threshold. Kiro: a Claude model with a window past 200K compacts at the
 * 150K target; everything else compacts where the OMP provider's default rule
 * lands on the model's standard-price window — OMP holds back
 * max(floor(0.15·W), 16384) of a window W (`windowForThreshold`) — so
 * ZCode and OpenCode compact where OMP does: 170000 at 200K, 231200 at the
 * 272K GPT-5.6 tier. The other vendors' cores record the window minus its
 * 16384 reservation (ns-core-utils `compactionBudget`).
 */
export function derivedThresholdTokens(vendor: Vendor, entry: SizedEntry): number {
  if (vendor === "kiro") {
    if (entry.id.startsWith("claude-") && entry.contextWindow > 200000) return KIRO_CLAUDE_COMPACTION_TARGET;
    const threshold = KIRO_LONG_CONTEXT_THRESHOLDS[entry.id];
    const standard = threshold !== undefined && threshold < entry.contextWindow ? threshold : entry.contextWindow;
    return standard - Math.max(Math.floor(standard * 0.15), 16384);
  }
  if (vendor === "arnict" && arnictGlm53Id(entry.id)) return ARNICT_GLM_STANDARD_CONTEXT_WINDOW - 16384;
  return entry.contextWindow - Math.min(entry.maxTokens ?? 16384, 16384);
}

/**
 * The window the vendor actually serves: the catalog's maxContextWindow when
 * it recorded one (arnict's native window), else the GLM 5.3 native window for
 * a glm-5.3 id, else the window the compaction runs in.
 */
export function realContextWindow(entry: SizedEntry): number {
  return entry.maxContextWindow ?? (arnictGlm53Id(entry.id) ? ARNICT_GLM_NATIVE_CONTEXT_WINDOW : entry.contextWindow);
}

/**
 * The smallest window whose default compaction threshold reaches `threshold`.
 *
 * OMP (oh-my-pi `pi-agent-core` `compaction.ts`, `effectiveReserveTokens` /
 * `resolveThresholdTokens`) and OpenCode (`compaction.buffer`, default 15% and
 * at least 16K) hold back `max(floor(0.15·W), 16384)` of a window `W` and
 * compact at the remainder.
 */
export function windowForThreshold(threshold: number): number {
  const reaches = (window: number) => window - Math.max(Math.floor(window * 0.15), 16_384) >= threshold;
  let window = Math.max(Math.ceil(threshold / 0.85), threshold);
  while (!reaches(window)) window += 1;
  while (window > 1 && reaches(window - 1)) window -= 1;
  return window;
}

/**
 * The context window to register in OpenCode so its default compaction lands
 * on the threshold ns-bridge recorded for the model, capped at the real window.
 */
export function opencodeModelWindow(entry: SizedEntry, vendor: Vendor): number {
  const threshold = entry.thresholdTokens ?? derivedThresholdTokens(vendor, entry);
  return Math.min(realContextWindow(entry), windowForThreshold(threshold));
}

export function supportsImage(entry: CatalogEntry): boolean {
  return entry.input?.includes("image") ?? false;
}

/**
 * Reasoning levels every non-grok model publishes — the BridgeEffort
 * vocabulary the anthropic-messages bridge maps via toBridgeEffort (bridge-core
 * effort.ts accepts each of them). ZCode ignores a defaultModelSelection
 * whose options.reasoningLevel is missing from the selected model's values,
 * so the rules must carry them explicitly.
 */
export const REASONING_LEVELS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];

/**
 * Grok's ladder without "max": grok's Responses API answers effort "max" with
 * 400 Invalid reasoning effort, so publishing it would let a host pick a level
 * every grok request rejects. Derived from REASONING_LEVELS so the ordering,
 * and the default "high" in it, cannot drift between vendors.
 */
export const GROK_REASONING_LEVELS: readonly string[] = REASONING_LEVELS.filter((level) => level !== "max");

/** The levels a vendor's models publish: grok without "max", every other vendor the full ladder. */
export function reasoningLevels(vendor: Vendor): readonly string[] {
  return vendor === "grok" ? GROK_REASONING_LEVELS : REASONING_LEVELS;
}

/** The level `zcode setup --default` pins; in every vendor's levels. */
export const DEFAULT_REASONING_LEVEL = "high";
