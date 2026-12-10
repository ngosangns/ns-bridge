/**
 * What the OpenCode plugin registers, as plain data: one provider per ready
 * vendor catalog, each model with the window OpenCode must see to compact where
 * ns-bridge compacts and the effort levels its variants offer.
 */

import { type CatalogReport, catalogEntries, type Vendor } from "../../catalog.js";
import { opencodeModelWindow, reasoningLevels, supportsImage } from "../../compaction-policy.js";
import type { ProviderSelection } from "../../selection.js";

/** Max output tokens when the catalog records none. OpenCode's own default for a new model. */
const DEFAULT_MAX_OUTPUT_TOKENS = 32_000;

export interface OpencodeModelPlan {
  id: string;
  name: string;
  contextWindow: number;
  maxOutputTokens: number;
  image: boolean;
  /** Effort levels, offered as `provider/model#<level>`. */
  levels: readonly string[];
}

export interface OpencodeProviderPlan {
  vendor: Vendor;
  models: OpencodeModelPlan[];
}

/** A vendor with no catalog, no usable model, or switched off gets no provider. */
export function planOpencodeProviders(
  catalogs: readonly CatalogReport[],
  selection: ProviderSelection,
): OpencodeProviderPlan[] {
  const plans: OpencodeProviderPlan[] = [];
  for (const report of catalogs) {
    if (report.state !== "ready" || !selection[report.vendor]) continue;
    const models: OpencodeModelPlan[] = [];
    for (const entry of catalogEntries(report)) {
      if (entry.contextWindow === undefined) continue;
      const sized = { ...entry, contextWindow: entry.contextWindow };
      models.push({
        id: entry.id,
        name: entry.name ?? entry.id,
        contextWindow: opencodeModelWindow(sized, report.vendor),
        maxOutputTokens: entry.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
        image: supportsImage(entry),
        levels: reasoningLevels(report.vendor),
      });
    }
    if (models.length > 0) plans.push({ vendor: report.vendor, models });
  }
  return plans;
}
