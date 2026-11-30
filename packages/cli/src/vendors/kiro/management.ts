// ABOUTME: Calls the authenticated Kiro management control plane.
// ABOUTME: Resolves profiles and discovers the current per-profile model catalog.

import { createHash } from "node:crypto";
import { debugLog, redactSensitiveText } from "./debug.js";
import { getKiroEndpoints, getKiroRegionFromProfileArn } from "./endpoints.js";
import { kiroManagementFetch } from "./http.js";
import { fetchApiKeyGetProfile, isApiKey } from "./oauth.js";
import { getKiroProfileOverride } from "./profile.js";
import { exponentialBackoff, MAX_RETRY_DELAY, managementRetryConfig } from "./retry.js";

const LIST_PROFILES_PATH = "List-Available-Profiles";
const LIST_MODELS_PATH = "List-Available-Models";
/**
 * Region Kiro issues API keys against. `ListAvailableProfiles` answers 403
 * "Unsupported token type" for a `ksk_` key in every region, so an API key's
 * profile — and therefore its model catalog — is only reachable here.
 */
const API_KEY_REGION = "us-east-1";

export interface KiroManagementAuth {
  accessToken: string;
  region: string;
}

export interface KiroCatalogModel {
  modelId: string;
  tokenLimits?: {
    maxInputTokens?: number;
    maxOutputTokens?: number;
    [key: string]: unknown;
  };
  additionalModelRequestFieldsSchema?: Record<string, unknown> | null;
  [key: string]: unknown;
}

export interface KiroListAvailableModelsResponse {
  models: KiroCatalogModel[];
  [key: string]: unknown;
}

export interface KiroGetUsageLimitsRequest {
  profileArn?: string;
  origin: "KIRO_CLI";
  resourceType: "CREDIT";
  isEmailRequired: false;
}

interface KiroListAvailableProfilesResponse {
  profiles?: Array<{ arn?: string; profileName?: string; [key: string]: unknown }>;
}

/** One profile a login can run on. */
export interface KiroProfile {
  arn: string;
  name?: string;
  region: string;
}

interface KiroGetProfileResponse {
  profile?: { arn?: string; [key: string]: unknown };
}

const profileArnCache = new Map<string, string>();
const pendingProfileRequests = new Map<string, Promise<string>>();
/**
 * Region where the token actually has a profile, keyed like profileArnCache.
 * Populated when resolveKiroProfileArn finds the ARN on a non-primary region so
 * callers can route profile-dependent management calls (ListAvailableModels) to
 * the same region where the profile exists.
 */
const profileRegionCache = new Map<string, string>();

/**
 * Canonical Kiro management regions. `resolveApiRegion` funnels every SSO region
 * into one of these, but a user's actual Kiro profile may live in the other one
 * (see #104: SSO eu-west-2 -> eu-central-1 while the profile is in us-east-1).
 * ListAvailableProfiles is regional, so probe the canonical set when the primary
 * region comes back empty before giving up.
 */
const CANONICAL_MANAGEMENT_REGIONS = ["us-east-1", "eu-central-1"] as const;

function candidateManagementRegions(primary: string): string[] {
  const seen = new Set<string>([primary]);
  const candidates = [primary];
  for (const region of CANONICAL_MANAGEMENT_REGIONS) {
    if (!seen.has(region)) {
      seen.add(region);
      candidates.push(region);
    }
  }
  return candidates;
}

export class KiroManagementHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "KiroManagementHttpError";
  }
}

async function requestManagement<TResponse>(
  auth: KiroManagementAuth,
  operation: string,
  path: string,
  method: "GET" | "POST",
  body: Record<string, unknown>,
): Promise<TResponse> {
  const url = new URL(path, getKiroEndpoints(auth.region).management);

  const response = await fetchManagement(() => kiroManagementFetch(url, auth, method, body), operation, auth.region);
  return parseManagementResponse<TResponse>(response, operation, auth.region);
}

/**
 * Run one management request. A rejection means no HTTP response arrived
 * (connection reset, DNS failure, timeout), so the call is retried with
 * backoff. A response of any status is returned as is: 4xx, auth and 5xx are
 * not retried here. When retries run out, the error names the call and the
 * transport reason and keeps the original error as `cause`.
 */
