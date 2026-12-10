/**
 * The vendor cores as Anthropic-Messages backends, for hosts that reach them
 * over HTTP: `ns-bridge serve` (ZCode) and the OpenCode plugin. Each backend
 * lists the catalog `ns-bridge models refresh` wrote and streams one turn
 * through its core.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import type { AnthropicBackend } from "../../bridge/anthropic/index.js";
import {
  type BridgeContext,
  type BridgeEffort,
  type BridgeStreamEvent,
  type BridgeTool,
  withDeclaredToolNames,
} from "../../bridge/index.js";
import {
  ARNICT_CATALOG_CACHE_DIR_ENV,
  ArnictApiError,
  ArnictAuthError,
  type ArnictModelSpec,
  readArnictCatalog,
  streamArnict,
} from "../../vendors/arnict/index.js";
import {
  credentialsFromToken,
  type DevinCredentials,
  getCachedModels as getCachedDevinModels,
  isDevinAuthError,
  isExpired as isDevinExpired,
  refreshDevinToken,
  resolveDevinCredentials,
  streamDevin,
} from "../../vendors/devin/index.js";
import {
  GROK_CATALOG_CACHE_DIR_ENV,
  GROK_DEFAULT_CONTEXT_WINDOW,
  GrokAuthError,
  type GrokModelSpec,
  readGrokCatalog,
  streamGrok,
} from "../../vendors/grok/index.js";
import {
  formatSafeError,
  getCachedModels as getCachedKiroModels,
  isExpired as isKiroExpired,
  KiroApiError,
  type KiroCredentials,
  type KiroModel,
  readKiroSession,
  refreshKiroToken,
  resolveApiRegion,
  resolveKiroCredentials,
  resolveKiroUsageTracking,
  streamKiro,
} from "../../vendors/kiro/index.js";
import {
  QoderApiError,
  QoderAuthError,
  type QoderModelSpec,
  qoderCatalogCacheDir,
  readQoderCatalog,
  streamQoder,
} from "../../vendors/qoder/index.js";

/** What the local server hands a backend for one /v1/messages call. */
interface BackendRequest {
  model: string;
  context: BridgeContext;
  effort?: BridgeEffort;
  maxTokens?: number;
  sessionId?: string;
  signal: AbortSignal;
}

/** A login this machine does not have; the server answers it with 401. */
class MissingLoginError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MissingLoginError";
  }
}

// The hint text is what the DSH adapters show for the same situation.
const KIRO_LOGIN_HINT =
  "No Kiro session found. Sign in with `kiro-cli login`, or install the Kiro IDE and sign in there.";
const DEVIN_LOGIN_HINT = "No Devin session found. Sign in with `devin auth login`, or paste a Devin API key.";

function plainErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toCoreTools(
  tools: readonly BridgeTool[] | undefined,
): Array<{ name: string; description: string; parameters: Record<string, unknown> }> | undefined {
  return tools?.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters }));
}

function isMissingLogin(error: unknown): boolean {
  return error instanceof MissingLoginError || error instanceof GrokAuthError;
}

// ---------------------------------------------------------------------------
// Kiro
// ---------------------------------------------------------------------------

async function kiroCredentials(): Promise<KiroCredentials> {
  const credentials = await resolveKiroCredentials();
  if (!credentials) throw new MissingLoginError(KIRO_LOGIN_HINT);
  return isKiroExpired(credentials) ? refreshKiroToken(credentials) : credentials;
}

/** Catalog region for listing: the session's own, else the default. Disk only. */
function kiroCatalogRegion(): string {
  return resolveApiRegion(readKiroSession()?.region);
}

function kiroModels(): KiroModel[] {
  return getCachedKiroModels(kiroCatalogRegion());
}

async function* kiroStream(request: BackendRequest): AsyncIterable<BridgeStreamEvent> {
  const credentials = await kiroCredentials();
  const region = resolveApiRegion(credentials.region);
  const model = kiroModels().find((candidate) => candidate.id === request.model);
  if (!model) throw new Error(`Unknown Kiro model: ${request.model}`);

  const events = streamKiro({
    model: { ...model, region, ...(credentials.profileArn ? { profileArn: credentials.profileArn } : {}) },
    messages: request.context.messages,
    systemPrompt: request.context.systemPrompt,
    tools: toCoreTools(request.context.tools),
    effort: request.effort,
    accessToken: credentials.access,
    sessionId: request.sessionId,
    signal: request.signal,
    profileArn: credentials.profileArn,
    // Kiro bills a repeated prefix for about half the credits and reports no
    // cache counters; the estimate gives the usage ledger something to record.
    usageTracking: resolveKiroUsageTracking({ estimateCacheUsage: true }),
    // The server writes blocks out as they arrive and cannot un-send them.
    canDiscardEmittedBlocks: false,
  });
  yield* withDeclaredToolNames(events, request.context.tools);
}

const kiroBackend: AnthropicBackend = {
  listModels: () => kiroModels().map((model) => ({ id: model.id, name: model.name })),
  stream: kiroStream,
  errorStatus: (error) => {
    if (isMissingLogin(error)) return 401;
    if (error instanceof KiroApiError && (error.status === 401 || error.status === 403)) return 401;
    return undefined;
  },
  formatError: formatSafeError,
};

// ---------------------------------------------------------------------------
// Devin
// ---------------------------------------------------------------------------

async function devinCredentials(): Promise<DevinCredentials> {
  const stored = resolveDevinCredentials();
  if (!stored) throw new MissingLoginError(DEVIN_LOGIN_HINT);
  const credentials = credentialsFromToken(stored.apiKey);
  return isDevinExpired(credentials) ? refreshDevinToken(credentials) : credentials;
}

