// Model catalog: the bootstrap list, the authenticated catalog, and its cache.

import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { COMPACTION_RESERVE_FLOOR, compactionBudget } from "../../util/index.js";
import { getKiroEffortConfig, type KiroEffortConfig } from "./effort.js";
import { getKiroRegionFromProfileArn } from "./endpoints.js";
import type { KiroModelRate } from "./kiro-cli.js";
import { kiroCompactionTarget, kiroStandardContextWindow } from "./long-context.js";
import type { KiroCatalogModel } from "./management.js";
import { getKiroProfileOverride } from "./profile.js";
import { KIRO_EFFORT_ORDER, type KiroEffort, type KiroModelSpec } from "./types.js";

export { resolveApiRegion } from "./endpoints.js";

export const KIRO_MANAGEMENT_CACHE_VERSION = 1;
export const KIRO_MANAGEMENT_CACHE_SOURCE = "ns-kiro-provider-management";
/**
 * Deliberately not `~/.kiro-management-models-cache.json`: that path belongs to
 * pi-provider-kiro, whose cached rows carry pi-ai model fields this package does
 * not write. Sharing it would make each tool reject the other's cache as
 * malformed and refetch on every call.
 */
export const KIRO_MANAGEMENT_CACHE_PATH = join(homedir(), ".ns-kiro-provider-models-cache.json");

const CACHE_MAX_AGE_MS = 3600_000;
const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_MAX_TOKENS = 8_192;
const ZERO_COST = Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const REASONING_FAMILY_MARKERS = ["opus", "sonnet", "fable", "coder", "deepseek", "gpt", "glm", "qwen"];
/** Image input counts only when the catalog lists it; a missing list keeps what the seed or cache knew. */
function catalogInput(model: KiroCatalogModel): Array<"text" | "image"> | undefined {
  const types = model.supportedInputTypes;
  if (!Array.isArray(types) || types.length === 0) return undefined;
  const upper = types.map((type) => (typeof type === "string" ? type.toUpperCase() : ""));
  return upper.includes("IMAGE") ? ["text", "image"] : ["text"];
}

/** The billing weight Kiro publishes on the catalog entry itself. */
function catalogRate(model: KiroCatalogModel): KiroModelRate | undefined {
  const multiplier = model.rateMultiplier;
  if (typeof multiplier !== "number" || !Number.isFinite(multiplier) || multiplier <= 0) return undefined;
  return { multiplier, ...(typeof model.rateUnit === "string" && model.rateUnit ? { unit: model.rateUnit } : {}) };
}

type KiroTokenLimits = NonNullable<KiroCatalogModel["tokenLimits"]>;

export interface KiroModel extends KiroModelSpec {
  /** Exact model ID returned by the Kiro management catalog. */
  kiroModelId: string;
  /** Catalog metadata consumed by request-time effort handling. */
  additionalModelRequestFieldsSchema?: Record<string, unknown>;
  tokenLimits?: KiroTokenLimits;
  firstTokenTimeout?: number;
  /** Kiro can return a summarized thinking block for this model. */
  supportsSummarizedThinking?: boolean;
  /**
   * Whether text-dialect tool calls should be recovered from the response.
   * Claude models emit native tool-use events, so scanning their prose for
   * `[Called …]` or `<invoke …>` only produces false positives.
   */
  recoverTextToolCalls?: boolean;
}

interface ManagementCacheRegion {
  region: string;
  fetchedAt: number;
  models: KiroModel[];
}

interface ManagementCacheProfile extends ManagementCacheRegion {
  /** Where the profile lives, for `ns-bridge models list`. */
  profileRegion?: string;
}

/**
 * `regions` holds the catalog of the profile each login resolves to on its own,
 * keyed by the login's API region. `profiles` holds every catalog fetched, keyed
 * by {@link kiroProfileCacheKey}, so switching between pinned profiles needs no
 * refetch. It is a separate field rather than more `regions` keys because older
 * readers require each `regions` key to equal its entry's region and would
 * throw the whole file away.
 */