async function fetchManagement(send: () => Promise<Response>, operation: string, region: string): Promise<Response> {
  const { maxRetries, baseDelayMs } = managementRetryConfig;
  for (let attempt = 0; ; attempt++) {
    try {
      return await send();
    } catch (error) {
      const reason = describeTransportError(error);
      if (attempt >= maxRetries) {
        const attempts = attempt + 1;
        throw new Error(
          `Kiro management ${operation} request failed in ${region} after ${attempts} attempt${attempts === 1 ? "" : "s"}: ${reason}`,
          { cause: error },
        );
      }
      const delayMs = exponentialBackoff(attempt, baseDelayMs, MAX_RETRY_DELAY);
      debugLog("management.retry", { operation, region, attempt: attempt + 1, delayMs, reason });
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

/** `fetch failed: other side closed`: undici hides the real reason in `cause`. */
function describeTransportError(error: unknown): string {
  const messages: string[] = [];
  for (let current = error, depth = 0; current instanceof Error && depth < 3; current = current.cause, depth++) {
    if (current.message && !messages.includes(current.message)) messages.push(current.message);
  }
  return redactSensitiveText(messages.length > 0 ? messages.join(": ") : String(error));
}

function profileCacheKey(auth: KiroManagementAuth): string {
  const tokenHash = createHash("sha256").update(auth.accessToken).digest("base64url");
  return `${auth.region}:${tokenHash}`;
}

/**
 * Resolve an API key's own profile through GetProfile, the same RPC the API-key
 * login flow uses. This is the only profile-discovery call a `ksk_` key can
 * make: the REST-style ListAvailableProfiles path rejects the key outright.
 */
async function getApiKeyProfileArn(accessToken: string): Promise<string> {
  const operation = "GetProfile";
  const response = await fetchApiKeyGetProfile(accessToken);
  const parsed = await parseManagementResponse<KiroGetProfileResponse>(response, operation, API_KEY_REGION);
  const arn = parsed.profile?.arn;
  if (!arn) {
    throw new Error(`Kiro management ${operation} returned no profile in ${API_KEY_REGION}`);
  }
  return arn;
}

async function parseManagementResponse<TResponse>(
  response: Response,
  operation: string,
  region: string,
): Promise<TResponse> {
  if (!response.ok) {
    const statusText = response.statusText ? ` ${redactSensitiveText(response.statusText)}` : "";
    throw new KiroManagementHttpError(
      `Kiro management ${operation} failed in ${region}: ${response.status}${statusText}`,
      response.status,
    );
  }

  try {
    return (await response.json()) as TResponse;
  } catch (error) {
    throw new Error(`Kiro management ${operation} returned invalid JSON in ${region}`, { cause: error });
  }
}
export function resetKiroProfileArnCache(): void {
  profileArnCache.clear();
  profileRegionCache.clear();
  pendingProfileRequests.clear();
}

/**
 * The resolved profile ARNs this process holds, keyed like the internal cache.
 */
export function snapshotKiroProfileArnCache(): Record<string, string> {
  return Object.fromEntries(profileArnCache);
}

/** The regions resolved profiles live in, keyed like the ARN cache. */
export function snapshotKiroProfileRegionCache(): Record<string, string> {
  return Object.fromEntries(profileRegionCache);
}

/** Record profile regions learned while resolving a profile. */
export function applyKiroProfileRegionChanges(regions: Record<string, string> | undefined): void {
  if (!regions) return;
  for (const [key, region] of Object.entries(regions))
    if (typeof region === "string" && region) profileRegionCache.set(key, region);
}

/**
 * Record what a turn learned: an ARN it resolved, or `null` for an entry it
 * invalidated after a 403.
 */
export function applyKiroProfileArnCacheChanges(changes: Record<string, string | null> | undefined): void {
  if (!changes) return;
  for (const [key, arn] of Object.entries(changes)) {
    if (typeof arn === "string" && arn) {
      profileArnCache.set(key, arn);
    } else {
      profileArnCache.delete(key);
      profileRegionCache.delete(key);
      pendingProfileRequests.delete(key);
    }
  }
}

export function invalidateKiroProfileArn(auth: KiroManagementAuth): void {
  const key = profileCacheKey(auth);
  profileArnCache.delete(key);
  profileRegionCache.delete(key);
  pendingProfileRequests.delete(key);
}

export async function resolveKiroProfileArn(auth: KiroManagementAuth, providedArn?: string): Promise<string> {
  // Explicit user override (#110): KIRO_PROFILE_ARN, then the profile saved by
  // `ns-bridge kiro profile use`. Highest precedence: a user who pins one knows
  // which profile they want, even if the token or the profile list names others.
  const override = getKiroProfileOverride();
  if (override) {
    debugLog("profile.resolve", { source: override.source, arn: override.arn });
    return override.arn;
  }
  if (providedArn) {
    debugLog("profile.resolve", { source: "provided", arn: providedArn });
    return providedArn;
  }

  const key = profileCacheKey(auth);
  const cachedArn = profileArnCache.get(key);
  if (cachedArn) return cachedArn;

  const pending = pendingProfileRequests.get(key);
  if (pending) return pending;

  const request = (async () => {
    // A `ksk_` API key cannot use ListAvailableProfiles at all, so route it to
    // GetProfile and pin the profile region to where API keys are issued.
    if (isApiKey(auth.accessToken)) {
      const arn = await getApiKeyProfileArn(auth.accessToken);
      profileArnCache.set(key, arn);
      profileRegionCache.set(key, API_KEY_REGION);
      debugLog("profile.resolve", { source: "api-key", region: API_KEY_REGION, arn });
      return arn;
    }

    // ListAvailableProfiles is regional to where the profile actually lives, not
    // to the SSO-derived API region. Probe the primary region first, then the
    // remaining canonical management regions, so a region-mismatched token still
    // resolves a profile instead of failing hard (#104, #131).
    let lastResponse: KiroListAvailableProfilesResponse | undefined;
    let lastHttpError: KiroManagementHttpError | undefined;
    for (const region of candidateManagementRegions(auth.region)) {
      let response: KiroListAvailableProfilesResponse;
      try {
        response = await requestManagement<KiroListAvailableProfilesResponse>(
          { ...auth, region },
          "ListAvailableProfiles",
          LIST_PROFILES_PATH,
          "POST",
          {},
        );
      } catch (error) {
        // A regional 403 means the token has no profile *in this region*, not
        // that it is globally rejected. The profile can live in another
        // canonical region, so keep probing; only rethrow if no region yields
        // a profile, so callers that treat a 403 as "refresh credentials and
        // retry" (#107) still see the auth-plane signal when it is genuine.
        if (error instanceof KiroManagementHttpError && error.status === 403) {
          lastHttpError = error;
          continue;
        }
        // A region already answered 403: keep that auth-plane signal so the
        // caller's refresh path (#107) still runs, instead of letting a later
        // region's transport failure replace it (#181).
        if (lastHttpError) {
          debugLog("profile.resolve", { region, kept403: true, error: describeTransportError(error) });
          continue;
        }
        throw error;
      }
      lastResponse = response;
      const arn = response.profiles?.find((profile) => profile.arn)?.arn;
      if (arn) {
        profileArnCache.set(key, arn);
        profileRegionCache.set(key, region);
        debugLog("profile.resolve", { source: "network", region, arn });
        return arn;
      }
    }
    if (lastHttpError) throw lastHttpError;
    const attemptedRegions = candidateManagementRegions(auth.region).join(", ");
    throw new Error(
      `Kiro management ListAvailableProfiles returned no profile in ${attemptedRegions} ` +
        `(SSO-derived region: ${auth.region}). If kiro-cli works, verify your profile region with \`kiro-cli whoami\`; ` +
        `the management API is regional to the profile, not to your login region.`,
      ...(lastResponse ? [{ cause: lastResponse }] : []),
    );
  })();
  pendingProfileRequests.set(key, request);

  try {
    return await request;
  } finally {
    if (pendingProfileRequests.get(key) === request) pendingProfileRequests.delete(key);
  }
}

/**
 * Every profile this login can run on, across the canonical management regions.
 * ListAvailableProfiles is regional, so one region only ever shows its own
 * profiles; a region that answers 403 holds none for this login. An API key
 * has exactly one profile, the one GetProfile returns.
 */
export async function listKiroProfiles(auth: KiroManagementAuth): Promise<KiroProfile[]> {
  if (isApiKey(auth.accessToken)) {
    return [{ arn: await getApiKeyProfileArn(auth.accessToken), region: API_KEY_REGION }];
  }
  const profiles = new Map<string, KiroProfile>();
  let lastHttpError: KiroManagementHttpError | undefined;
  for (const region of candidateManagementRegions(auth.region)) {
    let response: KiroListAvailableProfilesResponse;
    try {
      response = await requestManagement<KiroListAvailableProfilesResponse>(
        { ...auth, region },
        "ListAvailableProfiles",
        LIST_PROFILES_PATH,
        "POST",
        {},
      );
    } catch (error) {
      if (error instanceof KiroManagementHttpError && error.status === 403) {
        lastHttpError = error;
        continue;
      }
      throw error;
    }
    for (const profile of response.profiles ?? []) {
      if (!profile.arn || profiles.has(profile.arn)) continue;
      profiles.set(profile.arn, {
        arn: profile.arn,
        ...(typeof profile.profileName === "string" && profile.profileName ? { name: profile.profileName } : {}),
        region: getKiroRegionFromProfileArn(profile.arn) ?? region,
      });
    }
  }
  if (profiles.size === 0 && lastHttpError) throw lastHttpError;
  return [...profiles.values()];
}

export async function listAvailableModels(
  auth: KiroManagementAuth,
  profileArn: string,
): Promise<KiroListAvailableModelsResponse> {
  const response = await requestManagement<KiroListAvailableModelsResponse>(
    auth,
    "ListAvailableModels",
    LIST_MODELS_PATH,
    "GET",
    {
      origin: "KIRO_CLI",
      profileArn,
    },
  );

  if (!Array.isArray(response.models) || response.models.length === 0) {
    throw new Error(`Kiro management ListAvailableModels returned no models in ${auth.region}`);
  }
  if (response.models.some((model) => !model || typeof model.modelId !== "string" || !model.modelId)) {
    throw new Error(`Kiro management ListAvailableModels returned an invalid catalog in ${auth.region}`);
  }

  return response;
}

export async function fetchKiroModelCatalog(
  auth: KiroManagementAuth,
  providedProfileArn?: string,
): Promise<KiroListAvailableModelsResponse> {
  const profileArn = await resolveKiroProfileArn(auth, providedProfileArn);
  // ListAvailableModels is regional to the profile, not to the login region.
  return listAvailableModels(kiroProfileAuth(auth, profileArn), profileArn);
}

/**
 * The management auth for calls about one profile (ListAvailableModels,
 * GetUsageLimits). Those are regional to where the profile lives, which may
 * differ from the SSO-derived region (#104). An API key's profile always lives
 * in the key-issuing region; any other profile's ARN names its region, which
 * covers a pinned profile or kiro-cli's selected profile that skipped
 * discovery and left no cached region behind.
 */
export function kiroProfileAuth(auth: KiroManagementAuth, profileArn: string): KiroManagementAuth {
  const region = isApiKey(auth.accessToken)
    ? API_KEY_REGION
    : (getKiroRegionFromProfileArn(profileArn) ?? profileRegionCache.get(profileCacheKey(auth)) ?? auth.region);
  return region === auth.region ? auth : { ...auth, region };
}

export async function getUsageLimits<TResponse>(
  auth: KiroManagementAuth,
  request: KiroGetUsageLimitsRequest,
): Promise<TResponse> {
  const operation = "GetUsageLimits";
  const url = new URL("Get-Usage-Limits", getKiroEndpoints(auth.region).management);

  // The same request as every other management call. It used to be written
  // out by hand here, which is how its User-Agent drifted from the rest.
  const response = await fetchManagement(() => kiroManagementFetch(url, auth, "GET", request), operation, auth.region);

  return parseManagementResponse<TResponse>(response, operation, auth.region);
}