async function* devinStream(request: BackendRequest): AsyncIterable<BridgeStreamEvent> {
  const credentials = await devinCredentials();
  const model = getCachedDevinModels().find((candidate) => candidate.id === request.model);
  if (!model) throw new Error(`Unknown Devin model: ${request.model}`);

  yield* streamDevin({
    model,
    messages: request.context.messages,
    systemPrompt: request.context.systemPrompt,
    tools: toCoreTools(request.context.tools),
    effort: request.effort,
    apiKey: credentials.access,
    sessionId: request.sessionId,
    signal: request.signal,
    ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
  });
}

const devinBackend: AnthropicBackend = {
  listModels: () => getCachedDevinModels().map((model) => ({ id: model.id, name: model.name })),
  stream: devinStream,
  errorStatus: (error) => {
    if (isMissingLogin(error) || isDevinAuthError(error)) return 401;
    return undefined;
  },
  formatError: plainErrorMessage,
};

// ---------------------------------------------------------------------------
// Grok
// ---------------------------------------------------------------------------

/**
 * The cache root `ns-bridge models refresh` writes into — the Pi provider's
 * directory, the same one the DSH adapter reads. `NS_GROK_CATALOG_CACHE_DIR`
 * points a deployment at a different one.
 */
function grokCatalogCacheDir(home = homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const override = env[GROK_CATALOG_CACHE_DIR_ENV]?.trim();
  if (override) return override;
  return join(home, ".pi", "agent", "cache", "ns-pi-provider");
}

function grokModels(): GrokModelSpec[] {
  return readGrokCatalog({ cacheDir: grokCatalogCacheDir() });
}

async function* grokStream(request: BackendRequest): AsyncIterable<BridgeStreamEvent> {
  const contextWindow =
    grokModels().find((candidate) => candidate.id === request.model)?.contextWindow ?? GROK_DEFAULT_CONTEXT_WINDOW;
  yield* streamGrok({
    model: request.model,
    messages: request.context.messages,
    systemPrompt: request.context.systemPrompt,
    tools: toCoreTools(request.context.tools),
    effort: request.effort,
    contextWindow,
    // xAI routes each turn to the server holding this conversation's prefix,
    // so the session id is exactly the key the cache wants.
    ...(request.sessionId ? { promptCacheKey: String(request.sessionId) } : {}),
    signal: request.signal,
  });
}

const grokBackend: AnthropicBackend = {
  listModels: () => grokModels().map((model) => ({ id: model.id, name: model.name })),
  stream: grokStream,
  errorStatus: (error) => {
    if (isMissingLogin(error)) return 401;
    return undefined;
  },
  // Grok core error messages are already free of tokens and account ids.
  formatError: plainErrorMessage,
};

// ---------------------------------------------------------------------------
// Arnict
// ---------------------------------------------------------------------------

/** The cache root `ns-bridge models refresh` writes into, same as grok's. */
function arnictCatalogCacheDir(home = homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const override = env[ARNICT_CATALOG_CACHE_DIR_ENV]?.trim();
  if (override) return override;
  return join(home, ".pi", "agent", "cache", "ns-pi-provider");
}

function arnictModels(): ArnictModelSpec[] {
  return readArnictCatalog({ cacheDir: arnictCatalogCacheDir() });
}

async function* arnictStream(request: BackendRequest): AsyncIterable<BridgeStreamEvent> {
  // No contextWindow: the core records the native 1,048,576-token window
  // Arnict serves against, not the standard window hosts compact inside.
  yield* streamArnict({
    model: request.model,
    messages: request.context.messages,
    systemPrompt: request.context.systemPrompt,
    tools: toCoreTools(request.context.tools),
    effort: request.effort,
    sessionId: request.sessionId,
    signal: request.signal,
  });
}

const arnictBackend: AnthropicBackend = {
  listModels: () => arnictModels().map((model) => ({ id: model.id, name: model.name })),
  stream: arnictStream,
  errorStatus: (error) => {
    if (isMissingLogin(error) || error instanceof ArnictAuthError) return 401;
    if (error instanceof ArnictApiError && (error.status === 401 || error.status === 403)) return 401;
    return undefined;
  },
  // Arnict core error messages are already redacted.
  formatError: plainErrorMessage,
};

// ---------------------------------------------------------------------------
// Qoder
// ---------------------------------------------------------------------------

function qoderModels(): QoderModelSpec[] {
  return readQoderCatalog({ cacheDir: qoderCatalogCacheDir() });
}

async function* qoderStream(request: BackendRequest): AsyncIterable<BridgeStreamEvent> {
  yield* streamQoder({
    model: request.model,
    messages: request.context.messages,
    systemPrompt: request.context.systemPrompt,
    tools: toCoreTools(request.context.tools),
    effort: request.effort,
    sessionId: request.sessionId,
    signal: request.signal,
  });
}

const qoderBackend: AnthropicBackend = {
  listModels: () => qoderModels().map((model) => ({ id: model.id, name: model.name })),
  stream: qoderStream,
  errorStatus: (error) => {
    if (error instanceof QoderAuthError) return 401;
    if (error instanceof QoderApiError && error.message.includes("service temporarily unavailable")) return 529;
    return undefined;
  },
  // Qoder core error messages carry no token; auth failures include only an HTTP status.
  formatError: plainErrorMessage,
};

// ---------------------------------------------------------------------------

export type BackendVendor = "kiro" | "devin" | "grok" | "arnict" | "qoder";

export function createBundledBackends(): Record<BackendVendor, AnthropicBackend> {
  return { kiro: kiroBackend, devin: devinBackend, grok: grokBackend, arnict: arnictBackend, qoder: qoderBackend };
}