interface ManagementModelsCache {
  version: typeof KIRO_MANAGEMENT_CACHE_VERSION;
  source: typeof KIRO_MANAGEMENT_CACHE_SOURCE;
  regions: Record<string, ManagementCacheRegion>;
  profiles?: Record<string, ManagementCacheProfile>;
}

type BootstrapModel = Omit<KiroModel, "efforts" | "effortMap" | "supportsSummarizedThinking">;

const bootstrapKiroModels: BootstrapModel[] = [
  {
    id: "claude-opus-5",
    kiroModelId: "claude-opus-5",
    name: "Claude Opus 5",
    reasoning: true,
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 1000000,
    maxTokens: 128000,
    firstTokenTimeout: 180_000,
  },
  {
    id: "claude-opus-4-8",
    kiroModelId: "claude-opus-4.8",
    name: "Claude Opus 4.8",
    reasoning: true,
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 1000000,
    maxTokens: 128000,
    firstTokenTimeout: 180_000,
  },
  {
    id: "claude-opus-4-7",
    kiroModelId: "claude-opus-4.7",
    name: "Claude Opus 4.7",
    reasoning: true,
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 1000000,
    maxTokens: 128000,
    firstTokenTimeout: 180_000,
  },
  {
    id: "claude-opus-4-6",
    kiroModelId: "claude-opus-4.6",
    name: "Claude Opus 4.6",
    reasoning: true,
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 1000000,
    maxTokens: 32768,
  },
  {
    id: "claude-opus-4-5",
    kiroModelId: "claude-opus-4.5",
    name: "Claude Opus 4.5",
    reasoning: true,
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 200000,
    maxTokens: 64000,
  },
  {
    id: "claude-sonnet-5",
    kiroModelId: "claude-sonnet-5",
    name: "Claude Sonnet 5",
    reasoning: true,
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 1000000,
    maxTokens: 65536,
  },
  {
    id: "claude-sonnet-4-6",
    kiroModelId: "claude-sonnet-4.6",
    name: "Claude Sonnet 4.6",
    reasoning: true,
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 1000000,
    maxTokens: 65536,
  },
  {
    id: "claude-sonnet-4-5",
    kiroModelId: "claude-sonnet-4.5",
    name: "Claude Sonnet 4.5",
    reasoning: true,
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 200000,
    maxTokens: 65536,
  },
  {
    id: "claude-sonnet-4",
    kiroModelId: "claude-sonnet-4",
    name: "Claude Sonnet 4",
    reasoning: true,
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 200000,
    maxTokens: 65536,
  },
  {
    id: "claude-haiku-4-5",
    kiroModelId: "claude-haiku-4.5",
    name: "Claude Haiku 4.5",
    reasoning: false,
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 200000,
    maxTokens: 65536,
  },
  {
    id: "claude-fable-5",
    kiroModelId: "claude-fable-5",
    name: "Claude Fable 5",
    reasoning: true,
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 1000000,
    maxTokens: 65536,
  },
  {
    id: "gpt-5-6-luna",
    kiroModelId: "gpt-5.6-luna",
    name: "GPT-5.6 Luna",
    reasoning: true,
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 272000,
    maxTokens: 128000,
  },
  {
    id: "gpt-5-6-sol",
    kiroModelId: "gpt-5.6-sol",
    name: "GPT-5.6 Sol",
    reasoning: true,
    input: ["text"],
    cost: ZERO_COST,
    contextWindow: 272000,
    maxTokens: 128000,
  },
  {
    id: "gpt-5-6-terra",
    kiroModelId: "gpt-5.6-terra",
    name: "GPT-5.6 Terra",
    reasoning: true,
    input: ["text"],
    cost: ZERO_COST,
    contextWindow: 272000,
    maxTokens: 128000,
  },
  {
    id: "deepseek-3-2",
    kiroModelId: "deepseek-3.2",
    name: "DeepSeek 3.2",
    reasoning: true,
    input: ["text"],
    cost: ZERO_COST,
    contextWindow: 164000,
    maxTokens: 8192,
  },
  {
    id: "minimax-m2-5",
    kiroModelId: "minimax-m2.5",
    name: "MiniMax M2.5",
    reasoning: false,
    input: ["text"],
    cost: ZERO_COST,
    contextWindow: 196000,
    maxTokens: 8192,
  },
  {
    id: "minimax-m2-1",
    kiroModelId: "minimax-m2.1",
    name: "MiniMax M2.1",
    reasoning: false,
    input: ["text"],
    cost: ZERO_COST,
    contextWindow: 196000,
    maxTokens: 8192,
  },
  {
    id: "glm-5",
    kiroModelId: "glm-5",
    name: "GLM 5",
    reasoning: true,
    input: ["text"],
    cost: ZERO_COST,
    contextWindow: 200000,
    maxTokens: 8192,
  },
  {
    id: "qwen3-coder-next",
    kiroModelId: "qwen3-coder-next",
    name: "Qwen3 Coder Next",
    reasoning: true,
    input: ["text"],
    cost: ZERO_COST,
    contextWindow: 256000,
    maxTokens: 8192,
  },
  {
    id: "auto",
    kiroModelId: "auto",
    name: "Auto",
    reasoning: true,
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 1000000,
    maxTokens: 65536,
  },
];

