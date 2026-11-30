// ABOUTME: The bootstrap model catalog plus the on-disk cache discovery
// ABOUTME: refreshes — hosts list models before a session token exists.

import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { compactionBudget, readJsonFile, writeJsonFileAtomic } from "../../util/index.js";
import type { DevinModelSpec } from "./types.js";
import { DEVIN_DEFAULT_BASE_URL } from "./wire.js";

/**
 * Attach the compaction budget each entry's window and ceiling imply.
 *
 * The budget is derived, so it is recomputed on every write: a refresh
 * overwrites whatever a hand-edited file or an older writer put there, and an
 * entry with no usable window keeps the field off.
 */
function withCompaction(models: DevinModelSpec[]): DevinModelSpec[] {
  return models.map((model) => {
    const budget = compactionBudget(model);
    if (!budget) return model;
    // Same numbers already attached: keep the object, so a seed that was built
    // with its budget is served as-is instead of copied on every read.
    const current = model.compaction;
    if (current?.reserveTokens === budget.reserveTokens && current.thresholdTokens === budget.thresholdTokens) {
      return model;
    }
    return { ...model, compaction: budget };
  });
}

/**
 * Models a client can offer before discovery has ever succeeded. Mirrors the
 * catalog's published seed — SWE-1.6 is the only family guaranteed reachable
 * without the account-gated `GetCliModelConfigs` call.
 */
export const devinModels: DevinModelSpec[] = withCompaction([
  {
    id: "swe-1-6",
    name: "SWE-1.6",
    reasoning: true,
    input: ["text"],
    supportsTools: true,
    supportsParallelToolCalls: true,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 128_000,
    baseUrl: DEVIN_DEFAULT_BASE_URL,
  },
  {
    id: "swe-1-6-fast",
    name: "SWE-1.6 Fast",
    reasoning: true,
    input: ["text"],
    supportsTools: true,
    supportsParallelToolCalls: true,
    cost: { input: 0.3, output: 1.5, cacheRead: 0.03, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 128_000,
    baseUrl: DEVIN_DEFAULT_BASE_URL,
  },
]);

export const DEVIN_MODEL_IDS: readonly string[] = devinModels.map((model) => model.id);

/** Where the fetched catalog is cached between processes. */
export function devinModelCachePath(): string {
  const override = process.env.NS_DEVIN_MODEL_CACHE;
  if (override) return override;
  const dataHome = process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share");
  return join(dataHome, "ns-devin-provider", "models.json");
}

interface DevinModelCache {
  fetchedAt: number;
  models: DevinModelSpec[];
}

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

let cacheFile: DevinModelCache | undefined;
let cacheMtimeMs = -1;

/**
 * Read the cache file, re-parsing whenever its mtime changed — a long-running
 * host then picks up a catalog another process fetched, and a stale listing
 * actually refreshes instead of serving the process-lifetime snapshot.
 */
function loadCacheFile(): DevinModelCache | undefined {
  try {
    const mtimeMs = statSync(devinModelCachePath()).mtimeMs;
    if (mtimeMs !== cacheMtimeMs) {
      cacheMtimeMs = mtimeMs;
      const parsed = readJsonFile<DevinModelCache>(devinModelCachePath());
      cacheFile =
        typeof parsed === "object" &&
        parsed !== null &&
        Array.isArray(parsed.models) &&
        typeof parsed.fetchedAt === "number"
          ? parsed
          : undefined;
    }
  } catch {
    // File absent or unparseable: serve the seed and re-try the read next call.
    cacheMtimeMs = -1;
    cacheFile = undefined;
  }
  return cacheFile;
}

/**
 * The catalog a request may use: the fetched cache when present, else the
 * bootstrap seed. Callers that need freshness should `updateDevinModelsCache`
 * first and re-read.
 */
export function getCachedModels(): DevinModelSpec[] {
  // Recomputed on read too: a file written before the field existed, or one
  // hand-edited since, still compacts where the current formula says.
  return withCompaction(loadCacheFile()?.models ?? devinModels);
}

/** The on-disk catalog, compacted. Undefined when the file is missing or unreadable. */
export function readDevinDiskModels(): DevinModelSpec[] | undefined {
  const models = loadCacheFile()?.models;
  if (!models) return undefined;
  return withCompaction(models);
}

/** Whether the on-disk catalog is older than the refresh TTL (or absent). */
export function isCacheStale(now = Date.now()): boolean {
  const cache = loadCacheFile();
  return cache === undefined || now - cache.fetchedAt > CACHE_TTL_MS;
}

/** Persist a fetched catalog; returns the list now being served. */
export function updateDevinModelsCache(models: DevinModelSpec[], now = Date.now()): DevinModelSpec[] {
  cacheFile = { fetchedAt: now, models: withCompaction(models) };
  try {
    // Atomic: a crash mid-write must not leave a torn catalog for the next host.
    writeJsonFileAtomic(devinModelCachePath(), cacheFile);
    cacheMtimeMs = statSync(devinModelCachePath()).mtimeMs;
  } catch {
    // A read-only home dir must not break the request that fetched this
    // catalog — the in-memory copy still serves this process.
  }
  return models;
}

/** Look up one catalog entry by local id or wire uid. */
export function resolveDevinModel(id: string): DevinModelSpec | undefined {
  const models = getCachedModels();
  return (
    models.find((model) => model.id === id) ??
    models.find((model) => model.requestModelId === id) ??
    models.find((model) => model.effortMap && Object.values(model.effortMap).includes(id))
  );
}
