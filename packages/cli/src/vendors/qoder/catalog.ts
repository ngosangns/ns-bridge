// ABOUTME: Qoder model catalog contract and bootstrap tiers.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CompactionBudget } from "../../util/index.js";
import { compactionBudget } from "../../util/index.js";

export const QODER_CATALOG_PROVIDER_ID = "qoder";
export const QODER_CATALOG_FILE = `${QODER_CATALOG_PROVIDER_ID}.models.json`;
export const QODER_CATALOG_CACHE_DIR_ENV = "NS_QODER_CATALOG_CACHE_DIR";

export const QODER_DEFAULT_MODEL_ID = "auto";
export const QODER_DEFAULT_MAX_TOKENS = 16_384;

/**
 * Shared window when a catalog entry names none. The model server's default
 * context tier is 200K. Hosts compact against this until a refresh writes the
 * account's list.
 */
export const QODER_DEFAULT_CONTEXT_WINDOW = 200_000;

export interface QoderModelSpec {
  id: string;
  name: string;
  reasoning: boolean;
  input: ("text" | "image")[];
  contextWindow: number;
  maxTokens: number;
  compaction?: CompactionBudget;
  efforts?: readonly string[];
}

const BOOTSTRAP_IDS = [
  "auto",
  "ultimate",
  "fast",
  "efficient",
  "smodel",
  "cmodel",
  "qmodel_38max",
  "qfmodel",
  "kmodel_latest",
  "kmodel",
  "gmodel",
  "gfmodel",
  "dmodel",
  "dfmodel",
  "mmodel",
] as const;

/**
 * The model server serves bare ids with no display name, so pickers would show
 * "cmodel" and "qmodel_38max". These are the labels the Qoder app itself shows
 * for each id (its modelSelector texts, en locale, 2026-10-30). An id the table
 * misses falls back to the raw id.
 */
const QODER_MODEL_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  auto: "Auto",
  ultimate: "Ultimate",
  fast: "Fast",
  efficient: "Efficient",
  smodel: "Sonus",
  cmodel: "Cantus",
  qmodel: "Qwen3.7-Plus",
  qmodel_38max: "Qwen3.8-Max",
  qmodel_latest: "Qwen3.7-Max",
  qmodel_preview: "Qwen3.8-Max-Preview",
  q35model: "Qwen3.5-Plus",
  q35model_preview: "Qwen3.7-Max-DogFooding",
  qfmodel: "Qwen3.8-Flash",
  kmodel: "Kimi-K2.8-Preview",
  kmodel_latest: "Kimi-K3.1-Pro",
  gmodel: "GLM-5.3",
  gfmodel: "GLM-5.3-Flash",
  gm51model: "GLM-5.2",
  dmodel: "DeepSeek-V4-Pro",
  dfmodel: "DeepSeek-Flash",
  mmodel: "MiniMax-M3.1-Flash",
};

/**
 * The cold-start list: ids with the app's display names. Windows, image input and
 * efforts are the server's to say, so a host that never refreshed shows the shared
 * defaults rather than capabilities nobody checked.
 */
export function qoderBootstrapModels(): QoderModelSpec[] {
  return BOOTSTRAP_IDS.map((value) => qoderModelFromInfo({ value, isEnabled: true }));
}

export interface QoderCatalogSnapshot {
  version: string;
  fetchedAt: number;
  models: QoderModelSpec[];
}

export function qoderCatalogPath(cacheDir: string): string {
  return join(cacheDir, QODER_CATALOG_FILE);
}

/** Directory `ns-bridge models refresh` writes, unless the env override is set. */
export function qoderCatalogCacheDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const override = env[QODER_CATALOG_CACHE_DIR_ENV]?.trim();
  return override || join(home, ".pi", "agent", "cache", "ns-pi-provider");
}

/**
 * The spec a request should send for `modelId`. A refreshed disk row wins,
 * because the bootstrap list omits ids the server added later and carries no
 * reasoning or image flags. The bootstrap row is the fallback.
 */
export function resolveQoderModelSpec(modelId: string, cacheDir = qoderCatalogCacheDir()): QoderModelSpec | undefined {
  const listed = readQoderCatalog({ cacheDir });
  return listed.find((model) => model.id === modelId) ?? qoderBootstrapModels().find((model) => model.id === modelId);
}

export function readQoderCatalog(options: { cacheDir: string }): QoderModelSpec[] {
  try {
    const raw = readFileSync(qoderCatalogPath(options.cacheDir), "utf8");
    const parsed = JSON.parse(raw) as QoderCatalogSnapshot;
    if (!parsed?.models?.length) return qoderBootstrapModels();
    return parsed.models;
  } catch {
    return qoderBootstrapModels();
  }
}

export function qoderModelsFromCatalogJson(raw: string): QoderModelSpec[] {
  const parsed = JSON.parse(raw) as QoderCatalogSnapshot;
  if (!Array.isArray(parsed?.models) || parsed.models.length === 0) return qoderBootstrapModels();
  return parsed.models;
}