/**
 * Bootstrap models carry no catalog schema, so their ladder comes from the same
 * `getKiroEffortConfig` fallback the request path uses. Deriving here instead of
 * hardcoding per-model literals keeps one source of truth: `effort.ts` decides
 * which model gets which rungs, and discovery overwrites this once it runs.
 */
export const kiroModels: KiroModel[] = bootstrapKiroModels.map((model) => ({
  ...model,
  ...applyEffortLadder(
    model.reasoning ? getKiroEffortConfig(model.additionalModelRequestFieldsSchema, model.kiroModelId) : undefined,
  ),
  ...(model.id.startsWith("claude-") ? { recoverTextToolCalls: false } : {}),
  // The seed is what a machine that never refreshed serves, so it carries the
  // same budget a refresh would write. `compactionBudget` never returns
  // undefined for these windows.
  compaction: kiroCompactionBudget(model) ?? { reserveTokens: model.maxTokens, thresholdTokens: model.contextWindow },
}));

const BOOTSTRAP_KIRO_MODEL_IDS = kiroModels.map((model) => model.kiroModelId);

/** Exact service IDs known from either the bootstrap list or a valid management cache. */
export const KIRO_MODEL_IDS = new Set(BOOTSTRAP_KIRO_MODEL_IDS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isEffortList(value: unknown): value is KiroEffort[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((effort) => (KIRO_EFFORT_ORDER as readonly unknown[]).includes(effort))
  );
}

function isEffortMap(value: unknown): value is Partial<Record<KiroEffort, string>> {
  return isRecord(value) && Object.values(value).every((mapped) => typeof mapped === "string");
}

function isCachedKiroModel(value: unknown): value is KiroModel {
  if (!isRecord(value)) return false;
  const cost = value.cost;
  const input = value.input;
  const schema = value.additionalModelRequestFieldsSchema;
  const tokenLimits = value.tokenLimits;

  return (
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.kiroModelId === "string" &&
    value.kiroModelId.length > 0 &&
    typeof value.name === "string" &&
    value.name.length > 0 &&
    typeof value.reasoning === "boolean" &&
    Array.isArray(input) &&
    input.length > 0 &&
    input.every((modality) => modality === "text" || modality === "image") &&
    isRecord(cost) &&
    typeof cost.input === "number" &&
    typeof cost.output === "number" &&
    typeof cost.cacheRead === "number" &&
    typeof cost.cacheWrite === "number" &&
    isPositiveNumber(value.contextWindow) &&
    isPositiveNumber(value.maxTokens) &&
    (value.efforts === undefined || isEffortList(value.efforts)) &&
    (value.effortMap === undefined || isEffortMap(value.effortMap)) &&
    (schema === undefined || isRecord(schema)) &&
    (tokenLimits === undefined || isRecord(tokenLimits)) &&
    (value.firstTokenTimeout === undefined || isPositiveNumber(value.firstTokenTimeout)) &&
    (value.rateMultiplier === undefined || isPositiveNumber(value.rateMultiplier)) &&
    (value.rateUnit === undefined || typeof value.rateUnit === "string") &&
    // Derived, and optional: a cache written before the field existed still
    // parses. A present field must be the two numbers the refresh writes.
    (value.compaction === undefined ||
      (isRecord(value.compaction) &&
        isPositiveNumber(value.compaction.reserveTokens) &&
        typeof value.compaction.thresholdTokens === "number" &&
        Number.isFinite(value.compaction.thresholdTokens)))
  );
}

function parseManagementCache(raw: string): ManagementModelsCache | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (
    !isRecord(value) ||
    value.version !== KIRO_MANAGEMENT_CACHE_VERSION ||
    value.source !== KIRO_MANAGEMENT_CACHE_SOURCE ||
    !isRecord(value.regions)
  ) {
    return undefined;
  }

  const regions: Record<string, ManagementCacheRegion> = {};
  for (const [region, rawEntry] of Object.entries(value.regions)) {
    if (!isCacheEntry(rawEntry) || rawEntry.region !== region) return undefined;
    regions[region] = rawEntry;
  }

  // A malformed profile entry costs only that profile a refetch.
  const profiles: Record<string, ManagementCacheProfile> = {};
  for (const [key, rawEntry] of Object.entries(isRecord(value.profiles) ? value.profiles : {})) {
    if (isCacheEntry(rawEntry)) profiles[key] = rawEntry;
  }

  return {
    version: KIRO_MANAGEMENT_CACHE_VERSION,
    source: KIRO_MANAGEMENT_CACHE_SOURCE,
    regions,
    ...(Object.keys(profiles).length > 0 ? { profiles } : {}),
  };
}

function isCacheEntry(value: unknown): value is ManagementCacheRegion {
  if (
    !isRecord(value) ||
    typeof value.region !== "string" ||
    !isPositiveNumber(value.fetchedAt) ||
    !Array.isArray(value.models) ||
    value.models.length === 0 ||
    !value.models.every(isCachedKiroModel)
  ) {
    return false;
  }
  const modelIds = new Set<string>();
  for (const model of value.models) {
    if (modelIds.has(model.id)) return false;
    modelIds.add(model.id);
  }
  return true;
}

/** Every cached catalog, the login defaults and the per-profile ones alike. */
function allCacheEntries(cache: ManagementModelsCache | undefined): ManagementCacheRegion[] {
  if (!cache) return [];
  return [...Object.values(cache.regions), ...Object.values(cache.profiles ?? {})];
}

/**
 * The cache key for one profile's catalog. A hash, not the ARN: the file has
 * never held an account identifier, and a pin needs only to find its entry.
 */
export function kiroProfileCacheKey(profileArn: string): string {
  return createHash("sha256").update(profileArn).digest("base64url").slice(0, 16);
}

/** Whether the disk cache already holds this profile's catalog, fresh or not. */
export function hasCachedKiroProfileCatalog(profileArn: string): boolean {
  return readManagementCache()?.profiles?.[kiroProfileCacheKey(profileArn)] !== undefined;
}

/**
 * Whether a login in `region` already has a non-empty disk catalog, fresh or not.
 * A pinned profile with no entry falls back to that login's own region catalog.
 * The bootstrap list is not a disk catalog.
 */
export function hasCachedKiroCatalog(region: string): boolean {
  const cache = readManagementCache();
  const models = activeCacheEntry(cache, region)?.models ?? cache?.regions[region]?.models;
  return Array.isArray(models) && models.length > 0;
}

/**
 * The catalog a login in `region` runs on now: the pinned profile's when the
 * user pinned one, otherwise the login's own. A pinned profile that was never
 * fetched has no entry, which reads as stale and triggers a refresh.
 */
function activeCacheEntry(cache: ManagementModelsCache | undefined, region: string): ManagementCacheRegion | undefined {
  const override = getKiroProfileOverride();
  return override ? cache?.profiles?.[kiroProfileCacheKey(override.arn)] : cache?.regions[region];
}