/** The `ModelInfo` fields the catalog uses. Structural, so this file stays free of the SDK. */
export interface QoderModelInfoFields {
  value: string;
  displayName?: string;
  isEnabled?: boolean;
  isReasoning?: boolean;
  isVl?: boolean;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  defaultContextWindow?: number;
  /** Largest `context_config` tier. Included in the window even when it is not the default. */
  largestContextWindow?: number;
  efforts?: string[];
}

/** Lowest to highest. An effort the server adds later sorts after these, in the order it listed. */
const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"];

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * One server entry as a spec. The window is the greatest positive bound among
 * `max_input_tokens` and the `context_config` tiers. Hosts compact from this
 * number. A missing or zero bound is ignored. Anything else the server leaves
 * out uses the shared default.
 */
export function qoderModelFromInfo(info: QoderModelInfoFields): QoderModelSpec {
  const efforts = (Array.isArray(info.efforts) ? info.efforts : [])
    .filter((effort): effort is string => typeof effort === "string" && effort.length > 0)
    .sort((a, b) => {
      const rank = (effort: string) => {
        const index = EFFORT_ORDER.indexOf(effort);
        return index === -1 ? EFFORT_ORDER.length : index;
      };
      return rank(a) - rank(b);
    });
  const bounds = [info.maxInputTokens, info.largestContextWindow, info.defaultContextWindow].filter(positive);
  const declared = bounds.length > 0 ? Math.max(...bounds) : QODER_DEFAULT_CONTEXT_WINDOW;
  const base: QoderModelSpec = {
    id: info.value,
    name: info.displayName ?? QODER_MODEL_DISPLAY_NAMES[info.value] ?? info.value,
    reasoning: info.isReasoning === true || efforts.length > 0,
    input: info.isVl === true ? ["text", "image"] : ["text"],
    contextWindow: declared,
    maxTokens: positive(info.maxOutputTokens) ? info.maxOutputTokens : QODER_DEFAULT_MAX_TOKENS,
    ...(efforts.length > 0 ? { efforts } : {}),
  };
  const compaction = compactionBudget(base);
  return compaction ? { ...base, compaction } : base;
}

/** The enabled entries of a server list. An empty list keeps the bootstrap seed, so a host never shows an empty picker. */
export function qoderModelsFromModelInfos(models: readonly QoderModelInfoFields[]): QoderModelSpec[] {
  const out = models.filter((model) => model.isEnabled).map(qoderModelFromInfo);
  return out.length > 0 ? out : qoderBootstrapModels();
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** The default tier and the largest tier. A tier without a positive count is ignored. */
function offeredTierTokens(contextConfig: unknown): { defaultTier?: number; largest?: number } {
  const tiers = asRecord(contextConfig);
  if (!tiers) return {};
  let defaultTier: number | undefined;
  let largest: number | undefined;
  for (const tier of Object.values(tiers)) {
    const record = asRecord(tier);
    if (!record || !positive(record.token_count)) continue;
    if (largest === undefined || record.token_count > largest) largest = record.token_count;
    if (record.is_default === true) defaultTier = record.token_count;
  }
  return {
    ...(defaultTier !== undefined ? { defaultTier } : {}),
    ...(largest !== undefined ? { largest } : {}),
  };
}

function effortNames(thinkingConfig: unknown): string[] {
  const efforts = asRecord(asRecord(asRecord(thinkingConfig)?.enabled)?.efforts);
  return efforts ? Object.keys(efforts) : [];
}

function infoFromVendorEntry(entry: unknown): QoderModelInfoFields | undefined {
  const record = asRecord(entry);
  const value = nonEmptyString(record?.key);
  if (!record || !value) return undefined;
  const maxInput = positive(record.max_input_tokens) ? record.max_input_tokens : undefined;
  const tiers = offeredTierTokens(record.context_config);
  const efforts = effortNames(record.thinking_config);
  const displayName = nonEmptyString(record.display_name);
  return {
    value,
    ...(displayName ? { displayName } : {}),
    // Missing `enable` is treated as on: an entry the catalog bothered to list is served.
    isEnabled: record.enable !== false,
    isReasoning: record.is_reasoning === true,
    isVl: record.is_vl === true,
    ...(maxInput !== undefined ? { maxInputTokens: maxInput } : {}),
    ...(tiers.defaultTier !== undefined ? { defaultContextWindow: tiers.defaultTier } : {}),
    ...(tiers.largest !== undefined ? { largestContextWindow: tiers.largest } : {}),
    ...(efforts.length > 0 ? { efforts } : {}),
  };
}

/**
 * Parse the decrypted qodercli model cache. The cache is a scene → entry list
 * map (`assistant`, `chat`, …); the scene in the caller's `default` pointer is
 * the one the CLI serves, so prefer it and fall back to the usual pair.
 */
export function qoderModelInfosFromVendorCatalog(raw: string, scene?: string): QoderModelInfoFields[] {
  const root = asRecord(JSON.parse(raw));
  if (!root) return [];
  const chosen = [scene, "assistant", "chat"].find(
    (name): name is string => typeof name === "string" && Array.isArray(root[name]),
  );
  const entries = chosen ? (root[chosen] as unknown[]) : [];
  return entries.flatMap((entry) => {
    const info = infoFromVendorEntry(entry);
    return info ? [info] : [];
  });
}