function readManagementCache(): ManagementModelsCache | undefined {
  if (!existsSync(KIRO_MANAGEMENT_CACHE_PATH)) return undefined;
  try {
    return parseManagementCache(readFileSync(KIRO_MANAGEMENT_CACHE_PATH, "utf-8"));
  } catch {
    return undefined;
  }
}

function writeManagementCache(cache: ManagementModelsCache): void {
  const temporaryPath = `${KIRO_MANAGEMENT_CACHE_PATH}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporaryPath, JSON.stringify(cache, null, 2), "utf-8");
    renameSync(temporaryPath, KIRO_MANAGEMENT_CACHE_PATH);
  } finally {
    rmSync(temporaryPath, { force: true });
  }
}

function toLocalModelId(kiroModelId: string): string {
  return kiroModelId.replace(/(\d)\.(\d)/g, "$1-$2");
}

function humanizeModelId(modelId: string): string {
  return modelId
    .split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

/**
 * Project a Kiro effort enum onto the neutral ladder, lowest rung first. Values
 * are filtered through {@link KIRO_EFFORT_ORDER} because Kiro may report one
 * outside it (`none`). No `effortMap` is produced: the wire spelling equals the
 * rung name here, and {@link KiroModelSpec.effortMap} exists for hosts whose
 * own vocabulary does not.
 */
export function applyEffortLadder(config: KiroEffortConfig | undefined): {
  efforts?: readonly KiroEffort[];
  supportsSummarizedThinking?: boolean;
} {
  if (!config || config.values.length === 0) return {};
  const efforts = KIRO_EFFORT_ORDER.filter((effort) => config.values.includes(effort));
  if (efforts.length === 0) return {};
  return { efforts, ...(config.summarizedThinking ? { supportsSummarizedThinking: true } : {}) };
}

function hasReasoningFamilyFallback(modelId: string): boolean {
  const normalizedId = modelId.toLowerCase();
  return normalizedId === "auto" || REASONING_FAMILY_MARKERS.some((marker) => normalizedId.includes(marker));
}

/**
 * The compaction budget for a Kiro model, taken inside its standard-price
 * window so compaction fires before a turn crosses into a long-context tier
 * (see {@link kiroStandardContextWindow}).
 *
 * A Claude model with a window past 200K compacts at its per-model target
 * instead ({@link kiroCompactionTarget}): the reservation is still what
 * {@link compactionBudget} holds back, but the trigger is the target, not the
 * window minus it.
 */
function kiroCompactionBudget(model: { id: string; contextWindow: number; maxTokens: number }) {
  const target = kiroCompactionTarget(model);
  if (target !== undefined) {
    return {
      reserveTokens: Math.max(1, Math.min(Math.floor(model.maxTokens), COMPACTION_RESERVE_FLOOR)),
      thresholdTokens: target,
    };
  }
  return compactionBudget({ contextWindow: kiroStandardContextWindow(model), maxTokens: model.maxTokens });
}

/**
 * Attach the compaction budget the window and ceiling imply.
 *
 * Recomputed rather than copied, so a cache written before the field existed
 * still compacts where the current formula says. No usable budget means the
 * field stays off the entry.
 */
function withCompaction<T extends KiroModelSpec>(model: T): T {
  const budget = kiroCompactionBudget(model);
  if (!budget) return model;
  // Same numbers already attached: keep the object. Callers compare a served
  // catalog against the bootstrap seed by identity, and a fresh object on every
  // read would break that for a cache that was never written.
  const current = model.compaction;
  if (current?.reserveTokens === budget.reserveTokens && current.thresholdTokens === budget.thresholdTokens) {
    return model;
  }
  return { ...model, compaction: budget };
}

function validateCatalogMetadata(model: KiroCatalogModel): {
  schema?: Record<string, unknown>;
  tokenLimits?: KiroTokenLimits;
} {
  const rawSchema = model.additionalModelRequestFieldsSchema;
  const schema = rawSchema ?? undefined;
  if (schema !== undefined && !isRecord(schema)) {
    throw new Error(`Kiro management catalog model ${model.modelId} has an invalid request-fields schema`);
  }

  const tokenLimits = model.tokenLimits;
  if (tokenLimits !== undefined && !isRecord(tokenLimits)) {
    throw new Error(`Kiro management catalog model ${model.modelId} has invalid token limits`);
  }
  if (
    tokenLimits &&
    ((tokenLimits.maxInputTokens !== undefined && !isPositiveNumber(tokenLimits.maxInputTokens)) ||
      (tokenLimits.maxOutputTokens !== undefined && !isPositiveNumber(tokenLimits.maxOutputTokens)))
  ) {
    throw new Error(`Kiro management catalog model ${model.modelId} has invalid token limits`);
  }

  return { schema, tokenLimits };
}

/**
 * Map an authenticated management catalog into models without discarding fresh
 * metadata for bootstrap IDs.
 *
 * `rates` is passed in rather than read here so this stays a pure projection:
 * its only source shells out to kiro-cli, which a caller may not want on this
 * path at all.
 */
export function mapKiroCatalogModels(
  catalogModels: KiroCatalogModel[],
  region: string,
  rates?: Map<string, KiroModelRate>,
): KiroModel[] {
  if (catalogModels.length === 0) {
    throw new Error(`Kiro management catalog returned no models in ${region}`);
  }

  const seenIds = new Set<string>();
  return catalogModels.map((catalogModel) => {
    const kiroModelId = catalogModel.modelId;
    if (!kiroModelId || kiroModelId.trim() !== kiroModelId) {
      throw new Error(`Kiro management catalog returned an invalid model ID in ${region}`);
    }
    const id = toLocalModelId(kiroModelId);
    if (seenIds.has(id)) {
      throw new Error(`Kiro management catalog contains conflicting model ID ${id} in ${region}`);
    }
    seenIds.add(id);

    const existing = kiroModels.find((model) => model.id === id);
    const rate = catalogRate(catalogModel) ?? rates?.get(kiroModelId);
    const { schema, tokenLimits } = validateCatalogMetadata(catalogModel);
    // Two-tier resolution, same as the request path: an authoritative schema
    // wins, and a known-model guess fills in only when the catalog carried no
    // schema. So a model that arrives schema-less still advertises the rungs its
    // requests send.
    const effortConfig = getKiroEffortConfig(schema, kiroModelId);
    const catalogName =
      typeof catalogModel.displayName === "string" && catalogModel.displayName.length > 0
        ? catalogModel.displayName
        : undefined;

    return withCompaction({
      id,
      kiroModelId,
      // Humanize the wire id, not the local one: `toLocalModelId` rewrites
      // `5.1` as `5-1`, and a display name derived from it loses the dot —
      // "Claude Fable 5 1" instead of "Claude Fable 5.1".
      name: catalogName ?? existing?.name ?? humanizeModelId(kiroModelId),
      region,
      // Deliberately schema-only: when a schema exists the resolver returns
      // `deriveKiroEffort(schema)`, and when it does not the family-marker guess
      // decides. The fallback tier feeds the ladders, not this flag.
      reasoning:
        (schema !== undefined && effortConfig !== undefined) ||
        (schema === undefined && hasReasoningFamilyFallback(id)),
      ...applyEffortLadder(effortConfig),
      input: catalogInput(catalogModel) ?? (existing ? [...existing.input] : ["text"]),
      ...(id.startsWith("claude-") ? { recoverTextToolCalls: false } : {}),
      cost: ZERO_COST,
      ...(rate ? { rateMultiplier: rate.multiplier, ...(rate.unit ? { rateUnit: rate.unit } : {}) } : {}),
      contextWindow: tokenLimits?.maxInputTokens ?? DEFAULT_CONTEXT_WINDOW,
      maxTokens: tokenLimits?.maxOutputTokens ?? DEFAULT_MAX_TOKENS,
      ...(existing?.firstTokenTimeout ? { firstTokenTimeout: existing.firstTokenTimeout } : {}),
      ...(schema ? { additionalModelRequestFieldsSchema: schema } : {}),
      ...(tokenLimits ? { tokenLimits } : {}),
    });
  });
}

function refreshKnownModelIds(cache: ManagementModelsCache | undefined): void {
  KIRO_MODEL_IDS.clear();
  for (const modelId of BOOTSTRAP_KIRO_MODEL_IDS) KIRO_MODEL_IDS.add(modelId);
  for (const entry of allCacheEntries(cache)) {
    for (const model of entry.models) KIRO_MODEL_IDS.add(model.kiroModelId);
  }
}

export function loadCachedModelIds(): void {
  refreshKnownModelIds(readManagementCache());
}

/**
 * Return the authenticated catalog of the profile a login in `region` runs on,
 * then the login's own catalog while a newly pinned profile has none yet, and
 * the static list only as a pre-discovery bootstrap.
 */
export function getCachedModels(region: string): KiroModel[] {
  const cache = readManagementCache();
  refreshKnownModelIds(cache);
  const models = activeCacheEntry(cache, region)?.models ?? cache?.regions[region]?.models ?? kiroModels;
  let changed = false;
  const corrected = models.map((model) => {
    const result = withCompaction(model);
    if (result !== model) changed = true;
    return result;
  });
  return changed ? corrected : models;
}

export function isCacheStale(region: string): boolean {
  const entry = activeCacheEntry(readManagementCache(), region);
  return !entry || Date.now() - entry.fetchedAt > CACHE_MAX_AGE_MS;
}

/**
 * Refresh the catalog of the profile a login in `region` runs on into the disk
 * cache that {@link getCachedModels} reads synchronously.
 */
export async function updateKiroModelsCache(accessToken: string, region: string, profileArn?: string): Promise<void> {
  // The management client and the kiro-cli rate reader stay off the import
  // graph. Registration only reads the disk cache below; this refresh is the
  // first point that talks to either.
  const { fetchKiroModelCatalog, resolveKiroProfileArn } = await import("./management.js");
  const { getKiroCliModelRates } = await import("./kiro-cli.js");
  const auth = { accessToken, region };
  const resolvedProfileArn = await resolveKiroProfileArn(auth, profileArn);
  const response = await fetchKiroModelCatalog(auth, resolvedProfileArn);
  // The catalog entry carries the billing weight (`rateMultiplier`). kiro-cli is
  // the fallback for an entry that omits it, and is absent when not installed,
  // which leaves that model rate-less rather than failing the refresh.
  const models = mapKiroCatalogModels(response.models, region, await getKiroCliModelRates());
  const cache: ManagementModelsCache = readManagementCache() ?? {
    version: KIRO_MANAGEMENT_CACHE_VERSION,
    source: KIRO_MANAGEMENT_CACHE_SOURCE,
    regions: {},
  };

  const entry = { region, fetchedAt: Date.now(), models };
  const profileRegion = getKiroRegionFromProfileArn(resolvedProfileArn);
  cache.profiles = {
    ...cache.profiles,
    [kiroProfileCacheKey(resolvedProfileArn)]: { ...entry, ...(profileRegion ? { profileRegion } : {}) },
  };
  // `regions` keeps the login's own profile, so dropping a pin falls back to it.
  if (!getKiroProfileOverride()) cache.regions[region] = entry;
  writeManagementCache(cache);
  refreshKnownModelIds(cache);
}

export function resolveKiroModel(modelId: string, exactKiroModelId?: string): string {
  if (exactKiroModelId) return exactKiroModelId;

  const cachedModel = allCacheEntries(readManagementCache())
    .flatMap((entry) => entry.models)
    .find((model) => model.id === modelId);
  if (cachedModel) {
    KIRO_MODEL_IDS.add(cachedModel.kiroModelId);
    return cachedModel.kiroModelId;
  }

  const bootstrapModel = kiroModels.find((model) => model.id === modelId);
  if (bootstrapModel) return bootstrapModel.kiroModelId;

  const normalizedId = modelId.replace(/(\d)-(\d)/g, "$1.$2");
  loadCachedModelIds();
  if (!KIRO_MODEL_IDS.has(normalizedId)) {
    throw new Error(`Unknown Kiro model ID: ${modelId}`);
  }
  return normalizedId;
}
